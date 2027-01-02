import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { decisiveEntries, sessionFacts } = await jiti.import("./session-facts.ts");
const { readSubagentRun, readSubagentSessionResources, SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE } = await jiti.import("./subagents.ts");
const { readSideRelation, SIDE_META_TYPE } = await jiti.import("./side-session.ts");
const { readSessionToolSelection, TOOL_SELECTION_TYPE } = await jiti.import("./session-tool-selection.ts");
const { readEntryLabels } = await jiti.import("./entry-labels.ts");
const { isBlankUserMessage } = await jiti.import("./message-display.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

const user = (content) => ({ role: "user", content, timestamp: 1 });

/** Each read over the facts, beside the same read over every entry. */
function reads(sm) {
  const facts = sessionFacts(sm);
  const decisive = decisiveEntries(facts);
  const entries = sm.getEntries();
  const header = sm.getHeader();
  const of = (list, first) => ({
    toolNames: readSubagentSessionResources(list)?.tools ?? readSessionToolSelection(list),
    subagent: readSubagentRun(list, header.id, "/tmp/s.jsonl"),
    side: readSideRelation(list),
    firstUser: first?.id,
  });
  return {
    live: { ...of(decisive, facts.firstUser), count: facts.count, last: facts.last?.id, labels: readEntryLabels(facts.labels, (id) => sm.getLabel(id)) },
    whole: {
      ...of(entries, entries.find((entry) => entry.type === "message" && entry.message.role === "user" && !isBlankUserMessage(entry.message))),
      count: entries.length,
      last: entries.at(-1)?.id,
      labels: readEntryLabels(entries, (id) => sm.getLabel(id)),
    },
  };
}

test("a session's facts answer each read as its whole history does, as entries are appended", () => {
  const sm = SessionManager.inMemory("/tmp");
  const check = () => {
    const { live, whole } = reads(sm);
    assert.deepEqual(live, whole);
  };
  check();
  sm.appendMessage(user("   "));
  check();
  sm.appendMessage(user([{ type: "text", text: "the first real prompt" }]));
  sm.appendMessage(user("a later prompt"));
  check();
  // Tool pins: the newest valid one wins, an invalid one is skipped, a clear retracts.
  sm.appendCustomEntry(TOOL_SELECTION_TYPE, { version: 1, tools: ["read", "bash"] });
  check();
  sm.appendCustomEntry(TOOL_SELECTION_TYPE, { version: 1, tools: ["not-a-tool"] });
  check();
  sm.appendCustomEntry(TOOL_SELECTION_TYPE, { version: 1, cleared: true });
  check();
  sm.appendCustomEntry(TOOL_SELECTION_TYPE, { version: 2, tools: ["read"] });
  check();
  // Labels: set, moved, cleared.
  const first = sm.getEntries()[1].id;
  sm.appendLabelChange(first, "start");
  sm.appendLabelChange(sm.getEntries()[2].id, "later");
  check();
  sm.appendLabelChange(first, "");
  check();
  sm.appendLabelChange(first, "again");
  check();
  // Side metadata: the first one counts, valid or not.
  sm.appendCustomEntry(SIDE_META_TYPE, { version: 1, parentSessionId: "p1", createdAt: "2026-01-01T00:00:00.000Z" });
  sm.appendCustomEntry(SIDE_META_TYPE, { version: 1, parentSessionId: "p2", createdAt: "2026-01-02T00:00:00.000Z" });
  check();
  assert.deepEqual(reads(sm).live.side, { parentSessionId: "p1" });
});

test("a subagent's metadata and its latest lifecycle entry give its run", () => {
  const sm = SessionManager.inMemory("/tmp");
  sm.appendCustomEntry(SUBAGENT_META_TYPE, {
    version: 1, parentSessionId: "parent", parentSessionPath: "/tmp/p.jsonl", profile: "explore", description: "Look", task: "look",
    resourceSnapshot: { version: 1, appendSystemPrompt: [], tools: ["read"] },
  });
  sm.appendMessage(user("look"));
  const check = () => {
    const { live, whole } = reads(sm);
    assert.deepEqual(live, whole);
    return live;
  };
  assert.equal(check().subagent.status, "interrupted");
  sm.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "running" });
  assert.equal(check().subagent.status, "running");
  sm.appendCustomEntry(SUBAGENT_RESULT_TYPE, { status: "completed", completedAt: "2026-01-01T00:00:00.000Z", result: "done" });
  assert.equal(check().subagent.status, "completed");
  sm.appendCustomEntry(SUBAGENT_STATUS_TYPE, { version: 1, status: "queued" });
  assert.equal(check().subagent.status, "queued");
  assert.deepEqual(check().toolNames, ["read"]);
});

test("a moved leaf keeps the facts of every entry, as the whole history does", () => {
  const sm = SessionManager.inMemory("/tmp");
  sm.appendMessage(user("one"));
  sm.appendMessage(user("two"));
  reads(sm);
  sm.branch(sm.getEntries()[0].id);
  sm.appendCustomEntry(TOOL_SELECTION_TYPE, { version: 1, tools: ["read"] });
  const { live, whole } = reads(sm);
  assert.deepEqual(live, whole);
});
