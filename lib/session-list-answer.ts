import { randomUUID } from "node:crypto";
import { listChangeOf, splicedRange, type Splice } from "./list-splices";
import type { SessionInfo } from "./types";

// GET /api/sessions without redoing the whole catalogue per page and per version bump. Each row
// is serialised once per object (the cached list keeps its rows for a generation), and the last
// answers are kept as id → JSON lists under a token, so a page that names the answer it holds
// (`?since=<token>`) gets only the rows that changed and the ids that left. Every run's end bumps
// the version, so every open page reloaded the whole list (2.6 MB for 2,400 sessions) each time.
// A list made from the one before it by splices (lib/list-splices.ts) is answered from those:
// its answer and its difference from a kept one cost what changed, not the 16,000 rows.

const ANSWERS_KEPT = 16;

export interface SessionListAnswer {
  /** `<process>.<n>`: a restarted server knows none of the tokens its pages hold. */
  token: string;
  /** Row ids and their JSON, in list order. */
  ids: string[];
  jsons: string[];
  /** The list answered, whose splices the next list may carry: the newest answer's only. */
  source?: readonly SessionInfo[];
  /** The answer this one was spliced from, and every id those splices took out or put in. */
  base?: SessionListAnswer;
  touched?: ReadonlySet<string>;
  /**
   * True when an id was in the list twice: as before, the answer holds it once, at its first
   * place with its last row, and no splice applies to it.
   */
  duplicated?: boolean;
  /** Row JSON by id, built when a whole comparison needs it. */
  index?: Map<string, string>;
  /** The rows as one JSON array, built for the first page that needs them all. */
  array?: string;
}

declare global {
  var __piSessionListAnswers: { epoch: string; count: number; kept: SessionListAnswer[] } | undefined;
}

function answers() {
  return globalThis.__piSessionListAnswers ??= { epoch: randomUUID().slice(0, 8), count: 0, kept: [] };
}

function indexOf(answer: SessionListAnswer): Map<string, string> {
  if (!answer.index) {
    answer.index = new Map();
    for (let i = 0; i < answer.ids.length; i++) answer.index.set(answer.ids[i], answer.jsons[i]);
  }
  return answer.index;
}

const rowJson = new WeakMap<SessionInfo, string>();

/**
 * A row's JSON, as the newest answer holds it when equal: one copy of each unchanged row's JSON.
 * `few`: only a few rows are new, so they are looked up in the answer's list, not in a map of it.
 */
function serialise(session: SessionInfo, latest: SessionListAnswer | undefined, few = false): string {
  let json = JSON.stringify(session);
  // A rebuilt list has new row objects: keep one copy of each unchanged row's JSON.
  let previous: string | undefined;
  if (latest && few) {
    const at = latest.ids.indexOf(session.id);
    if (at !== -1) previous = latest.jsons[at];
  } else if (latest) previous = indexOf(latest).get(session.id);
  if (previous === json) json = previous;
  rowJson.set(session, json);
  return json;
}

function jsonOf(session: SessionInfo, latest: SessionListAnswer | undefined, few = false): string {
  return rowJson.get(session) ?? serialise(session, latest, few);
}

/** How long serialiseNewRows() runs before it lets other requests in. */
const SLICE_MS = 8;

/**
 * Serialise the rows no answer has seen yet, a slice at a time: after a
 * restart every row is new, and 16,000 of them took ~30 ms in one go. A list
 * spliced from the one the newest answer holds has only its new rows looked at.
 */
export async function serialiseNewRows(sessions: readonly SessionInfo[]): Promise<void> {
  const latest = answers().kept.at(-1);
  const change = listChangeOf(sessions);
  if (latest && change && change.previous === latest.source) {
    for (const splice of change.splices) for (const session of splice.insert) jsonOf(session, latest, true);
    return;
  }
  let sliceStart = performance.now();
  for (let index = 0; index < sessions.length; index++) {
    const session = sessions[index];
    if (rowJson.has(session)) continue;
    serialise(session, answers().kept.at(-1));
    if (performance.now() - sliceStart > SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = performance.now();
    }
  }
}

