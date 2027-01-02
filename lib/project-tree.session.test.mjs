import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { MAX_PROJECTED_TREE_DEPTH, projectTreeForResponse, readSessionTree, toSummaryTree } = await jiti.import("./project-tree.ts");
const { readEntryLabels } = await jiti.import("./entry-labels.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const reply = (text) => ({ role: "assistant", content: [{ type: "text", text }], provider: "p", model: "m", usage: undefined, stopReason: "stop", timestamp: 2 });

/** What the route sent before it kept the tree: built from pi's whole tree on every read. */
function rebuilt(sm) {
  const labels = readEntryLabels(sm.getEntries(), (id) => sm.getLabel(id));
  const leafId = sm.getLeafId();
  return { labels, tree: toSummaryTree(projectTreeForResponse(sm.getTree()), { keepEntryId: (id) => id === leafId || Boolean(labels?.[id]) }) };
}

function reader(sm) {
  const read = { builds: 0 };
  read.tree = () => readSessionTree(sm, true, () => {
    read.builds++;
    return sm.getEntries();
  });
  read.check = () => assert.deepEqual(JSON.parse(JSON.stringify(read.tree())), JSON.parse(JSON.stringify(rebuilt(sm))));
  return read;
}

test("a summary tree follows a run's appends from the leaf, as a rebuild would draw it", () => {
  const sm = SessionManager.inMemory("/tmp");
  const read = reader(sm);
  sm.appendMessage(user("first"));
  read.check();
  sm.appendMessage(reply("one"));
  read.check();
  for (let i = 0; i < 50; i++) {
    sm.appendMessage(user(i % 5 ? `prompt ${i}` : ""));
    sm.appendMessage(reply(`reply ${i}`));
    sm.appendSessionInfo(`name ${i}`);
    read.check();
  }
  const builds = read.builds;
  for (let i = 0; i < 20; i++) {
    sm.appendMessage(user(`more ${i}`));
    read.check();
  }
  assert.equal(read.builds, builds, "appends under the leaf rebuild nothing");
});

test("labels, branches and a leaf with children build the tree again", () => {
  const sm = SessionManager.inMemory("/tmp");
  const read = reader(sm);
  for (let i = 0; i < 10; i++) sm.appendMessage(user(`m${i}`));
  read.check();
  // A labeled entry in the chain stays among the folded ids, the old leaf too once labeled.
  sm.appendLabelChange(sm.getEntries()[3].id, "mark");
  read.check();
  const labeledLeaf = sm.getLeafId();
  sm.appendLabelChange(labeledLeaf, "leaf");
  sm.appendMessage(user("after the label"));
  read.check();
  sm.appendMessage(user("and after"));
  read.check();
  // A branch from the middle: a fork point appears.
  sm.branch(sm.getEntries()[5].id);
  read.check();
  sm.appendMessage(user("branch"));
  read.check();
  sm.appendMessage(reply("on the branch"));
  read.check();
  // Back to an entry with children, then appending under it.
  sm.branch(sm.getEntries()[2].id);
  sm.appendMessage(user("third arm"));
  read.check();
  sm.appendMessage(user("third arm, more"));
  read.check();
  // A second root.
  sm.resetLeaf();
  sm.appendMessage(user("new root"));
  read.check();
  sm.appendMessage(user("under the new root"));
  read.check();
});

test("the leaf's node is carried on past the projection's depth limit", () => {
  const sm = SessionManager.inMemory("/tmp");
  const read = reader(sm);
  sm.appendMessage(user("root"));
  // Fork points past MAX_PROJECTED_TREE_DEPTH: the projection flattens what lies below.
  for (let depth = 0; depth < MAX_PROJECTED_TREE_DEPTH + 5; depth++) {
    const fork = sm.getLeafId();
    sm.appendMessage(user(`side ${depth}`));
    sm.branch(fork);
    sm.appendMessage(user(`main ${depth}`));
  }
  read.check();
  const builds = read.builds;
  for (let i = 0; i < 5; i++) {
    sm.appendMessage(reply(`deep ${i}`));
    read.check();
  }
  assert.equal(read.builds, builds);
});

test("a tree an earlier read still holds is not changed by a later read", () => {
  const sm = SessionManager.inMemory("/tmp");
  const read = reader(sm);
  for (let i = 0; i < 6; i++) sm.appendMessage(user(`m${i}`));
  // A fork point, so the leaf's node sits below the root list.
  sm.branch(sm.getEntries()[2].id);
  sm.appendMessage(user("branch"));
  for (const steps of [[reply("a")], [user("b"), reply("c")]]) {
    const held = read.tree();
    const heldLeaf = sm.getLeafId();
    const before = JSON.stringify(held);
    const builds = read.builds;
    for (const message of steps) sm.appendMessage(message);
    read.check();
    assert.equal(read.builds, builds, "carried on, not rebuilt");
    // Like a request that awaits between its read and its JSON while a run appends.
    assert.equal(JSON.stringify(held), before);
    assert.ok(before.includes(`"id":"${heldLeaf}"`), "the held tree still has its own leaf");
  }
});
