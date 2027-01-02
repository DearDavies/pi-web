// What the session list shows of a session with a `parentSession`: a subagent's run, a side
// chat's parent, or nothing (a fork). Read from the file's bounded head and, for a subagent, its
// bounded tail, without blocking: the list used to read these synchronously for every such file
// on every rebuild, seconds of blocked event loop on 8,000 subagents after a restart. The scanner
// keeps the answer beside the row in its persisted index, valid for the same size and mtime.
import { open, type FileHandle } from "node:fs/promises";
import { isRecord } from "./is-record";
import { readSideRelation } from "./side-session";
import { readSubagentRun, SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE } from "./subagents";
import type { SessionEntry, SubagentSessionStatus } from "./types";

export type ScannedRelation =
  | { kind: "subagent"; parentSessionId: string; profile: string; description: string; status: SubagentSessionStatus }
  | { kind: "side"; parentSessionId: string }
  /** A fork: nothing in the file names a family parent. */
  | null;

const RELATION_HEAD_MAX_BYTES = 256 * 1024;
const RELATION_HEAD_MAX_LINES = 2;
const RELATION_TAIL_MAX_BYTES = 256 * 1024;
const READ_CHUNK_BYTES = 64 * 1024;

/**
 * What readSubagentRun() takes from a subagent's tail is its last result or
 * status entry, so only a line holding one of these is parsed: parsing every
 * line of the 256 KB tail was over a third of a cold list's ~400 ms on 1,195
 * subagent files. The type alone, whatever spaces another tool wrote before it.
 */
const SUBAGENT_LIFECYCLE_MARKERS = [SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE].map((type) => JSON.stringify(type));

/** The statuses readSubagentRun() gives a persisted run. */
const STORED_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "aborted", "queued", "running", "interrupted"]);

function parseEntries(lines: readonly string[]): SessionEntry[] {
  return lines.flatMap((line) => {
    try {
      return [JSON.parse(line) as SessionEntry];
    } catch {
      return [];
    }
  });
}

/** The first `maxLines` lines within `maxBytes`; a line cut off by the limit is dropped, one cut off by the end kept. */
async function readHeadLines(handle: FileHandle, maxBytes: number, maxLines: number): Promise<string[]> {
  const chunks: Buffer[] = [];
  let position = 0;
  let newlineCount = 0;
  let reachedEof = false;
  while (position < maxBytes && newlineCount < maxLines) {
    const buffer = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, maxBytes - position));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, position);
    if (bytesRead === 0) {
      reachedEof = true;
      break;
    }
    position += bytesRead;
    const data = buffer.subarray(0, bytesRead);
    let end = data.length;
    for (let index = data.indexOf(0x0a); index !== -1; index = data.indexOf(0x0a, index + 1)) {
      newlineCount += 1;
      if (newlineCount === maxLines) {
        end = index + 1;
        break;
      }
    }
    chunks.push(data.subarray(0, end));
  }
  const source = Buffer.concat(chunks).toString("utf8");
  const lines = source.split("\n");
  if (!reachedEof && !source.endsWith("\n")) lines.pop();
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
}

/** The whole lines of the last `maxBytes`. */
async function readTailLines(handle: FileHandle, maxBytes: number): Promise<string[]> {
  const fileSize = (await handle.stat()).size;
  const start = Math.max(0, fileSize - maxBytes);
  const buffer = Buffer.allocUnsafe(fileSize - start);
  const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
  if (bytesRead === 0) return [];
  const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
  if (start > 0) {
    const previousByte = Buffer.allocUnsafe(1);
    await handle.read(previousByte, 0, 1, start - 1);
    if (previousByte[0] !== 0x0a) lines.shift();
  }
  if (lines.at(-1) === "") lines.pop();
  return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
}

/**
 * A session file's relation: pi-web writes the entry that names a subagent's or side chat's
 * parent right after the header, and a subagent's status is its last result or status entry.
 * Throws when the file cannot be read.
 */
export async function readSessionRelation(filePath: string, sessionId: string): Promise<ScannedRelation> {
  const handle = await open(filePath, "r");
  try {
    const prefix = parseEntries((await readHeadLines(handle, RELATION_HEAD_MAX_BYTES, RELATION_HEAD_MAX_LINES)).slice(1));
    const isSubagent = prefix.some((entry) => entry.type === "custom" && entry.customType === SUBAGENT_META_TYPE);
    const entries = isSubagent
      ? [
        ...prefix,
        ...parseEntries((await readTailLines(handle, RELATION_TAIL_MAX_BYTES))
          .filter((line) => SUBAGENT_LIFECYCLE_MARKERS.some((marker) => line.includes(marker)))),
      ]
      : prefix;
    const subagent = readSubagentRun(entries, sessionId, filePath);
    if (subagent) {
      const { parentSessionId, profile, description, status } = subagent;
      return { kind: "subagent", parentSessionId, profile, description, status };
    }
    const side = readSideRelation(entries);
    return side ? { kind: "side", parentSessionId: side.parentSessionId } : null;
  } finally {
    await handle.close();
  }
}

/** A relation from the persisted index, or undefined when it is missing or malformed (read again). */
export function storedRelation(value: unknown): ScannedRelation | undefined {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.parentSessionId !== "string") return undefined;
  if (value.kind === "side") return { kind: "side", parentSessionId: value.parentSessionId };
  if (
    value.kind === "subagent"
    && typeof value.profile === "string"
    && typeof value.description === "string"
    && typeof value.status === "string"
    && STORED_STATUSES.has(value.status)
  ) {
    return {
      kind: "subagent",
      parentSessionId: value.parentSessionId,
      profile: value.profile,
      description: value.description,
      status: value.status as SubagentSessionStatus,
    };
  }
  return undefined;
}
