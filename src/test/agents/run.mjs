/**
 * UI tests of the groups panel in the real VS Code Agents Window, with real mouse and keyboard input.
 *
 *   npm run test:agents              all parts, each in its own VS Code
 *   npm run test:agents -- files     only the parts named
 *
 * Uses the installed VS Code (set VSCODE_PATH for another one) with a temporary profile, home folder and
 * workspace. The "copy" part replaces the text on the clipboard and puts the previous text back at the end.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSandbox, launch, sleep, waitFor } from './harness.mjs';
import { chooseInDialog, openAgentsWindow, openSession, Panel, readGroups, samePath, writeGroups } from './panel.mjs';

const manifest = JSON.parse(fs.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).contributes;
const FILES = ['a.ts', 'src/b.ts', 'src/c.md', 'd.ts', 'note #1 50%.md', 'run.bat'];
let sandbox, folder, window, panel, passed = 0;
const failures = [];

const group = (id, name, files = [], more = {}) => ({ id, name, files, ...more });
const stored = id => readGroups(folder).find(g => g.id === id);
const eventually = (check, what) => waitFor(check, what);
const same = async (actual, expected, what) => {
    let last;
    await waitFor(async () => { last = await actual(); return JSON.stringify(last) === JSON.stringify(expected); }, what)
        .catch(() => assert.deepEqual(last, expected, what));
};
const filesOf = id => () => stored(id).files;
const children = async name => {
    const rows = await panel.rows();
    const start = rows.findIndex(row => row.label === name);
    const end = rows.findIndex((row, i) => i > start && row.depth <= rows[start].depth);
    return rows.slice(start + 1, end < 0 ? undefined : end).map(row => row.label);
};

function writeFiles(dir) {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    for (const file of FILES) {
        fs.writeFileSync(path.join(dir, file), file === 'run.bat' ? '@echo done> ran.txt\r\n' : `${file}\nline two\nline three\n`);
    }
}

/** Shows exactly these groups, with new ids so that nothing is left expanded or selected from the test before. */
let round = 0;
async function reset(groups) {
    round++;
    const id = value => value && `${value}${round}`;
    const fresh = groups.map(g => ({ ...g, id: id(g.id), ...(g.parentGroupId && { parentGroupId: id(g.parentGroupId) }) }));
    await closeTabs();
    // Let a delayed save from the test before finish first.
    await sleep(700);
    writeFiles(folder);
    writeGroups(folder, fresh);
    const top = fresh.filter(g => !g.parentGroupId).map(g => g.name);
    await same(async () => (await panel.rows()).filter(r => r.depth === 0).map(r => r.label), ['Currently Open Files', ...top], 'the test groups');
    // The provider ignores file events for a moment after its own writes.
    await sleep(300);
    return name => id(name);
}
async function closeTabs() {
    for (let i = 0; i < 12; i++) {
        const at = await window.page.run(() => {
            const tab = [...document.querySelectorAll('.tab')].find(t => !/VirtualTabs Groups/.test(t.textContent));
            const r = tab?.getBoundingClientRect();
            return r && { x: r.x + 30, y: r.y + r.height / 2 };
        });
        if (!at) return;
        await window.mouse(at.x, at.y, { button: 'middle' });
        await sleep(200);
    }
    throw new Error('Could not close the tabs');
}
const tabs = async () => (await window.tabs()).filter(name => name !== 'VirtualTabs Groups');
/** Selects the panel's tab again after a file was opened over it. */
async function backToPanel() {
    await waitFor(async () => {
        const at = await window.page.run(() => {
            const r = [...document.querySelectorAll('.tab')].find(t => /VirtualTabs Groups/.test(t.textContent)).getBoundingClientRect();
            return { x: r.x + 30, y: r.y + r.height / 2 };
        });
        await window.mouse(at.x, at.y);
        // A file that is still opening may come to the front once more.
        await sleep(300);
        return window.page.run(() => /VirtualTabs Groups/.test(document.querySelector('.tab.active')?.textContent));
    }, 'the tab of the panel');
    await panel.attach();
}

async function test(name, run) {
    const start = Date.now();
    try {
        await run();
        passed++;
        console.log(`  ok    ${name} (${Date.now() - start} ms)`);
    } catch (error) {
        failures.push(name);
        const picture = path.join(sandbox, `failure-${failures.length}.png`);
        await window.screenshot(picture).catch(() => undefined);
        console.log(`  FAIL  ${name}\n        ${String(error.message).split('\n').join('\n        ')}\n        ${picture}`);
        for (let i = 0; i < 3; i++) await window.key('Escape').catch(() => undefined);
        await backToPanel().catch(() => undefined);
    }
}

