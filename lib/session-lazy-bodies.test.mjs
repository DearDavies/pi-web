import assert from "node:assert/strict";
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { closeLazyBodies, LAZY_BODY_LIMITS, openLazySessionManager, settleLazyBodies } = await jiti.import("./session-lazy-bodies.ts");
const { invalidateSessionView, loadSessionView, SLIM_PLACEHOLDER } = await jiti.import("./session-view.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

/** A scratch agent dir and home, and every file counted as long. */
async function scratch(t) {
  const root = await mkdtemp(join(tmpdir(), "pi-web-lazy-bodies-"));
  const previous = { agent: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME, min: LAZY_BODY_LIMITS.minFileBytes };
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.HOME = join(root, "home");
  mkdirSync(join(root, "sessions"), { recursive: true });
  LAZY_BODY_LIMITS.minFileBytes = 0;
  t.after(async () => {
    invalidateSessionView();
    LAZY_BODY_LIMITS.minFileBytes = previous.min;
    for (const [key, name] of [["agent", "PI_CODING_AGENT_DIR"], ["home", "HOME"]]) {
      if (previous[key] === undefined) delete process.env[name];
      else process.env[name] = previous[key];
    }
    await rm(root, { recursive: true, force: true });
  });
  return { cwd: join(root, "project"), sessionDir: join(root, "sessions") };
}

const long = (seed) => `${seed} ${"é \"quoted\" \\ back\\slash 日本語 ".repeat(40)}`;
const user = (text, image) => ({
  role: "user",
  content: image ? [{ type: "text", text }, { type: "image", data: image.repeat(3000), mimeType: "image/png" }] : text,
  timestamp: 1,
});
const reply = (seed) => ({
  role: "assistant",
  content: [
    { type: "thinking", thinking: long(`think ${seed}`), thinkingSignature: "x".repeat(600) },
    { type: "text", text: long(`answer ${seed}`) },
    { type: "toolCall", id: `call-${seed}`, name: "write", arguments: { path: "a.txt", content: long(`file ${seed}`), nested: { deep: long("deep") } } },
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

/** Turns, a compaction that keeps the last two, an image upload, a label and an abandoned branch, written by pi. */
function writeSession(dirs) {
  const manager = SessionManager.create(dirs.cwd, dirs.sessionDir);
  manager.appendModelChange("mock", "m");
  manager.appendMessage(user("first prompt", "QUJD"));
  const ids = [];
  for (let turn = 1; turn <= 6; turn++) {
    ids.push(manager.appendMessage(reply(turn)));
    manager.appendMessage(result(turn));
  }
  manager.appendLabelChange(ids[0], "bookmark");
  manager.branch(ids[1]);
  manager.appendMessage(user("abandoned"));
  manager.appendMessage(reply(99));
  manager.branch(ids[5]);
  manager.appendCompaction("summary of the early turns", ids[4], 1000);
  manager.appendMessage(user("after the compaction"));
  manager.appendMessage(reply(7));
  return { path: manager.getSessionFile(), ids };
}

/** Whether a long string of the entry lives only in its file. */
function isReleased(entry) {
  const stack = [entry.message];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== "object") continue;
    for (const key of Object.keys(value)) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor.get) return true;
      stack.push(descriptor.value);
    }
  }
  return false;
}

/** `appended`: entries pi built in memory keep keys set to undefined, which its file leaves out. */
function sameAsPi(lazy, pi, appended = false) {
  const a = lazy.getEntries();
  const b = pi.getEntries();
  assert.equal(a.length, b.length);
  for (let index = 0; index < b.length; index++) {
    assert.equal(JSON.stringify(a[index]), JSON.stringify(b[index]));
    if (appended) continue;
    assert.deepStrictEqual(structuredClone(a[index]), b[index]);
    assert.deepStrictEqual(a[index], b[index]);
    const message = a[index].message;
    if (message) assert.deepStrictEqual({ ...message, content: Array.isArray(message.content) ? message.content.map((block) => ({ ...block })) : message.content }, b[index].message);
  }
  assert.equal(JSON.stringify(lazy.buildSessionContext()), JSON.stringify(pi.buildSessionContext()));
  assert.equal(JSON.stringify(lazy.getTree()), JSON.stringify(pi.getTree()));
  for (const key of ["getLeafId", "getCwd", "getSessionDir", "getSessionFile", "getSessionId", "getSessionName"]) assert.equal(lazy[key](), pi[key](), key);
  assert.deepStrictEqual(lazy.getHeader(), pi.getHeader());
}

