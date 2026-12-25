/**
 * GroupMerge
 *
 * Three-way merge used when another window or an MCP server saved the same
 * config first: changes made on either side since the last common state survive.
 * When both sides changed the same value, the local change wins.
 */

import { isDeepStrictEqual } from 'util';
import { TempGroup } from '../types.js';

type Dict = Record<string, unknown>;

const isDict = (value: unknown): value is Dict =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Drops `undefined` fields so that an absent field equals an undefined one */
const plain = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function mergeFiles(base: string[], mine: string[], theirs: string[]): string[] {
  const removedByThem = new Set(base.filter(file => !theirs.includes(file)));
  const addedByThem = theirs.filter(file => !base.includes(file) && !mine.includes(file));
  return [...mine.filter(file => !removedByThem.has(file)), ...addedByThem];
}

/** Merges the fields of a group, or the per-file entries of `bookmarks` and `fileMeta` */
function mergeDict(base: Dict, mine: Dict, theirs: Dict): Dict {
  const result: Dict = {};
  for (const key of new Set([...Object.keys(theirs), ...Object.keys(mine)])) {
    const [b, m, t] = [base[key], mine[key], theirs[key]];
    let value = m;
    if (isDeepStrictEqual(m, b)) {
      value = t;
    } else if (!isDeepStrictEqual(t, b)) {
      if (key === 'files' && Array.isArray(m) && Array.isArray(t)) {
        value = mergeFiles(Array.isArray(b) ? b : [], m, t);
      } else if ((key === 'bookmarks' || key === 'fileMeta') && isDict(m) && isDict(t)) {
        value = mergeDict(isDict(b) ? b : {}, m, t);
      }
    }
    if (value !== undefined) result[key] = value;
  }
  return result;
}

export function mergeGroups(base: TempGroup[], mine: TempGroup[], theirs: TempGroup[]): TempGroup[] {
  const index = (groups: TempGroup[]) => new Map(plain(groups).map(group => [group.id, group]));
  const [baseById, mineById, theirsById] = [index(base), index(mine), index(theirs)];

  // Keep the order on disk unless the groups were reordered locally.
  const baseOrder = [...baseById.keys()].filter(id => mineById.has(id));
  const mineOrder = [...mineById.keys()].filter(id => baseById.has(id));
  const order = isDeepStrictEqual(baseOrder, mineOrder)
    ? [...theirsById.keys(), ...mineById.keys()]
    : [...mineById.keys(), ...theirsById.keys()];

  const merged = new Map<string, TempGroup>();
  for (const id of new Set(order)) {
    const [b, m, t] = [baseById.get(id), mineById.get(id), theirsById.get(id)];
    if (m && t) {
      merged.set(id, mergeDict({ ...b }, { ...m }, { ...t }) as unknown as TempGroup);
      continue;
    }
    // Present on one side only: new there, or deleted on the other side. A group that
    // was edited on one side and deleted on the other is kept.
    const remaining = (m ?? t)!;
    if (!b || !isDeepStrictEqual(remaining, b)) merged.set(id, remaining);
  }

  // A kept subgroup whose parent was deleted moves to the top level.
  return [...merged.values()].map(group => {
    if (!group.parentGroupId || merged.has(group.parentGroupId)) return group;
    const { parentGroupId: _deleted, ...rest } = group;
    return rest;
  });
}
