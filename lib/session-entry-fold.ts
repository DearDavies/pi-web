/**
 * What a fold reads of a live `SessionManager`: pi's public API, so a fake in
 * a test can stand in for it.
 */
export interface FoldableSession<E extends { id: string; parentId: string | null }> {
  getEntries(): readonly E[];
  getEntryCount(): number;
  getLeafEntry(): E | undefined;
  getEntry(id: string): E | undefined;
}

interface FoldCursor<E, S> {
  count: number;
  last: E | undefined;
  state: S;
}

/**
 * The entries appended after `last`, in file order, when the session only grew
 * by `added` entries along its leaf: walking up from the leaf, `added` steps
 * must land on `last` itself (the same object, so a reloaded file never
 * matches). Anything else (a branch moved the leaf, a rewrite) is undefined.
 * pi appends only under the leaf and a parent is always older than its child,
 * so those steps are exactly the new entries.
 */
function appendedAlongLeaf<E extends { id: string; parentId: string | null }>(
  session: FoldableSession<E>,
  last: E | undefined,
  added: number,
): E[] | undefined {
  if (added === 0) return !last || session.getEntry(last.id) === last ? [] : undefined;
  const fresh: E[] = [];
  let current = session.getLeafEntry();
  while (current && fresh.length < added) {
    fresh.push(current);
    current = current.parentId ? session.getEntry(current.parentId) : undefined;
  }
  return fresh.length === added && current === last ? fresh.reverse() : undefined;
}

/**
 * `step` over every entry of a live session in file order, kept per session in
 * `cursors` and carried on over only the entries appended since. A run appends
 * an entry per model step and status reads poll throughout, so a fold over the
 * whole history on each read grows with the session; this one reads only what
 * is new (a few `getEntry()` calls) and recomputes when the history changed
 * any other way. `state` is the cache's own: callers only read it.
 */
export function foldSessionEntries<E extends { id: string; parentId: string | null }, S>(
  session: FoldableSession<E>,
  cursors: WeakMap<object, FoldCursor<E, S>>,
  initial: () => S,
  step: (state: S, entry: E) => void,
): S {
  const count = session.getEntryCount();
  const cursor = cursors.get(session);
  if (cursor && count >= cursor.count) {
    const fresh = appendedAlongLeaf(session, cursor.last, count - cursor.count);
    if (fresh) {
      for (const entry of fresh) step(cursor.state, entry);
      cursor.count = count;
      cursor.last = fresh.at(-1) ?? cursor.last;
      return cursor.state;
    }
  }
  const entries = session.getEntries();
  const state = initial();
  for (const entry of entries) step(state, entry);
  cursors.set(session, { count: entries.length, last: entries.at(-1), state });
  return state;
}

/**
 * `compute()` once per state of a session: reused while the entry count and
 * the leaf entry (the object, which a reloaded file replaces) stay the same,
 * with the same `extra` keys. Entries are only appended, so those name the
 * entries and the branch a read sees.
 */
export function memoBySessionState<T>(
  session: { getEntryCount(): number; getLeafEntry(): unknown },
  memos: WeakMap<object, { key: readonly unknown[]; value: T }>,
  extra: readonly unknown[],
  compute: () => T,
): T {
  const key = [session.getEntryCount(), session.getLeafEntry(), ...extra];
  const memo = memos.get(session);
  if (memo && memo.key.length === key.length && memo.key.every((part, index) => part === key[index])) return memo.value;
  const value = compute();
  memos.set(session, { key, value });
  return value;
}

/** What `memoAcrossAppends()` keeps per session: the value, and the state of the session it is for. */
export interface AppendMemo<E, T> {
  key: readonly unknown[];
  count: number;
  leaf: E | undefined;
  value: T;
}

/** `extend` could not carry the value over what was appended: compute it again. */
export const RECOMPUTE = Symbol("recompute");

/**
 * `compute()` once per state of a session, like `memoBySessionState()`, but a
 * state that only appended under the leaf the value was computed at (a run's
 * steps, a rename) is carried on by `extend(value, appended)` over just the new
 * entries, in file order. `extend` answers `RECOMPUTE` for what it cannot
 * follow (a compaction, a label); a moved leaf or a reloaded file recomputes
 * anyway. What depends on the branch, not only on every entry, needs this rather
 * than a fold: the walk must land on the leaf itself, not on the last entry.
 */
export function memoAcrossAppends<E extends { id: string; parentId: string | null }, T>(
  session: FoldableSession<E>,
  memos: WeakMap<object, AppendMemo<E, T>>,
  extra: readonly unknown[],
  compute: () => T,
  extend: (value: T, appended: readonly E[]) => T | typeof RECOMPUTE,
): T {
  const count = session.getEntryCount();
  const leaf = session.getLeafEntry();
  const memo = memos.get(session);
  if (memo && memo.key.length === extra.length && memo.key.every((part, index) => part === extra[index])) {
    if (memo.count === count && memo.leaf === leaf) return memo.value;
    const appended = memo.leaf && count > memo.count ? appendedAlongLeaf(session, memo.leaf, count - memo.count) : undefined;
    const value = appended ? extend(memo.value, appended) : RECOMPUTE;
    if (value !== RECOMPUTE) {
      memo.count = count;
      memo.leaf = leaf;
      memo.value = value;
      return value;
    }
  }
  const value = compute();
  memos.set(session, { key: extra, count, leaf, value });
  return value;
}