function keep(answer: SessionListAnswer): SessionListAnswer {
  const state = answers();
  // Only the newest answer is sent whole, or spliced into the next; the older ones are compared against.
  const latest = state.kept.at(-1);
  if (latest) {
    delete latest.array;
    delete latest.source;
  }
  state.kept.push(answer);
  if (state.kept.length > ANSWERS_KEPT) {
    state.kept.shift();
    // What is no longer kept is never compared against: let it go.
    delete state.kept[0].base;
    delete state.kept[0].touched;
  }
  return answer;
}

/** The answer for this list: the last one again while every row and its place are the same. */
export function sessionListAnswer(sessions: readonly SessionInfo[]): SessionListAnswer {
  const state = answers();
  const latest = state.kept.at(-1);
  const change = listChangeOf(sessions);
  if (latest && !latest.duplicated && change && change.previous === latest.source) {
    const spliced = splicedAnswer(latest, change.splices);
    if (spliced) {
      const { ids, jsons, touched } = spliced;
      // Outside the range the splices reached, the lists are the same.
      const { start, end } = splicedRange(change.splices, latest.ids.length);
      let same = ids.length === latest.ids.length;
      for (let i = start; same && i < end; i++) same = ids[i] === latest.ids[i] && jsons[i] === latest.jsons[i];
      if (same) {
        latest.source = sessions;
        return latest;
      }
      return keep({ token: `${state.epoch}.${++state.count}`, ids, jsons, source: sessions, base: latest, touched });
    }
  }
  const ids: string[] = [];
  const jsons: string[] = [];
  const at = new Map<string, number>();
  let duplicated = false;
  for (const session of sessions) {
    const json = jsonOf(session, latest);
    const place = at.get(session.id);
    if (place !== undefined) {
      jsons[place] = json;
      duplicated = true;
      continue;
    }
    at.set(session.id, ids.length);
    ids.push(session.id);
    jsons.push(json);
  }
  let same = !duplicated && latest?.ids.length === ids.length;
  for (let i = 0; same && i < ids.length; i++) same = latest?.ids[i] === ids[i] && latest?.jsons[i] === jsons[i];
  if (same && latest) {
    latest.source = sessions;
    return latest;
  }
  return keep({ token: `${state.epoch}.${++state.count}`, ids, jsons, source: sessions, ...(duplicated ? { duplicated } : {}) });
}

/**
 * `latest`'s rows with the list's splices applied, and the ids they took out or put in; null when
 * a row it puts in has an id the list holds already (the whole build keeps it once).
 */
function splicedAnswer(latest: SessionListAnswer, splices: readonly Splice<SessionInfo>[]) {
  const ids = latest.ids.slice();
  const jsons = latest.jsons.slice();
  const touched = new Set<string>();
  for (const { index, remove, insert } of splices) {
    for (const id of ids.splice(index, remove)) touched.add(id);
    jsons.splice(index, remove);
    for (const session of insert) {
      if (ids.includes(session.id)) return null;
      touched.add(session.id);
    }
    ids.splice(index, 0, ...insert.map((session) => session.id));
    jsons.splice(index, 0, ...insert.map((session) => jsonOf(session, latest, true)));
  }
  return { ids, jsons, touched };
}

/** What a response carries of an answer. Without `removed`, `array` is the whole list. */
export interface SessionListRows {
  /** The `sessions` array as JSON. */
  array: string;
  /** Against an answer the page holds: the ids that left since. */
  removed?: string[];
  /** The id each row of `array` comes right after in the list, null for the first. */
  after?: (string | null)[];
}

/**
 * The ids the splices between `held` and `answer` touched, when `answer` was
 * spliced from it one answer at a time; undefined when it was not.
 */
