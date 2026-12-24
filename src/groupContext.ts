import * as vscode from 'vscode';
import { TempGroup } from './types';
import { getFileExtension } from './core/FileExtension';

const MAX_GROUP_DEPTH = 50;
const MAX_FILE_CHARS = 1024 * 1024;

const BINARY_EXTENSIONS = new Set([
    'png', 'jpg', 'jpeg', 'gif', 'bmp', 'ico', 'svg', 'webp',
    'mp3', 'wav', 'ogg', 'mp4', 'webm', 'mov',
    'zip', 'tar', 'gz', '7z', 'rar',
    'exe', 'dll', 'so', 'dylib', 'bin',
    'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx',
    'class', 'pyc', 'pyo', 'db', 'sqlite'
]);

/** Full path of a group ("Parent / Child"), safe against circular parent links. */
export function getGroupPath(groups: TempGroup[], groupId: string): string {
    const group = groups.find(g => g.id === groupId);
    if (!group) return '';

    const visited = new Set<string>([group.id]);
    let pathStr = group.name;
    let current = group;

    while (current.parentGroupId) {
        if (visited.has(current.parentGroupId)) {
            console.warn(`[VirtualTabs] Circular group reference detected: ${current.parentGroupId}`);
            return pathStr + ' [CYCLE DETECTED]';
        }
        if (visited.size >= MAX_GROUP_DEPTH) {
            console.warn(`[VirtualTabs] Group nesting exceeds maximum depth of ${MAX_GROUP_DEPTH}`);
            return pathStr + ' [MAX DEPTH]';
        }
        const parent = groups.find(g => g.id === current.parentGroupId);
        if (!parent) break;

        pathStr = `${parent.name} / ${pathStr}`;
        current = parent;
        visited.add(current.id);
    }

    return pathStr;
}

/**
 * Markdown section for one file in "Copy Context for AI".
 * Returns an empty string for binary files, which are skipped.
 */
export async function formatFileContext(uri: vscode.Uri, displayPath: string, groupPaths: string[]): Promise<string> {
    try {
        const ext = getFileExtension(uri.fsPath);
        if (BINARY_EXTENSIONS.has(ext)) return '';

        // openTextDocument respects the user's encoding settings
        const doc = await vscode.workspace.openTextDocument(uri);
        const fileText = doc.getText();

        // Simple binary check: look for null bytes in the first 1000 chars
        if (fileText.slice(0, 1000).indexOf('\0') !== -1) return '';

        if (fileText.length > MAX_FILE_CHARS) {
            return `## File: ${displayPath}\n(File too large to include)\n\n`;
        }

        const groupInfo = groupPaths.length > 0 ? `> In Group: ${groupPaths.join(', ')}\n` : '';
        return `## File: ${displayPath}\n${groupInfo}` + '```' + (ext || '') + '\n' + fileText + '\n```\n\n';
    } catch (e) {
        console.error(`Failed to read file ${uri.toString()}`, e);
        return `## File: ${uri.toString()}\n(Error reading file)\n\n`;
    }
}