test("a long session's old bodies live in its file, and every read gives what pi's SessionManager gives", async (t) => {
  const { path } = writeSession(await scratch(t));
  const lazy = await openLazySessionManager(path);
  const pi = SessionManager.open(path, undefined);
  assert.ok(lazy);
  const entries = lazy.getEntries();
  const context = new Set(lazy.buildContextEntries());
  // Out of the context: the early turns, the abandoned branch and the first prompt's image.
  assert.ok(entries.filter((entry) => !context.has(entry) && entry.type === "message" && entry.message.role !== "user").every(isReleased));
  assert.ok(isReleased(entries.find((entry) => entry.message?.role === "user")));
  // The context is plain data: the model reads it on every request.
  for (const entry of context) assert.equal(isReleased(entry), false);
  // Turns 1 to 4, the result under the compaction's parent, the abandoned reply, the image.
  assert.equal(entries.filter(isReleased).length, 11);
  sameAsPi(lazy, pi);
  // Writes through the setter stay, as on a plain object.
  const old = entries.find((entry) => isReleased(entry) && entry.message.role === "assistant").message.content[1];
  old.text = "changed";
  assert.equal(old.text, "changed");
  assert.equal(JSON.stringify(old), JSON.stringify({ type: "text", text: "changed" }));
});

test("appends go to the file as pi writes them, and the copy pi writes on a fork reads the old bodies", async (t) => {
  const dirs = await scratch(t);
  const { path, ids } = writeSession(dirs);
  const lazy = await openLazySessionManager(path);
  lazy.appendMessage(user("one more"));
  lazy.appendMessage(reply(8));
  const pi = SessionManager.open(path, undefined);
  sameAsPi(lazy, pi);
  const messages = (file) => readFileSync(file, "utf8").trim().split("\n").slice(1).map((line) => JSON.stringify(JSON.parse(line).message ?? JSON.parse(line).type));
  const piCopy = SessionManager.open(path, undefined).createBranchedSession(ids[3]);
  assert.deepStrictEqual(messages(lazy.createBranchedSession(ids[3])), messages(piCopy));
});

test("a file replaced by a rename keeps its bytes for the open session; one changed in place reads no wrong entry", async (t) => {
  const dirs = await scratch(t);
  const { path } = writeSession(dirs);
  const before = readFileSync(path, "utf8");
  const lazy = await openLazySessionManager(path);
  const pi = SessionManager.open(path, undefined);
  // pi-web's atomic rewrite (a parent's delete reparents its children): a new inode under the name.
  writeFileSync(`${path}.tmp`, before.replace(/"id":"[0-9a-f]{8}"/g, (id) => id.replace(/[0-9a-f]{8}/, "00000000")));
  renameSync(`${path}.tmp`, path);
  sameAsPi(lazy, pi);

  const other = await openLazySessionManager(writeSession(dirs).path);
  const file = other.getSessionFile();
  writeFileSync(file, readFileSync(file, "utf8").replace(/"id":"[0-9a-f]{8}"/g, '"id":"ffffffff"'), { flag: "r+" });
  const released = other.getEntries().find((entry) => isReleased(entry) && entry.message.role === "assistant");
  const errors = t.mock.method(console, "error", () => {});
  assert.equal(released.message.content[1].text, SLIM_PLACEHOLDER);
  assert.equal(errors.mock.callCount(), 1);
});

