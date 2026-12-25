import { randomBytes } from 'crypto';
import { I18n } from './i18n';

/** Webviews cannot use VS Code's icon font, so the icons of the sidebar are drawn here (16x16 strokes). */
const ICONS: Record<string, string> = {
    'chevron': 'M6 4l4 4-4 4',
    'folder': 'M2 4h4l1.5 2H14v7H2z',
    'folder-library': 'M2 3h3.5L7 5h5v2M2 3v10h10l2-6H4.5L2 13',
    'folder-opened': 'M2 13V3h4l1.5 2H13v2M2 13l2.5-6H15l-2.5 6z',
    'file': 'M4 2h5l3 3v9H4zM9 2v3h3',
    'bookmark': 'M4 2h8v12l-4-3-4 3z',
    'package': 'M8 2l6 3v6l-6 3-6-3V5zM2 5l6 3 6-3M8 8v6',
    'globe': 'M8 2a6 6 0 100 12A6 6 0 008 2M2 8h12M8 2c-4 4-4 8 0 12M8 2c4 4 4 8 0 12',
    'layout-panel-left': 'M2 3h12v10H2zM6 3v10',
    'new-folder': 'M2 4h4l1.5 2H14v2M2 4v9h6M12 10v5M9.500 12.500h5',
    'add': 'M8 3v10M3 8h10',
    'trash': 'M3 4h10M6 4V2.500h4V4M4.500 4l.5 9.500h6l.5-9.500M7 6.500v4.500M9 6.500v4.500',
    'refresh': 'M13 8a5 5 0 11-1.500-3.500M13 2v3h-3',
    'list-selection': 'M2 4h8M2 8h5M2 12h5M9 10.500l2 2 3.500-4',
    'run': 'M5 3l8 5-8 5z',
    'close': 'M4 4l8 8M12 4l-8 8',
    'cloud-download': 'M4.500 11a3 3 0 01.3-6 4 4 0 017.400 1.200A2.500 2.500 0 0112 11M8 7.500V14M5.800 11.800L8 14l2.200-2.200',
    'gear': 'M8 5.800a2.200 2.200 0 100 4.400 2.200 2.200 0 000-4.400M8 2v2M8 12v2M2 8h2M12 8h2M3.800 3.800l1.400 1.400M10.800 10.800l1.400 1.400M12.200 3.800l-1.400 1.400M5.200 10.800l-1.400 1.400'
};

const STYLE = `
html, body { height: 100%; }
body { display: flex; flex-direction: column; margin: 0; padding: 0; color: var(--vscode-foreground);
    font-size: var(--vscode-font-size); user-select: none; }
header { display: flex; align-items: center; gap: 2px; padding: 6px 8px 6px 12px;
    border-bottom: 1px solid var(--vscode-widget-border, transparent); }
#where { flex: 1; min-width: 0; margin-right: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
    color: var(--vscode-descriptionForeground); }
#toolbar { display: flex; }
#tree { flex: 1; overflow: auto; padding: 4px 0 12px; outline: none; }
button { font: inherit; color: inherit; background: none; border: 0; cursor: pointer; }
:focus-visible { outline: 1px solid var(--vscode-focusBorder); outline-offset: -1px; }
.icon { padding: 3px; border-radius: 4px; line-height: 0; }
.icon:hover { background: var(--vscode-toolbar-hoverBackground); }
svg { width: 16px; height: 16px; flex: none; fill: none; stroke: currentColor; stroke-width: 1.1;
    stroke-linecap: round; stroke-linejoin: round; }
.row { display: flex; align-items: center; gap: 5px; height: 24px; padding-right: 8px; cursor: pointer; }
.row:hover { background: var(--vscode-list-hoverBackground); }
.row.selected { background: var(--vscode-list-inactiveSelectionBackground); }
#tree:focus-within .row.selected { background: var(--vscode-list-activeSelectionBackground); color: var(--vscode-list-activeSelectionForeground); }
.row.target { background: var(--vscode-list-dropBackground); }
.twistie { width: 16px; line-height: 0; flex: none; }
.twistie svg { transition: transform 0.1s; }
[aria-expanded="true"] > .twistie svg { transform: rotate(90deg); }
.label { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.description { flex: 1 1 0; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; opacity: 0.7; font-size: 0.9em; }
.inline { display: flex; visibility: hidden; }
.row:hover .inline, .row:focus .inline, .row:focus-within .inline, .row.selected .inline { visibility: visible; }
#menu { position: fixed; z-index: 1; min-width: 200px; max-width: calc(100% - 8px); max-height: calc(100% - 8px); overflow: auto;
    box-sizing: border-box; padding: 4px; border-radius: 5px; color: var(--vscode-menu-foreground);
    background: var(--vscode-menu-background); border: 1px solid var(--vscode-menu-border, var(--vscode-widget-border));
    box-shadow: 0 2px 8px var(--vscode-widget-shadow); }
#menu button { display: flex; align-items: center; width: 100%; padding: 4px 10px; border-radius: 3px; text-align: left; }
#menu button:hover, #menu button:focus { outline: none; color: var(--vscode-menu-selectionForeground); background: var(--vscode-menu-selectionBackground); }
#menu button svg { margin-left: auto; }
#menu button[aria-expanded="true"] svg { transform: rotate(90deg); }
#menu [role="group"] { padding-left: 14px; }
#menu hr { margin: 4px 0; border: 0; border-top: 1px solid var(--vscode-menu-separatorBackground); }
[hidden] { display: none !important; }
`;