async function start() {
    folder = path.join(sandbox, 'project');
    writeFiles(folder);
    writeGroups(folder, [group('p', 'Product')]);
    window = await openAgentsWindow(sandbox);
    await openSession(window, folder);
    panel = await new Panel(window).attach();
}

const PRODUCT = [group('p', 'Product', ['a.ts', 'src/b.ts', 'src/c.md']), group('t', 'Tests', ['d.ts'])];

const parts = {
    async window() {
        await test('opens by itself for a session folder with groups, without taking the focus', async () => {
            assert.deepEqual(await panel.labels(), ['Currently Open Files', 'Product']);
            assert.equal(await panel.focused(), undefined);
            assert.ok(samePath(await panel.run(doc => doc.getElementById('where').textContent), folder));
        });
        await test('shows changes made to the config file by others', async () => {
            await reset(PRODUCT);
            writeGroups(folder, [...readGroups(folder), group('agent', 'Added by an agent')]);
            await panel.waitForRow('Added by an agent');
        });
        await test('keeps its state when another tab was in front', async () => {
            await reset(PRODUCT);
            await panel.expand('Product');
            await panel.click('a.ts');
            await same(tabs, ['a.ts'], 'the opened file');
            await backToPanel();
            await same(() => children('Product'), ['a.ts', 'b.ts', 'c.md'], 'the expanded group');
        });
        await test('shows names as text, never as HTML', async () => {
            await reset([group('x', '<img src=x onerror=alert(1)> & "co"')]);
            assert.equal(await panel.run(doc => doc.querySelectorAll('img').length), 0);
        });
        await test('toolbar: add group, refresh, select scope, MCP config, agent skill', async () => {
            await reset(PRODUCT);
            await panel.toolbar('addGroup');
            await eventually(() => readGroups(folder).length === 3, 'the new group');
            await panel.toolbar('refresh');
            await same(async () => (await panel.rows()).length, 4, 'the rows after a refresh');

            await panel.toolbar('selectScope');
            await waitFor(async () => (await window.picks())?.length === 2, 'the scopes');
            await window.key('ArrowDown');
            await window.key(' ');
            await window.key('Enter');
            await panel.waitForNoRow('Product');
            await panel.toolbar('selectScope');
            await waitFor(async () => (await window.picks())?.length === 2, 'the scopes');
            await window.key('ArrowDown');
            await window.key(' ');
            await window.key('Enter');
            await panel.waitForRow('Product');

            await panel.toolbar('showMcpConfig');
            await waitFor(async () => (await tabs()).length === 1, 'the MCP config tab');
            await backToPanel();
            await panel.toolbar('generateAgentSkill');
            await window.answer('Manually');
            await waitFor(async () => (await window.picks())?.some(p => /Claude/.test(p)), 'the agents');
            await window.key('Escape');
        });
        await test('uses the chosen folder everywhere, then follows the session again', async () => {
            await reset(PRODUCT);
            const other = path.join(sandbox, 'other');
            writeFiles(other);
            writeGroups(other, [group('o', 'Other group', ['src/b.ts'])]);
            fs.writeFileSync(path.join(other, '.vscode/sendTargets.json'), JSON.stringify({ sendTargets: [{ name: 'Outbox', path: path.join(sandbox, 'outbox') }] }));
            const change = async () => {
                const at = await panel.locate(doc => doc.getElementById('folder'));
                await window.mouse(at.x, at.y);
            };
            await change();
            await window.answer('Choose another folder');
            await chooseInDialog(window, other);
            await panel.waitForRow('Other group');
            await panel.waitForNoRow('Product');

            await panel.choose('Other group', 'sendToExcludeGroupFolder');
            await window.answer('Outbox');
            await eventually(() => fs.existsSync(path.join(sandbox, 'outbox/b.ts')), 'the file sent');
            await panel.choose('Other group', 'renameGroup');
            await window.answer('Changed there');
            await eventually(() => readGroups(other)[0].name === 'Changed there', 'the other config');
            assert.deepEqual(readGroups(folder).map(g => g.name), ['Product', 'Tests']);
            writeGroups(other, [group('o', 'Edited outside')]);
            await panel.waitForRow('Edited outside');

            await change();
            await window.answer('project');
            await panel.waitForRow('Product');
            assert.deepEqual(readGroups(other).map(g => g.name), ['Edited outside']);
        });
        await test('follows the folder of a new session', async () => {
            const next = path.join(sandbox, 'next');
            writeFiles(next);
            writeGroups(next, [group('n', 'Next session')]);
            await openSession(window, next);
            await panel.waitForRow('Next session');
            await openSession(window, folder);
            await panel.waitForRow('Product');
        });
        await test('stays closed after the user closed it, until it is opened again', async () => {
            const at = await window.page.run(() => {
                const r = [...document.querySelectorAll('.tab')].find(t => /VirtualTabs Groups/.test(t.textContent)).querySelector('.tab-actions a').getBoundingClientRect();
                return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            });
            await window.mouse(at.x, at.y);
            await waitFor(async () => !(await window.tabs()).includes('VirtualTabs Groups'), 'the panel to close');
            writeGroups(folder, [group('p', 'Changed while closed')]);
            await sleep(1500);
            assert.ok(!(await window.tabs()).includes('VirtualTabs Groups'));
            await window.command('Open Groups Panel');
            await panel.attach();
            await panel.waitForRow('Changed while closed');
        });
    },

    async groups() {
        await test('menu: add group, add sub-group, duplicate', async () => {
            const id = await reset(PRODUCT);
            await panel.choose('Product', 'addGroup');
            await eventually(() => readGroups(folder).length === 3, 'the new group');
            await panel.choose('Product', 'addSubGroup');
            await eventually(() => readGroups(folder).some(g => g.parentGroupId === id('p')), 'the sub-group');
            await panel.choose('Tests', 'duplicateGroup');
            await eventually(() => readGroups(folder).filter(g => g.files.includes('d.ts')).length === 2, 'the copy');
        });
        await test('rename from the menu and with F2', async () => {
            const id = await reset(PRODUCT);
            await panel.choose('Product', 'renameGroup');
            await window.answer('Renamed');
            await same(() => stored(id('p')).name, 'Renamed', 'the name');
            await panel.click('Tests');
            await window.key('F2');
            await window.answer('With F2');
            await same(() => stored(id('t')).name, 'With F2', 'the name');
        });
        await test('menu: move up and down', async () => {
            await reset([group('1', 'One'), group('2', 'Two'), group('3', 'Three')]);
            const order = () => readGroups(folder).map(g => g.name);
            await panel.choose('Three', 'moveGroupUp');
            await same(order, ['One', 'Three', 'Two'], 'the order');
            await panel.choose('One', 'moveGroupDown');
            await same(order, ['Three', 'One', 'Two'], 'the order');
        });
        await test('menu: add files with the file dialog', async () => {
            const id = await reset([group('p', 'Product')]);
            await panel.choose('Product', 'addFiles');
            await chooseInDialog(window, path.join(folder, 'note #1 50%.md'));
            await same(filesOf(id('p')), ['note #1 50%.md'], 'the files');
        });
        await test('menu: open and close all files, including names with # and %', async () => {
            await reset([group('p', 'Product', ['a.ts', 'note #1 50%.md'])]);
            await panel.choose('Product', 'openAllFiles');
            await same(async () => (await tabs()).sort(), ['a.ts', 'note #1 50%.md'], 'the open files');
            await backToPanel();
            await panel.choose('Product', 'closeAllFiles');
            await same(tabs, [], 'no open files');
        });
        await test('menu: every way of sorting', async () => {
            const id = await reset([group('p', 'Product', ['src/c.md', 'a.ts', 'src/b.ts'])]);
            await panel.expand('Product');
            for (const [command, sortBy, expected] of [
                ['sortByName', 'name', ['a.ts', 'b.ts', 'c.md']], ['sortByPath', 'path', ['a.ts', 'b.ts', 'c.md']],
                ['sortByExtension', 'extension', ['c.md', 'a.ts', 'b.ts']], ['sortByModified', 'modified', undefined]
            ]) {
                await panel.choose('Product', command);
                await same(() => stored(id('p')).sortBy, sortBy, 'the sort order');
                if (expected) await same(() => children('Product'), expected, `files after ${command}`);
            }
            await panel.choose('Product', 'sortByName');
            await panel.choose('Product', 'toggleSortOrder');
            await same(() => children('Product'), ['c.md', 'b.ts', 'a.ts'], 'the reversed files');
            await panel.choose('Product', 'clearSort');
            await same(() => children('Product'), ['c.md', 'a.ts', 'b.ts'], 'the original order');
        });
        await test('menu: group by extension and by date', async () => {
            await reset(PRODUCT);
            await panel.click('Product');
            await panel.choose('Product', 'autoGroupByExt');
            await same(() => readGroups(folder).filter(g => g.auto).map(g => g.files), [['a.ts', 'src/b.ts'], ['src/c.md']], 'the extension groups');
            await reset(PRODUCT);
            await panel.click('Product');
            await panel.choose('Product', 'autoGroupByModifiedDate');
            await same(() => readGroups(folder).filter(g => g.auto).map(g => g.files), [['a.ts', 'src/b.ts', 'src/c.md']], 'the date group');
        });
        await test('menu: send to a folder, with and without the group folder', async () => {
            await reset(PRODUCT);
            const outbox = path.join(sandbox, 'outbox');
            fs.writeFileSync(path.join(folder, '.vscode/sendTargets.json'), JSON.stringify({ sendTargets: [{ name: 'Outbox', path: outbox }] }));
            await panel.choose('Tests', 'sendToIncludeGroupFolder');
            await window.answer('Outbox');
            await eventually(() => fs.existsSync(path.join(outbox, 'Tests/d.ts')), 'the file in the group folder');
            await panel.choose('Tests', 'sendToExcludeGroupFolder');
            await window.answer('Outbox');
            await eventually(() => fs.existsSync(path.join(outbox, 'd.ts')), 'the file');
        });
        await test('remove button, also for several selected groups', async () => {
            await reset([group('1', 'One'), group('2', 'Two'), group('3', 'Three')]);
            await panel.inline('One', 'removeGroup');
            await window.confirm('Delete');
            await same(() => readGroups(folder).map(g => g.name), ['Two', 'Three'], 'the groups left');
            await panel.click('Two');
            await panel.click('Three', { ctrl: true });
            await panel.inline('Two', 'removeGroup');
            await window.confirm('Delete');
            await same(() => readGroups(folder), [], 'no groups left');
        });
    },

    async files() {
        await test('click opens a file; a deleted file does not break the panel', async () => {
            await reset(PRODUCT);
            await panel.expand('Product');
            await panel.click('b.ts');
            await same(tabs, ['b.ts'], 'the opened file');
            await backToPanel();
            fs.rmSync(path.join(folder, 'a.ts'));
            await panel.click('a.ts');
            await sleep(500);
            await backToPanel();
            await panel.waitForRow('Product');
        });
        await test('menu: open and close the selected files', async () => {
            await reset(PRODUCT);
            await panel.expand('Product');
            await panel.click('a.ts', { ctrl: true });
            await panel.click('c.md', { ctrl: true });
            await panel.choose('a.ts', 'openSelectedFiles');
            await same(async () => (await tabs()).sort(), ['a.ts', 'c.md'], 'the open files');
            await backToPanel();
            assert.deepEqual(await panel.selected().then(s => s.filter(x => x !== 'c.md')), ['a.ts']);
            await panel.choose('a.ts', 'closeSelectedFiles');
            await same(tabs, [], 'no open files');
        });
        await test('menu: file label and description', async () => {
            const id = await reset(PRODUCT);
            await panel.expand('Product');
            await panel.choose('a.ts', 'editFileLabel');
            await window.answer('Entry point');
            await panel.waitForRow('Entry point');
            await panel.choose('Entry point', 'editFileDescription');
            await window.answer('Start here');
            await waitFor(async () => (await panel.rows()).some(r => r.description === 'Start here'), 'the description');
            await same(() => stored(id('p')).fileMeta['a.ts'], { label: 'Entry point', description: 'Start here' }, 'the saved texts');
        });
        await test('move with the menu and with Alt+arrows', async () => {
            const id = await reset(PRODUCT);
            await panel.expand('Product');
            await panel.choose('c.md', 'moveFileUp');
            await same(filesOf(id('p')), ['a.ts', 'src/c.md', 'src/b.ts'], 'the order');
            await panel.choose('a.ts', 'moveFileDown');
            await same(filesOf(id('p')), ['src/c.md', 'a.ts', 'src/b.ts'], 'the order');
            await panel.click('b.ts', { ctrl: true });
            await window.key('ArrowUp', { alt: true });
            await same(filesOf(id('p')), ['src/c.md', 'src/b.ts', 'a.ts'], 'the order');
            await window.key('ArrowDown', { alt: true });
            await same(filesOf(id('p')), ['src/c.md', 'a.ts', 'src/b.ts'], 'the order');
        });
        await test('remove one file with its button and several from the menu', async () => {
            const id = await reset([group('p', 'Product', ['a.ts', 'src/b.ts', 'src/c.md', 'd.ts'])]);
            await panel.expand('Product');
            await panel.inline('d.ts', 'removeFileFromGroup');
            await window.confirm('Remove');
            await same(filesOf(id('p')), ['a.ts', 'src/b.ts', 'src/c.md'], 'the files');
            await panel.click('a.ts', { ctrl: true });
            await panel.click('b.ts', { ctrl: true });
            await panel.choose('b.ts', 'removeSelectedFilesFromGroup');
            await same(filesOf(id('p')), ['src/c.md'], 'the files');
            assert.ok(fs.existsSync(path.join(folder, 'a.ts')));
        });
        await test('menu: delete a file from disk after confirming', async () => {
            const id = await reset(PRODUCT);
            await panel.expand('Product');
            await panel.choose('a.ts', 'deleteFile');
            await window.confirm('Move to Trash');
            await same(filesOf(id('p')), ['src/b.ts', 'src/c.md'], 'the files');
            assert.ok(!fs.existsSync(path.join(folder, 'a.ts')));
        });
        await test('menu: send selected files to a folder', async () => {
            await reset(PRODUCT);
            const outbox = path.join(sandbox, 'outbox');
            fs.writeFileSync(path.join(folder, '.vscode/sendTargets.json'), JSON.stringify({ sendTargets: [{ name: 'Outbox', path: outbox }] }));
            await panel.expand('Product');
            await panel.click('a.ts', { ctrl: true });
            await panel.click('c.md', { ctrl: true });
            await panel.choose('c.md', 'sendTo');
            await window.answer('Outbox');
            await eventually(() => ['a.ts', 'c.md'].every(f => fs.existsSync(path.join(outbox, f))), 'the files sent');
        });
        if (process.platform === 'win32') await test('run button of an executable file', async () => {
            await reset([group('p', 'Product', ['run.bat'])]);
            await panel.expand('Product');
            await panel.inline('run.bat', 'runFile');
            await waitFor(() => fs.existsSync(path.join(folder, 'ran.txt')), 'the script to run', 20000);
        });
        await test('open files: refresh, duplicate, close', async () => {
            await reset(PRODUCT);
            await panel.expand('Product');
            await panel.click('a.ts');
            await same(tabs, ['a.ts'], 'the opened file');
            await backToPanel();
            await panel.expand('Currently Open Files');
            await same(() => children('Currently Open Files'), ['a.ts'], 'the open files');
            await panel.inline('Currently Open Files', 'refreshBuiltInGroup');
            await same(() => children('Currently Open Files'), ['a.ts'], 'the open files');
            await panel.choose('Currently Open Files', 'duplicateBuiltInGroup');
            await eventually(() => readGroups(folder).length === 3, 'the copy');
            await panel.inline('a.ts', 'closeFile');
            await same(tabs, [], 'no open files');
            await same(() => children('Currently Open Files'), [], 'no open files listed');
        });
        await test('bookmarks: jump, edit, close the file, remove', async () => {
            const mark = { id: 'mark', line: 1, label: 'Look here', created: 1 };
            const id = await reset([group('p', 'Product', ['a.ts'], { bookmarks: { 'a.ts': [mark] } })]);
            const saved = () => stored(id('p')).bookmarks['a.ts']?.[0];
            await panel.expand('Product');
            await panel.expand('a.ts');
            await panel.click('Look here (line 2)');
            await same(tabs, ['a.ts'], 'the opened file');
            await backToPanel();
            await panel.choose('Look here (line 2)', 'closeBookmarkContainer');
            await same(tabs, [], 'no open files');
            await panel.choose('Look here (line 2)', 'jumpToBookmark');
            await same(tabs, ['a.ts'], 'the opened file');
            await backToPanel();
            await panel.choose('Look here (line 2)', 'editBookmarkLabel');
            await window.answer('Start');
            await same(() => saved().label, 'Start', 'the label');
            await panel.choose('Start (line 2)', 'editBookmarkDescription');
            await window.answer('Why it matters');
            await same(() => saved().description, 'Why it matters', 'the description');
            await panel.inline('Start (line 2)', 'removeBookmark');
            await panel.waitForNoRow('Start (line 2)');
            await same(saved, undefined, 'no bookmark');
        });
    },

    async input() {
        await test('select with click, Ctrl+click and Shift+click', async () => {
            await reset(PRODUCT);
            await panel.expand('Product');
            await panel.click('a.ts', { ctrl: true });
            await panel.click('c.md', { shift: true });
            assert.deepEqual(await panel.selected(), ['a.ts', 'b.ts', 'c.md']);
            await panel.click('b.ts', { ctrl: true });
            assert.deepEqual(await panel.selected(), ['a.ts', 'c.md']);
            assert.deepEqual(await tabs(), []);
            await panel.click('Tests');
            assert.deepEqual(await panel.selected(), ['Tests']);
        });
        await test('use the tree with the keyboard only', async () => {
            await reset(PRODUCT);
            await panel.click('Product');
            await same(async () => (await children('Product')).length, 3, 'the expanded group');
            const press = async (key, focused, options) => {
                await window.key(key, options);
                await same(() => panel.focused(), focused, `the focus after ${key}`);
            };
            await press('ArrowRight', 'a.ts');
            await press('ArrowDown', 'b.ts');
            await press('ArrowDown', 'c.md', { shift: true });
            await press('ArrowLeft', 'Product');
            await press('ArrowLeft', 'Product');
            await same(async () => (await children('Product')).length, 0, 'the collapsed group');
            await press('End', 'Tests');
            await window.key('Enter');
            await same(() => children('Tests'), ['d.ts'], 'the expanded group');
            await press('ArrowDown', 'd.ts');
            await window.key('a', { ctrl: true });
            await same(async () => (await panel.selected()).length, 4, 'everything selected');
            await press('Home', 'Currently Open Files');
            await press('End', 'd.ts');
            await window.key('Enter');
            await same(tabs, ['d.ts'], 'the opened file');
            await backToPanel();
        });
        await test('use the context menu with the keyboard', async () => {
            await reset(PRODUCT);
            await panel.click('Tests');
            await window.key('F10', { shift: true });
            await waitFor(() => panel.run(doc => !doc.getElementById('menu').hidden), 'the menu');
            const active = () => panel.run(doc => doc.activeElement.textContent);
            assert.equal(await active(), 'Add Group');
            await window.key('ArrowDown');
            await window.key('ArrowDown');
            await same(active, 'Rename Group', 'the active entry');
            await window.key('Escape');
            await same(() => panel.run(doc => doc.getElementById('menu').hidden), true, 'the closed menu');
            assert.equal(await panel.focused(), 'Tests');
        });
        await test('drag files to another group and to a new position', async () => {
            const id = await reset(PRODUCT);
            await panel.expand('Product');
            await panel.drag('b.ts', 'Tests');
            await same(filesOf(id('t')), ['d.ts', 'src/b.ts'], 'the target group');
            await same(filesOf(id('p')), ['a.ts', 'src/c.md'], 'the source group');
            await panel.drag('c.md', 'a.ts');
            await same(filesOf(id('p')), ['src/c.md', 'a.ts'], 'the new order');
        });
        await test('drag several selected files at once', async () => {
            const id = await reset(PRODUCT);
            await panel.expand('Product');
            await panel.click('a.ts', { ctrl: true });
            await panel.click('c.md', { ctrl: true });
            await panel.drag('a.ts', 'Tests');
            await same(filesOf(id('t')), ['d.ts', 'a.ts', 'src/c.md'], 'the target group');
            await same(filesOf(id('p')), ['src/b.ts'], 'the source group');
        });
        await test('drag a group into another one and out again', async () => {
            const id = await reset([group('1', 'One'), group('2', 'Two')]);
            await panel.drag('Two', 'One');
            await same(() => stored(id('2')).parentGroupId, id('1'), 'the parent');
            await panel.expand('One');
            await panel.drag('Two');
            await same(() => stored(id('2')).parentGroupId, undefined, 'no parent');
        });
        await test('drop files from elsewhere in VS Code', async () => {
            const id = await reset(PRODUCT);
            await panel.run((doc, uri) => {
                const row = [...doc.querySelectorAll('.row')].find(r => r.querySelector('.label').textContent === 'Tests');
                const view = doc.defaultView;
                const dataTransfer = new view.DataTransfer();
                dataTransfer.setData('text/uri-list', uri);
                for (const type of ['dragover', 'drop']) row.dispatchEvent(new view.DragEvent(type, { dataTransfer, bubbles: true, cancelable: true }));
            }, (await import('node:url')).pathToFileURL(path.join(folder, 'src')).toString());
            await same(() => [...stored(id('t')).files].sort(), ['d.ts', 'src/b.ts', 'src/c.md'], 'the files of the dropped folder');
        });
    },

    async copy() {
        await window.page.send('Browser.grantPermissions', { permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] }).catch(() => undefined);
        const clipboard = () => window.page.run(() => navigator.clipboard.readText());
        const before = await clipboard();
        const copies = async (label, command, expected) => {
            await panel.choose(label, command);
            await same(async () => (await clipboard()).replace(/\r/g, '').trim(), expected, `the text copied by ${command}`);
        };
        try {
            await test('copy names and paths of a group, a file, and several files', async () => {
                await reset([...PRODUCT, group('s', 'Sub', ['run.bat'], { parentGroupId: 'p' })]);
                const full = file => fs.realpathSync.native(path.join(folder, file)).toLowerCase();
                await copies('Product', 'copyName', 'Product');
                await copies('Product', 'copyRelativePath', 'a.ts\nsrc/b.ts\nsrc/c.md\nrun.bat');
                await panel.expand('Product');
                await panel.click('b.ts', { ctrl: true });
                await copies('b.ts', 'copyFileName', 'b.ts');
                await copies('b.ts', 'copyRelativePath', 'src/b.ts');
                await panel.choose('b.ts', 'copyAbsolutePath');
                await waitFor(async () => (await clipboard()).toLowerCase() === full('src/b.ts'), 'the full path');
                await panel.click('c.md', { ctrl: true });
                await copies('c.md', 'copyFileName', 'b.ts\nc.md');
            });
            await test('copy the content of a group for AI', async () => {
                await reset(PRODUCT);
                await panel.choose('Product', 'copyGroupContext');
                await waitFor(async () => {
                    const text = await clipboard();
                    return ['a.ts\nline two', 'src/b.ts\nline two', 'src/c.md\nline two'].every(part => text.replace(/\r/g, '').includes(part));
                }, 'the content of every file');
            });
        } finally {
            await window.page.run(text => navigator.clipboard.writeText(text), before);
        }
    }
};

