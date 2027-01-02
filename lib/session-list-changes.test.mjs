import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import test, { mock } from "node:test";
import { createJiti } from "jiti";

// Every session file a listing reads, by path: mocked before the first scan, as the scanner's
// own tests do, since through jiti the scanner keeps the function its first call found.
const reads = [];
// How many summaries were being scanned when each of those reads began.
const summariesAtRead = [];
// Reads of these paths wait for their promise: a listing held in the middle of its scan.
const gates = new Map();
const createReadStream = fs.createReadStream;
mock.method(fs, "createReadStream", (path, ...rest) => {
  reads.push(path);
  summariesAtRead.push(globalThis.__piWebSummaryScans?.size ?? 0);
  const gate = gates.get(path);
  if (!gate) return createReadStream(path, ...rest);
  gates.delete(path);
  return Readable.from((async function* () {
    await gate;
    yield* createReadStream(path, ...rest);
  })());
});
syncBuiltinESMExports();

const jiti = createJiti(import.meta.url);
const scanner = await jiti.import("./session-list-scanner.ts");
const { listAllSessions, listSessionSummaries, invalidateSessionListCache } = await jiti.import("./session-reader.ts");
const { readSessionRelation } = await jiti.import("./session-relation.ts");

const timestamp = "2026-01-01T00:00:00.000Z";
const line = (entry) => JSON.stringify(entry) + "\n";
let messages = 0;
const message = (role, text, time = timestamp) => ({
  type: "message", id: `m${++messages}`, parentId: null, timestamp: time, message: { role, content: [{ type: "text", text }] },
});

function fixture(t) {
  const previous = { agentDir: process.env.PI_CODING_AGENT_DIR, home: process.env.HOME };
  const root = fs.mkdtempSync(join(tmpdir(), "pi-web-list-changes-"));
  const dir = join(root, "agent", "sessions", "project");
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(join(root, "home"));
  process.env.PI_CODING_AGENT_DIR = join(root, "agent");
  process.env.HOME = join(root, "home");
  const reset = () => {
    scanner.resetSessionScanIndexForTests();
    globalThis.__piSessionListChanges = undefined;
    globalThis.__piSessionListBuild = undefined;
    invalidateSessionListCache();
  };
  reset();
  t.after(() => {
    reset();
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agentDir], ["HOME", previous.home]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });
  function write(id, entries = [], header = {}) {
    const path = join(dir, `${id}.jsonl`);
    fs.writeFileSync(path, line({ type: "session", version: 3, id, cwd: root, timestamp, ...header }) + entries.map(line).join(""));
    return path;
  }
  /** What a listing that stats every file gives now. */
  async function fullList() {
    invalidateSessionListCache();
    return listAllSessions();
  }
  return { root, dir, write, fullList, restart: reset, indexPath: join(root, "agent", "pi-web-session-index.json") };
}

const byId = (rows) => Object.fromEntries(rows.map((row) => [row.id, row]));

test("a change that names its file rescans that file alone and keeps every other row", async (t) => {
  const { write, fullList } = fixture(t);
  const a = write("a", [message("user", "first")]);
  const b = write("b", [message("user", "second", "2026-01-02T00:00:00.000Z")]);
  write("c", [message("user", "third", "2026-01-03T00:00:00.000Z")]);
  const before = await listAllSessions();

  fs.appendFileSync(a, line(message("assistant", "later", "2026-01-04T00:00:00.000Z")));
  invalidateSessionListCache(a);
  reads.length = 0;
  const after = await listAllSessions();
  assert.deepEqual(reads, [a], "only the named file is read");
  assert.deepEqual(after.map((row) => row.id), ["a", "c", "b"], "the changed row moves to its place");
  assert.equal(byId(after).a.messageCount, 2);
  assert.equal(byId(after).b, byId(before).b, "an unchanged row is the same object");
  assert.equal(byId(after).c, byId(before).c);
  assert.deepEqual(after, await fullList(), "the same list a full listing gives");

  // A name, as the wrapper's session_info_changed names it.
  fs.appendFileSync(b, line({ type: "session_info", name: "Named" }));
  invalidateSessionListCache(b);
  assert.equal(byId(await listAllSessions()).b.name, "Named");
});

