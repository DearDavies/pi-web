import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { liveContextUsage } = await jiti.import("./live-context-usage.ts");
const { AgentSession, SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

const model = { id: "m", provider: "p", contextWindow: 100_000 };
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const usage = (input, output = 10) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } });
const reply = (text, tokens, extra = {}) => ({
  role: "assistant", content: [{ type: "text", text }], provider: "p", model: "m", usage: usage(tokens), stopReason: "stop", timestamp: 2, ...extra,
});
const toolResult = (text) => ({ role: "toolResult", toolCallId: "c", toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 3 });

/** A session as `liveContextUsage()` reads it, counting pi's own computations. */
function liveSession() {
  const sessionManager = SessionManager.inMemory("/tmp");
  const session = {
    sessionManager,
    model,
    computed: 0,
    getContextUsage() {
      this.computed++;
      return AgentSession.prototype.getContextUsage.call({ sessionManager, _limitsModel: () => session.routedModel?.model ?? model });
    },
  };
  session.pi = () => AgentSession.prototype.getContextUsage.call({ sessionManager, _limitsModel: () => session.routedModel?.model ?? model });
  return session;
}

function assertSame(session) {
  assert.deepEqual(liveContextUsage(session), session.pi());
}

test("a run's appended entries are carried on without pi's projection, with pi's numbers", () => {
  const session = liveSession();
  const sm = session.sessionManager;
  for (let i = 0; i < 200; i++) {
    sm.appendMessage(user(`question ${i} `.repeat(i % 7)));
    sm.appendMessage(reply(`answer ${i}`, 1000 + i));
  }
  assertSame(session);
  assert.equal(session.computed, 1);

  // A tool result and a prompt after the latest reply are estimated on top of its usage.
  sm.appendMessage(toolResult("x".repeat(401)));
  assertSame(session);
  sm.appendMessage(user("next"));
  sm.appendCustomMessageEntry("note", "an extension's message", true);
  sm.appendSessionInfo("renamed");
  sm.appendLabelChange(sm.getLeafId(), "here");
  assertSame(session);
  // A new reply starts from its own usage; an aborted or empty one does not count.
  sm.appendMessage(reply("fresh", 5000));
  assertSame(session);
  sm.appendMessage(reply("stopped", 9000, { stopReason: "aborted" }));
  sm.appendMessage(reply("nothing", 0, { usage: usage(0, 0) }));
  assertSame(session);
  assert.equal(session.computed, 1, "every append was carried on");
  // Unchanged: the same answer again.
  assert.equal(liveContextUsage(session), liveContextUsage(session));
});

test("pi reads it again after what changes the projection or its trust in a usage", () => {
  const session = liveSession();
  const sm = session.sessionManager;
  sm.appendMessage({ role: "system", content: "prompt", timestamp: 0 });
  for (let i = 0; i < 20; i++) {
    sm.appendMessage(user(`q${i}`));
    sm.appendMessage(reply(`a${i}`, 100 * i + 50));
  }
  assertSame(session);
  let computed = session.computed;

  // A system message (the replayed prompt changed).
  sm.appendMessage({ role: "system", content: "more prompt", timestamp: 5 });
  assertSame(session);
  assert.equal(session.computed, ++computed);

  // A context edit of a reply on the branch.
  const target = sm.getBranch().findLast((entry) => entry.type === "message" && entry.message.role === "assistant");
  sm.appendContextEdit(target.id, { content: "shorter" });
  assertSame(session);
  assert.equal(session.computed, ++computed);
  sm.appendMessage(user("after the edit"));
  assertSame(session);
  assert.equal(session.computed, computed, "a fallback estimate is carried on too");

  // A compaction: the usage before it is unknown until the next reply, which pi reads again.
  const kept = sm.getBranch().at(-4).id;
  sm.appendCompaction("summary", kept, 4000);
  assert.equal(liveContextUsage(session).tokens, null);
  assertSame(session);
  sm.appendMessage(user("after compaction"));
  assertSame(session);
  sm.appendMessage(reply("first after compaction", 700));
  assertSame(session);
  sm.appendMessage(user("then"));
  assertSame(session);

  // A moved leaf and another model whose limits apply.
  computed = session.computed;
  sm.branch(sm.getBranch().at(-10).id);
  assertSame(session);
  assert.equal(session.computed, ++computed);
  sm.appendMessage(user("on a branch"));
  assertSame(session);
  assert.equal(session.computed, computed);
  session.routedModel = { model: { ...model, contextWindow: 50_000 } };
  assertSame(session);
  assert.equal(session.computed, ++computed);
});

test("without a context window there is nothing to read", () => {
  const session = liveSession();
  session.model = { id: "m", provider: "p" };
  session.getContextUsage = () => undefined;
  session.sessionManager.appendMessage(user("hi"));
  assert.equal(liveContextUsage(session), undefined);
  session.sessionManager.appendMessage(reply("hello", 10));
  assert.equal(liveContextUsage(session), undefined);
});
