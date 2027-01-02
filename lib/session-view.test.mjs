import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { SessionFileView, SESSION_VIEW_LIMITS, SLIM_PLACEHOLDER, cachedSessionView, invalidateSessionView, loadSessionView } = await jiti.import("./session-view.ts");
const { forkSessionBranch } = await jiti.import("./session-fork.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

/** A scratch agent dir and home: nothing here may reach the real ~/.pi. */
async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-session-view-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.HOME = join(root, "home");
  mkdirSync(join(root, "sessions"), { recursive: true });
  t.after(async () => {
    invalidateSessionView();
    for (const [key, name] of [["agent", "PI_CODING_AGENT_DIR"], ["home", "HOME"]]) {
      if (previous[key] === undefined) delete process.env[name];
      else process.env[name] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  return { cwd: join(root, "project"), sessionDir: join(root, "sessions") };
}

const long = (seed) => `${seed} ${"é \"quoted\" \\ back\\slash 日本語 ".repeat(40)}`;
const user = (text) => ({ role: "user", content: text, timestamp: 1 });
const reply = (seed) => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: long(`think ${seed}`), thinkingSignature: "x".repeat(600) },
    { type: "text", text: long(`answer ${seed}`) },
    { type: "toolCall", id: `call-${seed}`, name: "write", arguments: { path: "a.txt", content: long("file"), nested: { deep: long("deep") } } },
  ],
  api: "openai-completions",
  provider: "mock",
  model: "m",
  usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, totalTokens: 115, cost: { input: 0.1, output: 0.2, cacheRead: 0.01, cacheWrite: 0, total: 0.31 } },
  stopReason: "toolUse",
  timestamp: 2,
});
const result = (seed) => ({
  role: "toolResult",
  toolCallId: `call-${seed}`,
  toolName: "write",
  content: [{ type: "text", text: long(`output ${seed}`) }, { type: "image", data: "A".repeat(4000), mimeType: "image/png" }],
  details: { diff: long("diff") },
  isError: false,
  timestamp: 3,
});

/** A session with long bodies, a branch, labels between entries and a session name, written by pi. */
function writeSession(dirs) {
  const manager = SessionManager.create(dirs.cwd, dirs.sessionDir);
  manager.appendModelChange("mock", "m");
  manager.appendMessage(user("first prompt"));
  const a1 = manager.appendMessage(reply(1));
  manager.appendMessage(result(1));
  manager.appendLabelChange(a1, "bookmark");
  const a2 = manager.appendMessage(reply(2));
  manager.appendMessage(result(2));
  manager.appendSessionInfo("named");
  manager.branch(a1);
  manager.appendMessage(user("another way"));
  manager.appendMessage(reply(3));
  manager.appendLabelChange(a2, "other branch");
  return manager.getSessionFile();
}

const ids = (nodes) => nodes.map((node) => ({ id: node.entry.id, label: node.label, children: ids(node.children) }));

test("a view answers what pi's SessionManager answers, with the bodies left out until asked", async (t) => {
  const path = writeSession(await scratch(t));
  const view = await SessionFileView.build(path);
  const manager = SessionManager.open(path);
  assert.ok(view);

  const slim = view.getEntries();
  assert.deepEqual(view.fullEntries(slim), manager.getEntries());
  assert.equal(view.getLeafId(), manager.getLeafId());
  assert.equal(view.getEntryCount(), manager.getEntryCount());
  assert.equal(view.getSessionName(), manager.getSessionName());
  assert.deepEqual(view.getHeader(), manager.getHeader());
  assert.deepEqual(ids(view.getTree()), ids(manager.getTree()));
  assert.deepEqual(view.getBranch().map((entry) => entry.id), manager.getBranch().map((entry) => entry.id));
  for (const entry of manager.getEntries()) assert.equal(view.getLabel(entry.id), manager.getLabel(entry.id));

  // Bodies are gone from the slim entries; what the folds read stays.
  const replyEntry = slim.find((entry) => entry.type === "message" && entry.message.role === "assistant");
  assert.ok(view.isSlim(replyEntry));
  const [thinking, text, call] = replyEntry.message.content;
  assert.equal(thinking.thinking, SLIM_PLACEHOLDER);
  assert.equal(thinking.thinkingSignature, SLIM_PLACEHOLDER);
  assert.equal(text.text, SLIM_PLACEHOLDER);
  assert.deepEqual(call, { type: "toolCall", id: "call-1", name: "write", arguments: { path: "a.txt", content: SLIM_PLACEHOLDER, nested: { deep: SLIM_PLACEHOLDER } } });
  assert.deepEqual(replyEntry.message.usage, reply(1).usage);
  assert.equal(replyEntry.message.stopReason, "toolUse");
  const resultEntry = slim.find((entry) => entry.type === "message" && entry.message.role === "toolResult");
  assert.equal(resultEntry.message.content[1].data, SLIM_PLACEHOLDER);
  assert.equal(resultEntry.message.content[1].mimeType, "image/png");
  // A user's message is kept whole, as are the short lines.
  const prompt = slim.find((entry) => entry.type === "message" && entry.message.role === "user");
  assert.equal(view.isSlim(prompt), false);
});