test("another process's append shows once the last full listing is FULL_LISTING_MS old, or at once after an unnamed change", async (t) => {
  const { write } = fixture(t);
  const a = write("a", [message("user", "first")]);
  const b = write("b", [message("user", "second")]);
  await listAllSessions();

  // The pi CLI appends to b; pi-web's own change names a.
  fs.appendFileSync(b, line(message("assistant", "from the CLI")));
  fs.appendFileSync(a, line(message("assistant", "from pi-web")));
  invalidateSessionListCache(a);
  let rows = byId(await listAllSessions());
  assert.equal(rows.a.messageCount, 2);
  assert.equal(rows.b.messageCount, 1, "not seen while the last full listing is recent");

  globalThis.__piWebSessionListing.at -= scanner.FULL_LISTING_MS;
  invalidateSessionListCache(a);
  rows = byId(await listAllSessions());
  assert.equal(rows.b.messageCount, 2, "a full listing again after FULL_LISTING_MS");

  fs.appendFileSync(b, line(message("user", "again from the CLI")));
  invalidateSessionListCache();
  assert.equal(byId(await listAllSessions()).b.messageCount, 3, "an unnamed change stats every file");
});

test("another run's end shows how far the open sessions have come", async (t) => {
  const { root, write, fullList } = fixture(t);
  const a = write("a", [message("user", "first")]);
  const b = write("b", [message("user", "second")]);
  const c = write("c", [message("user", "third")]);
  await listAllSessions();
  // b runs in this process and names its file only at its end; an open session may also keep its file elsewhere.
  const sessions = globalThis.__piSessions;
  globalThis.__piSessions = new Map([["b", { sessionFile: b }], ["x", { sessionFile: join(root, "elsewhere.jsonl") }], ["new", { sessionFile: undefined }]]);
  t.after(() => { globalThis.__piSessions = sessions; });
  fs.appendFileSync(b, line(message("assistant", "a step")));
  fs.appendFileSync(c, line(message("assistant", "from the CLI")));
  fs.appendFileSync(a, line(message("assistant", "done")));
  invalidateSessionListCache(a);
  reads.length = 0;
  const rows = await listAllSessions();
  assert.deepEqual([...reads].sort(), [a, b], "only the named file and the open sessions' are read");
  assert.deepEqual(rows.map((row) => [row.id, row.messageCount]).sort(), [["a", 2], ["b", 2], ["c", 1]]);
  assert.equal(byId(await fullList()).b.messageCount, 2);
});

test("named new forks and deletes keep origin ids right", async (t) => {
  const { dir, write, fullList } = fixture(t);
  const a = write("a", [message("user", "source")]);
  const b = write("b", [message("user", "other")]);
  const fork = write("fork", [message("user", "copy")], { parentSession: a });
  let rows = byId(await listAllSessions());
  assert.deepEqual(rows.fork.relation, { kind: "fork", originSessionId: "a" });

  const copy = write("copy", [message("user", "a new fork")], { parentSession: b });
  invalidateSessionListCache(copy);
  rows = byId(await listAllSessions());
  assert.deepEqual(rows.copy.relation, { kind: "fork", originSessionId: "b" });
  assert.equal(rows.copy.parentSessionId, "b");

  // The source goes: its fork keeps the relation but loses the origin id.
  fs.rmSync(a);
  invalidateSessionListCache(a);
  let list = await listAllSessions();
  rows = byId(list);
  assert.equal(rows.a, undefined);
  assert.deepEqual(rows.fork.relation, { kind: "fork" });
  assert.equal(rows.fork.parentSessionId, undefined);
  assert.deepEqual(list, await fullList());

  // A file with the source's path again gives the fork its origin id back.
  fs.writeFileSync(join(dir, "a.jsonl"), line({ type: "session", version: 3, id: "a2", cwd: dir, timestamp }) + line(message("user", "back")));
  invalidateSessionListCache(a);
  list = await listAllSessions();
  assert.deepEqual(byId(list).fork.relation, { kind: "fork", originSessionId: "a2" });
  assert.deepEqual(list, await fullList());
  // The filename check finds nothing new: the relisting recorded the files it saw.
  assert.ok(globalThis.__piSessionMembership.files.has(copy));
  void fork;
});

function subagentEntries(status, result = "done") {
  return [
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp,
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath: "/elsewhere/parent.jsonl", profile: "Explore", description: "Inspect" },
    },
    message("user", "task"),
    {
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "meta", timestamp,
      data: { version: 1, status, completedAt: timestamp, result },
    },
  ];
}

