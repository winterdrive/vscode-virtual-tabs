import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const mockHandlers = new Map<string, () => unknown>();
jest.mock('vscode', () => {
    const file = (fsPath: string) => ({ scheme: 'file', fsPath, toString: () => `file://${fsPath}` });
    return {
        ProgressLocation: { Notification: 15 },
        Uri: { file },
        commands: {
            registerCommand: jest.fn((id: string, handler: () => unknown) => {
                mockHandlers.set(id, handler);
                return { dispose: jest.fn() };
            })
        },
        env: { clipboard: { writeText: jest.fn() } },
        window: {
            showQuickPick: jest.fn(), showOpenDialog: jest.fn(), showInputBox: jest.fn(),
            showInformationMessage: jest.fn(), showWarningMessage: jest.fn(), showErrorMessage: jest.fn(),
            withProgress: jest.fn((_options, task) => task({ report: jest.fn() }, { isCancellationRequested: false }))
        },
        workspace: {
            workspaceFolders: undefined,
            openTextDocument: jest.fn(async (uri: { fsPath: string }) => ({
                getText: () => jest.requireActual('fs').readFileSync(uri.fsPath, 'utf8')
            }))
        }
    };
}, { virtual: true });

import * as vscode from 'vscode';
import { isAgentsWindow, registerAgentsCommands } from '../../agentsWindow';
import { GroupManager } from '../../core/GroupManager';
import { I18n } from '../../i18n';

const manifest = JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8'));
const window = vscode.window as unknown as Record<string, jest.Mock>;
const copied = () => (vscode.env.clipboard.writeText as jest.Mock).mock.calls[0]?.[0] as string;
const run = (id: string) => mockHandlers.get(`virtualTabs.${id}`)!();

let root: string;
let configPath: string;

function saveGroups(groups: object[]): void {
    fs.mkdirSync(path.dirname(configPath), { recursive: true });
    fs.writeFileSync(configPath, JSON.stringify(groups));
}
const savedGroups = () => new GroupManager(root).loadGroups().groups;

beforeEach(() => {
    jest.clearAllMocks();
    mockHandlers.clear();
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'virtualtabs-agents-'));
    configPath = path.join(root, '.vscode', 'virtualTab.json');
    (I18n as unknown as { messages: object }).messages =
        JSON.parse(fs.readFileSync(path.join(process.cwd(), 'i18n', 'en.json'), 'utf8'));
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders =
        [{ name: 'worktree', uri: vscode.Uri.file(root) }];
    // By default pick the first entry of every list.
    window.showQuickPick.mockImplementation(async items => items[0]);
    registerAgentsCommands({ subscriptions: [], extension: { packageJSON: manifest } } as never);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

test('the manifest opts in, and the window is detected only by an explicit flag', () => {
    expect(manifest.capabilities.agentsWindow.supported).toBe(true);
    expect(isAgentsWindow()).toBe(false);
    (vscode.workspace as { isAgentManaged?: boolean }).isAgentManaged = true;
    expect(isAgentsWindow()).toBe(true);
    delete (vscode.workspace as { isAgentManaged?: boolean }).isAgentManaged;
});

test('every contributed command is registered, and editor-only ones say where to run them', async () => {
    const ids = manifest.contributes.commands.map((c: { command: string }) => c.command)
        .filter((id: string) => id.startsWith('virtualTabs.'));
    expect([...mockHandlers.keys()].sort()).toEqual([...new Set(ids)].sort());
    await run('refresh');
    expect(window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining('Editor Window'));
});

test('groups can be created, renamed and filled in the selected folder', async () => {
    window.showInputBox.mockResolvedValueOnce(' Task ').mockResolvedValueOnce('Renamed');
    await run('addGroup');
    await run('renameGroup');

    fs.writeFileSync(path.join(root, 'a.ts'), 'a');
    const outside = path.join(os.tmpdir(), 'outside.ts');
    window.showOpenDialog.mockResolvedValue([vscode.Uri.file(path.join(root, 'a.ts')), vscode.Uri.file(outside)]);
    await run('addSelectedFilesToGroup');

    expect(savedGroups()).toHaveLength(1);
    expect(savedGroups()[0].name).toBe('Renamed');
    expect(savedGroups()[0].files).toHaveLength(1);
    expect(window.showInformationMessage).toHaveBeenLastCalledWith(expect.stringMatching(/^1 file\(s\) added.* 1 outside/));
});

test('paths and context include subgroups and list a file only once', async () => {
    fs.writeFileSync(path.join(root, 'a.ts'), 'const a = 1;');
    fs.writeFileSync(path.join(root, 'b.ts'), 'const b = 2;');
    fs.writeFileSync(path.join(root, 'logo.png'), 'binary');
    saveGroups([
        { id: 'p', name: 'Parent', files: ['a.ts', 'logo.png'] },
        { id: 'c', name: 'Child', parentGroupId: 'p', files: ['b.ts', `file:///${path.join(root, 'a.ts').replace(/\\/g, '/').replace(/^\//, '')}`] }
    ]);

    await run('copyGroupPaths');
    expect(copied()).toBe('a.ts\nlogo.png\nb.ts');

    (vscode.env.clipboard.writeText as jest.Mock).mockClear();
    await run('copyGroupContext');
    expect(copied()).toContain('## File: a.ts\n> In Group: Parent, Parent / Child\n```ts\nconst a = 1;\n```');
    expect(copied()).toContain('## File: b.ts\n> In Group: Parent / Child\n');
    expect(copied()).not.toContain('logo.png');
});

test('looking for groups does not create a config file', async () => {
    await run('copyGroupPaths');
    expect(fs.existsSync(configPath)).toBe(false);
    expect(window.showInformationMessage).toHaveBeenCalledWith(expect.stringContaining(root));
});

test('another folder can be chosen when the session folder is missing, but only a local one', async () => {
    (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = undefined;
    window.showOpenDialog.mockResolvedValueOnce([vscode.Uri.file(root)]);
    window.showInputBox.mockResolvedValueOnce('Task');
    await run('addGroup');
    expect(savedGroups()).toHaveLength(1);

    window.showOpenDialog.mockResolvedValueOnce([{ scheme: 'vscode-remote', fsPath: '/x' }]);
    await run('addGroup');
    expect(window.showWarningMessage).toHaveBeenCalled();
});

test('dismissing a picker changes nothing', async () => {
    saveGroups([{ id: 'a', name: 'A', files: [] }]);
    window.showQuickPick.mockReset();
    await run('renameGroup');
    window.showQuickPick.mockImplementationOnce(async items => items[0]);
    await run('renameGroup');
    expect(window.showInputBox).not.toHaveBeenCalled();
    expect(savedGroups()[0].name).toBe('A');
});

test('changes made while a prompt is open are kept, and a deleted group is reported', async () => {
    saveGroups([{ id: 'a', name: 'A', files: [] }]);
    window.showInputBox.mockImplementationOnce(async () => {
        saveGroups([{ id: 'a', name: 'A', files: ['new.ts'] }, { id: 'b', name: 'B', files: [] }]);
        return 'Renamed';
    });
    await run('renameGroup');
    expect(savedGroups()).toEqual([{ id: 'a', name: 'Renamed', files: ['new.ts'] }, { id: 'b', name: 'B', files: [] }]);

    jest.spyOn(console, 'error').mockImplementation();
    window.showInputBox.mockImplementationOnce(async () => { saveGroups([]); return 'Again'; });
    await run('renameGroup');
    expect(window.showErrorMessage).toHaveBeenCalled();
    expect(savedGroups()).toEqual([]);
});
