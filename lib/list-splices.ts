// How one version of a long list came from the one before it, so each step from the session
// scan to the list answer redoes only the rows that changed. A run's end changes one row of
// 16,000; every step mapping, sorting, serialising and diffing all of them again cost ~25 ms of
// blocked event loop per list request. A step that cannot follow the splices (no recorded
// change, or one against another list) recomputes from the whole list.

/** At `index` of the list as the splices before it left it, take `remove` items out and put `insert` in. */
export interface Splice<T> {
  index: number;
  remove: number;
  insert: readonly T[];
}

export interface ListChange<T> {
  previous: readonly T[];
  splices: readonly Splice<T>[];
}

/**
 * By the list each change made; dropped with the list. The list before it is
 * held weakly: a strong one would keep every earlier list of a long run alive,
 * each holding the next older one. One that is gone is no one's list any more.
 */
const changes = new WeakMap<readonly unknown[], { previous: WeakRef<readonly unknown[]>; splices: readonly Splice<unknown>[] }>();

export function recordListChange<T>(next: readonly T[], previous: readonly T[], splices: readonly Splice<T>[]): void {
  changes.set(next, { previous: new WeakRef(previous), splices });
}

/** How `next` came from the list before it, when the step that made it recorded that and that list is still held. */
export function listChangeOf<T>(next: readonly T[]): ListChange<T> | undefined {
  const change = changes.get(next);
  const previous = change?.previous.deref();
  return change && previous ? { previous: previous as readonly T[], splices: change.splices as readonly Splice<T>[] } : undefined;
}

/**
 * `base` with `splices` applied, their inserted items mapped, and what that
 * took out. `base` is left as it is.
 */
export function applySplices<T, U>(
  base: readonly U[],
  splices: readonly Splice<T>[],
  map: (item: T) => U,
): { next: U[]; splices: Splice<U>[]; removed: U[] } {
  const next = base.slice();
  const mapped: Splice<U>[] = [];
  const removed: U[] = [];
  for (const { index, remove, insert } of splices) {
    const items = insert.map(map);
    removed.push(...next.splice(index, remove, ...items));
    mapped.push({ index, remove, insert: items });
  }
  return { next, splices: mapped, removed };
}

/**
 * Where a list of `length` items can differ from itself after `splices`: from
 * `start` up to, not including, `end`, in the new list. Before `start` no
 * splice reached; after `end` are the items every splice left behind it, which
 * keep their distance from the list's end.
 */
export function splicedRange(splices: readonly Splice<unknown>[], length: number): { start: number; end: number } {
  let start = length;
  let current = length;
  let tail = length;
  for (const { index, remove, insert } of splices) {
    start = Math.min(start, index);
    current += insert.length - remove;
    tail = Math.min(tail, current - index - insert.length);
  }
  return { start, end: Math.max(start, current - tail) };
}