test("a subagent's relation is kept in the index with its file's size and mtime", async (t) => {
  const { write, restart, indexPath } = fixture(t);
  const writeChild = (status, result) => write("child", subagentEntries(status, result), { parentSession: "/elsewhere/parent.jsonl" });
  const child = writeChild("completed", "done");
  const mtime = new Date("2026-01-05T00:00:00.000Z");
  fs.utimesSync(child, mtime, mtime);
  const status = async () => byId(await listAllSessions()).child.relation;
  assert.deepEqual(await status(), { kind: "subagent", parentSessionId: "parent-id", profile: "Explore", description: "Inspect", status: "completed" });

  // Rewritten to the same size ("failed" with a longer result) and mtime: the kept relation
  // stands, the file is not read again.
  writeChild("failed", "done!!!");
  fs.utimesSync(child, mtime, mtime);
  invalidateSessionListCache();
  assert.equal((await status()).status, "completed");

  // After a restart it comes from the index.
  await scanner.flushSessionScanIndexForTests();
  restart();
  reads.length = 0;
  assert.equal((await status()).status, "completed");
  assert.deepEqual(reads, []);

  // A changed mtime reads it again.
  fs.utimesSync(child, mtime, new Date(mtime.getTime() + 1000));
  invalidateSessionListCache(child);
  assert.equal((await status()).status, "failed");

  // An index from before relations were kept still loads; the relations are read and kept.
  await scanner.flushSessionScanIndexForTests();
  const saved = JSON.parse(fs.readFileSync(indexPath, "utf8"));
  assert.equal(saved.entries[child].relation.status, "failed");
  delete saved.entries[child].relation;
  fs.writeFileSync(indexPath, JSON.stringify(saved));
  restart();
  assert.equal((await status()).status, "failed");
  await scanner.flushSessionScanIndexForTests();
  assert.equal(JSON.parse(fs.readFileSync(indexPath, "utf8")).entries[child].relation.status, "failed");
});

test("the full listing after a summary takes the summary's relations", async (t) => {
  const { write } = fixture(t);
  const child = write("child", subagentEntries("completed", "done"), { parentSession: "/elsewhere/parent.jsonl" });
  const mtime = new Date("2026-01-05T00:00:00.000Z");
  fs.utimesSync(child, mtime, mtime);
  const [summary] = await listSessionSummaries();
  assert.equal(summary.detailsPending, true);
  assert.equal(summary.relation.status, "completed");
  // Same size and mtime, other bytes ("failed" with a longer result): only a second read could see them.
  write("child", subagentEntries("failed", "done!!!"), { parentSession: "/elsewhere/parent.jsonl" });
  fs.utimesSync(child, mtime, mtime);
  const [row] = await listAllSessions();
  assert.equal(row.detailsPending, undefined);
  assert.equal(row.relation.status, "completed");
});

test("a full listing beside a page's summary reads no transcript until the summary is done", async (t) => {
  const { write } = fixture(t);
  for (let i = 0; i < 40; i++) write(`s${i}`, [message("user", `prompt ${i}`)]);
  reads.length = summariesAtRead.length = 0;
  const order = [];
  const [summary, full] = await Promise.all([
    listSessionSummaries().then((rows) => (order.push("summary"), rows)),
    listAllSessions().then((rows) => (order.push("full"), rows)),
  ]);
  assert.deepEqual(order, ["summary", "full"]);
  assert.equal(summary.length, 40);
  assert.ok(full.every((row) => row.messageCount === 1));
  assert.equal(reads.length, 40);
  assert.ok(summariesAtRead.every((count) => count === 0), "no transcript read while a summary is scanned");
});

