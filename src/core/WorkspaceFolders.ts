import * as path from 'path';
import * as vscode from 'vscode';

export function isAgentsWindow(): boolean {
    // Not part of the API on older versions of VS Code (minimum supported editor is 1.75).
    return (vscode.workspace as typeof vscode.workspace & { isAgentManaged?: boolean }).isAgentManaged === true;
}

/**
 * The folders VirtualTabs works with: the workspace folders, or the one folder the user chose
 * in the Agents Window panel, which need not belong to the current session.
 */
let chosenFolder: vscode.WorkspaceFolder | undefined;
const listeners = new Set<() => void>();

export function chooseFolder(uri: vscode.Uri | undefined): void {
    chosenFolder = uri && { uri, name: path.basename(uri.fsPath) || uri.fsPath, index: 0 };
    listeners.forEach(listener => listener());
}

export function onDidChooseFolder(listener: () => void): vscode.Disposable {
    listeners.add(listener);
    return { dispose: () => listeners.delete(listener) };
}

export function getChosenFolder(): vscode.WorkspaceFolder | undefined {
    return chosenFolder;
}

export function getFolders(): readonly vscode.WorkspaceFolder[] {
    return chosenFolder ? [chosenFolder] : vscode.workspace.workspaceFolders ?? [];
}

/** Like vscode.workspace.asRelativePath, which only knows the workspace folders. */
export function asRelativePath(uri: vscode.Uri, includeWorkspaceFolder?: boolean): string {
    if (chosenFolder && uri.scheme === 'file') {
        const relative = path.relative(chosenFolder.uri.fsPath, uri.fsPath);
        if (relative && !path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..') {
            return relative.split(path.sep).join('/');
        }
    }
    return vscode.workspace.asRelativePath(uri, includeWorkspaceFolder);
}
