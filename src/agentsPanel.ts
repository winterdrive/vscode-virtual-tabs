import { randomBytes } from 'crypto';
import * as path from 'path';
import * as vscode from 'vscode';
import { groupActions, pickRoot, readGroups, reportErrors } from './agentsWindow';
import { FileMetaManager } from './core/FileMetaManager';
import { FileSorter } from './core/FileSorter';
import { PathUtils } from './core/PathUtils';
import { I18n } from './i18n';
import { TempGroup } from './types';

const message = I18n.getMessage.bind(I18n);
const CLOSED_KEY = 'virtualTabs.groupsPanelClosed';

interface PanelFile { entry: string; label: string; description: string; tooltip: string }
export interface PanelGroup { id: string; name: string; files: PanelFile[]; children: PanelGroup[] }

/** The groups of a folder as a tree. Groups with a missing or circular parent are listed at the top level. */
export function buildTree(root: string, groups: TempGroup[]): PanelGroup[] {
    const paths = new PathUtils(root);
    const visited = new Set<string>();

    const toFiles = (group: TempGroup): PanelFile[] => {
        // Entries are workspace-relative when saved by the editor and file URIs when saved over MCP.
        const entries = new Map((group.files ?? []).map(entry => [paths.toAbsolutePath(entry), entry]));
        return FileSorter.sortFiles([...entries.keys()], group.sortBy ?? 'none', group.sortOrder).map(fsPath => {
            const inRoot = paths.validatePath(fsPath);
            const folder = path.dirname(inRoot ? paths.toRelativePath(fsPath) : fsPath);
            const key = FileMetaManager.findKey(group, fsPath, root);
            const meta = key ? group.fileMeta![key] : undefined;
            return {
                entry: entries.get(fsPath)!,
                label: meta?.label ?? path.basename(fsPath),
                description: meta?.description ?? (folder === '.' ? '' : folder),
                tooltip: fsPath
            };
        });
    };
    const toNode = (group: TempGroup): PanelGroup => {
        visited.add(group.id);
        return {
            id: group.id,
            name: group.name,
            files: toFiles(group),
            children: groups.filter(g => g.parentGroupId === group.id && !visited.has(g.id)).map(toNode)
        };
    };

    const ids = new Set(groups.map(g => g.id));
    const tree = groups.filter(g => !g.parentGroupId || !ids.has(g.parentGroupId)).map(toNode);
    for (const group of groups) {
        if (!visited.has(group.id)) tree.push(toNode(group));
    }
    return tree;
}

/**
 * The groups of one folder in an editor tab. VS Code does not show views contributed by
 * extensions in the Agents Window, but it does show webview tabs.
 */
export class AgentsPanel {
    private static current: AgentsPanel | undefined;
    private static state: vscode.Memento | undefined;

    private readonly disposables: vscode.Disposable[] = [];
    private watcher: vscode.Disposable | undefined;