test("a relation is read from the file's first two lines and the lifecycle lines of its tail", async (t) => {
  const { write } = fixture(t);
  const child = write("child", [
    ...subagentEntries("completed").slice(0, 1),
    { type: "custom", customType: "pi-web:subagent-status", id: "status", parentId: "meta", timestamp, data: { version: 1, status: "running" } },
    ...Array.from({ length: 400 }, (_, i) => message("assistant", `step ${i} ${"x".repeat(1000)}`)),
    { type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "meta", timestamp, data: { version: 1, status: "aborted", completedAt: timestamp } },
    message("assistant", "after"),
  ], { parentSession: "/elsewhere/parent.jsonl" });
  const parse = JSON.parse;
  let parsedMessages = 0;
  JSON.parse = (text, ...rest) => {
    if (typeof text === "string" && text.startsWith('{"type":"message"')) parsedMessages += 1;
    return parse(text, ...rest);
  };
  try {
    assert.deepEqual(await readSessionRelation(child, "child"), {
      kind: "subagent", parentSessionId: "parent-id", profile: "Explore", description: "Inspect", status: "aborted",
    });
  } finally {
    JSON.parse = parse;
  }
  assert.equal(parsedMessages, 0);
  // A side chat's parent, and a fork's nothing.
  const side = write("side", [{ type: "custom", customType: "pi-web:side", id: "s", parentId: null, timestamp, data: { version: 1, parentSessionId: "main", createdAt: timestamp } }], { parentSession: "/elsewhere/main.jsonl" });
  assert.deepEqual(await readSessionRelation(side, "side"), { kind: "side", parentSessionId: "main" });
  assert.equal(await readSessionRelation(write("fork", [message("user", "hi")], { parentSession: child }), "fork"), null);
});

