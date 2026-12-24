import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('vscode', () => {
    const file = (fsPath: string) => ({ scheme: 'file', fsPath, toString: () => `file://${fsPath}` });
    return {
        ViewColumn: { One: 1 },
        Uri: { file },
        RelativePattern: jest.fn((base, pattern) => ({ base, pattern })),
        commands: { executeCommand: jest.fn(), registerCommand: jest.fn() },
        env: { clipboard: { writeText: jest.fn() } },
        window: {
            createWebviewPanel: jest.fn(), showQuickPick: jest.fn(), showInputBox: jest.fn(), showOpenDialog: jest.fn(),
            showInformationMessage: jest.fn(), showErrorMessage: jest.fn()
        },
        workspace: { workspaceFolders: undefined, createFileSystemWatcher: jest.fn(), onDidChangeWorkspaceFolders: jest.fn() }
    };
}, { virtual: true });

import * as vscode from 'vscode';
import { AgentsPanel, buildTree } from '../../agentsPanel';
import { GroupManager } from '../../core/GroupManager';
import { I18n } from '../../i18n';

const window = vscode.window as unknown as Record<string, jest.Mock>;
const workspace = vscode.workspace as unknown as Record<string, jest.Mock> & { workspaceFolders: unknown };

let root: string;
let other: string;
let posted: Array<{ root: string; groups: ReturnType<typeof buildTree> }>;
let send: (message: object) => Promise<void>;
let closePanel: () => void;
let changeFolders: () => void;
let html: string;
const watchers: Array<{ folder: string; change: () => void; dispose: jest.Mock }> = [];

