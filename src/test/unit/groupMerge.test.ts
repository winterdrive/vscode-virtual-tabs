import { mergeGroups } from '../../core/GroupMerge';
import type { TempGroup } from '../../types';

const group = (id: string, extra: Partial<TempGroup> = {}): TempGroup => ({ id, name: id, files: [], ...extra });

describe('mergeGroups', () => {
    test('keeps groups added on both sides', () => {
        const base = [group('a')];
        const merged = mergeGroups(base, [group('a'), group('mine')], [group('a'), group('theirs')]);
        expect(merged.map(g => g.id).sort()).toEqual(['a', 'mine', 'theirs']);
    });

    test('combines a local rename with files added and removed elsewhere', () => {
        const base = [group('a', { files: ['1', '2'] })];
        const mine = [group('a', { name: 'Renamed', files: ['1', '2', '3'] })];
        const theirs = [group('a', { files: ['2', '4'] })];
        expect(mergeGroups(base, mine, theirs)).toEqual([group('a', { name: 'Renamed', files: ['2', '3', '4'] })]);
    });

    test('the local value wins when both sides changed the same field', () => {
        const merged = mergeGroups([group('a')], [group('a', { name: 'mine' })], [group('a', { name: 'theirs' })]);
        expect(merged[0].name).toBe('mine');
    });

    test('deletes a group removed on one side, but keeps it if the other side edited it', () => {
        const base = [group('a'), group('b'), group('c')];
        const mine = [group('b'), group('c', { name: 'edited' })];
        const theirs = [group('a'), group('b')];
        expect(mergeGroups(base, mine, theirs).map(g => g.id)).toEqual(['b', 'c']);
    });

    test('moves a kept subgroup to the top level when its parent was deleted', () => {
        const base = [group('parent')];
        const merged = mergeGroups(base, [group('parent'), group('child', { parentGroupId: 'parent' })], []);
        expect(merged).toEqual([group('child')]);
    });

    test('merges bookmarks and file metadata per file', () => {
        const bookmark = (id: string) => [{ id, line: 1, label: id, created: 0 }];
        const merged = mergeGroups(
            [group('a')],
            [group('a', { bookmarks: { x: bookmark('x') }, fileMeta: { x: { label: 'X' } } })],
            [group('a', { bookmarks: { y: bookmark('y') }, fileMeta: { y: { label: 'Y' } } })]
        );
        expect(Object.keys(merged[0].bookmarks!).sort()).toEqual(['x', 'y']);
        expect(merged[0].fileMeta).toEqual({ x: { label: 'X' }, y: { label: 'Y' } });
    });

    test('keeps a local reordering', () => {
        const base = [group('a'), group('b')];
        const merged = mergeGroups(base, [group('b'), group('a')], [group('a'), group('b'), group('c')]);
        expect(merged.map(g => g.id)).toEqual(['b', 'a', 'c']);
    });
});