test("the index is written one entry per line, and either layout loads", async (t) => {
  const { write, restart, indexPath } = fixture(t);
  write("a", [message("user", "first")]);
  write("b", [message("user", "second")]);
  const expected = await listAllSessions();
  await scanner.flushSessionScanIndexForTests();
  const text = fs.readFileSync(indexPath, "utf8");
  assert.equal(text.split("\n").length, 2 + 2, "a head, one line per entry, a tail");
  const parsed = JSON.parse(text);
  assert.deepEqual(Object.keys(parsed.entries).length, 2);

  for (const source of [text, JSON.stringify(parsed)]) {
    fs.writeFileSync(indexPath, source);
    restart();
    reads.length = 0;
    assert.deepEqual(await listAllSessions(), expected);
    assert.deepEqual(reads, [], "every row from the index");
  }
  // A line that does not parse loads nothing, as a file JSON.parse refuses did.
  fs.writeFileSync(indexPath, text.replace(/\n"/, "\n{"));
  restart();
  reads.length = 0;
  assert.deepEqual(await listAllSessions(), expected);
  assert.equal(reads.length, 2);
});

/** Hold the next read of `path` until the returned function is called. */
function holdRead(path) {
  let release;
  gates.set(path, new Promise((resolve) => { release = resolve; }));
  return () => release();
}

async function until(condition) {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

const countsOf = (rows) => Object.fromEntries(rows.map((row) => [row.id, row.messageCount]));

test("a full listing that lands after a relisting keeps what the relisting saw", async (t) => {
  const { write, dir } = fixture(t);
  const a = write("a", [message("user", "first")]);
  const slow = write("slow", [message("user", "second")]);
  const p = write("p", [message("user", "third")]);
  await scanner.listSessionsIncremental();

  // A full listing stats every file, then is held scanning the one that changed.
  fs.appendFileSync(slow, line(message("assistant", "more")));
  const release = holdRead(slow);
  reads.length = 0;
  const full = scanner.listSessionsIncremental();
  await until(() => reads.includes(slow));

  // Meanwhile a fork is made and p's run ends, each named.
  const fork = write("fork", [message("user", "copy")], { parentSession: a });
  fs.appendFileSync(p, line(message("assistant", "reply")) + line(message("user", "again")));
  const relisted = await scanner.relistSessionFiles(new Set([fork, p]));
  assert.equal(countsOf(relisted).fork, 1);
  assert.equal(countsOf(relisted).p, 3);

  release();
  let rows = countsOf(await full);
  assert.equal(rows.fork, 1, "the fork stays listed");
  assert.equal(rows.p, 3, "p's row does not go back");
  assert.equal(rows.slow, 2);

  // And so does the relisting built on it, for an unrelated change.
  fs.appendFileSync(a, line(message("assistant", "a reply")));
  rows = countsOf(await scanner.relistSessionFiles(new Set([a])));
  assert.deepEqual(rows, { a: 2, slow: 2, p: 3, fork: 1 });
  assert.ok(globalThis.__piSessionMembership.files.has(join(dir, "fork.jsonl")));
});

test("a list started while another still reads looks at that one's changes too", async (t) => {
  const { write, fullList } = fixture(t);
  const renamed = write("renamed", [message("user", "first")]);
  const other = write("other", [message("user", "second")]);
  const gone = write("gone", [message("user", "third")]);
  await fullList();
  const rename = (path, name) => fs.appendFileSync(path, line({ type: "session_info", id: `m${++messages}`, parentId: null, timestamp, name }));

  // A list that knows of one rename is held reading it; the next one is told of another only.
  rename(renamed, "new title");
  let release = holdRead(renamed);
  reads.length = 0;
  invalidateSessionListCache(renamed);
  let first = listAllSessions();
  await until(() => reads.includes(renamed));
  rename(other, "another title");
  invalidateSessionListCache(other);
  await listAllSessions();
  release();
  await first;
  let rows = byId(await listAllSessions());
  assert.equal(rows.other.name, "another title");
  assert.equal(rows.renamed.name, "new title", "kept for as long as the list is");

  // The same for a delete, which names no file.
  rename(renamed, "newer title");
  release = holdRead(renamed);
  reads.length = 0;
  fs.rmSync(gone);
  invalidateSessionListCache();
  first = listAllSessions();
  await until(() => reads.includes(renamed));
  rename(other, "a third title");
  invalidateSessionListCache(other);
  await listAllSessions();
  release();
  await first;
  rows = byId(await listAllSessions());
  assert.deepEqual(Object.keys(rows).sort(), ["other", "renamed"]);
  assert.equal(rows.renamed.name, "newer title");
  assert.equal(globalThis.__piSessionListLoading.size, 0);
});

test("a full listing that lands after a later one leaves the later one in place", async (t) => {
  const { write } = fixture(t);
  const a = write("a", [message("user", "first")]);
  const slow = write("slow", [message("user", "second")]);
  const c = write("c", [message("user", "third")]);
  await scanner.listSessionsIncremental();

  fs.appendFileSync(slow, line(message("assistant", "more")));
  const release = holdRead(slow);
  reads.length = 0;
  const first = scanner.listSessionsIncremental();
  await until(() => reads.includes(slow));

  // c changes after the first listing's stat; a second full listing sees it and lands first.
  fs.appendFileSync(c, line(message("assistant", "reply")));
  const second = await scanner.listSessionsIncremental();
  assert.equal(countsOf(second).c, 2);

  release();
  assert.equal(await first, second, "the later listing's rows, as they are");
  fs.appendFileSync(a, line(message("assistant", "a reply")));
  assert.deepEqual(countsOf(await scanner.relistSessionFiles(new Set([a]))), { a: 2, slow: 2, c: 2 });
});

test("an index write an exit cut short leaves no temp file behind", async (t) => {
  const { root, write, indexPath } = fixture(t);
  for (let i = 0; i < 200; i++) write(`s${i}`, [message("user", `session ${i}`)]);
  const agentDir = join(root, "agent");
  const temps = () => fs.readdirSync(agentDir).filter((name) => name.endsWith(".tmp"));

  // A process that exits while its write is in flight.
  const child = `
    import fs from "node:fs";
    import { createJiti } from "jiti";
    const scanner = await createJiti(${JSON.stringify(import.meta.url)}).import("./session-list-scanner.ts");
    await scanner.listSessionsIncremental();
    void scanner.flushSessionScanIndexForTests();
    while (!fs.readdirSync(${JSON.stringify(agentDir)}).some((name) => name.endsWith(".tmp"))) await new Promise((resolve) => setImmediate(resolve));
    process.exit(0);
  `;
  const { spawnSync } = await import("node:child_process");
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", child], {
    cwd: import.meta.dirname, env: { ...process.env, PI_CODING_AGENT_DIR: agentDir }, encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(temps(), []);
  assert.equal(fs.existsSync(indexPath), false, "the write did not finish");

  // One a killed process left is removed by the next load, unless it may be a write in flight.
  const old = join(agentDir, ".pi-web-session-index.json-killed.tmp");
  const fresh = join(agentDir, ".pi-web-session-index.json-running.tmp");
  fs.writeFileSync(old, "partial");
  fs.writeFileSync(fresh, "partial");
  const past = new Date(Date.now() - 120_000);
  fs.utimesSync(old, past, past);
  await scanner.listSessionsIncremental();
  await until(() => !fs.existsSync(old));
  assert.ok(fs.existsSync(fresh));
});
