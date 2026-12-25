// The VirtualTabs panel of an Agents Window, used with real mouse and keyboard input.
import fs from 'node:fs';
import path from 'node:path';
import { launch, sleep, waitFor } from './harness.mjs';

export const samePath = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export function writeGroups(folder, groups) {
    fs.mkdirSync(path.join(folder, '.vscode'), { recursive: true });
    fs.writeFileSync(path.join(folder, '.vscode/virtualTab.json'), JSON.stringify(groups, null, 2));
}
export function readGroups(folder) {
    const data = JSON.parse(fs.readFileSync(path.join(folder, '.vscode/virtualTab.json'), 'utf8'));
    return data.groups ?? data;
}

export async function openAgentsWindow(sandbox) {
    const window = await launch(sandbox, ['--agents']);
    await waitFor(() => window.page.run(() => !!document.querySelector('.monaco-workbench')), 'the workbench', 30000);
    await window.page.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    return window;
}

export async function openSession(window, folder) {
    const shown = () => window.page.run(() => document.querySelector('.agent-sessions-titlebar-container')?.textContent);
    for (let attempt = 1; ; attempt++) {
        await startSession(window, folder);
        try {
            return await waitFor(async () => (await shown())?.includes(path.basename(folder)), `a session in ${folder}`, 5000);
        } catch (error) {
            // While VS Code is still starting, its folder dialog may accept the folder shown before the one typed.
            if (attempt === 3) throw error;
        }
    }
}

async function startSession(window, folder) {
    await waitFor(async () => {
        await window.key('p', { ctrl: true, shift: true });
        await waitFor(async () => await window.picks() !== undefined, 'the Command Palette', 2000);
        await window.page.send('Input.insertText', { text: 'New Session in Folder' });
        await sleep(700);
        if ((await window.picks())?.[0]?.includes('New Session in Folder')) return true;
        await window.key('Escape');
        return false;
    }, 'the New Session in Folder command', 30000);
    await window.key('Enter');
    await window.answer('Browse');
    await chooseInDialog(window, folder);
}

/** Enters a path in the open file dialog. */
export async function chooseInDialog(window, file) {
    const value = () => window.page.run(() => document.querySelector('.quick-input-widget input')?.value ?? '');
    await waitFor(async () => /[\\/]/.test(await value()), 'the file dialog');
    // The dialog fills in its start folder late, so check that the path is still there.
    await waitFor(async () => {
        await window.key('a', { ctrl: true });
        await window.page.send('Input.insertText', { text: file });
        await sleep(700);
        return samePath(await value(), file);
    }, 'the path in the file dialog');
    await window.key('Enter');
    await sleep(700);
    // The dialog may first step into a folder instead of accepting it.
    if (await window.picks() !== undefined) await window.key('Enter');
}

export class Panel {
    commands = new Set();

    constructor(window) { this.window = window; }

    /** Finds the panel's page. Needed again whenever VS Code recreates it, for example after switching tabs. */
    async attach(timeout = 20000) {
        this.frame?.close();
        this.frame = await waitFor(async () => {
            for (const target of (await this.window.targets()).filter(t => t.type === 'iframe')) {
                const frame = await this.window.connect(target);
                try {
                    if (await frame.run(() => !!document.getElementById('active-frame')?.contentDocument.querySelector('#tree .row'))) return frame;
                } catch { }
                frame.close();
            }
        }, 'the groups panel', timeout);
        this.frameId = await this.frame.run(() => new URLSearchParams(location.search).get('id'));
        return this;
    }

    /** Runs a function with the panel's document as its first argument. */
    run(fn, ...args) {
        return this.frame.run(`(...args) => (${fn})(document.getElementById('active-frame').contentDocument, ...args)`, ...args);
    }

    rows() {
        return this.run(doc => [...doc.querySelectorAll('.row')].map(row => ({
            label: row.querySelector('.label').textContent,
            description: row.querySelector('.description').textContent,
            depth: Number(row.getAttribute('aria-level')) - 1,
            expanded: row.getAttribute('aria-expanded'),
            selected: row.getAttribute('aria-selected') === 'true',
            focused: row === doc.activeElement,
            title: row.title
        })));
    }
    async labels() { return (await this.rows()).map(row => '  '.repeat(row.depth) + row.label); }
    async selected() { return (await this.rows()).filter(row => row.selected).map(row => row.label); }
    async focused() { return (await this.rows()).find(row => row.focused)?.label; }
    waitForRow(label) { return waitFor(async () => (await this.rows()).find(row => row.label === label), `the row "${label}"`); }
    waitForNoRow(label) { return waitFor(async () => !(await this.rows()).some(row => row.label === label), `the row "${label}" to go away`); }

