import { evaluateWhen, getMenu, Manifest, MenuItem } from '../../panelMenu';

const manifest: Manifest = jest.requireActual('../../../package.json');
const context = (viewItem: string, more = {}) => ({ view: 'virtualTabsView', viewItem, ...more });
const commands = (items: MenuItem[]): string[] => items.flatMap(i => i.children ? commands(i.children) : i.command ?? []);

describe('evaluateWhen', () => {
    test.each([
        [undefined, true], ['a', true], ['missing', false], ['!missing', true], ['!a', false],
        ['a && missing', false], ['a || missing', true], ['missing && a || a', true], ['a && (missing || a)', true],
        ['!(a && missing)', true], ["kind == file", true], ["kind == 'file'", true], ['kind == folder', false],
        ['kind != folder', true], ['missing != folder', true], ['kind =~ /^fi.*/', true], ['kind =~ /^FI/i', true],
        ['kind =~ /folder/', false], ['missing =~ /undefined/', false]
    ])('%s is %s', (when, expected) => {
        expect(evaluateWhen(when, { a: true, kind: 'file' })).toBe(expected);
    });

    test('rejects what it does not support instead of guessing', () => {
        for (const when of ['a >= 1', '(a', 'a b', 'kind in list', '&& a']) {
            expect(() => evaluateWhen(when, { a: true })).toThrow('Unsupported when clause');
        }
    });

    test('supports every condition of the sidebar menus', () => {
        const { menus, submenus = [] } = manifest.contributes;
        for (const id of ['view/title', 'view/item/context', ...submenus.map(s => s.id)]) {
            for (const { when } of menus[id]) expect(() => evaluateWhen(when, {})).not.toThrow();
        }
    });
});

describe('getMenu', () => {
    const own: Manifest = {
        contributes: {
            commands: ['a', 'b', 'c', 'd'].map(command => ({ command, title: command.toUpperCase(), icon: `$(icon-${command})` })),
            submenus: [{ id: 'sub', label: 'More' }, { id: 'empty', label: 'Empty' }],
            menus: {
                menu: [
                    { command: 'a', group: '2_x@2' }, { command: 'b', group: '2_x@1' }, { command: 'c', group: '1_x@1', when: 'viewItem == file' },
                    { command: 'd', group: 'inline@1' }, { submenu: 'sub', group: '3_x' }, { submenu: 'empty', group: '4_x' }
                ],
                sub: [{ command: 'd' }], empty: [{ command: 'a', when: 'never' }]
            }
        }
    };

    test('sorts by group and order, separates groups, and leaves out empty submenus', () => {
        expect(getMenu(own, 'menu', [{ viewItem: 'file' }]).map(i => i.separator ? '-' : i.title)).toEqual(['C', '-', 'B', 'A', '-', 'More']);
        expect(getMenu(own, 'menu', [{}], true)).toEqual([{ title: 'D', command: 'd', icon: 'icon-d' }]);
    });

    test('offers only what applies to every selected item', () => {
        expect(getMenu(own, 'menu', [{ viewItem: 'file' }, { viewItem: 'group' }]).map(i => i.title)).not.toContain('C');
    });

    test('has the sidebar entries for groups and files', () => {
        const groupMenu = commands(getMenu(manifest, 'view/item/context', [context('virtualTabsGroup')]));
        expect(groupMenu).toEqual(expect.arrayContaining(['virtualTabs.addFiles', 'virtualTabs.sortByName', 'virtualTabs.copyRelativePath']));
        expect(groupMenu).not.toContain('virtualTabs.deleteFile');
        const fileMenu = commands(getMenu(manifest, 'view/item/context', [context('virtualTabsFileCustom', { 'virtualTabs:hasFileSelected': true })]));
        expect(fileMenu).toEqual(expect.arrayContaining(['revealFileInOS', 'virtualTabs.deleteFile', 'virtualTabs.openSelectedFiles']));
    });

    test('every button of the sidebar has an icon that the panel can draw', () => {
        const html = jest.requireActual('fs').readFileSync('src/groupsPanelHtml.ts', 'utf8');
        const { menus } = manifest.contributes;
        const buttons = [...menus['view/title'], ...menus['view/item/context'].filter(m => m.group?.startsWith('inline'))];
        for (const { command } of buttons) {
            const icon = manifest.contributes.commands.find(c => c.command === command)?.icon;
            expect(html).toContain(`'${/^\$\((.+)\)$/.exec(icon ?? '')?.[1]}':`);
        }
    });
});
