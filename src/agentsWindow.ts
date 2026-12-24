import * as vscode from 'vscode';
import { GroupManager, OptimisticLockError } from './core/GroupManager';
import { FileManager } from './core/FileManager';
import { PathUtils } from './core/PathUtils';
import { TempGroup } from './types';
import { getAllFilesInGroupRecursive } from './util';
import { formatFileContext, getGroupPath } from './groupContext';
import { I18n } from './i18n';
import { AgentsPanel } from './agentsPanel';

const message = I18n.getMessage.bind(I18n);

export function isAgentsWindow(): boolean {
    // Not part of the API on older versions of VS Code (minimum supported editor is 1.75).
    return (vscode.workspace as typeof vscode.workspace & { isAgentManaged?: boolean }).isAgentManaged === true;
}

export async function pickRoot(): Promise<string | undefined> {
    // The window's folders may not be those of the selected session, so always ask and show full paths.
    const folders = (vscode.workspace.workspaceFolders ?? []).filter(f => f.uri.scheme === 'file');
    const choice = await vscode.window.showQuickPick([
        ...folders.map(f => ({ label: f.name, description: f.uri.fsPath, uri: f.uri as vscode.Uri | undefined })),
        { label: message('agents.browse'), description: '', uri: undefined }
    ], { placeHolder: message('agents.pickFolder'), matchOnDescription: true });
    if (!choice) return undefined;

    const uri = choice.uri ?? (await vscode.window.showOpenDialog({
        canSelectFiles: false, canSelectFolders: true, canSelectMany: false
    }))?.[0];
    if (uri && uri.scheme !== 'file') {
        vscode.window.showWarningMessage(message('agents.localOnly'));
        return undefined;
    }
    return uri?.fsPath;
}

export function readGroups(root: string): TempGroup[] {
    const manager = new GroupManager(root);
    // Loading creates a missing config file, which merely looking for groups should not do.
    return manager.hasConfigFile() ? manager.loadGroups().groups.filter(g => !g.builtIn) : [];
}

/** The given group, or one the user picks. */
async function pickGroup(root: string, groupId?: string): Promise<{ group: TempGroup; groups: TempGroup[] } | undefined> {
    const groups = readGroups(root);
    if (groupId !== undefined) {
        const group = groups.find(g => g.id === groupId);
        if (!group) throw new Error(message('message.groupNotFound'));
        return { group, groups };
    }
    if (groups.length === 0) {
        vscode.window.showInformationMessage(message('agents.noGroups', root));
        return undefined;
    }
    const choice = await vscode.window.showQuickPick(groups.map(group => ({
        label: getGroupPath(groups, group.id),
        description: message('agents.fileCount', String(getAllFilesInGroupRecursive(groups, group.id).length)),
        group
    })), { title: root, placeHolder: message('agents.pickGroup') });
    return choice && { group: choice.group, groups };
}

/** Applies a change to the latest groups on disk. */
function updateGroups(root: string, change: (groups: TempGroup[]) => void): void {
    const manager = new GroupManager(root);
    const { groups, version } = manager.loadGroups();
    change(groups);
    manager.saveGroups(groups, version);
}

async function askName(root: string, value?: string): Promise<string | undefined> {
    const name = await vscode.window.showInputBox({ title: root, prompt: message('input.groupNamePrompt'), value });
    return name?.trim() || undefined;
}

async function addGroup(root: string): Promise<void> {
    const name = await askName(root);
    if (!name) return;
    updateGroups(root, groups => {
        groups.push({ id: `group_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`, name, files: [] });
    });
    vscode.window.showInformationMessage(message('agents.groupSaved', name, root));
}

async function renameGroup(root: string, groupId?: string): Promise<void> {
    const picked = await pickGroup(root, groupId);
    if (!picked) return;
    const name = await askName(root, picked.group.name);
    if (!name || name === picked.group.name) return;
    updateGroups(root, groups => {
        const group = groups.find(g => g.id === picked.group.id);
        if (!group) throw new Error(message('message.groupNotFound'));
        group.name = name;
    });
    vscode.window.showInformationMessage(message('agents.groupSaved', name, root));
}

async function addFiles(root: string, groupId?: string): Promise<void> {
    const picked = await pickGroup(root, groupId);
    if (!picked) return;
    const uris = await vscode.window.showOpenDialog({
        canSelectFiles: true, canSelectFolders: false, canSelectMany: true, defaultUri: vscode.Uri.file(root)
    });
    if (!uris?.length) return;
    const result = new FileManager(root, new GroupManager(root))
        .addFilesToGroup(picked.group.id, uris.map(uri => uri.fsPath));
    vscode.window.showInformationMessage(message('agents.filesAdded',
        String(result.added.length), String(result.skipped.length), String(result.invalid.length)));
}