/** Compares the context menus with those of the sidebar in an editor window of the same VS Code. */
async function parity() {
    const mark = { id: 'mark', line: 1, label: 'Look here', created: 1 };
    const groups = [group('p', 'Product', ['a.ts', 'run.bat'], { bookmarks: { 'a.ts': [mark] } }), group('t', 'Tests')];
    folder = path.join(sandbox, 'project');
    writeFiles(folder);
    writeGroups(folder, groups);

    window = await launch(sandbox, [folder, path.join(folder, 'd.ts')]);
    await waitFor(() => window.page.run(() => !!document.querySelector('.monaco-workbench')), 'the workbench', 30000);
    await window.page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    const native = {
        rows: () => window.page.run(() => [...document.querySelectorAll('.pane-body .monaco-list-row')]
            .filter(row => row.offsetParent).map(row => row.querySelector('.label-name')?.textContent)),
        async click(label, options = {}) {
            const at = await waitFor(() => window.page.run(text => {
                const row = [...document.querySelectorAll('.pane-body .monaco-list-row')]
                    .find(r => r.offsetParent && r.querySelector('.label-name')?.textContent === text);
                const r = row?.querySelector('.label-name').getBoundingClientRect();
                return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }, label), `the row "${label}" of the sidebar`);
            await window.mouse(at.x, at.y, options);
            await sleep(300);
        },
        async menu(label) {
            await native.click(label, { button: 'right' });
            const titles = await waitFor(() => window.page.run(() => {
                const roots = [document, ...[...document.querySelectorAll('.shadow-root-host')].map(h => h.shadowRoot)];
                const menu = roots.flatMap(r => [...r?.querySelectorAll('.monaco-menu') ?? []])
                    .find(m => m.getBoundingClientRect().width > 0 && !m.closest('.menubar'));
                return menu && [...menu.querySelectorAll('.action-label')].map(item =>
                    item.classList.contains('separator') ? '-' : item.textContent.trim());
            }), 'the context menu of the sidebar');
            await window.key('Escape');
            await sleep(200);
            return titles;
        }
    };
    const read = async (tree, expand) => {
        await expand('Currently Open Files');
        await expand('Product');
        await expand('a.ts');
        const result = {};
        for (const label of ['Currently Open Files', 'd.ts', 'Product', 'a.ts', 'run.bat', 'Look here (line 2)', 'Tests']) {
            result[label] = await tree.menu(label);
        }
        await tree.click('a.ts', { ctrl: true });
        result['a.ts, selected'] = await tree.menu('a.ts');
        result['run.bat, not selected'] = await tree.menu('run.bat');
        await tree.click('Tests', { ctrl: true });
        result['Tests, selected with a file'] = await tree.menu('Tests');
        return result;
    };
    let sidebar;
    await test('read the menus of the sidebar', async () => {
        await waitFor(async () => {
            const icon = await window.page.run(() => {
                const r = [...document.querySelectorAll('.activitybar .action-label')]
                    .find(a => /Virtual ?Tabs/i.test(a.getAttribute('aria-label')))?.getBoundingClientRect();
                return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            });
            if (!icon) return false;
            await window.mouse(icon.x, icon.y);
            await sleep(1500);
            return (await native.rows()).includes('Product');
        }, 'the sidebar', 40000);
        sidebar = await read(native, async label => {
            const expanded = await window.page.run(text => [...document.querySelectorAll('.pane-body .monaco-list-row')]
                .find(r => r.offsetParent && r.querySelector('.label-name')?.textContent === text)?.getAttribute('aria-expanded'), label);
            if (expanded !== 'true') {
                const at = await window.page.run(text => {
                    const r = [...document.querySelectorAll('.pane-body .monaco-list-row')]
                        .find(row => row.offsetParent && row.querySelector('.label-name')?.textContent === text)
                        .querySelector('.monaco-tl-twistie').getBoundingClientRect();
                    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
                }, label);
                await window.mouse(at.x, at.y);
                await sleep(500);
            }
        });
    });
    await window.close();
    if (!sidebar) return;

    writeGroups(folder, [...groups, group('open', 'Open first', ['d.ts'])]);
    window = await openAgentsWindow(sandbox);
    await openSession(window, folder);
    panel = await new Panel(window).attach();
    await test('the panel offers the same context menus as the sidebar', async () => {
        await panel.expand('Open first');
        await panel.click('d.ts');
        await backToPanel();
        writeGroups(folder, groups);
        await panel.waitForNoRow('Open first');
        await panel.click('Tests');
        await window.key('Escape');
        const actual = await read({
            click: (label, options) => panel.click(label, options),
            async menu(label) {
                await panel.openMenu(label);
                const titles = (await panel.menuTitles()).filter(title => typeof title === 'string');
                await window.key('Escape');
                return titles;
            }
        }, label => panel.expand(label));
        for (const label of Object.keys(sidebar)) assert.deepEqual(actual[label], sidebar[label], `menu of ${label}`);
    });
}

