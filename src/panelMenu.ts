/**
 * Reads the menus that package.json contributes to the sidebar, so that the panel in the
 * Agents Window offers the same entries under the same conditions without a second list.
 */
export type MenuContext = Record<string, unknown>;

interface MenuEntry { command?: string; submenu?: string; when?: string; group?: string }
export interface Manifest {
    contributes: {
        commands: Array<{ command: string; title: string; icon?: string }>;
        submenus?: Array<{ id: string; label: string }>;
        menus: Record<string, MenuEntry[]>;
    };
}
export interface MenuItem { title: string; command?: string; icon?: string; children?: MenuItem[]; separator?: boolean }

const TOKEN = /\s*(=~|&&|\|\||==|!=|!|\(|\)|\/(?:\\.|[^/\\])+\/[a-z]*|'[^']*'|[\w:.-]+)/y;

/** Evaluates a VS Code "when" clause made of !, &&, ||, parentheses, ==, != and =~. */
export function evaluateWhen(when: string | undefined, context: MenuContext): boolean {
    if (!when) return true;
    const tokens: string[] = [];
    TOKEN.lastIndex = 0;
    while (TOKEN.lastIndex < when.trimEnd().length) {
        const match = TOKEN.exec(when);
        if (!match) throw new Error(`Unsupported when clause: ${when}`);
        tokens.push(match[1]);
    }

    let position = 0;
    const accept = (token: string) => tokens[position] === token && ++position > 0;
    const or = (): boolean => {
        let result = and();
        while (accept('||')) result = and() || result;
        return result;
    };
    const and = (): boolean => {
        let result = not();
        while (accept('&&')) result = not() && result;
        return result;
    };
    const not = (): boolean => {
        if (accept('!')) return !not();
        if (accept('(')) {
            const result = or();
            if (!accept(')')) throw new Error(`Unsupported when clause: ${when}`);
            return result;
        }
        const key = tokens[position++];
        if (!key || !/^[\w:.-]+$/.test(key)) throw new Error(`Unsupported when clause: ${when}`);
        if (accept('==')) return String(context[key]) === unquote(tokens[position++]);
        if (accept('!=')) return String(context[key]) !== unquote(tokens[position++]);
        if (accept('=~')) {
            const [, source, flags] = /^\/(.*)\/([a-z]*)$/.exec(tokens[position++])!;
            return new RegExp(source, flags).test(String(context[key] ?? ''));
        }
        return key === 'true' || !!context[key];
    };
    const result = or();
    if (position !== tokens.length) throw new Error(`Unsupported when clause: ${when}`);
    return result;
}

function unquote(value: string | undefined): string | undefined {
    return value?.replace(/^'(.*)'$/, '$1');
}

/**
 * The visible entries of a menu in VS Code's order: only the "inline" ones, or all others with separators.
 * With several contexts (one per selected item), only the entries that apply to all of them, as in a tree view.
 */
export function getMenu(manifest: Manifest, menuId: string, contexts: MenuContext[], inline = false): MenuItem[] {
    const { commands, submenus = [], menus } = manifest.contributes;
    const entries = (menus[menuId] ?? []).map(entry => {
        const [group, order] = (entry.group ?? '').split('@');
        return { entry, group, order: Number(order ?? 0) };
    }).filter(({ entry, group }) => (group === 'inline') === inline && contexts.every(context => evaluateWhen(entry.when, context)));
    const rank = (group: string) => group === 'navigation' ? '' : group || '\uffff';
    entries.sort((a, b) => rank(a.group).localeCompare(rank(b.group)) || a.order - b.order);

    const items: MenuItem[] = [];
    let previousGroup: string | undefined;
    for (const { entry, group } of entries) {
        let item: MenuItem;
        if (entry.submenu) {
            const children = getMenu(manifest, entry.submenu, contexts);
            if (children.length === 0) continue;
            item = { title: submenus.find(s => s.id === entry.submenu)?.label ?? entry.submenu, children };
        } else {
            const command = commands.find(c => c.command === entry.command);
            item = { title: command?.title ?? entry.command!, command: entry.command, icon: /^\$\((.+)\)$/.exec(command?.icon ?? '')?.[1] };
        }
        if (previousGroup !== undefined && previousGroup !== group) items.push({ title: '', separator: true });
        previousGroup = group;
        items.push(item);
    }
    return items;
}

export function menuHasCommand(items: MenuItem[], command: string): boolean {
    return items.some(item => item.command === command || (item.children && menuHasCommand(item.children, command)));
}
