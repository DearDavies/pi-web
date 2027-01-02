// Run by rpc-manager-heap-guard.test.mjs in a process with a small heap: opens more sessions than it holds.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { startRpcSession, getRpcSession } = await jiti.import("./rpc-manager.ts");

const SESSIONS = 30;
const dir = process.argv[2];
const cwd = join(dir, "project");
mkdirSync(cwd, { recursive: true });
const timestamp = "2026-01-01T00:00:00.000Z";

const files = Array.from({ length: SESSIONS }, (_, session) => {
  const lines = [{ type: "session", version: 3, id: `heap-${session}`, timestamp, cwd }];
  for (let entry = 0; entry < 200; entry += 1) {
    lines.push({
      type: "message", id: `e${entry}`, parentId: entry ? `e${entry - 1}` : null, timestamp,
      message: { role: "user", timestamp: 1, content: [{ type: "text", text: `${session} ${entry} `.repeat(10_000) }] },
    });
  }
  const file = join(dir, `${timestamp.replaceAll(":", "-")}_heap-${session}.jsonl`);
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  return file;
});

const open = async (session) => (await startRpcSession(`heap-${session}`, files[session], undefined, {})).session.isAlive();
let opened = 0;
for (let session = 0; session < SESSIONS; session += 1) {
  if (await open(session)) opened += 1;
  if (session === 0) getRpcSession("heap-0").onEvent(() => {});
  // Sessions just used do not close (JUST_USED_MS).
  await new Promise((resolve) => setTimeout(resolve, 200));
}
const isOpen = (session) => Boolean(getRpcSession(`heap-${session}`)?.isAlive());
const result = {
  sessions: SESSIONS, opened, open: files.filter((_, session) => isOpen(session)).length, watched: isOpen(0), reopened: await open(1),
};
console.log(JSON.stringify(result));
process.exit(0);