test("what pi reads differently is left to pi", async (t) => {
  const dirs = await scratch(t);
  const path = writeSession(dirs);
  const text = readFileSync(path, "utf8");
  const header = JSON.parse(text.split("\n")[0]);

  const legacy = join(dirs.sessionDir, "legacy.jsonl");
  writeFileSync(legacy, [JSON.stringify({ ...header, version: 2 }), ...text.split("\n").slice(1)].join("\n"));
  assert.equal(await SessionFileView.build(legacy), null);

  // pi appends the missing newline to such a file.
  const torn = join(dirs.sessionDir, "torn.jsonl");
  writeFileSync(torn, text.trimEnd());
  assert.equal(await SessionFileView.build(torn), null);

  const notSession = join(dirs.sessionDir, "other.jsonl");
  writeFileSync(notSession, text.split("\n").slice(1).join("\n"));
  assert.equal(await SessionFileView.build(notSession), null);

  // Malformed and blank lines are skipped, as pi's loader skips them.
  const malformed = join(dirs.sessionDir, "malformed.jsonl");
  const lines = text.trimEnd().split("\n");
  writeFileSync(malformed, [lines[0], "", "{not json", lines[1], '{"type":"message","broken":"' + "x".repeat(3000), ...lines.slice(2)].join("\n") + "\n");
  const view = await SessionFileView.build(malformed);
  assert.deepEqual(view.fullEntries(view.getEntries()), SessionManager.open(malformed).getEntries());
});

test("a file that only grew is carried on; one rewritten is read again", async (t) => {
  const dirs = await scratch(t);
  const path = writeSession(dirs);
  const view = await loadSessionView(path);
  assert.equal(await loadSessionView(path), view);
  const before = view.getEntryCount();

  const manager = SessionManager.open(path);
  manager.appendMessage(user("appended"));
  manager.appendMessage(reply(4));
  const grown = await loadSessionView(path);
  assert.equal(grown, view);
  assert.equal(view.getEntryCount(), before + 2);
  assert.deepEqual(view.fullEntries(view.getEntries()), SessionManager.open(path).getEntries());

  // Another file in its place: a new inode.
  const copy = `${path}.new`;
  writeFileSync(copy, readFileSync(path, "utf8") + readFileSync(path, "utf8").split("\n").slice(1).join("\n"));
  renameSync(copy, path);
  const replaced = await loadSessionView(path);
  assert.notEqual(replaced, view);
  assert.deepEqual(replaced.fullEntries(replaced.getEntries()), SessionManager.open(path).getEntries());

  // A rewrite in place that keeps the size and inode but not the bytes before the end.
  const same = readFileSync(path, "utf8").replace("first prompt", "FIRST PROMPT");
  writeFileSync(path, same);
  const rewritten = await loadSessionView(path);
  assert.notEqual(rewritten, replaced);
  assert.equal(rewritten.getEntries().find((entry) => entry.type === "message").message.content, "FIRST PROMPT");
});

test("the synchronous catch-up reads only what was appended", async (t) => {
  const path = writeSession(await scratch(t));
  const view = await loadSessionView(path);
  assert.equal(view.refreshSync(), "unchanged");
  appendFileSync(path, `${JSON.stringify({ type: "session_info", id: "zz000001", parentId: view.getLeafId(), timestamp: new Date().toISOString(), name: "renamed" })}\n`);
  assert.equal(view.refreshSync(), "grown");
  assert.equal(view.getSessionName(), "renamed");
  assert.equal(view.getLeafId(), "zz000001");
  // A torn append is left to pi.
  appendFileSync(path, '{"type":"label"');
  assert.equal(view.refreshSync(), null);
});

