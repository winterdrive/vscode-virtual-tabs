import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/**
 * Regression coverage for everyday user actions: the real commands, provider and config
 * file, with only the VS Code API replaced. Each test checks what ends up on disk (or on
 * the clipboard), and that a reload shows the same thing.
 */
const mockHandlers = new Map<string, (...args: any[]) => any>();
jest.mock('vscode', () => {
    const url = jest.requireActual('url');
    const nodePath = jest.requireActual('path');
    class Uri {
        scheme = 'file';
        private constructor(public readonly fsPath: string) { }
        get path() { return this.fsPath.replace(/\\/g, '/'); }
        static file(p: string) { return new Uri(nodePath.resolve(p).replace(/^[A-Z]:/, (d: string) => d.toLowerCase())); }
        static parse(v: string) { return Uri.file(v.startsWith('file:') ? url.fileURLToPath(v) : v); }
        static joinPath(base: Uri, ...parts: string[]) { return new Uri(nodePath.join(base.fsPath, ...parts)); }
        // Like VS Code: lower-case drive letter and an encoded colon.
        toString() {
            return url.pathToFileURL(this.fsPath).toString()
                .replace(/^file:\/\/\/([A-Za-z]):/, (_: string, d: string) => `file:///${d.toLowerCase()}%3A`);
        }
    }
    class TreeItem {
        label: unknown;
        resourceUri?: Uri;
        constructor(labelOrUri: unknown, public collapsibleState?: number) {
            if (labelOrUri instanceof Uri) this.resourceUri = labelOrUri; else this.label = labelOrUri;
        }
    }
    class Tab { constructor(public uri: unknown) { } }
    const disposable = { dispose: () => undefined };
    return {
        Uri, TreeItem,
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        ThemeIcon: Object.assign(class { constructor(public id: string) { } }, { File: { id: 'file' }, Folder: { id: 'folder' } }),
        ThemeColor: class { constructor(public id: string) { } },
        MarkdownString: class { constructor(public value: string) { } },
        EventEmitter: class { event = () => disposable; fire() { } dispose() { } },
        Position: class { constructor(public line: number, public character: number) { } },
        Range: class { constructor(public start: unknown, public end: unknown) { } },
        Selection: class { constructor(public start: unknown, public end: unknown) { } },
        TextEditorRevealType: { InCenter: 2 },
        ProgressLocation: { Notification: 15 },
        ConfigurationTarget: { Global: 1 },
        TabInputText: Tab, TabInputNotebook: class { }, TabInputCustom: class { }, TabInputTextDiff: class { },
        commands: {
            registerCommand: (id: string, handler: any) => { mockHandlers.set(id, handler); return disposable; },
            executeCommand: jest.fn((id: string, ...args: any[]) => Promise.resolve(mockHandlers.get(id)?.(...args)))
        },
        env: { language: 'en', clipboard: { writeText: jest.fn() } },
        window: {
            tabGroups: { all: [], close: jest.fn(), onDidChangeTabs: () => disposable, onDidChangeTabGroups: () => disposable },
            onDidCloseTerminal: () => disposable,
            showInputBox: jest.fn(), showQuickPick: jest.fn(), showTextDocument: jest.fn(),
            showInformationMessage: jest.fn(), showWarningMessage: jest.fn(), showErrorMessage: jest.fn(),
            setStatusBarMessage: jest.fn(),
            withProgress: (_o: unknown, task: any) => task({ report: () => undefined }, { isCancellationRequested: false })
        },
        workspace: {
            workspaceFolders: [] as unknown[],
            workspaceFile: undefined,
            getConfiguration: () => ({ get: (_key: string, fallback: unknown) => fallback }),
            asRelativePath: jest.fn(),
            openTextDocument: jest.fn(async (uri: Uri) => ({
                uri,
                getText: () => jest.requireActual('fs').readFileSync(uri.fsPath, 'utf8'),
                validatePosition: (p: unknown) => p
            }))
        }
    };
}, { virtual: true });

import * as vscode from 'vscode';
import { registerCommands } from '../../commands';
import { TempFoldersProvider } from '../../provider';
import { TempFileItem, TempFolderItem } from '../../treeItems';
import { I18n } from '../../i18n';
import type { TempGroup } from '../../types';

