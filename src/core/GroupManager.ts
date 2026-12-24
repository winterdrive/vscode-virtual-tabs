/**
 * GroupManager
 *
 * Handles group CRUD operations, hierarchy management, sorting and movement.
 * Implements optimistic locking: version = file mtimeMs, effective across processes.
 *
 * Requirements: 1.3, 1.4
 */

import * as fs from 'fs';
import * as path from 'path';
import { TempGroup } from '../types.js';

/** Version conflict on concurrent write; caller should reload via loadGroups and retry */
export class OptimisticLockError extends Error {
  constructor() {
    super('Version conflict: file was modified by another process — please reload and retry');
    this.name = 'OptimisticLockError';
  }
}

/** The write lock is held for a few milliseconds; an older one was left by a crashed process */
const LOCK_STALE_MS = 3000;
const LOCK_WAIT_MS = 5000;

function sleep(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Best effort: a leftover lock expires, and a leftover temp file is overwritten by the next save */
function removeFile(filePath: string): void {
  try {
    fs.rmSync(filePath, { force: true });
  } catch (error) {
    console.error(`Failed to remove ${filePath}: ${error}`);
  }
}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException)?.code;
}

export class GroupManager {
  private configPath: string;
  private cachedGroups: TempGroup[] | null = null;
  private lastModified: number = 0;

  constructor(private readonly workspaceRoot: string) {
    // Config file path: .vscode/virtualTab.json
    this.configPath = path.join(workspaceRoot, '.vscode', 'virtualTab.json');
  }

  /**
   * Get the workspace root path
   */
  getWorkspaceRoot(): string {
    return this.workspaceRoot;
  }

  getConfigPath(): string {
    return this.configPath;
  }

  hasConfigFile(): boolean {
    return fs.existsSync(this.configPath);
  }

  /** Version currently on disk, or undefined if there is no config file */
  getDiskVersion(): number | undefined {
    return fs.statSync(this.configPath, { throwIfNoEntry: false })?.mtimeMs;
  }

  /**
   * Load groups (optimistic locking).
   * Returns the version number (= file mtimeMs) for saveGroups to verify.
   * Multiple readers can operate fully concurrently with no waiting.
   *
   * @returns { groups, version }
   */
  loadGroups(): { groups: TempGroup[]; version: number } {
    // Check if the config file exists
    if (!fs.existsSync(this.configPath)) {
      this.createDefaultConfig();
    }

    const stats = fs.statSync(this.configPath);

    // Cache hit: return a deep clone to prevent callers from mutating the cache
    if (this.cachedGroups && stats.mtimeMs === this.lastModified) {
      return { groups: structuredClone(this.cachedGroups), version: this.lastModified };
    }

    // Read and parse the config file
    const groups = this.readConfig();
    if (!groups) {
      this.recoverCorruptedConfig();
      return this.loadGroups();
    }

    // Update cache
    this.cachedGroups = groups;
    this.lastModified = stats.mtimeMs;

    // Return a clone so callers cannot corrupt the cache through shared mutation.
    // Mirrors the structuredClone on the cache-hit path above.
    return { groups: structuredClone(groups), version: stats.mtimeMs };
  }