test("reads of one file at once share one pass, and the cache keeps to its limits", async (t) => {
  const dirs = await scratch(t);
  const path = writeSession(dirs);
  const originalBuild = SessionFileView.build;
  let builds = 0;
  SessionFileView.build = async (...args) => {
    builds++;
    return originalBuild.apply(SessionFileView, args);
  };
  const previousMax = SESSION_VIEW_LIMITS.maxEntries;
  t.after(() => {
    SessionFileView.build = originalBuild;
    SESSION_VIEW_LIMITS.maxEntries = previousMax;
  });
  const [a, b, c] = await Promise.all([loadSessionView(path), loadSessionView(path), loadSessionView(path)]);
  assert.equal(builds, 1);
  assert.ok(a === b && b === c);

  SESSION_VIEW_LIMITS.maxEntries = 2;
  const others = [1, 2, 3].map((n) => {
    const other = join(dirs.sessionDir, `other-${n}.jsonl`);
    writeFileSync(other, readFileSync(path));
    return other;
  });
  for (const other of others) await loadSessionView(other);
  assert.equal(cachedSessionView(path), undefined);
  assert.equal(cachedSessionView(others[0]), undefined);
  assert.ok(cachedSessionView(others[2]));

  // A peek reads without keeping.
  invalidateSessionView();
  assert.ok(await loadSessionView(path, { keep: false }));
  assert.equal(cachedSessionView(path), undefined);
});

test("the Fork's copy is what pi's createBranchedSession() writes, line for line", async (t) => {
  const dirs = await scratch(t);
  const manager = SessionManager.create(dirs.cwd, dirs.sessionDir);
  manager.appendMessage(user("first"));
  const a1 = manager.appendMessage(reply(1));
  // Labels inside the branch: the copy drops them and chains the next entry over them.
  const label = manager.appendLabelChange(a1, "mark");
  manager.appendMessage(result(1));
  manager.appendCompaction("summary", label, 100);
  manager.appendMessage(user("after"));
  const path = manager.getSessionFile();

  const copy = await forkSessionBranch(path, undefined, null);
  const byPi = SessionManager.open(path, dirs.sessionDir);
  const expectedPath = byPi.createBranchedSession(byPi.getLeafId());
  const mine = readFileSync(copy.path, "utf8").split("\n");
  const theirs = readFileSync(expectedPath, "utf8").split("\n");
  assert.equal(mine.length, theirs.length);
  const random = (line, index) => {
    const entry = JSON.parse(line);
    if (index === 0) return { ...entry, id: "", timestamp: "" };
    return entry.type === "label" ? { ...entry, id: "" } : entry;
  };
  for (let index = 0; index < mine.length - 1; index++) {
    const entry = JSON.parse(mine[index]);
    if (index === 0 || entry.type === "label") assert.deepEqual(random(mine[index], index), random(theirs[index], index));
    else assert.equal(mine[index], theirs[index]);
  }
  // The compaction kept its first entry: the one after the dropped label.
  const compaction = mine.map((line) => line && JSON.parse(line)).find((entry) => entry?.type === "compaction");
  assert.equal(compaction.firstKeptEntryId, JSON.parse(mine.find((line) => line.includes('"role":"toolResult"'))).id);
});

test("a file the manager cache keeps is read through its manager, which the start then takes", async (t) => {
  const dirs = await scratch(t);
  const { openSessionReader, takeSessionManager, invalidateSessionManagerCache, SM_CACHE_LIMITS } = await jiti.import("./session-reader.ts");
  const previousMax = SM_CACHE_LIMITS.maxFileBytes;
  t.after(() => {
    SM_CACHE_LIMITS.maxFileBytes = previousMax;
    invalidateSessionManagerCache();
  });
  const path = writeSession(dirs);
  // A view there would only add its pass to the start's parse.
  const small = await openSessionReader(path);
  assert.ok(small instanceof SessionManager);
  assert.equal(cachedSessionView(path), undefined);
  assert.equal(takeSessionManager(path), small);

  // Over the limit the manager is not kept, so each read would parse: the view is kept instead.
  SM_CACHE_LIMITS.maxFileBytes = 1024;
  const large = await openSessionReader(path);
  assert.ok(large instanceof SessionFileView);
  assert.equal(cachedSessionView(path), large);

  // A view already kept (a Fork built it) answers a small file too: a stat, no parse.
  SM_CACHE_LIMITS.maxFileBytes = previousMax;
  assert.equal(await openSessionReader(path), large);
});