const ui = vscode.window as unknown as Record<string, jest.Mock>;
const context = () => ({
    subscriptions: [], extensionUri: vscode.Uri.file(process.cwd()),
    workspaceState: { get: (_k: string, d: unknown) => d, update: jest.fn() },
    globalState: { get: (_k: string, d: unknown) => d, update: jest.fn() }
}) as unknown as vscode.ExtensionContext;

let root: string;
let provider: TempFoldersProvider;

const configPath = () => path.join(root, '.vscode', 'virtualTab.json');
const onDisk = () => JSON.parse(fs.readFileSync(configPath(), 'utf8')) as TempGroup[];
const names = () => onDisk().map(g => g.name);
const copied = () => (vscode.env.clipboard.writeText as jest.Mock).mock.calls.at(-1)?.[0] as string;

function groupItem(id: string): TempFolderItem {
    const idx = provider.groups.findIndex(g => g.id === id);
    return new TempFolderItem(provider.groups[idx].name, idx, id);
}
function fileItem(groupId: string, file: string): TempFileItem {
    const idx = provider.groups.findIndex(g => g.id === groupId);
    return new TempFileItem(vscode.Uri.file(path.join(root, file)), idx, false, groupId);
}
/** Runs a command the way the tree does, waits for the save, and checks that a reload shows the same groups. */
async function run(id: string, ...args: unknown[]): Promise<void> {
    await mockHandlers.get(`virtualTabs.${id}`)!(...args);
    await Promise.resolve();
    provider.flushPendingSave();
    const shown = provider.groups.filter(g => !g.builtIn).map(g => [g.id, g.name, g.parentGroupId, g.files?.length ?? 0]);
    const reloaded = new TempFoldersProvider(context()).groups.filter(g => !g.builtIn);
    expect(reloaded.map(g => [g.id, g.name, g.parentGroupId, g.files?.length ?? 0])).toEqual(shown);
}

beforeEach(async () => {
    jest.clearAllMocks();
    jest.spyOn(console, 'log').mockImplementation();
    mockHandlers.clear();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-commands-'));
    fs.mkdirSync(path.join(root, '.vscode'));
    for (const file of ['b.ts', 'a.ts', 'c.md']) fs.writeFileSync(path.join(root, file), `content of ${file}`);
    fs.writeFileSync(configPath(), JSON.stringify([
        { id: 'one', name: 'One', files: ['b.ts', 'a.ts'] },
        { id: 'two', name: 'Two', files: ['c.md'] },
        { id: 'child', name: 'Child', files: ['c.md'], parentGroupId: 'one' }
    ]));
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [{ name: 'repo', index: 0, uri: vscode.Uri.file(root) }];
    (vscode.workspace.asRelativePath as jest.Mock).mockImplementation(uri => path.relative(root, uri.fsPath).replace(/\\/g, '/'));
    (I18n as unknown as { messages: object }).messages = JSON.parse(fs.readFileSync('i18n/en.json', 'utf8'));
    provider = new TempFoldersProvider(context());
    registerCommands(context(), provider, () => undefined);
});
afterEach(() => {
    provider.flushPendingSave();
    jest.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
});

test('add, rename and duplicate a group, and add a subgroup', async () => {
    await run('addGroup');
    expect(onDisk()).toHaveLength(4);
    ui.showInputBox.mockResolvedValueOnce('Renamed');
    await run('renameGroup', groupItem('one'));
    expect(names()).toContain('Renamed');
    await run('duplicateGroup', groupItem('one'));
    expect(onDisk().at(-1)!.files).toEqual(['b.ts', 'a.ts']);
    expect(onDisk().at(-1)!.name).toMatch(/^Renamed .+/);
    await run('addSubGroup', groupItem('two'));
    expect(onDisk().at(-1)!.parentGroupId).toBe('two');
});

test('cancelling a rename changes nothing', async () => {
    const before = onDisk().map(g => g.name);
    ui.showInputBox.mockResolvedValueOnce(undefined);
    await run('renameGroup', groupItem('one'));
    expect(names()).toEqual(before);
});