function touchedSince(answer: SessionListAnswer, held: SessionListAnswer): Set<string> | undefined {
  const touched = new Set<string>();
  for (let at: SessionListAnswer | undefined = answer; at !== held; at = at.base) {
    if (!at?.touched) return undefined;
    for (const id of at.touched) touched.add(id);
  }
  return touched;
}

/**
 * sessionListRows() for an answer spliced from `held`, with the same result:
 * every row the splices did not touch is the same row, in the same order among
 * the untouched ones, so only the touched ids are looked up. Null when the
 * kept rows changed places (the whole list). Neither list holds an id twice.
 */
function splicedRows(answer: SessionListAnswer, held: SessionListAnswer, touched: ReadonlySet<string>): SessionListRows | null {
  const heldAt = new Map<string, number>();
  const nowAt = new Map<string, number>();
  for (const id of touched) {
    const before = held.ids.indexOf(id);
    const now = answer.ids.indexOf(id);
    if (before !== -1) heldAt.set(id, before);
    if (now !== -1) nowAt.set(id, now);
  }
  // A row is kept when its JSON is the one the page holds: every untouched row, and a touched one
  // whose splices left it as it was.
  const keptTouched = new Set<string>();
  for (const [id, now] of nowAt) {
    const before = heldAt.get(id);
    if (before !== undefined && held.jsons[before] === answer.jsons[now]) keptTouched.add(id);
  }
  const isKept = (id: string) => !touched.has(id) || keptTouched.has(id);
  // The kept row before `index`, or null: the rows skipped on the way are all touched ones.
  const keptBefore = (ids: readonly string[], index: number) => {
    for (let i = index - 1; i >= 0; i--) if (isKept(ids[i])) return ids[i];
    return null;
  };
  // The kept rows are in the page's order exactly when each touched one has the same kept row
  // before it in both lists: the untouched ones keep their order, and where each touched one goes
  // among them follows from what it comes after.
  for (const id of keptTouched) {
    if (keptBefore(held.ids, heldAt.get(id)!) !== keptBefore(answer.ids, nowAt.get(id)!)) return null;
  }
  const removed = [...heldAt].filter(([id]) => !nowAt.has(id)).sort((a, b) => a[1] - b[1]).map(([id]) => id);
  const changed = [...nowAt].filter(([id]) => !keptTouched.has(id)).sort((a, b) => a[1] - b[1]);
  return {
    array: `[${changed.map(([, index]) => answer.jsons[index]).join(",")}]`,
    removed,
    after: changed.map(([, index]) => (index > 0 ? answer.ids[index - 1] : null)),
  };
}

/**
 * Against a kept answer the page holds, only the rows added or changed since then, each with the
 * row before it: the page has the server's order without a sort rule of its own, which equal times
 * would need to repeat exactly (the scanner orders those by mtime and file name). Rows that
 * changed places among themselves get the whole list.
 */
export function sessionListRows(answer: SessionListAnswer, since: string | null): SessionListRows {
  const held = since ? answers().kept.find((kept) => kept.token === since) : undefined;
  const whole = () => ({ array: answer.array ??= `[${answer.jsons.join(",")}]` });
  if (!held) return whole();
  const touched = touchedSince(answer, held);
  if (touched) return splicedRows(answer, held, touched) ?? whole();
  const now = indexOf(answer);
  const before = indexOf(held);
  const removed: string[] = [];
  const kept: string[] = [];
  for (const [id, json] of before) {
    const current = now.get(id);
    if (current === undefined) removed.push(id);
    else if (current === json) kept.push(id);
  }
  const changed: string[] = [];
  const after: (string | null)[] = [];
  let previous: string | null = null;
  let place = 0;
  for (const [id, json] of now) {
    if (before.get(id) !== json) {
      changed.push(json);
      after.push(previous);
    } else if (kept[place++] !== id) return whole();
    previous = id;
  }
  return { array: `[${changed.join(",")}]`, removed, after };
}
