import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { sessionListAnswer, sessionListRows } = await jiti.import("./session-list-answer.ts");

const row = (id, overrides = {}) => ({
  path: `/s/${id}.jsonl`, id, cwd: "/p", created: "2026-01-01T00:00:00.000Z",
  modified: "2026-01-02T00:00:00.000Z", messageCount: 1, firstMessage: id, transient: false, ...overrides,
});
const parse = ({ array, removed, after }) => ({ rows: JSON.parse(array), removed, after });

function fresh(t) {
  const previous = globalThis.__piSessionListAnswers;
  globalThis.__piSessionListAnswers = undefined;
  t.after(() => { globalThis.__piSessionListAnswers = previous; });
}

function countStringify(t) {
  const original = JSON.stringify;
  const counter = { calls: 0 };
  JSON.stringify = (...args) => { counter.calls += 1; return original(...args); };
  t.after(() => { JSON.stringify = original; });
  return counter;
}

test("the same list is the same answer, its rows serialised once", (t) => {
  fresh(t);
  const list = Array.from({ length: 2000 }, (_, i) => row(`s${i}`));
  const first = sessionListAnswer(list);
  const counter = countStringify(t);
  for (let i = 0; i < 50; i++) assert.equal(sessionListAnswer([...list]), first);
  assert.equal(counter.calls, 0, "no row is serialised again for a list it already answered");
  // A rebuilt list (new row objects, the same content) keeps the token too.
  assert.equal(sessionListAnswer(list.map((session) => ({ ...session }))), first);
  assert.equal(counter.calls, 2000, "a rebuild serialises each row once");
});

test("only the newest answer keeps the whole list as text", (t) => {
  fresh(t);
  const answers = ["a", "b", "c"].map((id, index) => {
    const answer = sessionListAnswer(Array.from({ length: index + 1 }, (_, i) => row(`${id}${i}`)));
    sessionListRows(answer, null);
    return answer;
  });
  assert.deepEqual(answers.map((answer) => Boolean(answer.array)), [false, false, true]);
  assert.equal(JSON.parse(sessionListRows(answers[0], null).array).length, 1, "an older one is put together again");
});

test("a page that names its answer gets the rows that changed and the ids that left", (t) => {
  fresh(t);
  const a = row("a"), b = row("b"), c = row("c");
  const held = sessionListAnswer([a, b, c]);
  const changedB = { ...b, messageCount: 2 };
  const d = row("d");
  const now = sessionListAnswer([d, changedB, a]);
  assert.notEqual(now.token, held.token);
  assert.deepEqual(parse(sessionListRows(now, held.token)), { rows: [d, changedB], removed: ["c"], after: [null, "d"] });
  // Its own token: nothing changed.
  assert.deepEqual(parse(sessionListRows(now, now.token)), { rows: [], removed: [], after: [] });
  // A page without `since`, or with one the server never gave, gets the whole list.
  assert.deepEqual(parse(sessionListRows(now, null)), { rows: [d, changedB, a], removed: undefined, after: undefined });
  assert.deepEqual(parse(sessionListRows(now, "elsewhere.1")), { rows: [d, changedB, a], removed: undefined, after: undefined });
});

test("two pages at different answers each get their own difference", (t) => {
  fresh(t);
  const a = row("a");
  const first = sessionListAnswer([a]);
  const b = row("b");
  const second = sessionListAnswer([b, a]);
  const a2 = { ...a, name: "renamed" };
  const third = sessionListAnswer([b, a2]);
  assert.deepEqual(parse(sessionListRows(third, first.token)), { rows: [b, a2], removed: [], after: [null, "b"] });
  assert.deepEqual(parse(sessionListRows(third, second.token)), { rows: [a2], removed: [], after: ["b"] });
});

test("a moved row is a new answer, and old or restarted tokens get the whole list", (t) => {
  fresh(t);
  const a = row("a"), b = row("b");
  const held = sessionListAnswer([a, b]);
  const swapped = sessionListAnswer([b, a]);
  assert.notEqual(swapped.token, held.token, "the order is part of the answer");
  assert.deepEqual(parse(sessionListRows(swapped, held.token)).rows, [b, a], "unchanged rows that changed places: the whole list");
  for (let i = 0; i < 20; i++) sessionListAnswer([row(`n${i}`)]);
  const now = sessionListAnswer([a]);
  assert.equal(sessionListRows(now, held.token).removed, undefined, "an answer no longer kept");
  // A restarted server: a new process id, so no token of the old one matches.
  globalThis.__piSessionListAnswers = undefined;
  const restarted = sessionListAnswer([a]);
  assert.notEqual(restarted.token.split(".")[0], now.token.split(".")[0]);
  assert.equal(sessionListRows(restarted, now.token).removed, undefined);
});

