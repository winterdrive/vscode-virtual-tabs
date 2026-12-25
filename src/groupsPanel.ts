import * as path from 'path';
import * as vscode from 'vscode';
import { chooseFolder } from './core/WorkspaceFolders';
import { TempFoldersDragAndDropController } from './dragAndDrop';
import { getPanelHtml } from './groupsPanelHtml';
import { I18n } from './i18n';
import { getMenu, menuHasCommand, Manifest, MenuItem } from './panelMenu';
import { TempFoldersProvider } from './provider';
import { BookmarkItem, TempFileItem } from './treeItems';

const message = I18n.getMessage.bind(I18n);
const VIEW_ID = 'virtualTabsView';
const CLOSED_KEY = 'virtualTabs.groupsPanelClosed';

export interface PanelRow {
    key: string;
    depth: number;
    label: string;
    description: string;
    tooltip: string;
    icon: string;
    color?: string;
    uri?: string;
    expandable: boolean;
    expanded: boolean;
    selected: boolean;
    inline: MenuItem[];
}

type PanelMessage =
    | { type: 'ready' | 'changeFolder' }
    | { type: 'toggle'; key: string; expanded: boolean }
    | { type: 'select'; keys: string[] }
    | { type: 'open' | 'menu'; key: string }
    | { type: 'run'; command: string; key?: string }
    | { type: 'drop'; keys: string[]; uris: string[]; target?: string };

/**
 * Stands in for the sidebar's TreeView in the Agents Window, where VS Code does not show views
 * contributed by extensions. It draws the same provider's items in a webview tab and offers the
 * sidebar's menus, so commands, selection and drag and drop work without knowing the difference.
 */
export class GroupsPanel implements vscode.TreeView<vscode.TreeItem> {
    private readonly expandEmitter = new vscode.EventEmitter<vscode.TreeViewExpansionEvent<vscode.TreeItem>>();
    private readonly collapseEmitter = new vscode.EventEmitter<vscode.TreeViewExpansionEvent<vscode.TreeItem>>();
    private readonly selectionEmitter = new vscode.EventEmitter<vscode.TreeViewSelectionChangeEvent<vscode.TreeItem>>();
    private readonly visibilityEmitter = new vscode.EventEmitter<vscode.TreeViewVisibilityChangeEvent>();
    readonly onDidExpandElement = this.expandEmitter.event;
    readonly onDidCollapseElement = this.collapseEmitter.event;
    readonly onDidChangeSelection = this.selectionEmitter.event;
    readonly onDidChangeVisibility = this.visibilityEmitter.event;
    // Part of the TreeView API, but not used by the sidebar.
    readonly onDidChangeCheckboxState = new vscode.EventEmitter<vscode.TreeCheckboxChangeEvent<vscode.TreeItem>>().event;

    selection: readonly vscode.TreeItem[] = [];
    private selectedKeys: string[] = [];
    private readonly expanded = new Map<string, boolean>();
    private items = new Map<string, vscode.TreeItem>();
    private panel: vscode.WebviewPanel | undefined;
    private refreshTimer: NodeJS.Timeout | undefined;
    private viewDescription: string | undefined;

    constructor(
        private readonly context: vscode.ExtensionContext,
        private readonly provider: TempFoldersProvider,
        private readonly dragAndDrop: TempFoldersDragAndDropController
    ) {
        context.subscriptions.push(provider.onDidChangeTreeData(() => {
            this.autoOpen();
            this.scheduleRefresh();
        }));
    }

    get visible(): boolean { return this.panel?.visible ?? false; }
    get description(): string | undefined { return this.viewDescription; }
    set description(value: string | undefined) {
        this.viewDescription = value;
        this.scheduleRefresh();
    }

    dispose(): void {
        clearTimeout(this.refreshTimer);
        this.panel = undefined;
    }

    /** Opens the panel once the session folder has groups, unless the user closed it last time. */
    autoOpen(): void {
        if (this.panel || this.context.globalState.get(CLOSED_KEY)) return;
        if (this.provider.groups.some(group => !this.provider.isBuiltInFamily(group))) this.create(true);
    }

    async open(): Promise<void> {
        await this.context.globalState.update(CLOSED_KEY, undefined);
        if (this.panel) this.panel.reveal();
        else this.create(false);
    }

    async reveal(element: vscode.TreeItem, options?: { select?: boolean }): Promise<void> {
        this.buildRows();
        const key = [...this.items].find(([, item]) => item === element || (!!item.id && item.id === element.id))?.[0];
        if (key === undefined) return;
        if (options?.select !== false) this.select([key]);
        this.refresh();
        await this.panel?.webview.postMessage({ type: 'reveal', key });
    }

