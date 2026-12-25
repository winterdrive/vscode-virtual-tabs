import * as path from 'path';

const root = path.resolve('session');
const other = path.resolve('other');
jest.mock('vscode', () => ({
    workspace: { workspaceFolders: undefined, workspaceFile: undefined, isAgentManaged: undefined, asRelativePath: (uri: { fsPath: string }) => `full:${uri.fsPath}` },
    Uri: { joinPath: (uri: { fsPath: string }) => ({ ...uri, fsPath: 'internal', toString: () => 'internal' }) }
}), { virtual: true });

import * as vscode from 'vscode';
import { ConfigScopeDiscovery } from '../../core/ConfigScopeDiscovery';
import { PathUtils } from '../../core/PathUtils';
import { asRelativePath, chooseFolder, getFolders, onDidChooseFolder } from '../../core/WorkspaceFolders';

const uri = (fsPath: string) => ({ scheme: 'file', fsPath, toString: () => fsPath }) as unknown as vscode.Uri;
const workspace = vscode.workspace as unknown as Record<string, unknown>;
const scopes = () => ConfigScopeDiscovery.discover().map(scope => `${scope.type}:${scope.uri.fsPath}`);

beforeEach(() => {
    chooseFolder(undefined);
    workspace.workspaceFolders = [{ uri: uri(root), name: 'session', index: 0 }];
    workspace.workspaceFile = undefined;
    workspace.isAgentManaged = undefined;
});

test('a chosen folder replaces the workspace folders until it is cleared', () => {
    const listener = jest.fn();
    const subscription = onDidChooseFolder(listener);
    expect(scopes()).toEqual([`folder:${root}`]);

    chooseFolder(uri(other));
    expect(scopes()).toEqual([`folder:${other}`]);
    expect(getFolders()).toMatchObject([{ name: 'other' }]);

    chooseFolder(undefined);
    expect(scopes()).toEqual([`folder:${root}`]);
    subscription.dispose();
    chooseFolder(uri(other));
    expect(listener).toHaveBeenCalledTimes(2);
});

test('paths are relative to the chosen folder, and left to VS Code outside of it', () => {
    chooseFolder(uri(other));
    expect(asRelativePath(uri(path.join(other, 'src', 'a.ts')))).toBe('src/a.ts');
    expect(asRelativePath(uri(path.join(other, '..config', 'a.ts')))).toBe('..config/a.ts');
    const outside = path.join(root, 'a.ts');
    expect(asRelativePath(uri(outside))).toBe(`full:${outside}`);
});

test("the Agents Window's own workspace file is not a place for groups", () => {
    workspace.workspaceFile = uri('agent-sessions.code-workspace');
    expect(scopes()).toEqual(['workspace:internal', `folder:${root}`]);
    workspace.isAgentManaged = true;
    expect(scopes()).toEqual([`folder:${root}`]);
});

test('file names with #, % and ? survive the conversion to a URI and back', () => {
    const paths = new PathUtils(root);
    for (const name of ['note #1 50%.md', 'a%20b.ts', ...process.platform === 'win32' ? [] : ['why?.ts']]) {
        expect(paths.toRelativePath(paths.toFileUri(name))).toBe(name);
    }
});
