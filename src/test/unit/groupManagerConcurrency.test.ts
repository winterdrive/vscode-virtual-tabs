import { spawn } from 'child_process';
import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { GroupManager, OptimisticLockError } from '../../core/GroupManager';

let root: string;
let configPath: string;

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-concurrency-'));
    configPath = path.join(root, '.vscode', 'virtualTab.json');
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const leftovers = () => fs.readdirSync(path.dirname(configPath)).filter(name => name !== 'virtualTab.json');

test('processes that write at the same time do not lose each other\'s groups', async () => {
    const worker = path.join(root, 'worker.cjs');
    await esbuild.build({
        stdin: {
            contents: `
                import { GroupManager, OptimisticLockError } from './src/core/GroupManager';
                const [root, name] = process.argv.slice(2);
                const manager = new GroupManager(root);
                for (let i = 0; i < 10; i++) {
                    for (;;) {
                        const { groups, version } = manager.loadGroups();
                        groups.push({ id: name + i, name: name + i, files: [] });
                        try { manager.saveGroups(groups, version); break; }
                        catch (error) { if (!(error instanceof OptimisticLockError)) throw error; }
                    }
                }`,
            resolveDir: process.cwd(),
            loader: 'ts'
        },
        bundle: true, platform: 'node', format: 'cjs', outfile: worker
    });
    const results = await Promise.all(['a', 'b', 'c', 'd'].map(name => new Promise<string>(resolve => {
        const child = spawn(process.execPath, [worker, root, name]);
        let stderr = '';
        child.stderr.on('data', data => { stderr += data; });
        child.on('close', code => resolve(code === 0 ? '' : stderr));
    })));

    expect(results).toEqual(['', '', '', '']);
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toHaveLength(40);
    expect(leftovers()).toEqual([]);
}, 60000);

test('a save based on an outdated version is rejected and leaves the file alone', () => {
    const [first, second] = [new GroupManager(root), new GroupManager(root)];
    const { version } = first.loadGroups();
    fs.writeFileSync(configPath, '[{"id":"other","name":"Other"}]');
    fs.utimesSync(configPath, new Date(), new Date(Date.now() + 2000));
    expect(() => second.saveGroups([], version)).toThrow(OptimisticLockError);
    expect(fs.readFileSync(configPath, 'utf8')).toContain('other');
    expect(leftovers()).toEqual([]);
});

test('a lock left by a crashed process is taken over', () => {
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(`${configPath}.lock`, '');
    const old = new Date(Date.now() - 60000);
    fs.utimesSync(`${configPath}.lock`, old, old);
    expect(new GroupManager(root).loadGroups().groups).toEqual([]);
    expect(leftovers()).toEqual([]);
});

test('saving recreates a config file that was deleted', () => {
    const manager = new GroupManager(root);
    const { version } = manager.loadGroups();
    fs.rmSync(configPath);
    manager.saveGroups([{ id: 'a', name: 'A' }], version);
    expect(new GroupManager(root).loadGroups().groups).toEqual([{ id: 'a', name: 'A' }]);
});

test('a file that was unreadable only at the first attempt is not reset', () => {
    fs.mkdirSync(path.dirname(configPath));
    fs.writeFileSync(configPath, '[{"id":"a","name":"A"}]');
    const read = jest.spyOn(GroupManager.prototype as unknown as { readConfig(): unknown }, 'readConfig')
        .mockReturnValueOnce(undefined);
    try {
        expect(new GroupManager(root).loadGroups().groups).toEqual([{ id: 'a', name: 'A' }]);
    } finally {
        read.mockRestore();
    }
    expect(leftovers()).toEqual([]);
});
