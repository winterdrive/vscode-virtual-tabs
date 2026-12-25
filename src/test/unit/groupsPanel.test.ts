/** The panel's host side with a fake webview. The page itself is covered by src/test/agents. */
type Listener = (value: any) => any;
jest.mock('vscode', () => {
    class EventEmitter {
        listeners: Listener[] = [];
        event = (listener: Listener) => { this.listeners.push(listener); return { dispose: () => undefined }; };
        fire(value?: unknown) { this.listeners.forEach(listener => listener(value)); }
    }
    class TreeItem {
        label?: unknown;
        resourceUri?: unknown;
        constructor(label: unknown, public collapsibleState = 0) { if (typeof label === 'string') this.label = label; else this.resourceUri = label; }
    }
    return {
        EventEmitter, TreeItem,
        TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
        ThemeIcon: Object.assign(class { constructor(public id: string, public color?: unknown) { } }, { File: { id: 'file' } }),
        ThemeColor: class { constructor(public id: string) { } },
        MarkdownString: class { value = ''; appendText(t: string) { this.value += t; } appendMarkdown(t: string) { this.value += t; } },
        ViewColumn: { One: 1 },
        DataTransfer: class extends Map { },
        DataTransferItem: class { constructor(public value: unknown) { } },
        CancellationTokenSource: class { token = {}; },
        env: { language: 'en' },
        commands: { executeCommand: jest.fn() },
        window: { createWebviewPanel: jest.fn(), showErrorMessage: jest.fn() },
        workspace: {}
    };
}, { virtual: true });

import * as vscode from 'vscode';
import { GroupsPanel } from '../../groupsPanel';
import { TempFileItem, TempFolderItem } from '../../treeItems';

const uri = (file: string) => ({ fsPath: `/w/${file}`, toString: () => `file:///w/${file}` }) as unknown as vscode.Uri;
const execute = vscode.commands.executeCommand as jest.Mock;
const settle = () => new Promise(resolve => setTimeout(resolve, 50));

let changed: vscode.EventEmitter<void>;
let groups: Array<{ id: string; builtIn?: boolean }>;
let closed: unknown;
let posted: any[];
let webview: { receive: Listener; close: Listener };
let dragAndDrop: { handleDrag: jest.Mock; handleDrop: jest.Mock };
let panel: GroupsPanel;
let a: TempFileItem, b: TempFileItem, folder: TempFolderItem;

const send = (message: object) => webview.receive(message);
const state = () => posted.filter(m => m.type === 'state').at(-1);
const labels = () => state().rows.map((r: { label: string }) => r.label);

beforeEach(() => {
    jest.clearAllMocks();
    changed = new vscode.EventEmitter<void>();
    groups = [{ id: 'open', builtIn: true }, { id: 'p' }];
    closed = undefined;
    posted = [];
    dragAndDrop = { handleDrag: jest.fn(), handleDrop: jest.fn() };
    const provider = {
        onDidChangeTreeData: changed.event, configScopes: [{ uri: { fsPath: '/w' } }],
        get groups() { return groups; },
        isBuiltInFamily: (g: { builtIn?: boolean }) => !!g.builtIn,
        computeHasScopeHeaders: () => false,
        // New items on every call, like the real provider.
        getChildren(element?: vscode.TreeItem) {
            if (!element) return [folder = new TempFolderItem('Product', 1, 'p')];
            return element instanceof TempFolderItem ? [a = new TempFileItem(uri('a.ts'), 1, false, 'p'), b = new TempFileItem(uri('b.ts'), 1, false, 'p')] : [];
        }
    };
    (vscode.window.createWebviewPanel as jest.Mock).mockImplementation(() => ({
        visible: true, reveal: jest.fn(),
        webview: { postMessage: async (m: object) => { posted.push(m); }, onDidReceiveMessage: (l: Listener) => { webview.receive = l; } },
        onDidDispose: (l: Listener) => { webview.close = l; }, onDidChangeViewState: jest.fn()
    }));
    webview = {} as typeof webview;
    const context = {
        subscriptions: [], extension: { packageJSON: jest.requireActual('../../../package.json') },
        globalState: { get: () => closed, update: async (_key: string, value: unknown) => { closed = value; } }
    };
    panel = new GroupsPanel(context as any, provider as any, dragAndDrop as any);
});

