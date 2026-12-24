import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

jest.mock('vscode', () => {
    class Uri {
        private constructor(public readonly fsPath: string) { }

        static file(fsPath: string): Uri {
            return new Uri(path.resolve(fsPath));
        }

        static parse(value: string): Uri {
            if (value.startsWith('file://')) {
                return new Uri(fileURLToPath(value));
            }
            return new Uri(value);
        }

        static joinPath(base: Uri, ...segments: string[]): Uri {
            return new Uri(path.join(base.fsPath, ...segments));
        }

        toString(): string {
            return pathToFileURL(this.fsPath).toString();
        }
    }

    return {
        Uri,
        TreeItem: class {
            constructor(public readonly label: unknown, public readonly collapsibleState?: number) { }
        },
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        EventEmitter: class {
            event = jest.fn();
            fire = jest.fn();
        },
        ThemeIcon: Object.assign(
            class { constructor(public readonly id: string, public readonly color?: unknown) { } },
            { File: { id: 'file' } }
        ),
        ThemeColor: class { constructor(public readonly id: string) { } },
        TabInputText: class { },
        TabInputNotebook: class { },
        TabInputCustom: class { },
        TabInputTextDiff: class { },
        commands: { executeCommand: jest.fn() },
        window: {
            tabGroups: { all: [] },
            showErrorMessage: jest.fn(),
            showInformationMessage: jest.fn(),
            setStatusBarMessage: jest.fn()
        },
        workspace: { workspaceFolders: [] }
    };
}, { virtual: true });

import { TempFoldersProvider } from '../../provider';
import { GroupManager } from '../../core/GroupManager';

interface Internals {
    groupManagers: Map<string, GroupManager>;
    loadedVersions: Map<string, number>;
    refresh: jest.Mock;
    initBuiltInGroup: jest.Mock;
    isInternalSaving: boolean;
    pendingSaveScopeIds: Set<string>;
    pendingSaveAllScopes: boolean;
    loadGroups(scopeId?: string): boolean;
    saveGroups(scopeId?: string): void;
}

let root: string;
let configPath: string;

function openWindow() {
    const provider = Object.create(TempFoldersProvider.prototype) as TempFoldersProvider;
    provider.groups = [];
    provider.configScopes = [{ id: 'scope', type: 'folder', label: 'A', uri: { fsPath: root } } as never];
    const internals = provider as unknown as Internals;
    internals.groupManagers = new Map([['scope', new GroupManager(root)]]);
    internals.loadedVersions = new Map();
    internals.refresh = jest.fn();
    internals.initBuiltInGroup = jest.fn();
    internals.isInternalSaving = false;
    internals.pendingSaveScopeIds = new Set();
    internals.pendingSaveAllScopes = false;
    internals.loadGroups('scope');
    return { provider, internals };
}

const onDisk = () => JSON.parse(fs.readFileSync(configPath, 'utf8')) as Array<{ id: string; name: string; files: string[] }>;

beforeEach(() => {
    jest.useFakeTimers();
    jest.spyOn(console, 'warn').mockImplementation();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-merge-'));
    configPath = path.join(root, '.vscode', 'virtualTab.json');
    const manager = new GroupManager(root);
    manager.saveGroups([{ id: 'g', name: 'G', files: ['a.ts'] }], manager.loadGroups().version);
});
afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

function writeElsewhere(change: (groups: any[]) => void) {
    const manager = new GroupManager(root);
    const { groups, version } = manager.loadGroups();
    change(groups);
    manager.saveGroups(groups, version);
    // Keep the versions distinct even on file systems with coarse timestamps.
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(configPath, later, later);
}

test('a save merges what another window or MCP server wrote, on disk and in memory', () => {
    const { provider, internals } = openWindow();
    writeElsewhere(groups => {
        groups[0].files.push('b.ts');
        groups.push({ id: 'agent', name: 'Agent', files: [] });
    });

    provider.groups[0].name = 'Renamed';
    internals.saveGroups('scope');
    provider.flushPendingSave();

    expect(onDisk()).toMatchObject([
        { id: 'g', name: 'Renamed', files: ['a.ts', 'b.ts'] },
        { id: 'agent', name: 'Agent', files: [] }
    ]);
    expect(provider.groups.map(g => g.name)).toEqual(['Renamed', 'Agent']);
    expect(internals.refresh).toHaveBeenCalledWith(false);
});

test('an external change does not discard an edit that is still waiting to be saved', () => {
    const { provider, internals } = openWindow();
    provider.groups[0].name = 'Renamed';
    internals.saveGroups('scope');
    writeElsewhere(groups => groups.push({ id: 'agent', name: 'Agent', files: [] }));

    provider.onExternalFileChange('scope');

    expect(onDisk().map(g => g.name)).toEqual(['Renamed', 'Agent']);
    expect(provider.groups.map(g => g.name)).toEqual(['Renamed', 'Agent']);
});

test('a change that arrives while the window ignores its own save is picked up afterwards', () => {
    const { provider, internals } = openWindow();
    provider.groups[0].name = 'Renamed';
    internals.saveGroups('scope');
    provider.flushPendingSave();
    writeElsewhere(groups => groups.push({ id: 'agent', name: 'Agent', files: [] }));
    provider.onExternalFileChange('scope');
    expect(provider.groups).toHaveLength(1);

    jest.advanceTimersByTime(500);
    expect(provider.groups.map(g => g.name)).toEqual(['Renamed', 'Agent']);
});

test('a second conflict is merged against the last saved state, so deletions stay deleted', () => {
    const { provider, internals } = openWindow();
    writeElsewhere(groups => groups.push({ id: 'agent', name: 'Agent', files: [] }));
    internals.saveGroups('scope');
    provider.flushPendingSave();
    writeElsewhere(groups => { groups[1].name = 'Agent 2'; });

    provider.groups = provider.groups.filter(g => g.id !== 'g');
    internals.saveGroups('scope');
    provider.flushPendingSave();
    expect(onDisk().map(g => g.name)).toEqual(['Agent 2']);
});