test("a page that applies differences holds the server's list in the server's order, equal times included", async (t) => {
  fresh(t);
  const { applyCatalogAnswer } = await jiti.import("../components/session-catalog-helpers.ts");
  let seed = 7;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let list = Array.from({ length: 30 }, (_, i) => row(`s${i}`));
  let next = 30;
  const pages = Array.from({ length: 3 }, () => ({ token: null, sessions: [] }));
  let differences = 0;
  for (let step = 0; step < 600; step++) {
    const at = random(list.length);
    const kind = random(5);
    if (kind === 0) list.splice(at, 1);
    else if (kind === 1) list.splice(at, 0, row(`s${next++}`));
    else if (kind === 2) list[at] = { ...list[at], messageCount: step };
    // To the top, as a session that ran, among rows with the same time.
    else if (kind === 3) list.unshift({ ...list.splice(at, 1)[0], name: `n${step}` });
    else list = [...list.slice(at), ...list.slice(0, at)];
    const page = pages[random(pages.length)];
    const answer = sessionListAnswer(list);
    const { rows, removed, after } = parse(sessionListRows(answer, page.token));
    if (removed) differences += 1;
    page.sessions = applyCatalogAnswer(page.sessions, rows, removed && { removedIds: removed, afterIds: after });
    page.token = answer.token;
    assert.deepEqual(page.sessions, list, `step ${step}`);
  }
  assert.ok(differences > 200, `${differences} differences`);
});

test("a list made by splices gets the answers and differences the whole comparison gives", async () => {
  const { recordListChange } = await jiti.import("./list-splices.ts");
  const saved = globalThis.__piSessionListAnswers;
  // Two answer states: one fed the splices, one only the lists.
  const states = { spliced: undefined, whole: undefined };
  const inState = (name, run) => {
    globalThis.__piSessionListAnswers = states[name];
    try { return run(); } finally { states[name] = globalThis.__piSessionListAnswers; }
  };
  let seed = 11;
  const random = (n) => (seed = (seed * 48271) % 2147483647) % n;
  let list = Array.from({ length: 40 }, (_, i) => row(`s${i}`));
  let next = 40;
  const tokens = [];
  let splicedAnswers = 0;
  try {
    for (let step = 0; step < 1500; step++) {
      const splices = [];
      const current = list.slice();
      const splice = (index, remove, insert) => {
        current.splice(index, remove, ...insert);
        splices.push({ index, remove, insert });
      };
      for (let n = 1 + random(3); n > 0; n--) {
        const kind = random(7);
        const at = random(current.length + 1);
        if (kind === 0 && current.length > 1) splice(Math.min(at, current.length - 1), 1, []);
        else if (kind === 1) splice(at, 0, [row(`s${next++}`)]);
        else if (kind <= 3 && current.length > 0) {
          // A changed row, taken out and put back elsewhere (or in its place).
          const from = Math.min(at, current.length - 1);
          const [old] = current.slice(from, from + 1);
          splice(from, 1, []);
          const changed = kind === 2 ? { ...old, messageCount: step } : { ...old };
          splice(random(current.length + 1), 0, [changed]);
        } else if (kind === 4 && current.length > 0) {
          // The same object out and back in at the same place: no change.
          const from = Math.min(at, current.length - 1);
          const [old] = current.slice(from, from + 1);
          splice(from, 1, [old]);
        } else if (kind === 5 && current.length > 0 && random(8) === 0) {
          // An id twice: the answer holds it once, as a whole build does.
          splice(at, 0, [{ ...current[random(current.length)] }]);
        } else if (current.length > 0) splice(Math.min(at, current.length - 1), 1, [row(`s${next++}`)]);
      }
      recordListChange(current, list, splices);
      const plain = current.slice();
      list = current;
      const spliced = inState("spliced", () => sessionListAnswer(current));
      const whole = inState("whole", () => sessionListAnswer(plain));
      assert.equal(spliced.token.split(".")[1], whole.token.split(".")[1], `step ${step}: same token`);
      if (spliced.base) splicedAnswers++;
      tokens.push(whole.token.split(".")[1]);
      for (const held of [tokens.at(-2), tokens[random(tokens.length)], tokens.at(-6)]) {
        if (held === undefined) continue;
        const a = inState("spliced", () => sessionListRows(spliced, `${globalThis.__piSessionListAnswers.epoch}.${held}`));
        const b = inState("whole", () => sessionListRows(whole, `${globalThis.__piSessionListAnswers.epoch}.${held}`));
        assert.deepEqual(a, b, `step ${step}, since ${held}`);
      }
      // Duplicates stay in the model only for a step.
      const seen = new Set();
      const unique = list.filter((session) => !seen.has(session.id) && seen.add(session.id));
      if (unique.length !== list.length) list = unique;
    }
  } finally {
    globalThis.__piSessionListAnswers = saved;
  }
  assert.ok(splicedAnswers > 1000, `${splicedAnswers} answers made from splices`);
});
