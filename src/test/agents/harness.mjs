// Starts a separate VS Code with its own profile and home folder, and drives it over the Chrome DevTools Protocol.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const repo = path.resolve(import.meta.dirname, '../../..');
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function waitFor(check, what, timeout = 10000) {
    const end = Date.now() + timeout;
    let last;
    for (;;) {
        try {
            const value = await check();
            if (value) return value;
            last = undefined;
        } catch (error) {
            last = error;
        }
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}${last ? `: ${last.message}` : ''}`);
        await sleep(100);
    }
}

function findVsCode() {
    const candidates = process.env.VSCODE_PATH ? [process.env.VSCODE_PATH] : [
        path.join(process.env.ProgramFiles ?? '', 'Microsoft VS Code/Code.exe'),
        path.join(process.env.LOCALAPPDATA ?? '', 'Programs/Microsoft VS Code/Code.exe'),
        '/Applications/Visual Studio Code.app/Contents/MacOS/Electron',
        '/usr/share/code/code'
    ];
    const found = candidates.find(file => path.isAbsolute(file) && fs.existsSync(file));
    if (!found) throw new Error('VS Code not found. Set VSCODE_PATH to its executable.');
    return found;
}

async function connect(target) {
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    const pending = new Map();
    let id = 0;
    socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        const settle = pending.get(message.id);
        pending.delete(message.id);
        if (settle) message.error ? settle.reject(new Error(message.error.message)) : settle.resolve(message.result);
    };
    socket.onclose = () => pending.forEach(({ reject }) => reject(new Error('Connection closed')));
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    const send = (method, params = {}) => new Promise((resolve, reject) => {
        pending.set(++id, { resolve, reject });
        socket.send(JSON.stringify({ id, method, params }));
    });
    /** Runs a function in the page. Its arguments must be JSON values. */
    const run = async (fn, ...args) => {
        const { result, exceptionDetails } = await send('Runtime.evaluate', {
            expression: `(${fn})(...${JSON.stringify(args)})`, returnByValue: true, awaitPromise: true
        });
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
    };
    return { send, run, close: () => socket.close() };
}

/** A temporary folder holding the profile, the home folder and the test workspaces. */
export function createSandbox() {
    const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'vt-agents-')));
    fs.mkdirSync(path.join(dir, 'user/User'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'home'));
    fs.writeFileSync(path.join(dir, 'user/User/settings.json'), JSON.stringify({
        'files.simpleDialog.enable': true, 'window.dialogStyle': 'custom', 'window.menuStyle': 'custom',
        'security.workspace.trust.enabled': false, 'telemetry.telemetryLevel': 'off', 'update.mode': 'none',
        'extensions.autoUpdate': false, 'workbench.hover.delay': 60000, 'workbench.startupEditor': 'none', 'files.enableTrash': false, 'files.hotExit': 'off'
    }));
    return dir;
}

export async function launch(sandbox, args) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^(ELECTRON|VSCODE)_/.test(key)));
    const home = path.join(sandbox, 'home');
    fs.rmSync(path.join(sandbox, 'user/DevToolsActivePort'), { force: true });
    const child = spawn(findVsCode(), [
        `--user-data-dir=${path.join(sandbox, 'user')}`, `--extensions-dir=${path.join(sandbox, 'extensions')}`,
        `--extensionDevelopmentPath=${repo}`, '--remote-debugging-port=0',
        '--skip-welcome', '--skip-release-notes', '--disable-updates', ...args
    ], { env: { ...env, HOME: home, USERPROFILE: home }, stdio: 'ignore' });

    const port = await waitFor(() =>
        fs.readFileSync(path.join(sandbox, 'user/DevToolsActivePort'), 'utf8').split('\n')[0], 'VS Code to start', 30000);
    const targets = async () => (await fetch(`http://127.0.0.1:${port}/json`)).json();
    const page = await connect(await waitFor(async () => (await targets()).find(t => t.type === 'page'), 'a window', 30000));

    const window = {
        page, targets,
        async key(name, { ctrl, shift, alt } = {}) {
            const codes = {
                Enter: 13, Escape: 27, ' ': 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
                ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, ContextMenu: 93, F1: 112, F2: 113, F10: 121
            };
            const letter = name.length === 1 && name !== ' ';
            const event = {
                key: name, code: letter ? `Key${name.toUpperCase()}` : name === ' ' ? 'Space' : name,
                windowsVirtualKeyCode: codes[name] ?? name.toUpperCase().charCodeAt(0),
                modifiers: (alt ? 1 : 0) + (ctrl ? 2 : 0) + (shift ? 8 : 0)
            };
            await page.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...event, ...(ctrl && name === 'a' && { commands: ['selectAll'] }) });
            if (name === 'Enter') await page.send('Input.dispatchKeyEvent', { type: 'char', ...event, text: '\r' });
            await page.send('Input.dispatchKeyEvent', { type: 'keyUp', ...event });
        },
        async mouse(x, y, { button = 'left', ctrl, shift } = {}) {
            const event = { x, y, button, clickCount: 1, modifiers: (ctrl ? 2 : 0) + (shift ? 8 : 0) };
            await page.send('Input.dispatchMouseEvent', { ...event, type: 'mouseMoved', button: 'none' });
            await page.send('Input.dispatchMouseEvent', { ...event, type: 'mousePressed' });
            await page.send('Input.dispatchMouseEvent', { ...event, type: 'mouseReleased' });
        },
        screenshot: async file => fs.writeFileSync(file, (await page.send('Page.captureScreenshot')).data, 'base64'),
        /** Labels in the open quick pick or file dialog; undefined when there is none. */
        picks: () => page.run(() => {
            const box = document.querySelector('.quick-input-widget');
            if (!box || box.style.display === 'none') return undefined;
            return [...box.querySelectorAll('.monaco-list-row')].map(row => row.getAttribute('aria-label'));
        }),
        /** Types into the open input box or quick pick and accepts it. */
        async answer(text) {
            await waitFor(async () => await window.picks() !== undefined, 'an input box');
            await sleep(250);
            await window.key('a', { ctrl: true });
            await page.send('Input.insertText', { text });
            await sleep(500);
            await window.key('Enter');
        },
        async command(title) {
            await waitFor(async () => {
                await window.key('p', { ctrl: true, shift: true });
                await sleep(400);
                return await window.picks() !== undefined;
            }, 'the Command Palette', 30000);
            await window.answer('>' + title);
        },
        /** Presses a button of the open modal dialog. */
        async confirm(label) {
            const box = await waitFor(() => page.run(text => {
                const button = [...document.querySelectorAll('.monaco-dialog-box .monaco-button')].find(b => b.textContent.includes(text));
                const r = button?.getBoundingClientRect();
                return r && { x: r.x + r.width / 2, y: r.y + r.height / 2 };
            }, label), `the "${label}" button`);
            await window.mouse(box.x, box.y);
        },
        tabs: () => page.run(() => [...document.querySelectorAll('.tab .label-name')].map(tab => tab.textContent)),
        notifications: () => page.run(() => [...document.querySelectorAll('.notification-list-item-message')].map(n => n.textContent)),
        connect,
        async close() {
            if (child.exitCode !== null) return;
            const exited = new Promise(resolve => child.once('exit', resolve));
            await page.send('Browser.close').catch(() => undefined);
            await Promise.race([exited, sleep(8000)]);
            if (child.exitCode === null) {
                if (process.platform === 'win32') try { execFileSync('taskkill', ['/pid', String(child.pid), '/t', '/f']); } catch { }
                else child.kill();
            }
        }
    };
    return window;
}
