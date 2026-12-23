/**
 * 單元測試：從外部拖入含符號連結（symlink）的資料夾。
 *
 * vscode.FileType 是位元遮罩，symlink 會回傳 File|SymbolicLink 或 Directory|SymbolicLink。
 * 測試直接呼叫 TempFoldersDragAndDropController，並用暫存目錄裡真實的目錄連結驗證循環防護。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

jest.mock('vscode', () => {
    const makeUri = (fsPath: string, scheme = 'file') => ({
        fsPath, scheme, toString: () => `${scheme}://${fsPath}`
    });
    return {
        FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
        Uri: {
            file: (p: string) => makeUri(p),
            joinPath: (base: { fsPath: string; scheme: string }, name: string) =>
                makeUri(`${base.fsPath}/${name}`, base.scheme)
        },
        workspace: { fs: { readDirectory: jest.fn() } }
    };
}, { virtual: true });
jest.mock('../../provider', () => ({}));
jest.mock('../../treeItems', () => ({}));
jest.mock('../../i18n', () => ({ I18n: {} }));

import * as vscode from 'vscode';
import { TempFoldersDragAndDropController } from '../../dragAndDrop';

const { File, Directory, SymbolicLink } = vscode.FileType;
const readDirectory = vscode.workspace.fs.readDirectory as unknown as jest.Mock;

async function collect(root: vscode.Uri): Promise<string[]> {
    const controller = new TempFoldersDragAndDropController({} as never) as unknown as {
        getFilesInDirectoryRecursive(uri: vscode.Uri): Promise<vscode.Uri[]>;
    };
    const uris = await controller.getFilesInDirectoryRecursive(root);
    return uris.map(uri => uri.fsPath.slice(root.fsPath.length + 1)).sort();
}

describe('拖入含符號連結的資料夾', () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'vt-symlink-'));
        readDirectory.mockImplementation(async (uri: vscode.Uri) =>
            fs.readdirSync(uri.fsPath, { withFileTypes: true }).map(entry => {
                const target = fs.statSync(path.join(uri.fsPath, entry.name));
                const type = target.isDirectory() ? Directory : File;
                return [entry.name, entry.isSymbolicLink() ? type | SymbolicLink : type];
            }));
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    const write = (name: string) => {
        fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
        fs.writeFileSync(path.join(root, name), '');
    };
    const link = (target: string, name: string) =>
        fs.symlinkSync(path.join(root, target), path.join(root, name), 'junction');

    test('展開連結資料夾，一般檔案與隱藏資料夾行為不變', async () => {
        write('pkg/a.ts');
        write('pkg/.git/config');
        write('pkg/.gitignore');
        write('shared/b.ts');
        link('shared', 'pkg/linked');

        expect(await collect(vscode.Uri.file(path.join(root, 'pkg'))))
            .toEqual(['.gitignore', 'a.ts', 'linked/b.ts']);
    });

    test('多個指回上層的連結不會重複列出檔案', async () => {
        write('a.ts');
        write('sub/b.ts');
        link('.', 'loop1');
        link('.', 'loop2');
        link('.', 'sub/up');

        expect(await collect(vscode.Uri.file(root))).toEqual(['a.ts', 'sub/b.ts']);
    });

    test('連結檔案視為檔案；非本機檔案系統不展開連結資料夾', async () => {
        readDirectory.mockResolvedValue([
            ['linked.ts', File | SymbolicLink],
            ['linked-dir', Directory | SymbolicLink]
        ]);
        const remote = vscode.Uri.joinPath(
            { fsPath: '/remote', scheme: 'vscode-remote' } as vscode.Uri, 'dir');

        expect(await collect(remote)).toEqual(['linked.ts']);
    });
});