    /** Position in the window of an element found by the function, which gets the panel's document. */
    async locate(fn, ...args) {
        const box = await this.run(`(doc, ...args) => {
            const element = (${fn})(doc, ...args);
            if (!element) return undefined;
            element.scrollIntoView({ block: 'nearest' });
            const r = element.getBoundingClientRect();
            return { x: r.x + Math.min(r.width / 2, 60), y: r.y + r.height / 2 };
        }`, ...args);
        if (!box) throw new Error(`Element not found: ${JSON.stringify(args)}`);
        const frame = await this.window.page.run(id => {
            const r = [...document.querySelectorAll('iframe.webview')].find(f => f.src.includes(id)).getBoundingClientRect();
            return { x: r.x, y: r.y };
        }, this.frameId);
        return { x: frame.x + box.x, y: frame.y + box.y };
    }
    /** nth: which of several rows with this label, counted from 0. */
    locateRow(label, nth = 0) {
        return this.locate((doc, text, n) => [...doc.querySelectorAll('.row')]
            .filter(row => row.querySelector('.label').textContent === text)[n], label, nth);
    }
    async click(label, options = {}) {
        const { x, y } = await this.locateRow(label, options.nth);
        await this.window.mouse(x, y, options);
        await sleep(120);
    }
    async expand(label, nth = 0) {
        const row = (await this.rows()).filter(r => r.label === label)[nth];
        if (row.expanded === 'true') return;
        const { x, y } = await this.locate((doc, text, n) => [...doc.querySelectorAll('.row')]
            .filter(r => r.querySelector('.label').textContent === text)[n].querySelector('.twistie'), label, nth);
        await this.window.mouse(x, y);
        await waitFor(async () => (await this.rows()).filter(r => r.label === label)[nth].expanded === 'true', `"${label}" to expand`);
    }

    async openMenu(label, options = {}) {
        await this.click(label, { ...options, button: 'right' });
        await waitFor(() => this.run(doc => !doc.getElementById('menu').hidden), 'the context menu');
    }
    /** Titles of the open menu; submenus are nested arrays after their title. */
    menuTitles() {
        return this.run(doc => {
            const read = node => [...node.children].flatMap(child =>
                child.tagName === 'BUTTON' ? [child.textContent] : child.tagName === 'HR' ? ['-'] : [read(child)]);
            return read(doc.getElementById('menu'));
        });
    }
    /** Right-clicks a row and chooses an entry, given by command. */
    async choose(label, command, options = {}) {
        await this.openMenu(label, options);
        const id = command.includes('.') || command === 'revealFileInOS' ? command : `virtualTabs.${command}`;
        const parent = await this.run((doc, cmd) => {
            const button = doc.querySelector(`#menu [data-command="${cmd}"]`);
            if (!button) throw new Error(`Not in the menu: ${cmd}`);
            return button.parentElement.hidden ? button.parentElement.previousElementSibling.textContent : undefined;
        }, id);
        if (parent) {
            const at = await this.locate((doc, title) => [...doc.querySelectorAll('#menu button')].find(b => b.textContent === title), parent);
            await this.window.mouse(at.x, at.y);
        }
        const at = await this.locate((doc, cmd) => doc.querySelector(`#menu [data-command="${cmd}"]`), id);
        await this.window.mouse(at.x, at.y);
        this.commands.add(id);
        await sleep(150);
    }
    async inline(label, command, nth = 0) {
        const row = await this.locateRow(label, nth);
        await this.window.page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...row });
        const at = await this.locate((doc, text, cmd, n) => [...doc.querySelectorAll('.row')]
            .filter(r => r.querySelector('.label').textContent === text)[n].querySelector(`[data-command="virtualTabs.${cmd}"]`), label, command, nth);
        await this.window.mouse(at.x, at.y);
        this.commands.add(`virtualTabs.${command}`);
        await sleep(150);
    }
    async toolbar(command) {
        const at = await this.locate((doc, cmd) => doc.querySelector(`#toolbar [data-command="virtualTabs.${cmd}"]`), command);
        await this.window.mouse(at.x, at.y);
        this.commands.add(`virtualTabs.${command}`);
        await sleep(150);
    }
    /** Drags a row with the mouse onto another row, or onto the empty space below when there is no target. */
    async drag(label, target) {
        const from = await this.locateRow(label);
        const to = target ? await this.locateRow(target) : await this.locate(doc => {
            const last = [...doc.querySelectorAll('.row')].at(-1).getBoundingClientRect();
            return { scrollIntoView() { }, getBoundingClientRect: () => ({ x: 20, y: last.bottom + 40, width: 0, height: 0 }) };
        });
        const { page } = this.window;
        const move = (x, y) => page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
        await page.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...from, button: 'none' });
        await page.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...from, button: 'left', clickCount: 1 });
        for (let step = 1; step <= 8; step++) {
            await move(from.x + (to.x - from.x) * step / 8, from.y + (to.y - from.y) * step / 8 + (step < 3 ? 6 : 0));
            await sleep(30);
        }
        await sleep(150);
        await page.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 });
        await sleep(200);
    }
}