    /** Opens the panel once the session folder has groups, unless the user closed it last time. */
    static autoOpen(context: vscode.ExtensionContext): void {
        AgentsPanel.state = context.globalState;
        const tryOpen = () => reportErrors('groups panel', async () => {
            const root = AgentsPanel.sessionRoot();
            if (!root || AgentsPanel.current || context.globalState.get(CLOSED_KEY)) return;
            if (readGroups(root).length > 0) AgentsPanel.current = new AgentsPanel(root, true, true);
        });
        context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(tryOpen));
        void tryOpen();
    }

    static async show(): Promise<void> {
        await AgentsPanel.state?.update(CLOSED_KEY, undefined);
        if (AgentsPanel.current) {
            AgentsPanel.current.panel.reveal();
            return;
        }
        const sessionRoot = AgentsPanel.sessionRoot();
        const root = sessionRoot ?? await pickRoot();
        if (root) AgentsPanel.current = new AgentsPanel(root, root === sessionRoot);
    }

    /** The folder of the selected session, unless there are several to choose from. */
    private static sessionRoot(): string | undefined {
        const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
        return folders.length === 1 ? folders[0].uri.fsPath : undefined;
    }

    private readonly panel: vscode.WebviewPanel;

    /** @param followsSession Whether to switch folders with the selected session. */
    private constructor(private root: string, private followsSession: boolean, preserveFocus = false) {
        this.panel = vscode.window.createWebviewPanel('virtualTabsGroups', message('agents.panel.title'),
            { viewColumn: vscode.ViewColumn.One, preserveFocus }, { enableScripts: true, localResourceRoots: [] });
        this.disposables.push(
            this.panel.onDidDispose(() => {
                AgentsPanel.current = undefined;
                void AgentsPanel.state?.update(CLOSED_KEY, true);
                this.watcher?.dispose();
                this.disposables.forEach(d => d.dispose());
            }),
            this.panel.webview.onDidReceiveMessage(m => reportErrors('groups panel', () => this.handle(m))),
            vscode.workspace.onDidChangeWorkspaceFolders(() => {
                const root = AgentsPanel.sessionRoot();
                if (this.followsSession && root) this.setRoot(root);
            })
        );
        this.panel.webview.html = getHtml();
        this.setRoot(root);
    }

    private setRoot(root: string): void {
        this.root = root;
        this.watcher?.dispose();
        const watcher = vscode.workspace.createFileSystemWatcher(
            new vscode.RelativePattern(vscode.Uri.file(path.join(root, '.vscode')), 'virtualTab.json'));
        const refresh = () => this.refresh();
        watcher.onDidChange(refresh);
        watcher.onDidCreate(refresh);
        watcher.onDidDelete(refresh);
        this.watcher = watcher;
        this.refresh();
    }

    private refresh(): void {
        void reportErrors('groups panel', async () => {
            await this.panel.webview.postMessage({ root: this.root, groups: buildTree(this.root, readGroups(this.root)) });
        });
    }

    private async handle(m: { command: string; groupId?: string; entry?: string }): Promise<void> {
        // The folder can change while a prompt is open; the action stays with the one it was started in.
        const root = this.root;
        switch (m.command) {
            case 'ready':
                this.refresh();
                return;
            case 'changeFolder': {
                const picked = await pickRoot();
                if (picked) {
                    this.followsSession = false;
                    this.setRoot(picked);
                }
                return;
            }
            case 'openFile': {
                const entry = readGroups(root).find(g => g.id === m.groupId)?.files?.find(f => f === m.entry);
                if (!entry) throw new Error(message('message.groupNotFound'));
                await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(new PathUtils(root).toAbsolutePath(entry)));
                return;
            }
            case 'addGroup':
                await groupActions.addGroup(root);
                break;
            case 'renameGroup':
            case 'addFiles':
            case 'copyPaths':
            case 'copyContext':
                await groupActions[m.command](root, String(m.groupId));
                break;
        }
        this.refresh();
    }
}

function getHtml(): string {
    const nonce = randomBytes(16).toString('hex');
    const text = Object.fromEntries(['changeFolder', 'empty', 'addGroup', 'addFiles', 'renameGroup', 'copyPaths', 'copyContext']
        .map(key => [key, message(`agents.panel.${key}`)]));
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">
body { padding: 0 0 12px; color: var(--vscode-foreground); font-size: var(--vscode-font-size); }
header { position: sticky; top: 0; display: flex; align-items: center; gap: 6px; padding: 8px 12px;
    background: var(--vscode-editor-background); border-bottom: 1px solid var(--vscode-widget-border, transparent); }
#root { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--vscode-descriptionForeground); }
ul { list-style: none; margin: 0; padding: 0; }
ul ul { padding-left: 16px; }
main { padding: 6px 8px; }
button { font: inherit; color: inherit; background: none; border: 0; border-radius: 4px; cursor: pointer; }
button:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.text { padding: 3px 9px; color: var(--vscode-button-foreground); background: var(--vscode-button-background); }
.text:hover { background: var(--vscode-button-hoverBackground); }
.text.secondary { color: var(--vscode-button-secondaryForeground); background: var(--vscode-button-secondaryBackground); }
.text.secondary:hover { background: var(--vscode-button-secondaryHoverBackground); }
.row { display: flex; align-items: center; border-radius: 4px; }
.row:hover, .row:focus-within { background: var(--vscode-list-hoverBackground); }
.main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 6px; padding: 4px 6px; text-align: left; }
.name { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.group > .row .name { font-weight: 600; }
.note { flex: 1 1 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--vscode-descriptionForeground); font-size: 0.9em; }
.chevron { width: 14px; flex: none; transition: transform 0.1s; }
[aria-expanded="true"] .chevron { transform: rotate(90deg); }
.file .main { padding-left: 26px; }
.icon { padding: 4px; line-height: 0; opacity: 0.75; }
.icon:hover, .icon:focus-visible { opacity: 1; background: var(--vscode-toolbar-hoverBackground); }
svg { width: 16px; height: 16px; fill: none; stroke: currentColor; stroke-width: 1.2; stroke-linecap: round; stroke-linejoin: round; }
#empty { padding: 24px 12px; text-align: center; color: var(--vscode-descriptionForeground); }
</style>
</head>
<body>
<header><span id="root"></span><button id="folder" class="text secondary"></button><button id="add" class="text"></button></header>
<main><ul id="tree"></ul><div id="empty" hidden></div></main>
<script nonce="${nonce}">
const vscode = acquireVsCodeApi();
const text = ${JSON.stringify(text).replace(/</g, '\\u003c')};
const icons = {
    chevron: 'M6 4l4 4-4 4',
    addFiles: 'M8 3v10M3 8h10',
    renameGroup: 'M3 13l1-3 7-7 2 2-7 7zM9.5 4.5l2 2',
    copyPaths: 'M3 4h10M3 8h10M3 12h6',
    copyContext: 'M6 5h7v8H6zM10 5V3H3v8h3'
};
const collapsed = new Set((vscode.getState() || {}).collapsed);
const byId = id => document.getElementById(id);
const send = (command, data) => vscode.postMessage({ command, ...data });