test("after a compaction the summarized entries go to the file; what the agent still holds never does", async (t) => {
  const dirs = await scratch(t);
  const { path } = writeSession(dirs);
  const lazy = await openLazySessionManager(path);
  const held = lazy.appendMessage(reply(20));
  lazy.appendMessage(result(20));
  const kept = lazy.appendMessage(reply(21));
  lazy.appendMessage(result(21));
  lazy.appendCompaction("a later summary", kept, 2000);
  const heldEntry = lazy.getEntry(held);
  await settleLazyBodies(lazy, () => [heldEntry.message]);
  assert.equal(isReleased(heldEntry), false, "a message the agent holds stays whole");
  const summarized = lazy.getBranch().filter((entry) => entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === "call-20");
  assert.equal(summarized.length, 1);
  assert.equal(isReleased(summarized[0]), true);
  for (const entry of lazy.buildContextEntries()) assert.equal(isReleased(entry), false);
  await settleLazyBodies(lazy, () => []);
  assert.equal(isReleased(heldEntry), true);
  sameAsPi(lazy, SessionManager.open(path, undefined), true);
});

test("a release after a compaction leaves the kept view's own entries as they were", async (t) => {
  const dirs = await scratch(t);
  const { path } = writeSession(dirs);
  // In the context and whole in the view: an image of the user's.
  SessionManager.open(path, undefined).appendMessage(user("look", "B"));
  const view = await loadSessionView(path, { keep: true });
  const before = view.getEntries();
  const lazy = await openLazySessionManager(path);
  const kept = lazy.appendMessage(reply(21));
  lazy.appendCompaction("a later summary", kept, 2000);
  await settleLazyBodies(lazy, () => []);
  assert.ok(lazy.getEntries().some(isReleased));
  for (const entry of before) assert.equal(isReleased(entry), false);
});

test("a closed session gives its descriptor back, and an entry someone still holds stays readable", async (t) => {
  const dirs = await scratch(t);
  const { path } = writeSession(dirs);
  const { ino } = statSync(path);
  const descriptors = () => Array.from({ length: 1024 }, (_, fd) => fd).filter((fd) => {
    try {
      return fstatSync(fd).ino === ino;
    } catch {
      return false;
    }
  }).length;
  const lazy = await openLazySessionManager(path);
  assert.equal(descriptors(), 1);
  const pass = settleLazyBodies(lazy, () => []);
  await closeLazyBodies(lazy);
  await pass;
  assert.equal(descriptors(), 0);
  await settleLazyBodies(lazy, () => []);
  sameAsPi(lazy, SessionManager.open(path, undefined));
});

test("an open given up closes its descriptor once, not again when it is collected", async (t) => {
  const { path } = writeSession(await scratch(t));
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc");
  // Another process keeps writing to the session, so the open leaves it to pi.
  let opening = true;
  let id = 0;
  const write = () => {
    if (!opening) return;
    appendFileSync(path, `${JSON.stringify({ type: "label", id: `b${String(id++).padStart(7, "0")}`, parentId: null, timestamp: "2027-01-02T00:00:00.000Z", targetId: "x", label: "y" })}\n`);
    setImmediate(write);
  };
  write();
  const lazy = await openLazySessionManager(path);
  opening = false;
  assert.equal(lazy, null);
  const others = Array.from({ length: 16 }, () => openSync(path, "r"));
  t.after(() => others.forEach((fd) => closeSync(fd)));
  for (let round = 0; round < 5; round++) {
    collect();
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  for (const fd of others) fstatSync(fd);
});

test("a move in the tree reads the branch it reaches back whole", async (t) => {
  const { path, ids } = writeSession(await scratch(t));
  const lazy = await openLazySessionManager(path);
  assert.equal(isReleased(lazy.getEntry(ids[1])), true);
  lazy.branch(ids[1]);
  await settleLazyBodies(lazy, () => []);
  for (const entry of lazy.buildContextEntries()) assert.equal(isReleased(entry), false);
  const pi = SessionManager.open(path, undefined);
  pi.branch(ids[1]);
  sameAsPi(lazy, pi);
});

test("a short session is left to pi", async (t) => {
  const { path } = writeSession(await scratch(t));
  LAZY_BODY_LIMITS.minFileBytes = readFileSync(path).length;
  assert.equal(await openLazySessionManager(path), null);
});
