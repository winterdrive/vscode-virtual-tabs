import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import {
    ActivityBar,
    By,
    EditorView,
    InputBox,
    SideBarView,
    ViewControl,
    VSBrowser,
    WebElement
} from 'vscode-extension-tester';
import { Key } from 'selenium-webdriver';
import { expect } from 'chai';

/**
 * Everyday group actions, performed the way a user does and checked by their result: the tree,
 * virtualTab.json, the open editors and the clipboard. (contextMenuAvailability and copySubmenu only
 * check that the menu entries exist.)
 */
const repoAPath = path.resolve(__dirname, '../../../test-resources/multi-root/Repo-A');
const configPath = path.join(repoAPath, '.vscode', 'virtualTab.json');
const original = [{ id: 'repo-a-existing', name: 'Repo A Existing', files: [] }];
const fileDir = path.join(repoAPath, 'src', 'group-actions-ui');
const fileB = 'src/group-actions-ui/vt-b.ts';
const fileA = 'src/group-actions-ui/vt-a.ts';
const MAIN = 'Actions Main';
const OTHER = 'Actions Other';

type StoredGroup = { id: string; name: string; files?: string[]; parentGroupId?: string; sortBy?: string };

const driver = () => VSBrowser.instance.driver;
const readConfig = () => JSON.parse(fs.readFileSync(configPath, 'utf8')) as StoredGroup[];
const stored = (id: string) => readConfig().find(group => group.id === id);
const writeConfig = (groups: object[]) => fs.writeFileSync(configPath, `${JSON.stringify(groups, null, 2)}\n`);
const fixture = (): StoredGroup[] => [
    { id: 'main', name: MAIN, files: [fileB, fileA] },
    { id: 'other', name: OTHER, files: [] }
];

/** Waits until the saved config matches; a file that is just being replaced counts as "not yet". */
async function waitForConfig(predicate: (groups: StoredGroup[]) => boolean, message: string): Promise<void> {
    await driver().wait(async () => {
        try { return predicate(readConfig()); } catch { return false; }
    }, 15_000, message);
}

