import type { Profile, Snapshot } from './types';

function sameData(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left).filter((k) => left[k] !== undefined);
  return keys.length === Object.keys(right).filter((k) => right[k] !== undefined).length &&
    keys.every((k) => sameData(left[k], right[k]));
}

/** Everything rollback restores. Compare changes per mod separately from profile rules and memberships. */
export function snapshotDiff(snapshot: Snapshot, profile: Profile) {
  const before = snapshot.mods;
  const after = profile.mods;
  const added = Object.keys(after).filter((key) => !before[key]);
  const removed = Object.keys(before).filter((key) => !after[key]);
  const changed = Object.keys(before).filter((key) => after[key] && !sameData(before[key], after[key]));
  const rules = !sameData(snapshot.rules, profile.rules);
  const collections = !sameData(snapshot.collections, profile.collections);
  return { added, removed, changed, rules, collections };
}