// Names and paths come from the workspace: only ever set them as text, never as HTML.
function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
}
function svg(name, className) {
    const ns = 'http://www.w3.org/2000/svg';
    const node = document.createElementNS(ns, 'svg');
    node.setAttribute('viewBox', '0 0 16 16');
    node.setAttribute('aria-hidden', 'true');
    if (className) node.setAttribute('class', className);
    node.appendChild(document.createElementNS(ns, 'path')).setAttribute('d', icons[name]);
    return node;
}
function button(key, className, onClick) {
    const node = el('button', className);
    node.dataset.key = key;
    node.onclick = onClick;
    return node;
}
function count(group) {
    return group.files.length + group.children.reduce((sum, child) => sum + count(child), 0);
}
function renderGroup(group) {
    const item = el('li', 'group');
    const row = item.appendChild(el('div', 'row'));
    const list = el('ul');
    const main = row.appendChild(button('group:' + group.id, 'main', () => {
        collapsed.has(group.id) ? collapsed.delete(group.id) : collapsed.add(group.id);
        vscode.setState({ collapsed: [...collapsed] });
        update();
    }));
    const update = () => {
        list.hidden = collapsed.has(group.id);
        main.setAttribute('aria-expanded', String(!list.hidden));
    };
    main.append(svg('chevron', 'chevron'), el('span', 'name', group.name), el('span', 'note', String(count(group))));
    for (const action of ['copyContext', 'copyPaths', 'addFiles', 'renameGroup']) {
        const icon = row.appendChild(button(action + ':' + group.id, 'icon', () => send(action, { groupId: group.id })));
        icon.title = text[action];
        icon.setAttribute('aria-label', text[action] + ': ' + group.name);
        icon.appendChild(svg(action));
    }
    for (const child of group.children) list.appendChild(renderGroup(child));
    for (const file of group.files) {
        const fileRow = list.appendChild(el('li', 'file')).appendChild(el('div', 'row'));
        const open = fileRow.appendChild(button('file:' + group.id + ':' + file.entry, 'main',
            () => send('openFile', { groupId: group.id, entry: file.entry })));
        open.title = file.tooltip;
        open.append(el('span', 'name', file.label), el('span', 'note', file.description));
    }
    item.appendChild(list);
    update();
    return item;
}

byId('folder').textContent = text.changeFolder;
byId('folder').onclick = () => send('changeFolder');
byId('add').textContent = text.addGroup;
byId('add').onclick = () => send('addGroup');
byId('empty').textContent = text.empty;
window.addEventListener('message', ({ data }) => {
    const focused = document.activeElement && document.activeElement.dataset.key;
    byId('root').textContent = byId('root').title = data.root;
    byId('tree').replaceChildren(...data.groups.map(renderGroup));
    byId('empty').hidden = data.groups.length > 0;
    if (focused) [...document.querySelectorAll('[data-key]')].find(node => node.dataset.key === focused)?.focus();
});
send('ready');
</script>
</body>
</html>`;
}
