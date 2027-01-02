import assert from "node:assert/strict";
import test from "node:test";
import { deferred, jiti, renderSession, sessionRead } from "./__fixtures__/agent-session-harness.mjs";

// A search hit far up loads the rows around it, apart from the tail that follows the session,
// and the gap between them fills page by page from either side until they meet.

const { buildSessionContext } = await jiti.import("@/lib/session-reader");
const { getSessionViewSnapshot } = await jiti.import("@/lib/session-view-cache");

const entries = Array.from({ length: 400 }, (_, i) => ({
  id: `e${i}`, parentId: i ? `e${i - 1}` : null, type: "message", timestamp: new Date(1000 + i).toISOString(),
  message: i % 2 ? { role: "assistant", content: [{ type: "text", text: `answer ${i}` }], stopReason: "stop" } : { role: "user", content: `prompt ${i}` },
}));
const page = (leafId, options) => buildSessionContext(entries, leafId, { tail: 50, ...options });

async function setup(t, { held } = {}) {
  const asked = [];
  const reads = [];
  const session = await renderSession(t, {
    server: {
      read: (sid) => {
        reads.push(sid);
        return sessionRead(sid, { leafId: "e399", snapshotRevision: "r1", context: page("e399") });
      },
      context: (sid, url) => {
        const params = new URL(url, "http://pi.test").searchParams;
        asked.push(Object.fromEntries(params));
        const before = params.get("before");
        if (!before) return { context: page(params.get("leafId")) };
        const reply = () => ({ context: page(before, {
          excludeLeaf: true, through: params.get("through") ?? undefined,
          gapAfter: params.get("gapAfter") ?? undefined, down: params.has("down"),
        }) });
        return held?.through === params.get("through") ? held.reply.promise.then(reply) : reply();
      },
    },
  });
  const { hook, step } = session;
  const shown = () => {
    const { messages, entryIds, historyGap } = hook.result;
    assert.deepEqual(messages.map((message) => message.role === "user" ? message.content : message.content[0].text),
      entryIds.map((id) => `${Number(id.slice(1)) % 2 ? "answer" : "prompt"} ${id.slice(1)}`), "messages and ids stay in step");
    return { first: entryIds[0], count: entryIds.length, gap: historyGap };
  };
  const act = async (call) => {
    const result = call();
    await step();
    await result;
    await step();
  };
  return { ...session, asked, reads, shown, act };
}

test("a far hit brings the rows around it and a gap, which fills from above and below until it is gone", async (t) => {
  const { hook, asked, shown, act } = await setup(t);
  assert.deepEqual(shown(), { first: "e350", count: 50, gap: null });
  await act(() => hook.result.loadContext("s1", "e399", hook.result.historyCursor, { through: "e20" }));
  // Half a page above the hit, a page below it, then the tail: about two pages, not 330 messages.
  assert.deepEqual(asked.at(-1), { deferThinking: "1", deferMedia: "1", deferUploads: "1", leafId: "e399", before: "e350", through: "e20" });
  assert.deepEqual(shown(), { first: "e0", count: 71 + 50, gap: { after: "e70", before: "e350", tailStart: "e350", turnsBefore: 175 } });
  assert.equal(hook.result.historyCursor, "e0");
  assert.equal(hook.result.hasEarlierMessages, false);

  await act(() => hook.result.loadGapPage("s1", "e399", "below"));
  assert.deepEqual(shown().gap, { after: "e120", before: "e350", tailStart: "e350", turnsBefore: 175 });
  await act(() => hook.result.loadGapPage("s1", "e399", "above"));
  assert.deepEqual(shown().gap, { after: "e120", before: "e300", tailStart: "e300", turnsBefore: 150 });
  for (let pages = 0; hook.result.historyGap && pages < 10; pages++) await act(() => hook.result.loadGapPage("s1", "e399", "below"));
  assert.deepEqual(shown(), { first: "e0", count: 400, gap: null });
  assert.deepEqual(hook.result.entryIds, entries.map(({ id }) => id));
  assert.equal(getSessionViewSnapshot("s1").loadedEntryIds.length, 400, "the cached view covers every page");
});

test("another far hit replaces the rows around the first, and the view cache keeps the gap", async (t) => {
  const { hook, shown, act, unmount } = await setup(t);
  await act(() => hook.result.loadContext("s1", "e399", hook.result.historyCursor, { through: "e20" }));
  await act(() => hook.result.loadContext("s1", "e399", hook.result.historyCursor, { through: "e200" }));
  assert.deepEqual(shown(), { first: "e176", count: 75 + 50, gap: { after: "e250", before: "e350", tailStart: "e350", turnsBefore: 175 } });
  unmount();
  assert.deepEqual(getSessionViewSnapshot("s1").gap, { after: "e250", before: "e350", tailStart: "e350", turnsBefore: 175 });
});

test("a hit's window that lands after a read replaced the rows around an earlier one goes above the new tail", async (t) => {
  const held = { through: "e200", reply: deferred() };
  const { hook, shown, act } = await setup(t, { held });
  await act(() => hook.result.loadContext("s1", "e399", hook.result.historyCursor, { through: "e20" }));
  const landing = hook.result.loadContext("s1", "e399", hook.result.historyCursor, { through: "e200" });
  // Meanwhile a read at the end (a session switch, a run's end) shows the last page alone.
  await act(() => hook.result.loadContext("s1", "e399"));
  assert.deepEqual(shown(), { first: "e350", count: 50, gap: null });
  held.reply.resolve();
  await act(() => landing);
  assert.deepEqual(shown(), { first: "e176", count: 75 + 50, gap: { after: "e250", before: "e350", tailStart: "e350", turnsBefore: 175 } });
});

test("a hit whose page comes back after a page into the gap moved the tail is asked for again and shows", async (t) => {
  const held = { through: "e200", reply: deferred() };
  const { hook, asked, shown, act } = await setup(t, { held });
  await act(() => hook.result.loadContext("s1", "e399", hook.result.historyCursor, { through: "e20" }));
  const landing = hook.result.loadContext("s1", "e399", hook.result.historyCursor, { through: "e200" });
  // Meanwhile the reader, at the gap, gets the page above the tail.
  await act(() => hook.result.loadGapPage("s1", "e399", "above"));
  assert.equal(shown().gap.before, "e300");
  held.reply.resolve();
  let page;
  await act(async () => { page = await landing; });
  assert.ok(page?.entryIds.includes("e200"));
  assert.ok(hook.result.entryIds.includes("e200"), "the hit is loaded");
  assert.equal(asked.at(-1).before, "e300", "asked again from the tail as it is now");
  assert.equal(new Set(hook.result.entryIds).size, hook.result.entryIds.length, "no row twice");
});
