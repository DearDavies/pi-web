import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { registerSessionLivenessProvider } = await jiti.import("./session-liveness.ts");

const dir = mkdtempSync(join(tmpdir(), "pi-web-heap-guard-"));
test.after(() => rmSync(dir, { recursive: true, force: true }));
const sessionFile = join(dir, "session.jsonl");
writeFileSync(sessionFile, "{}\n");

function open(t, options = {}) {
  const inner = {
    sessionId: "session-1", sessionFile, isBashRunning: false, isStreaming: false, isCompacting: false, pendingMessageCount: 0,
    extensionRunner: {}, agent: { state: {} }, subscribe: () => () => {}, dispose() {},
    clearQueue: () => ({ steering: [], followUp: [] }), ...options,
  };
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const wrapper = new AgentSessionWrapper(inner);
  t.after(() => wrapper.destroy());
  wrapper.start();
  t.mock.timers.tick(5_000);
  return { wrapper, inner };
}

test("an idle session that no page shows may close for memory", (t) => {
  const { wrapper } = open(t);
  assert.equal(wrapper.closableSince(), 1_000_000);
  // A hidden page that still has it selected: it closes after the ones nobody has open.
  wrapper.renewIdleTimer();
  assert.equal(wrapper.closableSince(), null, "just used");
  t.mock.timers.tick(2_000);
  assert.equal(wrapper.closableSince(), 1_005_000);
});

test("a session with work of any kind stays", (t) => {
  const { wrapper, inner } = open(t);
  const stays = (what, on, off) => {
    on();
    assert.equal(wrapper.closableSince(), null, what);
    off();
    assert.notEqual(wrapper.closableSince(), null, `${what} is over`);
  };
  for (const flag of ["isStreaming", "isCompacting", "isBashRunning"]) {
    stays(flag, () => { inner[flag] = true; }, () => { inner[flag] = false; });
  }
  stays("a queued message", () => { inner.pendingMessageCount = 1; }, () => { inner.pendingMessageCount = 0; });
  stays("a command", () => { wrapper.activeMutatingCommands = 1; }, () => { wrapper.activeMutatingCommands = 0; });
  stays("a prompt on its way", () => { wrapper.arrivingPromptCount = 1; }, () => { wrapper.arrivingPromptCount = 0; });
  stays("a copy of the session", () => { wrapper.sessionReplacement = "fork"; }, () => { wrapper.sessionReplacement = null; });
  stays("extensions starting", () => { wrapper.extensionBindingPromise = Promise.resolve(); }, () => { wrapper.extensionsBound = true; });
  stays("an open dialog", () => wrapper.ui.pendingUiRequests.set("a", {}), () => wrapper.ui.pendingUiRequests.delete("a"));
  stays("a file not written yet, as a new chat's before its first message", () => { inner.sessionFile = join(dir, "none.jsonl"); }, () => { inner.sessionFile = sessionFile; });
  let handedOver;
  stays("another session handing over to it", () => { handedOver = wrapper.holdOpen(); }, () => { handedOver(); t.mock.timers.tick(2_000); });
  let leave;
  stays("a page's event stream", () => { leave = wrapper.onEvent(() => {}); }, () => {
    leave();
    // A reload, or a connection that dropped: the page is back in a few seconds.
    t.mock.timers.tick(9_999);
    assert.equal(wrapper.closableSince(), null, "its page may come back");
    t.mock.timers.tick(1);
  });
  let release;
  stays("an extension's background work", () => {
    release = registerSessionLivenessProvider({ name: "test", sessionId: "session-1", isActive: () => true });
  }, () => release());
  const run = { run: { sessionId: "child", parentSessionId: "session-1", status: "running" } };
  stays("a subagent still at work", () => { globalThis.__piSubagentRuns = new Map([["child", run]]); }, () => globalThis.__piSubagentRuns.clear());
});

test("a closing session is not closed again", (t) => {
  const { wrapper } = open(t);
  void wrapper.shutdown();
  assert.equal(wrapper.closableSince(), null);
});

// The whole of it in a process with a small heap: without the guard it runs out of memory.
test("more idle sessions than the memory holds open one after another", { timeout: 120_000 }, () => {
  const script = fileURLToPath(new URL("./rpc-manager-heap-guard.child.mjs", import.meta.url));
  const child = spawnSync(process.execPath, ["--experimental-strip-types", "--max-old-space-size=320", script, dir], {
    encoding: "utf8", env: { ...process.env, HOME: dir, USERPROFILE: dir, PI_CODING_AGENT_DIR: join(dir, "agent"), NODE_OPTIONS: "" },
  });
  assert.equal(child.status, 0, child.stderr.slice(-1500));
  const result = JSON.parse(child.stdout.trim().split("\n").at(-1));
  assert.equal(result.opened, result.sessions);
  assert.ok(result.open < result.sessions, "some closed");
  assert.equal(result.watched, true, "the one a page is connected to stayed");
  assert.equal(result.reopened, true);
});