function saveGroups(groups: object[], folder = root): void {
    fs.mkdirSync(path.join(folder, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.vscode', 'virtualTab.json'), JSON.stringify(groups));
}
const last = () => posted[posted.length - 1];
const folder = (fsPath: string) => ({ name: path.basename(fsPath), uri: vscode.Uri.file(fsPath) });

beforeEach(() => {
    jest.clearAllMocks();
    posted = [];
    watchers.length = 0;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-panel-'));
    other = fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-panel-'));
    (I18n as unknown as { messages: object }).messages =
        JSON.parse(fs.readFileSync(path.join(process.cwd(), 'i18n', 'en.json'), 'utf8'));
    workspace.workspaceFolders = [folder(root)];
    workspace.onDidChangeWorkspaceFolders.mockImplementation(listener => {
        changeFolders = listener;
        return { dispose: jest.fn() };
    });
    workspace.createFileSystemWatcher.mockImplementation(({ base }) => {
        const watcher = { folder: base.fsPath, change: () => undefined as void, dispose: jest.fn() };
        watchers.push(watcher);
        const on = (listener: () => void) => { watcher.change = listener; };
        return { onDidChange: on, onDidCreate: on, onDidDelete: on, dispose: watcher.dispose };
    });
    window.createWebviewPanel.mockImplementation(() => ({
        reveal: jest.fn(),
        onDidDispose: (listener: () => void) => { closePanel = listener; return { dispose: jest.fn() }; },
        webview: {
            set html(value: string) { html = value; },
            postMessage: jest.fn(async state => { posted.push(state); }),
            onDidReceiveMessage: (listener: typeof send) => { send = listener; return { dispose: jest.fn() }; }
        }
    }));
});
afterEach(() => {
    closePanel?.();
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
});

test('groups are nested, and a missing or circular parent never hides a group', () => {
    const names = (groups: ReturnType<typeof buildTree>): unknown[] => groups.map(g => [g.name, names(g.children)]);
    expect(names(buildTree(root, [
        { id: 'c', name: 'Child', parentGroupId: 'p' },
        { id: 'p', name: 'Parent' },
        { id: 'o', name: 'Orphan', parentGroupId: 'gone' },
        { id: 'x', name: 'X', parentGroupId: 'y' },
        { id: 'y', name: 'Y', parentGroupId: 'x' }
    ]))).toEqual([['Parent', [['Child', []]]], ['Orphan', []], ['X', [['Y', []]]]]);
});

test('files show their folder or custom label in the saved sort order, for both stored path formats', () => {
    const uri = 'file://' + (process.platform === 'win32' ? '/' : '') + path.join(root, 'src', 'b.ts').replace(/\\/g, '/');
    const [group] = buildTree(root, [{
        id: 'g', name: 'G', sortBy: 'name', files: ['src/c #1 50%.ts', uri, 'a.ts'],
        fileMeta: { 'a.ts': { label: 'Entry', description: 'start here' } }
    }]);
    expect(group.files.map(f => [f.label, f.description, f.entry])).toEqual([
        ['Entry', 'start here', 'a.ts'], ['b.ts', 'src', uri], ['c #1 50%.ts', 'src', 'src/c #1 50%.ts']
    ]);
    expect(group.files[2].tooltip).toBe(path.join(root, 'src', 'c #1 50%.ts'));
});

test('the panel opens on the session folder without creating a config file, and only once', async () => {
    await AgentsPanel.show();
    await AgentsPanel.show();
    expect(window.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(window.showQuickPick).not.toHaveBeenCalled();
    await send({ command: 'ready' });
    expect(last()).toEqual({ root, groups: [] });
    expect(fs.existsSync(path.join(root, '.vscode'))).toBe(false);
});

test('the panel opens by itself only when the session has groups, and stays closed once closed', async () => {
    const stored = new Map<string, unknown>();
    const globalState = { get: (k: string) => stored.get(k), update: async (k: string, v: unknown) => { stored.set(k, v); } };
    const start = () => AgentsPanel.autoOpen({ globalState, subscriptions: [] } as never);
    start();
    expect(window.createWebviewPanel).not.toHaveBeenCalled();

    saveGroups([{ id: 'o', name: 'Other', files: [] }], other);
    workspace.workspaceFolders = [folder(other)];
    changeFolders();
    expect(window.createWebviewPanel).toHaveBeenCalledTimes(1);
    expect(window.createWebviewPanel.mock.calls[0][2]).toMatchObject({ preserveFocus: true });

    closePanel();
    start();
    expect(window.createWebviewPanel).toHaveBeenCalledTimes(1);

    await AgentsPanel.show();
    expect(stored.get('virtualTabs.groupsPanelClosed')).toBeUndefined();
});

test('buttons act on their own group without asking, and changes made elsewhere appear', async () => {
    saveGroups([{ id: 'a', name: 'A', files: [] }, { id: 'b', name: 'B', files: ['x.ts'] }]);
    await AgentsPanel.show();
    window.showInputBox.mockResolvedValueOnce('Renamed');
    await send({ command: 'renameGroup', groupId: 'b' });
    await send({ command: 'copyPaths', groupId: 'b' });
    window.showOpenDialog.mockResolvedValueOnce([vscode.Uri.file(path.join(root, 'y.ts'))]);
    await send({ command: 'addFiles', groupId: 'a' });

    expect(window.showQuickPick).not.toHaveBeenCalled();
    expect(vscode.env.clipboard.writeText).toHaveBeenCalledWith('x.ts');
    expect(last().groups.map(g => [g.name, g.files.map(f => f.label)])).toEqual([['A', ['y.ts']], ['Renamed', ['x.ts']]]);

    saveGroups([{ id: 'c', name: 'From an agent', files: [] }]);
    watchers[0].change();
    expect(last().groups.map(g => g.name)).toEqual(['From an agent']);

    jest.spyOn(console, 'error').mockImplementation();
    await send({ command: 'copyContext', groupId: 'a' });
    expect(window.showErrorMessage).toHaveBeenCalled();
});

test('only files listed in the group can be opened', async () => {
    saveGroups([{ id: 'a', name: 'A', files: ['x.ts'] }]);
    await AgentsPanel.show();
    await send({ command: 'openFile', groupId: 'a', entry: 'x.ts' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledWith('vscode.open',
        expect.objectContaining({ fsPath: path.join(root, 'x.ts') }));

    jest.spyOn(console, 'error').mockImplementation();
    await send({ command: 'openFile', groupId: 'a', entry: '../secret.txt' });
    expect(vscode.commands.executeCommand).toHaveBeenCalledTimes(1);
});

test('the panel follows the selected session until a folder is chosen by hand', async () => {
    saveGroups([{ id: 'o', name: 'Other', files: [] }], other);
    await AgentsPanel.show();
    workspace.workspaceFolders = [folder(other)];
    changeFolders();
    expect(last()).toMatchObject({ root: other, groups: [{ name: 'Other' }] });
    expect(watchers[0].dispose).toHaveBeenCalled();
    expect(watchers[1].folder).toBe(path.join(other, '.vscode'));

    window.showQuickPick.mockImplementationOnce(async items => items[0]);
    await send({ command: 'changeFolder' });
    workspace.workspaceFolders = [folder(root)];
    changeFolders();
    expect(last().root).toBe(other);
});

test('the page allows only its own script and never builds HTML from group data', async () => {
    saveGroups([{ id: 'a', name: '<img src=x onerror=alert(1)>', files: [] }]);
    await AgentsPanel.show();
    expect(html).toContain("default-src 'none'");
    expect(html).not.toContain('onerror');
    expect(html).not.toMatch(/innerHTML|insertAdjacentHTML|document\.write/);
    expect(new GroupManager(root).loadGroups().groups).toHaveLength(1);
});