function readClipboard(): string {
    const [command, ...args] = process.platform === 'win32'
        ? ['powershell', '-NoProfile', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw']
        : process.platform === 'darwin' ? ['pbpaste'] : ['xclip', '-selection', 'clipboard', '-o'];
    return execFileSync(command, args, { encoding: 'utf8' }).replace(/\r\n/g, '\n').trim();
}

async function dismissOnboardingOverlay(): Promise<void> {
    await driver().executeScript(`
        for (const el of document.querySelectorAll('.onboarding-a-overlay, [aria-label="Welcome to Visual Studio Code"][role="dialog"]')) { el.remove(); }
    `);
}

async function dismissMenus(): Promise<void> {
    await driver().actions().sendKeys(Key.ESCAPE).perform();
    await driver().sleep(200);
}

/** Rows as [text, level]; the tree is virtualized, but these groups fit on one screen. */
async function rows(): Promise<Array<[string, number]>> {
    return await driver().executeScript(`
        return Array.from(document.querySelectorAll('.sidebar .monaco-list-row'))
            .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index))
            .map(r => [(r.textContent || '').replace(/\\s+/g, ' ').trim(), Number(r.getAttribute('aria-level'))]);
    `) as Array<[string, number]>;
}

async function rowsUnder(group: string): Promise<string[]> {
    const all = await rows();
    const start = all.findIndex(([text]) => text === group);
    if (start < 0) return [];
    const rest = all.slice(start + 1);
    const end = rest.findIndex(([, level]) => level <= all[start][1]);
    return (end < 0 ? rest : rest.slice(0, end)).map(([text]) => text);
}

const waitForRow = (text: string) => driver().wait(async () => (await rows()).some(([row]) => row === text),
    15_000, `Row "${text}" not found`);

async function findRow(text: string, group?: string): Promise<WebElement> {
    return await driver().wait(async () => {
        return await driver().executeScript(`
            const [wanted, group] = arguments;
            const text = r => (r.textContent || '').replace(/\\s+/g, ' ').trim();
            const all = Array.from(document.querySelectorAll('.sidebar .monaco-list-row'))
                .sort((a, b) => Number(a.dataset.index) - Number(b.dataset.index));
            // A file open in an editor is also listed under "Currently Open Files", so look inside the group.
            const start = group ? all.findIndex(r => text(r) === group) + 1 : 0;
            return (group && start === 0) ? null : all.slice(start).find(r => text(r) === wanted) || null;
        `, text, group ?? null) as WebElement | null;
    }, 10_000, `Row "${text}" not found`) as WebElement;
}

async function expand(group: string): Promise<void> {
    await driver().wait(async () => {
        const row = await findRow(group);
        if (await row.getAttribute('aria-expanded') === 'true') return true;
        await row.click();
        await driver().sleep(300);
        return await (await findRow(group)).getAttribute('aria-expanded') === 'true';
    }, 10_000, `Group "${group}" did not expand`);
}

async function menuEntry(title: string): Promise<WebElement> {
    return await driver().wait(async () => {
        for (const label of await driver().findElements(By.css('.monaco-menu-container .action-item:not(.separator) .action-label'))) {
            try {
                if ((await label.getText()).trim() === title && await label.isDisplayed()) return label;
            } catch { /* stale, retry */ }
        }
        return null;
    }, 6_000, `Menu entry "${title}" not found`) as WebElement;
}

/** Right-clicks a row and follows a menu path, e.g. ['Copy...', 'Copy Context for AI']. */
async function runMenu(row: WebElement, ...menuPath: string[]): Promise<void> {
    await driver().actions().contextClick(row).perform();
    // VS Code ignores a click on a menu that has only just opened.
    await driver().sleep(400);
    for (const title of menuPath.slice(0, -1)) {
        await driver().actions().move({ origin: await menuEntry(title) }).perform();
        await driver().sleep(500);
    }
    await (await menuEntry(menuPath[menuPath.length - 1])).click();
}

async function pushDialogButton(title: string): Promise<void> {
    await driver().wait(async () => {
        for (const button of await driver().findElements(By.css('.monaco-dialog-box .dialog-buttons .monaco-button'))) {
            try {
                if ((await button.getText()).trim() === title) {
                    await button.click();
                    return true;
                }
            } catch { /* stale, retry */ }
        }
        return false;
    }, 10_000, `Dialog button "${title}" not found`);
}

/** The inline action of a row appears on hover. */
async function clickInline(rowText: string, title: string): Promise<void> {
    const row = await findRow(rowText);
    await driver().actions().move({ origin: row }).perform();
    await driver().wait(async () => {
        for (const action of await row.findElements(By.css('.actions .action-label'))) {
            const name = await action.getAttribute('aria-label') || await action.getAttribute('title') || '';
            if (name.startsWith(title) && await action.isDisplayed()) {
                await action.click();
                return true;
            }
        }
        return false;
    }, 6_000, `Inline action "${title}" not found on "${rowText}"`);
}

describe('Virtual Tabs - group actions and their results', function () {
    this.timeout(120_000);

    before(async function () {
        await VSBrowser.instance.waitForWorkbench();
        fs.mkdirSync(fileDir, { recursive: true });
        fs.writeFileSync(path.join(repoAPath, fileA), 'export const a = 1;\n');
        fs.writeFileSync(path.join(repoAPath, fileB), 'export const b = 2;\n');
        await dismissOnboardingOverlay();
        const control = await driver().wait(() => new ActivityBar().getViewControl('Virtual Tabs'), 30_000,
            'Virtual Tabs icon not found') as ViewControl;
        await control.openView();
        await new SideBarView().wait();
        await driver().wait(async () => (await rows()).length > 0, 30_000, 'Virtual Tabs did not activate');
    });

    beforeEach(async function () {
        await dismissMenus();
        await new EditorView().closeAllEditors();
        // Let the previous test's save settle, so this write is seen as an external change.
        await driver().sleep(1_200);
        writeConfig(fixture());
        await waitForRow(MAIN);
        await waitForRow(OTHER);
        await driver().wait(async () => (await rows()).filter(([text]) => text.startsWith('Actions ')).length === 2, 15_000,
            'The groups of the previous test are still shown');
        await expand(MAIN);
        await driver().wait(async () => (await rowsUnder(MAIN)).join() === 'vt-b.ts,vt-a.ts', 10_000, 'Fixture files not shown');
    });

    after(async function () {
        await dismissMenus();
        await new EditorView().closeAllEditors();
        await driver().sleep(1_200);
        fs.rmSync(fileDir, { recursive: true, force: true });
        writeConfig(original);
    });

    it('Rename Group updates the tree and the config, and keeps the files', async function () {
        await runMenu(await findRow(MAIN), 'Rename Group');
        const input = await InputBox.create();
        await input.setText('Actions Renamed');
        await input.confirm();
        await waitForRow('Actions Renamed');
        await waitForConfig(groups => groups.some(g => g.id === 'main' && g.name === 'Actions Renamed'), 'New name not saved');
        expect(stored('main')!.files).to.deep.equal([fileB, fileA]);
    });

    it('Duplicate Group and Add Sub-Group create saved groups', async function () {
        await runMenu(await findRow(MAIN), 'Duplicate Group');
        await waitForConfig(groups => groups.some(g => g.id !== 'main' && g.files?.length === 2), 'Duplicate not saved');
        await runMenu(await findRow(OTHER), 'Add Sub-Group');
        await waitForConfig(groups => groups.some(g => g.parentGroupId === 'other'), 'Sub-group not saved');
    });

    it('Move Down reorders groups', async function () {
        await runMenu(await findRow(MAIN), 'Move Down');
        await waitForConfig(groups => groups.map(g => g.id).join() === 'other,main', 'New order not saved');
        const order = (await rows()).map(([text]) => text).filter(text => text === MAIN || text === OTHER);
        expect(order).to.deep.equal([OTHER, MAIN]);
    });

    it('Remove asks first; Cancel keeps the group, and removing it leaves the files on disk', async function () {
        await clickInline(MAIN, 'Remove');
        await pushDialogButton('Cancel');
        await driver().sleep(1_000);
        expect(stored('main'), 'Cancel removed the group').to.not.equal(undefined);

        await clickInline(MAIN, 'Remove');
        await pushDialogButton('Delete');
        await waitForConfig(groups => !groups.some(g => g.id === 'main'), 'Group still saved');
        expect(fs.existsSync(path.join(repoAPath, fileA))).to.equal(true);
    });

    it('Sort by Name changes the shown order but not the saved manual order; Clear Sorting restores it', async function () {
        await runMenu(await findRow(MAIN), 'Sort Files', 'Sort by Name');
        await driver().wait(async () => (await rowsUnder(MAIN)).join() === 'vt-a.ts,vt-b.ts', 10_000, 'Files not sorted');
        await waitForConfig(groups => groups.some(g => g.id === 'main' && g.sortBy === 'name'), 'Sorting not saved');
        expect(stored('main')!.files).to.deep.equal([fileB, fileA]);
        await runMenu(await findRow(MAIN), 'Sort Files', 'Clear Sorting (Insertion Order)');
        await driver().wait(async () => (await rowsUnder(MAIN)).join() === 'vt-b.ts,vt-a.ts', 10_000, 'Manual order not restored');
    });

    it('Open All Group Files opens every file, and Close All Group Files closes them', async function () {
        const openTitles = async () => {
            try { return await new EditorView().getOpenEditorTitles(); } catch { return []; }
        };
        await runMenu(await findRow(MAIN), 'Open All Group Files');
        await driver().wait(async () => {
            const titles = await openTitles();
            return titles.includes('vt-a.ts') && titles.includes('vt-b.ts');
        }, 15_000, 'Files were not opened');
        await driver().sleep(500);
        await runMenu(await findRow(MAIN), 'Close All Group Files');
        await driver().wait(async () => !(await openTitles()).some(title => title.startsWith('vt-')), 15_000, 'Files were not closed');
    });

    it('Copy Context for AI puts every file of the group on the clipboard', async function () {
        await runMenu(await findRow(MAIN), 'Copy...', 'Copy Context for AI');
        await driver().wait(() => readClipboard().startsWith('### Context Sources'), 15_000, 'Context not copied');
        const context = readClipboard();
        expect(context).to.match(/## File: .*vt-b\.ts\n> In Group: Actions Main\n```ts\nexport const b = 2;/);
        expect(context).to.include('export const a = 1;');
    });

    it('a group added by another window or an agent appears without a click', async function () {
        writeConfig([...fixture(), { id: 'agent', name: 'Actions Agent', files: [fileA] }]);
        await waitForRow('Actions Agent');
    });

    it('an edit here and a change made elsewhere at the same moment are both kept', async function () {
        await runMenu(await findRow(MAIN), 'Rename Group');
        const input = await InputBox.create();
        await input.setText('Actions Mine');
        await input.confirm();
        // The rename is saved 500 ms later; another writer gets in first.
        writeConfig([...fixture(), { id: 'agent', name: 'Actions Agent', files: [fileA] }]);

        await waitForConfig(groups => groups.some(g => g.name === 'Actions Mine') && groups.some(g => g.id === 'agent'),
            'One of the two changes was lost');
        await waitForRow('Actions Mine');
        await waitForRow('Actions Agent');
    });
});