  /**
   * Save groups (optimistic locking).
   * Before writing, compares version against the on-disk mtimeMs:
   *   - Match → write and update cache
   *   - Mismatch → throw OptimisticLockError (caller should reload and retry)
   *
   * @param groups  Array of groups
   * @param version Version number obtained from loadGroups()
   * @throws OptimisticLockError
   */
  saveGroups(groups: TempGroup[], version: number): void {
    try {
      this.withWriteLock(() => {
        // Version conflict check: compare on-disk mtime. A missing file has nothing to conflict with.
        const currentVersion = this.getDiskVersion();
        if (currentVersion !== undefined && currentVersion !== version) {
          throw new OptimisticLockError();
        }
        this.writeConfig(groups);
      });
    } catch (error) {
      if (error instanceof OptimisticLockError) throw error;
      throw new Error(`Failed to save config file: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Find a group by ID
   *
   * @param groupId Group ID
   * @returns The group object, or undefined if not found
   */
  findGroupById(groupId: string): TempGroup | undefined {
    const { groups } = this.loadGroups();
    // Flat scan: all groups (including subgroups) live in a single top-level
    // array with parentGroupId references, so recursion is unnecessary.
    return groups.find(g => g.id === groupId);
  }

  /** Create an empty config, unless another process created one in the meantime */
  private createDefaultConfig(): void {
    try {
      this.withWriteLock(() => {
        if (!this.hasConfigFile()) this.writeConfig([]);
      });
    } catch (error) {
      throw new Error(`Failed to create default config: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Read the config file. Returns undefined unless it holds a JSON array: anything else
   * would corrupt callers that assume an array (e.g. .find/.filter).
   */
  private readConfig(): TempGroup[] | undefined {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(this.configPath, 'utf8'));
      return Array.isArray(parsed) ? parsed as TempGroup[] : undefined;
    } catch (error) {
      if (error instanceof SyntaxError) return undefined;
      throw error;
    }
  }

  /**
   * Back up a corrupted config file and replace it with an empty one,
   * unless it turns out to be readable after all.
   */
  private recoverCorruptedConfig(): void {
    try {
      this.withWriteLock(() => {
        // An editor may have been halfway through writing the file.
        sleep(50);
        if (this.readConfig()) return;

        // Backing up the corrupted file is best-effort: if it fails (read-only
        // dir, disk full, AV lock, etc.) we must still fall back to a default
        // config below, otherwise saveGroups() keeps comparing against the
        // corrupted file's real mtime forever and every save throws
        // OptimisticLockError.
        try {
          const backupPath = `${this.configPath}.backup.${Date.now()}`;
          fs.copyFileSync(this.configPath, backupPath);
          console.error(`Config file corrupted, backup created: ${backupPath}`);
        } catch (error) {
          console.error(`Failed to back up corrupted config (continuing without backup): ${error}`);
        }
        this.writeConfig([]);
      });
    } catch (error) {
      throw new Error(`Failed to create default config: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /**
   * Replace the config file in one step, so that no reader sees it half-written,
   * and update the cache. Call it while holding the write lock.
   */
  private writeConfig(groups: TempGroup[]): void {
    const content = JSON.stringify(groups, null, 2);
    // Write through a symlinked config instead of replacing the link.
    const target = this.hasConfigFile() ? fs.realpathSync(this.configPath) : this.configPath;
    const tempPath = `${target}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(tempPath, content, { encoding: 'utf8', mode: fs.statSync(target, { throwIfNoEntry: false })?.mode });
      this.replaceFile(tempPath, target, content);
    } finally {
      removeFile(tempPath);
    }

    // Cache a private copy: caching the caller's array by reference would let
    // later in-place edits (made without saving) leak into subsequent
    // cache-hit loadGroups() results.
    this.cachedGroups = structuredClone(groups);
    this.lastModified = fs.statSync(this.configPath).mtimeMs;
  }

  private replaceFile(tempPath: string, target: string, content: string): void {
    for (let attempt = 1; attempt <= 10; attempt++) {
      try {
        fs.renameSync(tempPath, target);
        return;
      } catch {
        // On Windows this fails while another process has the target open.
        sleep(20);
      }
    }
    // Some targets can never be replaced, such as a bind-mounted file.
    fs.writeFileSync(target, content, 'utf8');
  }

  /** Run fn while no other window or MCP server can write the config */
  private withWriteLock<T>(fn: () => T): T {
    fs.mkdirSync(path.dirname(this.configPath), { recursive: true });
    const lockPath = `${this.configPath}.lock`;
    const deadline = Date.now() + LOCK_WAIT_MS;
    let deniedAttempts = 0;

    for (;;) {
      try {
        fs.closeSync(fs.openSync(lockPath, 'wx'));
        break;
      } catch (error) {
        const lock = fs.statSync(lockPath, { throwIfNoEntry: false });
        // Windows briefly reports EPERM while the previous lock is being deleted. If it
        // persists without a lock file, the folder is simply not writable.
        const isHeld = errorCode(error) === 'EEXIST'
          || (errorCode(error) === 'EPERM' && (lock !== undefined || ++deniedAttempts <= 20));
        if (!isHeld || Date.now() > deadline) throw error;
        if (lock && Date.now() - lock.mtimeMs > LOCK_STALE_MS) {
          removeFile(lockPath);
        } else {
          sleep(10);
        }
      }
    }

    try {
      return fn();
    } finally {
      removeFile(lockPath);
    }
  }

  /**
   * Clear cache (for testing or forced reload)
   */
  clearCache(): void {
    this.cachedGroups = null;
    this.lastModified = 0;
  }
}