test("a file replaced while its view is prepared is read again, one that only grew is not", async (t) => {
  const dirs = await scratch(t);
  const { openSessionReader, fullEntriesOf, invalidateSessionManagerCache, SM_CACHE_LIMITS } = await jiti.import("./session-reader.ts");
  const previousMax = SM_CACHE_LIMITS.maxFileBytes;
  t.after(() => {
    SM_CACHE_LIMITS.maxFileBytes = previousMax;
    invalidateSessionManagerCache();
  });
  SM_CACHE_LIMITS.maxFileBytes = 1024;
  const path = writeSession(dirs);
  const kept = await loadSessionView(path);

  // As a delete of its parent rewrites it: another header, every line after it moved.
  const [header, ...lines] = readFileSync(path, "utf8").split("\n");
  const reading = openSessionReader(path);
  writeFileSync(`${path}.tmp`, [JSON.stringify({ ...JSON.parse(header), parentSession: "/a/parent.jsonl" }), ...lines].join("\n"));
  renameSync(`${path}.tmp`, path);
  assert.equal(kept.holds(), false);
  const reader = await reading;
  assert.notEqual(reader, kept);
  assert.equal(reader.getHeader().parentSession, "/a/parent.jsonl");
  assert.deepEqual(fullEntriesOf(reader, reader.getEntries()), SessionManager.open(path).getEntries());

  // A run's append moves nothing the view has read.
  invalidateSessionView();
  const view = await loadSessionView(path);
  const again = openSessionReader(path);
  appendFileSync(path, JSON.stringify({ type: "message", id: "later", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", message: user("more") }) + "\n");
  assert.equal(view.holds(), true);
  assert.equal(await again, view);
});

test("a copy checks the bytes it took, not the view: other reads may carry it on meanwhile", async (t) => {
  const path = writeSession(await scratch(t));
  const view = await loadSessionView(path);
  const point = view.checkpoint();
  const next = () => JSON.stringify({ type: "session_info", id: `zz${String(view.getEntryCount()).padStart(6, "0")}`, parentId: view.getLeafId(), timestamp: new Date().toISOString(), name: "n" });
  appendFileSync(path, `${next()}\n`);
  assert.equal(await view.refresh(), "grown");
  // A line being appended, torn for now: the view cannot carry on over it, the copy still holds.
  appendFileSync(path, '{"type":"label"');
  assert.equal(await view.refresh(), null);
  assert.equal(await view.stillHolds(point), true);

  // Cut back before the point, or another file in its place: the copy would be a mix.
  const torn = readFileSync(path);
  const text = torn.subarray(0, torn.lastIndexOf(0x0a) + 1);
  writeFileSync(`${path}.new`, text);
  renameSync(`${path}.new`, path);
  assert.equal(await view.stillHolds(point), false);
  const replaced = await loadSessionView(path);
  const again = replaced.checkpoint();
  writeFileSync(path, text.subarray(0, again.size - 10));
  assert.equal(await replaced.stillHolds(again), false);
});

test("refreshes of one view at once, and a synchronous catch-up amid them, never take growth for a rewrite", async (t) => {
  const path = writeSession(await scratch(t));
  const view = await loadSessionView(path);
  let n = 0;
  let parentId = view.getLeafId();
  const append = (count, message) => {
    let text = "";
    for (let i = 0; i < count; i++) {
      const id = `gr${String(n++).padStart(6, "0")}`;
      text += `${JSON.stringify({ type: "message", id, parentId, timestamp: new Date().toISOString(), message: message(n) })}\n`;
      parentId = id;
    }
    appendFileSync(path, text);
  };
  for (let round = 0; round < 6; round++) {
    // A few MiB, so the async passes take a few reads and the catch-up lands amid them. What
    // is appended while they read is small: a pass that meets a write half done is torn, which
    // is left to pi on purpose.
    append(700, reply);
    const passes = [view.refresh(), view.refresh()];
    // Catch-ups at several points of the passes: before a stat's answer, amid the reads, after.
    for (const wait of [() => new Promise(setImmediate), () => new Promise((resolve) => setTimeout(resolve, 1)), () => new Promise((resolve) => setTimeout(resolve, 3))]) {
      await wait();
      append(3, (i) => user(`short ${i}`));
      assert.notEqual(view.refreshSync(), null);
    }
    append(3, (i) => user(`short ${i}`));
    passes.push(loadSessionView(path).then((kept) => (kept === view ? "same" : null)));
    for (const result of await Promise.all(passes)) assert.notEqual(result, null);
  }
  assert.equal(await view.refresh(), "unchanged");
  assert.deepEqual(view.fullEntries(view.getEntries()), SessionManager.open(path).getEntries());
});

test("a Fork while the source grows and other reads carry its view on copies the branch it planned", async (t) => {
  const dirs = await scratch(t);
  const manager = SessionManager.create(dirs.cwd, dirs.sessionDir);
  manager.appendMessage(user("first"));
  for (let i = 0; i < 300; i++) {
    manager.appendMessage(reply(i));
    manager.appendMessage(result(i));
  }
  const path = manager.getSessionFile();
  await loadSessionView(path);
  for (let round = 0; round < 8; round++) {
    let writing = true;
    const writer = (async () => {
      // A CLI on the same session appending, and the page reading, while the copy runs.
      while (writing) {
        manager.appendMessage(user(`more ${round}`));
        await loadSessionView(path);
      }
    })();
    let copy;
    try {
      copy = await forkSessionBranch(path, undefined, null);
    } finally {
      writing = false;
      await writer;
    }
    const copied = SessionManager.open(copy.path).getEntries().filter((entry) => entry.type === "message");
    assert.ok(copied.length >= 601);
  }
});