    private create(preserveFocus: boolean): void {
        const panel = vscode.window.createWebviewPanel('virtualTabsGroups', message('agents.panel.title'),
            { viewColumn: vscode.ViewColumn.One, preserveFocus }, { enableScripts: true, localResourceRoots: [] });
        this.panel = panel;
        panel.onDidDispose(() => {
            // Not reported when the whole window closes.
            this.panel = undefined;
            void this.context.globalState.update(CLOSED_KEY, true);
            this.select([]);
        });
        panel.onDidChangeViewState(() => this.visibilityEmitter.fire({ visible: panel.visible }));
        panel.webview.onDidReceiveMessage(async (m: PanelMessage) => {
            try {
                await this.handle(m);
            } catch (error) {
                console.error('[VirtualTabs] groups panel failed:', error);
                vscode.window.showErrorMessage(message('agents.failed', error instanceof Error ? error.message : String(error)));
            }
        });
        panel.webview.html = getPanelHtml();
    }

    private async handle(m: PanelMessage): Promise<void> {
        switch (m.type) {
            case 'ready':
                this.refresh();
                return;
            case 'changeFolder':
                await this.changeFolder();
                return;
            case 'toggle': {
                const element = this.items.get(m.key);
                if (!element) return;
                this.expanded.set(m.key, m.expanded);
                (m.expanded ? this.expandEmitter : this.collapseEmitter).fire({ element });
                this.refresh();
                return;
            }
            case 'select':
                this.select(m.keys);
                return;
            case 'open': {
                const command = this.items.get(m.key)?.command;
                if (command) await vscode.commands.executeCommand(command.command, ...(command.arguments ?? []));
                return;
            }
            case 'menu': {
                await this.panel?.webview.postMessage({ type: 'menu', key: m.key, items: this.itemMenu(m.key) });
                return;
            }
            case 'run':
                await this.run(m.command, m.key);
                return;
            case 'drop':
                await this.drop(m.keys, m.uris, m.target);
                return;
        }
    }

    private get manifest(): Manifest { return this.context.extension.packageJSON; }

    /** The context keys used by the sidebar's menus. The last two follow the selection, as in extension.ts. */
    private menuContext(item?: vscode.TreeItem): Record<string, unknown> {
        return {
            view: VIEW_ID,
            viewItem: item?.contextValue,
            'virtualTabs:hasMultipleScopes': this.provider.computeHasScopeHeaders(),
            'virtualTabs:hasFileSelected': this.selection.some(i => i instanceof TempFileItem),
            'virtualTabs:hasCustomFileSelected': this.selection.some(i =>
                i instanceof TempFileItem && !!i.contextValue?.includes('virtualTabsFileCustom'))
        };
    }

    /** The context menu of an item, or of the whole selection when the item is part of it. */
    private itemMenu(key: string): MenuItem[] {
        const items = this.selectedKeys.includes(key) ? this.selection : [this.items.get(key)];
        return getMenu(this.manifest, 'view/item/context', items.map(item => this.menuContext(item)));
    }

    /** Runs a menu command with the arguments VS Code passes from a tree: the item, then the selection it belongs to. */
    private async run(command: string, key: string | undefined): Promise<void> {
        const item = key === undefined ? undefined : this.items.get(key);
        if (key !== undefined && !item) return;
        const available = item
            ? [...this.itemMenu(key!), ...getMenu(this.manifest, 'view/item/context', [this.menuContext(item)], true)]
            : getMenu(this.manifest, 'view/title', [this.menuContext()]);
        if (!menuHasCommand(available, command)) return;

        if (!item) await vscode.commands.executeCommand(command);
        else if (!command.startsWith('virtualTabs.')) await vscode.commands.executeCommand(command, item.resourceUri);
        else if (this.selectedKeys.includes(key!)) {
            await vscode.commands.executeCommand(command, item, [...this.selection]);
        } else await vscode.commands.executeCommand(command, item);
    }

    private async drop(keys: string[], uris: string[], target: string | undefined): Promise<void> {
        const data = new vscode.DataTransfer();
        const token = new vscode.CancellationTokenSource().token;
        const sources = keys.map(key => this.items.get(key)).filter((item): item is vscode.TreeItem => !!item);
        if (sources.length > 0) await this.dragAndDrop.handleDrag(sources, data, token);
        else if (uris.length > 0) data.set('text/uri-list', new vscode.DataTransferItem(uris.join('\r\n')));
        else return;
        await this.dragAndDrop.handleDrop(target === undefined ? undefined : this.items.get(target), data, token);
    }