async function openExpanded(): Promise<{ group: string; a: string; b: string }> {
    await panel.open();
    await send({ type: 'ready' });
    const group = state().rows[0].key;
    await send({ type: 'toggle', key: group, expanded: true });
    return { group, a: state().rows[1].key, b: state().rows[2].key };
}

test('opens by itself only when there are groups and the user has not closed it', async () => {
    const create = vscode.window.createWebviewPanel as jest.Mock;
    groups = [{ id: 'open', builtIn: true }];
    panel.autoOpen();
    expect(create).not.toHaveBeenCalled();

    groups.push({ id: 'p' });
    changed.fire();
    expect(create.mock.calls[0][2]).toMatchObject({ preserveFocus: true });
    webview.close(undefined);
    changed.fire();
    expect(create).toHaveBeenCalledTimes(1);

    await panel.open();
    expect(create.mock.calls[1][2]).toMatchObject({ preserveFocus: false });
    expect(closed).toBeUndefined();
});

test('keeps groups expanded and items selected when the provider creates new items', async () => {
    const keys = await openExpanded();
    await send({ type: 'select', keys: [keys.b] });
    changed.fire();
    await settle();
    expect(labels()).toEqual(['Product', 'a.ts', 'b.ts']);
    expect(state().rows.map((r: { selected: boolean }) => r.selected)).toEqual([false, false, true]);
    expect(panel.selection).toEqual([b]);
});

test('passes the clicked item, and the selection only when the item is part of it', async () => {
    const keys = await openExpanded();
    await send({ type: 'select', keys: [keys.a, keys.b] });
    await send({ type: 'run', command: 'virtualTabs.removeSelectedFilesFromGroup', key: keys.a });
    expect(execute).toHaveBeenLastCalledWith('virtualTabs.removeSelectedFilesFromGroup', a, [a, b]);
    await send({ type: 'run', command: 'virtualTabs.renameGroup', key: keys.group });
    expect(execute).toHaveBeenLastCalledWith('virtualTabs.renameGroup', folder);
    await send({ type: 'run', command: 'revealFileInOS', key: keys.a });
    expect(execute).toHaveBeenLastCalledWith('revealFileInOS', a.resourceUri);
    await send({ type: 'run', command: 'virtualTabs.addGroup' });
    expect(execute).toHaveBeenLastCalledWith('virtualTabs.addGroup');
});

test('runs nothing that the menu does not offer', async () => {
    const keys = await openExpanded();
    execute.mockClear();
    await send({ type: 'run', command: 'workbench.action.quit', key: keys.a });
    await send({ type: 'run', command: 'virtualTabs.deleteFile', key: keys.group });
    await send({ type: 'run', command: 'virtualTabs.deleteFile', key: 'gone' });
    await send({ type: 'open', key: 'gone' });
    expect(execute).not.toHaveBeenCalled();
});

test('hands drops to the drag and drop controller of the sidebar', async () => {
    const keys = await openExpanded();
    await send({ type: 'drop', keys: [keys.a, keys.b], uris: [], target: keys.group });
    expect(dragAndDrop.handleDrag.mock.calls[0][0]).toEqual([a, b]);
    expect(dragAndDrop.handleDrop.mock.calls[0][0]).toBe(folder);

    await send({ type: 'drop', keys: [], uris: ['file:///w/c.ts'], target: keys.group });
    expect(dragAndDrop.handleDrag).toHaveBeenCalledTimes(1);
    expect(dragAndDrop.handleDrop.mock.calls[1][1].get('text/uri-list').value).toBe('file:///w/c.ts');
    await send({ type: 'drop', keys: [], uris: [] });
    expect(dragAndDrop.handleDrop).toHaveBeenCalledTimes(2);
});

test('selects and scrolls to a revealed item', async () => {
    await openExpanded();
    await panel.reveal(new TempFileItem(uri('b.ts'), 1, false, 'p'));
    expect(panel.selection).toEqual([b]);
    expect(posted.at(-1)).toMatchObject({ type: 'reveal', key: b.id });
});