test('moving groups and files changes their saved order', async () => {
    await run('moveGroupDown', groupItem('one'));
    expect(names().filter(n => n !== 'Child')).toEqual(['Two', 'One']);
    await run('moveGroupUp', groupItem('one'));
    expect(names().filter(n => n !== 'Child')).toEqual(['One', 'Two']);
    await run('moveFileDown', fileItem('one', 'b.ts'));
    expect(onDisk().find(g => g.id === 'one')!.files).toEqual(['a.ts', 'b.ts']);
});

test('removing asks first; Cancel keeps everything, and files stay on disk', async () => {
    ui.showWarningMessage.mockResolvedValueOnce(undefined);
    await run('removeGroup', groupItem('two'));
    expect(names()).toContain('Two');

    ui.showWarningMessage.mockImplementation(async (...args) => args.at(-1));
    await run('removeFileFromGroup', fileItem('one', 'a.ts'));
    expect(onDisk().find(g => g.id === 'one')!.files).toEqual(['b.ts']);
    await run('removeGroup', groupItem('two'));
    expect(names()).toEqual(['One', 'Child']);
    expect(fs.existsSync(path.join(root, 'a.ts')) && fs.existsSync(path.join(root, 'c.md'))).toBe(true);
});

test('copy and paste adds a file once, and keeps it in the source group', async () => {
    await run('copy', fileItem('one', 'a.ts'));
    await run('paste', groupItem('two'));
    await run('paste', groupItem('two'));
    await run('paste', groupItem('one'));
    expect(onDisk().find(g => g.id === 'two')!.files).toEqual(['c.md', 'a.ts']);
    expect(onDisk().find(g => g.id === 'one')!.files).toEqual(['b.ts', 'a.ts']);
});

test('Close All Group Files closes the tabs of the group and its subgroups only', async () => {
    const tab = (file: string) => ({ input: new vscode.TabInputText(vscode.Uri.file(path.join(root, file))) });
    const tabs = ['a.ts', 'c.md', 'unrelated.ts'].map(tab);
    (vscode.window.tabGroups as { all: unknown }).all = [{ tabs }];
    try {
        await mockHandlers.get('virtualTabs.closeAllFiles')!(groupItem('one'));
        await new Promise(resolve => setTimeout(resolve, 300));
        expect((vscode.window.tabGroups.close as jest.Mock).mock.calls.map(([closed]) => closed)).toEqual([tabs[0], tabs[1]]);
    } finally {
        (vscode.window.tabGroups as { all: unknown }).all = [];
    }
});

test('sorting is saved without changing the manual order, and can be cleared', async () => {
    await run('sortByName', groupItem('one'));
    const shown = () => {
        const children = provider.getChildren(groupItem('one')) as unknown as vscode.TreeItem[];
        return children.filter((i): i is TempFileItem => i instanceof TempFileItem).map(i => path.basename(i.uri.fsPath));
    };
    expect(shown()).toEqual(['a.ts', 'b.ts']);
    expect(onDisk()[0].files).toEqual(['b.ts', 'a.ts']);
    await run('clearSort', groupItem('one'));
    expect(shown()).toEqual(['b.ts', 'a.ts']);
});

test('Copy File Paths and Copy Context for AI produce the same text as before', async () => {
    await run('copyGroupPaths', groupItem('one'));
    expect(copied()).toBe('b.ts\na.ts');

    fs.writeFileSync(path.join(root, 'logo.png'), 'x');
    provider.groups.find(g => g.id === 'one')!.files!.push(vscode.Uri.file(path.join(root, 'logo.png')).toString());
    await mockHandlers.get('virtualTabs.copyGroupContext')!(groupItem('one'));
    expect(copied()).toBe([
        '### Context Sources (1 items)', '- **Group**: One', '',
        '## File: b.ts', '> In Group: One', '```ts', 'content of b.ts', '```', '',
        '## File: a.ts', '> In Group: One', '```ts', 'content of a.ts', '```', '',
        '## File: c.md', '> In Group: One', '```md', 'content of c.md', '```', '', ''
    ].join('\n'));
});

test('every contributed command has a handler', () => {
    const manifest = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const registeredElsewhere = fs.readFileSync('src/extension.ts', 'utf8');
    const missing = manifest.contributes.commands.map((c: { command: string }) => c.command)
        .filter((id: string) => id.startsWith('virtualTabs.') && !mockHandlers.has(id) && !registeredElsewhere.includes(`'${id}'`));
    expect(missing).toEqual([]);
});