    private async changeFolder(): Promise<void> {
        const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
        const choice = await vscode.window.showQuickPick([
            ...folders.map(f => ({ label: f.name, description: f.uri.fsPath, uri: f.uri as vscode.Uri | undefined })),
            { label: message('agents.browse'), description: '', uri: undefined }
        ], { placeHolder: message('agents.pickFolder'), matchOnDescription: true });
        if (!choice) return;

        const uri = choice.uri ?? (await vscode.window.showOpenDialog({
            canSelectFiles: false, canSelectFolders: true, canSelectMany: false
        }))?.[0];
        if (!uri) return;
        if (uri.scheme !== 'file') {
            vscode.window.showWarningMessage(message('agents.localOnly'));
            return;
        }
        // Choosing the session's own folder makes the panel follow the session again.
        chooseFolder(choice.uri ? undefined : uri);
    }

    private select(keys: string[]): void {
        const selected = keys.filter(key => this.items.has(key));
        const changed = selected.join('\n') !== this.selectedKeys.join('\n');
        this.selectedKeys = selected;
        this.selection = selected.map(key => this.items.get(key)!);
        if (!changed) return;
        this.selectionEmitter.fire({ selection: this.selection });
        // Some inline actions depend on what is selected.
        this.scheduleRefresh();
    }

    private scheduleRefresh(): void {
        clearTimeout(this.refreshTimer);
        if (this.panel) this.refreshTimer = setTimeout(() => this.refresh(), 30);
    }

    private refresh(): void {
        if (!this.panel) return;
        const rows = this.buildRows();
        const scopes = this.provider.configScopes;
        void this.panel.webview.postMessage({
            type: 'state',
            folder: scopes.map(scope => scope.uri.fsPath).join(', '),
            description: this.viewDescription ?? '',
            toolbar: getMenu(this.manifest, 'view/title', [this.menuContext()]).filter(item => item.command),
            rows
        });
    }

    /** The visible rows, top to bottom. Also points the selection at the provider's current items. */
    private buildRows(): PanelRow[] {
        const items = new Map<string, vscode.TreeItem>();
        const rows: Array<Omit<PanelRow, 'inline' | 'selected'>> = [];
        const add = (item: vscode.TreeItem, parentKey: string, depth: number) => {
            const label = typeof item.label === 'string' ? item.label : item.label?.label
                ?? (item.resourceUri ? path.basename(item.resourceUri.fsPath) : '');
            const base = item.id ?? `${parentKey}/${item instanceof BookmarkItem ? item.bookmark.id : label}`;
            let key = base;
            for (let n = 2; items.has(key); n++) key = `${base}#${n}`;
            items.set(key, item);

            const expandable = !!item.collapsibleState;
            // As in a tree view, the item decides only until the user expands or collapses it.
            const expanded = expandable && (this.expanded.get(key) ?? item.collapsibleState === vscode.TreeItemCollapsibleState.Expanded);
            const icon = item.iconPath instanceof vscode.ThemeIcon ? item.iconPath : undefined;
            rows.push({
                key, depth, label, expandable, expanded,
                description: typeof item.description === 'string' ? item.description : '',
                tooltip: toPlainText(item.tooltip) || label,
                icon: icon?.id ?? 'file',
                color: icon?.color?.id,
                uri: item instanceof TempFileItem ? item.uri.toString() : undefined
            });
            if (!expanded) return;
            for (const child of this.provider.getChildren(item) as vscode.TreeItem[]) add(child, key, depth + 1);
        };
        for (const item of this.provider.getChildren() as vscode.TreeItem[]) add(item, '', 0);

        this.items = items;
        const before = this.selectedKeys.length;
        this.selectedKeys = this.selectedKeys.filter(key => items.has(key));
        this.selection = this.selectedKeys.map(key => items.get(key)!);
        if (this.selectedKeys.length !== before) this.selectionEmitter.fire({ selection: this.selection });

        return rows.map(row => ({
            ...row,
            selected: this.selectedKeys.includes(row.key),
            inline: getMenu(this.manifest, 'view/item/context', [this.menuContext(items.get(row.key))], true).filter(i => i.command)
        }));
    }
}

function toPlainText(tooltip: vscode.TreeItem['tooltip']): string {
    if (typeof tooltip === 'string' || !tooltip) return tooltip ?? '';
    // Undo the Markdown produced in treeItems.ts: emphasis, then escaped punctuation.
    return tooltip.value.replace(/&nbsp;/g, ' ').replace(/(^|[^\\])\*+/g, '$1').replace(/\\([^\w\s])/g, '$1').trim();
}
