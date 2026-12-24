import { spawnSync } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

let main: string, cli: string;

beforeAll(async () => {
    main = fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-cli-'));
    cli = path.join(main, 'vt.cjs');
    await esbuild.build({ entryPoints: ['vt-entry.ts'], bundle: true, platform: 'node', format: 'cjs', outfile: cli });
    fs.mkdirSync(path.join(main, '.vscode'));
});
afterAll(() => fs.rmSync(main, { recursive: true, force: true }));

const addGroup = (cwd: string) => {
    expect(spawnSync(process.execPath, [cli, 'add-group', '--name', 'Task'], { cwd }).status).toBe(0);
};
const configOf = (root: string) => path.join(root, '.vscode', 'virtualTab.json');

test('a linked worktree inside the main checkout keeps its own groups', () => {
    const worktree = path.join(main, '.worktrees', 'task');
    fs.mkdirSync(path.join(worktree, 'src'), { recursive: true });
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: /repo/.git/worktrees/task\n');
    addGroup(path.join(worktree, 'src'));
    expect(fs.existsSync(configOf(worktree))).toBe(true);
    expect(fs.existsSync(configOf(main))).toBe(false);
});

test('a submodule still uses the config of the enclosing project', () => {
    const submodule = path.join(main, 'lib');
    fs.mkdirSync(submodule);
    fs.writeFileSync(path.join(submodule, '.git'), 'gitdir: ../.git/modules/lib\n');
    addGroup(submodule);
    expect(fs.existsSync(configOf(main))).toBe(true);
});
