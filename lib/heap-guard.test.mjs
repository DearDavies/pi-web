import assert from "node:assert/strict";
import test from "node:test";
import { getHeapStatistics, setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { createHeapGuard, watchHeap } = await jiti.import("./heap-guard.ts");

const MB = 1024 * 1024;

function setup(t, used, sessions, limit = 1000) {
  t.mock.method(console, "warn", () => {});
  const state = { used: used * MB, closed: [], drops: 0, asked: 0, closing: Promise.resolve() };
  const collect = (left, at = performance.now()) => { state.used = left * MB; guard.collected(state.used, at); };
  const open = new Map(sessions.map((session) => [session.id, session]));
  const guard = createHeapGuard({
    heap: () => ({ used: state.used, limit: limit * MB }),
    dropCaches: () => { state.drops += 1; },
    closable: () => {
      state.asked += 1;
      return [...open.values()].map(({ id, usedAt, mb }) => ({
        usedAt, bytes: mb * MB, close: () => { open.delete(id); state.closed.push(id); return state.closing; },
      }));
    },
  });
  return { guard, state, collect };
}

const five = [5, 3, 1, 4, 2].map((n) => ({ id: n, usedAt: n, mb: 96 }));

test("does nothing while there is room", (t) => {
  const { state, collect } = setup(t, 0, five);
  collect(690);
  assert.deepEqual([state.closed, state.drops, state.asked], [[], 0, 0]);
});

test("closes the longest unused first, and only as many as it takes", (t) => {
  const { state, collect } = setup(t, 0, five);
  collect(790);
  assert.deepEqual(state.closed, [1, 2]);
  assert.equal(state.drops, 1);
});

test("garbage is not use: between collections only opened sessions count", (t) => {
  const { guard, state, collect } = setup(t, 0, five);
  collect(500);
  state.used = 990 * MB;
  guard.opened(96 * MB);
  assert.deepEqual(state.closed, [], "600 MB in use, the rest may be garbage");
  guard.opened(196 * MB);
  assert.deepEqual(state.closed, [1, 2]);
});

test("hearing late of a collection, it still counts what was opened after it", (t) => {
  const { guard, state } = setup(t, 990, five);
  const at = performance.now() - 1;
  guard.opened(196 * MB);
  guard.collected(590 * MB, at);
  assert.deepEqual(state.closed, [1, 2]);
});

test("a closed session counts as gone until a collection after it let go of its memory", async (t) => {
  const { state, collect } = setup(t, 0, five);
  let disposed;
  state.closing = new Promise((resolve) => { disposed = resolve; });
  collect(790);
  collect(800);
  assert.deepEqual(state.closed, [1, 2], "its extensions are still shutting down: it is in the 800");
  const before = performance.now();
  disposed();
  await new Promise((resolve) => setTimeout(resolve, 5));
  collect(800, before);
  assert.deepEqual(state.closed, [1, 2], "a collection from before that");
  // A session that held more than its file said, or work that grew meanwhile.
  collect(710);
  assert.deepEqual(state.closed, [1, 2, 3, 4]);
});

test("with nothing to close it leaves the running sessions alone", (t) => {
  const { state, collect } = setup(t, 0, []);
  collect(950);
  assert.deepEqual(state.closed, []);
  assert.equal(console.warn.mock.callCount(), 0);
});

test("the guard hears of full collections, not of small ones, and what they left", async () => {
  setFlagsFromString("--expose-gc");
  const gc = runInNewContext("gc");
  const heard = [];
  watchHeap({ opened() {}, collected: (used, at) => heard.push({ used, at }) });
  const delivered = () => new Promise((resolve) => setTimeout(resolve, 50));
  await delivered();
  heard.length = 0;
  gc({ type: "minor" });
  await delivered();
  assert.equal(heard.length, 0);

  // V8 may run another full collection during the allocation, and then that one is heard of: try again.
  for (let attempt = 1; ; attempt += 1) {
    heard.length = 0;
    gc();
    const left = getHeapStatistics().used_heap_size;
    const collectedAt = performance.now();
    // The rest of a long parse: garbage by the time the observer hears of the collection.
    const garbage = Array.from({ length: 300_000 }, (_, index) => ({ index }));
    assert.ok(getHeapStatistics().used_heap_size > left + 5 * MB, garbage.length);
    await delivered();
    assert.ok(heard.length > 0);
    if (heard[0].at > collectedAt && attempt < 5) continue;
    assert.ok(heard[0].at <= collectedAt);
    assert.ok(Math.abs(heard[0].used - left) < 3 * MB, `${heard[0].used} is what was left, ${left}`);
    return;
  }
});