// Names and paths come from the workspace: the script only ever sets them as text, never as HTML.
const SCRIPT = `
const vscode = acquireVsCodeApi();
const byId = id => document.getElementById(id);
const tree = byId('tree');
const menu = byId('menu');
let rows = [];
let focusKey;
let anchorKey;
let dragged;
let menuAt = { x: 0, y: 0 };

function el(tag, className, content) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (content !== undefined) node.textContent = content;
    return node;
}
function svg(name) {
    const ns = 'http://www.w3.org/2000/svg';
    const node = document.createElementNS(ns, 'svg');
    node.setAttribute('viewBox', '0 0 16 16');
    node.setAttribute('aria-hidden', 'true');
    node.appendChild(document.createElementNS(ns, 'path')).setAttribute('d', ICONS[name] || ICONS.file);
    return node;
}
function iconButton(title, icon, onClick) {
    const node = el('button', 'icon');
    node.title = title;
    node.setAttribute('aria-label', title);
    node.appendChild(svg(icon));
    node.onclick = event => { event.stopPropagation(); onClick(); };
    return node;
}
const rowNode = key => [...tree.children].find(node => node.dataset.key === key);
const indexOf = key => rows.findIndex(row => row.key === key);

function renderRow(row) {
    const node = el('div', 'row' + (row.selected ? ' selected' : ''));
    node.dataset.key = row.key;
    node.title = row.tooltip;
    node.tabIndex = -1;
    node.draggable = true;
    node.style.paddingLeft = (8 + row.depth * 14) + 'px';
    node.setAttribute('role', 'treeitem');
    node.setAttribute('aria-level', String(row.depth + 1));
    node.setAttribute('aria-selected', String(row.selected));
    if (row.expandable) node.setAttribute('aria-expanded', String(row.expanded));
    const twistie = node.appendChild(el('span', 'twistie'));
    if (row.expandable) {
        twistie.appendChild(svg('chevron'));
        twistie.onclick = event => { event.stopPropagation(); toggle(row, !row.expanded); };
    }
    const icon = node.appendChild(svg(row.icon));
    if (row.color) icon.style.color = 'var(--vscode-' + row.color.replace(/\\./g, '-') + ')';
    node.append(el('span', 'label', row.label), el('span', 'description', row.description));
    const inline = node.appendChild(el('span', 'inline'));
    for (const action of row.inline) {
        const button = inline.appendChild(iconButton(action.title, action.icon,
            () => vscode.postMessage({ type: 'run', command: action.command, key: row.key })));
        button.tabIndex = -1;
        button.dataset.command = action.command;
    }
    return node;
}
function setFocus(key, scroll) {
    focusKey = key;
    for (const node of tree.children) node.tabIndex = node.dataset.key === key ? 0 : -1;
    const node = rowNode(key);
    if (node && scroll) node.scrollIntoView({ block: 'nearest' });
    return node;
}
function toggle(row, expanded) { vscode.postMessage({ type: 'toggle', key: row.key, expanded }); }
function select(keys) {
    for (const row of rows) row.selected = keys.includes(row.key);
    for (const node of tree.children) {
        const selected = keys.includes(node.dataset.key);
        node.classList.toggle('selected', selected);
        node.setAttribute('aria-selected', String(selected));
    }
    vscode.postMessage({ type: 'select', keys });
}
const selectedKeys = () => rows.filter(row => row.selected).map(row => row.key);
function selectRange(key) {
    const from = Math.max(0, indexOf(anchorKey));
    const to = indexOf(key);
    select(rows.slice(Math.min(from, to), Math.max(from, to) + 1).map(row => row.key));
}
function activate(row, event) {
    setFocus(row.key).focus();
    if (event.shiftKey) { selectRange(row.key); return; }
    anchorKey = row.key;
    if (event.ctrlKey || event.metaKey) {
        const keys = selectedKeys();
        select(row.selected ? keys.filter(key => key !== row.key) : [...keys, row.key]);
        return;
    }
    select([row.key]);
    if (row.expandable) toggle(row, !row.expanded);
    vscode.postMessage({ type: 'open', key: row.key });
}

function requestMenu(key, x, y) {
    menuAt = { x, y };
    setFocus(key).focus();
    vscode.postMessage({ type: 'menu', key });
}
function closeMenu() {
    if (menu.hidden) return;
    menu.hidden = true;
    const node = rowNode(focusKey);
    if (node) node.focus();
}
function menuItems(items, key) {
    const list = [];
    for (const item of items) {
        if (item.separator) { list.push(el('hr')); continue; }
        const button = el('button', '', item.title);
        button.setAttribute('role', 'menuitem');
        list.push(button);
        if (item.children) {
            const group = el('div');
            group.setAttribute('role', 'group');
            group.hidden = true;
            group.append(...menuItems(item.children, key));
            button.appendChild(svg('chevron'));
            button.setAttribute('aria-expanded', 'false');
            button.onclick = () => {
                group.hidden = !group.hidden;
                button.setAttribute('aria-expanded', String(!group.hidden));
                placeMenu();
            };
            list.push(group);
        } else {
            button.dataset.command = item.command;
            button.onclick = () => { closeMenu(); vscode.postMessage({ type: 'run', command: item.command, key }); };
        }
    }
    return list;
}
function placeMenu() {
    menu.style.left = Math.max(4, Math.min(menuAt.x, innerWidth - menu.offsetWidth - 4)) + 'px';
    menu.style.top = Math.max(4, Math.min(menuAt.y, innerHeight - menu.offsetHeight - 4)) + 'px';
}
menu.addEventListener('keydown', event => {
    event.stopPropagation();
    const buttons = [...menu.querySelectorAll('button')].filter(button => !button.closest('[hidden]'));
    const at = buttons.indexOf(document.activeElement);
    const expandable = document.activeElement.getAttribute('aria-expanded');
    if (event.key === 'Escape' || event.key === 'Tab') closeMenu();
    else if (event.key === 'ArrowDown') buttons[(at + 1) % buttons.length].focus();
    else if (event.key === 'ArrowUp') buttons[(at + buttons.length - 1) % buttons.length].focus();
    else if (event.key === 'ArrowRight' && expandable === 'false') document.activeElement.click();
    else if (event.key === 'ArrowLeft' && expandable === 'true') document.activeElement.click();
    else return;
    event.preventDefault();
});
document.addEventListener('mousedown', event => { if (!menu.contains(event.target)) closeMenu(); });
addEventListener('blur', () => { menu.hidden = true; });

const rowAt = event => {
    const node = event.target.closest && event.target.closest('.row');
    return node && rows[indexOf(node.dataset.key)];
};
tree.addEventListener('click', event => {
    const row = rowAt(event);
    if (row) activate(row, event); else select([]);
});
document.addEventListener('contextmenu', event => {
    event.preventDefault();
    const row = rowAt(event);
    if (row) requestMenu(row.key, event.clientX, event.clientY);
});
tree.addEventListener('keydown', event => {
    const at = indexOf(focusKey);
    const row = rows[at];
    if (!row || event.altKey || event.target.closest('.inline')) return;
    const move = to => {
        const next = rows[Math.max(0, Math.min(rows.length - 1, to))];
        setFocus(next.key, true).focus();
        if (event.shiftKey) selectRange(next.key);
    };
    if (event.key === 'ArrowDown') move(at + 1);
    else if (event.key === 'ArrowUp') move(at - 1);
    else if (event.key === 'Home') move(0);
    else if (event.key === 'End') move(rows.length - 1);
    else if (event.key === 'ArrowRight') {
        if (row.expandable && !row.expanded) toggle(row, true); else if (row.expandable) move(at + 1);
    } else if (event.key === 'ArrowLeft') {
        if (row.expanded) toggle(row, false);
        else move(rows.slice(0, at).map(r => r.depth).lastIndexOf(row.depth - 1));
    } else if (event.key === 'Enter' || event.key === ' ') activate(row, event);
    else if (event.key === 'a' && (event.ctrlKey || event.metaKey)) select(rows.map(r => r.key));
    else if (event.key === 'Escape') select([]);
    else if (event.key === 'ContextMenu' || (event.key === 'F10' && event.shiftKey)) {
        const box = rowNode(row.key).getBoundingClientRect();
        requestMenu(row.key, box.left + 40, box.bottom);
    } else return;
    event.preventDefault();
});

const DROP_TYPES = ['text/uri-list', 'application/vnd.code.uri-list', 'resourceurls', 'codefiles'];
function droppedUris(data) {
    for (const type of DROP_TYPES) {
        const value = data.getData(type);
        if (!value) continue;
        try {
            const list = JSON.parse(value);
            if (Array.isArray(list)) return list.map(String);
        } catch { }
        return value.split(/\\r?\\n/).filter(line => line && !line.startsWith('#'));
    }
    return [];
}
function markTarget(node) {
    for (const other of tree.querySelectorAll('.target')) if (other !== node) other.classList.remove('target');
    if (node) node.classList.add('target');
}
tree.addEventListener('dragstart', event => {
    const row = rowAt(event);
    if (!row) return;
    dragged = row.selected ? selectedKeys() : [row.key];
    const uris = rows.filter(r => r.uri && dragged.includes(r.key)).map(r => r.uri);
    event.dataTransfer.effectAllowed = 'copyMove';
    event.dataTransfer.setData(uris.length ? 'text/uri-list' : 'text/plain', uris.length ? uris.join('\\r\\n') : row.label);
});
tree.addEventListener('dragend', () => { dragged = undefined; markTarget(); });
tree.addEventListener('dragleave', event => { if (!tree.contains(event.relatedTarget)) markTarget(); });
tree.addEventListener('dragover', event => {
    if (!dragged && ![...event.dataTransfer.types].some(type => DROP_TYPES.includes(type.toLowerCase()))) return;
    event.preventDefault();
    markTarget(event.target.closest('.row'));
});
tree.addEventListener('drop', event => {
    event.preventDefault();
    markTarget();
    const row = rowAt(event);
    vscode.postMessage({ type: 'drop', keys: dragged || [], uris: dragged ? [] : droppedUris(event.dataTransfer), target: row && row.key });
    dragged = undefined;
});

byId('folder').append(svg('folder-opened'));
byId('folder').onclick = () => vscode.postMessage({ type: 'changeFolder' });
addEventListener('message', ({ data }) => {
    if (data.type === 'state') {
        const hadFocus = tree.contains(document.activeElement);
        const top = tree.scrollTop;
        rows = data.rows;
        byId('where').textContent = byId('where').title = data.folder + (data.description ? ' · ' + data.description : '');
        byId('toolbar').replaceChildren(...data.toolbar.map(item => {
            const button = iconButton(item.title, item.icon, () => vscode.postMessage({ type: 'run', command: item.command }));
            button.dataset.command = item.command;
            return button;
        }));
        tree.replaceChildren(...rows.map(renderRow));
        tree.scrollTop = top;
        if (indexOf(focusKey) < 0) focusKey = rows[0] && rows[0].key;
        const node = setFocus(focusKey);
        if (hadFocus && node) node.focus({ preventScroll: true });
    } else if (data.type === 'menu') {
        menu.replaceChildren(...menuItems(data.items, data.key));
        menu.hidden = data.items.length === 0;
        if (menu.hidden) return;
        placeMenu();
        menu.querySelector('button').focus();
    } else if (data.type === 'reveal') setFocus(data.key, true);
});
vscode.postMessage({ type: 'ready' });
`;

export function getPanelHtml(): string {
    const nonce = randomBytes(16).toString('hex');
    const changeFolder = I18n.getMessage('agents.panel.changeFolder');
    const title = I18n.getMessage('agents.panel.title');
    return `<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}';">
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<header><span id="where"></span><span id="toolbar"></span><button id="folder" class="icon" title="${changeFolder}" aria-label="${changeFolder}"></button></header>
<div id="tree" role="tree" aria-multiselectable="true" aria-label="${title}"></div>
<div id="menu" role="menu" hidden></div>
<script nonce="${nonce}">const ICONS = ${JSON.stringify(ICONS)};${SCRIPT}</script>
</body>
</html>`;
}