/** Files of a group and its subgroups, with paths relative to root where possible. */
function listFiles(root: string, groups: TempGroup[], groupId: string): Map<string, { uri: vscode.Uri; entries: string[] }> {
    const paths = new PathUtils(root);
    const files = new Map<string, { uri: vscode.Uri; entries: string[] }>();
    for (const entry of getAllFilesInGroupRecursive(groups, groupId)) {
        // Entries are workspace-relative when saved by the editor and file URIs when saved over MCP.
        const fsPath = paths.toAbsolutePath(entry);
        const displayPath = paths.validatePath(fsPath) ? paths.toRelativePath(fsPath) : fsPath;
        const file = files.get(displayPath) ?? { uri: vscode.Uri.file(fsPath), entries: [] };
        file.entries.push(entry);
        files.set(displayPath, file);
    }
    return files;
}

async function copyPaths(root: string, groupId?: string): Promise<void> {
    const picked = await pickGroup(root, groupId);
    if (!picked) return;
    const files = listFiles(root, picked.groups, picked.group.id);
    if (files.size === 0) {
        vscode.window.showInformationMessage(message('message.noFilesToGroup'));
        return;
    }
    await vscode.env.clipboard.writeText([...files.keys()].join('\n'));
    vscode.window.showInformationMessage(message('message.pathsCopied'));
}

async function copyContext(root: string, groupId?: string): Promise<void> {
    const picked = await pickGroup(root, groupId);
    if (!picked) return;
    const files = listFiles(root, picked.groups, picked.group.id);
    if (files.size === 0) {
        vscode.window.showInformationMessage(message('message.noFilesToGroup'));
        return;
    }

    let content = `### Context Sources (1 items)\n- **Group**: ${getGroupPath(picked.groups, picked.group.id)}\n\n`;
    const completed = await vscode.window.withProgress({
        location: vscode.ProgressLocation.Notification,
        title: message('progress.generatingContext'),
        cancellable: true
    }, async (progress, token) => {
        for (const [displayPath, { uri, entries }] of files) {
            if (token.isCancellationRequested) return false;
            const owners = picked.groups.filter(g => g.files?.some(f => entries.includes(f)));
            content += await formatFileContext(uri, displayPath, owners.map(g => getGroupPath(picked.groups, g.id)));
            progress.report({ increment: 100 / files.size });
        }
        return true;
    });
    if (!completed) return;
    await vscode.env.clipboard.writeText(content);
    vscode.window.showInformationMessage(message('agents.contextCopied', String(Math.ceil(content.length / 1024))));
}

/** What can be done with a folder's groups. Without a group ID, the user is asked for the group. */
export const groupActions = { addGroup, renameGroup, addFiles, copyPaths, copyContext };

export async function reportErrors(id: string, task: () => Promise<void>): Promise<void> {
    try {
        await task();
    } catch (error) {
        console.error(`[VirtualTabs] ${id} failed:`, error);
        vscode.window.showErrorMessage(error instanceof OptimisticLockError
            ? message('agents.conflict')
            : message('agents.failed', error instanceof Error ? error.message : String(error)));
    }
}

/**
 * Commands for the Agents Window, where there is no Virtual Tabs view to select from:
 * each one asks for a folder and a group. Everything else stays in the Editor Window.
 */
export function registerAgentsCommands(context: vscode.ExtensionContext): void {
    const inPickedRoot = (action: (root: string) => Promise<void>) => async () => {
        const root = await pickRoot();
        if (root) await action(root);
    };
    const handlers: Record<string, () => Promise<void>> = {
        'virtualTabs.openGroupsPanel': () => AgentsPanel.show(),
        'virtualTabs.addGroup': inPickedRoot(root => addGroup(root)),
        'virtualTabs.renameGroup': inPickedRoot(root => renameGroup(root)),
        'virtualTabs.addSelectedFilesToGroup': inPickedRoot(root => addFiles(root)),
        'virtualTabs.copyGroupPaths': inPickedRoot(root => copyPaths(root)),
        'virtualTabs.copyGroupContext': inPickedRoot(root => copyContext(root))
    };
    for (const [id, handler] of Object.entries(handlers)) {
        context.subscriptions.push(vscode.commands.registerCommand(id, () => reportErrors(id, handler)));
    }

    // The Command Palette lists every contributed command; explain the ones that need the editor.
    const contributed: Array<{ command: string }> = context.extension.packageJSON.contributes?.commands ?? [];
    for (const { command } of contributed) {
        if (!command.startsWith('virtualTabs.') || command in handlers) continue;
        context.subscriptions.push(vscode.commands.registerCommand(command, () => {
            vscode.window.showInformationMessage(message('agents.editorOnly'));
        }));
    }
}