const names = [...Object.keys(parts), 'parity'];
const [part, ...others] = process.argv.slice(2);
if (part && others.length === 0) {
    if (!names.includes(part)) throw new Error(`Unknown part "${part}". Choose from: ${names.join(', ')}`);
    sandbox = createSandbox();
    try {
        if (part === 'parity') await parity();
        else {
            await start();
            await parts[part]();
        }
    } catch (error) {
        failures.push('start');
        console.log(`  FAIL  ${error.stack}`);
        await window?.screenshot(path.join(sandbox, 'failure-start.png')).catch(() => undefined);
    }
    await window?.close();
    if (failures.length === 0) fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    console.log(`commands: ${[...panel?.commands ?? []].join(' ')}`);
    console.log(`${part}: ${passed} passed, ${failures.length} failed`);
    process.exit(failures.length ? 1 : 0);
}

// Several parts: at most three windows at a time.
const selected = part ? [part, ...others] : names;
const queue = [...selected];
const used = new Set();
let failed = 0;
await Promise.all([1, 2, 3].map(async () => {
    for (let name; (name = queue.shift());) {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), name], { stdio: ['ignore', 'pipe', 'inherit'] });
        let output = '';
        child.stdout.on('data', data => { output += data; });
        const code = await new Promise(resolve => child.once('close', resolve));
        for (const command of /^commands: (.*)$/m.exec(output)?.[1].split(' ') ?? []) used.add(command);
        console.log(`${name}\n${output.replace(/^commands: .*\n/m, '')}`);
        if (code !== 0) failed++;
    }
}));

if (!part) {
    // Every command of the sidebar must have been used, so that a new one cannot be forgotten here.
    const exempt = new Set([
        'revealFileInOS', // Opens a window of the operating system.
        ...process.platform === 'win32' ? [] : ['virtualTabs.runFile'],
        // Only on the headers shown when several folders are open; a session has one.
        'virtualTabs.addGroupToScope', 'virtualTabs.moveScopeUp', 'virtualTabs.moveScopeDown',
        'virtualTabs.openScopeConfig', 'virtualTabs.revealScopeStorage', 'virtualTabs.clearScope'
    ]);
    const menus = ['view/title', 'view/item/context', ...manifest.submenus.map(s => s.id)];
    const missing = [...new Set(menus.flatMap(id => manifest.menus[id]).map(entry => entry.command))]
        .filter(command => command && !used.has(command) && !exempt.has(command));
    if (missing.length) {
        failed++;
        console.log(`Commands without a test: ${missing.join(', ')}`);
    }
}
console.log(failed ? 'FAILED' : 'All parts passed');
process.exit(failed ? 1 : 0);
