import { randomBytes, randomUUID } from "crypto";
import { existsSync, readFileSync, statSync, writeFileSync } from "fs";
import { open, rename, unlink } from "fs/promises";
import { dirname, join } from "path";
import { CURRENT_SESSION_VERSION, SessionManager } from "@earendil-works/pi-coding-agent";
import { uuidv7 } from "@earendil-works/pi-ai";
import { loadSessionView, type GrowthPoint, type SessionFileView } from "./session-view";
import type { SessionEntry } from "./types";
import { forkSessionName, sessionDisplayTitle } from "./session-fork-name";
import { realPathOrResolved, samePath } from "./paths";
import { scanSessionFileInfo } from "./session-list-scanner";
import { readSubagentRun } from "./subagents";
import { SIDE_SESSION_NAME } from "./session-family";
import { writeUnflushedSession } from "./session-file-write";
import { createSessionToolSelectionEntry, readSessionToolSelection } from "./session-tool-selection";
import { createSideBoundaryEntry, createSideMetadataEntry, readSideRelation, sideExecutableToolNames } from "./side-session";

/**
 * The sidebar's Fork: pi's `/clone` (a copy of the current branch, positioned
 * at its leaf) done on disk, so it never needs, starts or touches an
 * AgentSession and works while the source runs. Unlike `/clone`, the copy is
 * named: the source's title plus a short random suffix (session-fork-name.ts).
 */

export type SessionForkRefusal = "not_found" | "unsaved" | "empty" | "subagent" | "side" | "cwd-invalid" | "cwd-same";

export class SessionForkError extends Error {
  constructor(readonly code: SessionForkRefusal, message: string) {
    super(message);
    this.name = "SessionForkError";
  }
}

/** The session list's first message for a session with no user text (scanSessionFileInfo()). */
const NO_USER_TEXT = "(no messages)";

/**
 * The title the sidebar shows for the source, read as the session list reads
 * its row: the newest `session_info` name in the file, else its first user
 * message. Null when the source has neither (shell-only, or only images from
 * its user): the list's "(no messages)" placeholder is no title to keep, and
 * the copy is left unnamed, to take its first real message as pi's `/clone`
 * would. Undefined when the file cannot be read (not written yet) or the
 * title is blank.
 */
export async function readForkSourceTitle(sourcePath: string): Promise<string | null | undefined> {
  const scanned = await scanSessionFileInfo(sourcePath);
  if (!scanned) return undefined;
  if (!scanned.name && scanned.firstMessage === NO_USER_TEXT) return null;
  return sessionDisplayTitle(scanned).trim() || undefined;
}

/**
 * Copies the branch that ends at the leaf into a new session file beside the
 * source (same directory and cwd, header `parentSession` = the source) and
 * names the copy after `sourceTitle` (readForkSourceTitle(); without one, or
 * with a blank one, after the source's id, as a row with no title shows it)
 * plus 4 random hex digits; `sourceTitle` null leaves the copy unnamed.
 * `liveLeafId` is an open wrapper's leaf (null: its leaf was reset before the
 * first entry); undefined means the file's own leaf, its last entry. Given as
 * a function, it is read after the file's view is loaded, in the same
 * synchronous step that catches the view up with the file and lays out the copy.
 *
 * Only entries already on disk are copied: pi appends each finished entry
 * synchronously in this process, so a run in progress contributes what it has
 * finished. The copy is what pi's createBranchedSession() writes, plus the name
 * as a `session_info` entry, as a rename appends one (`planBranchCopy()`). pi's
 * open-time migration may rewrite an old-version source, as viewing it does;
 * the source is otherwise unchanged.
 */
export async function forkSessionBranch(
  sourcePath: string,
  liveLeafId?: LeafSource,
  sourceTitle?: string | null,
): Promise<{ sessionId: string; path: string; name: string | undefined }> {
  const nameFor = (source: ForkSource) => (sourceTitle === null ? undefined : forkSessionName(
    sourceTitle?.trim() || source.getSessionId().slice(0, 12),
    randomBytes(2).toString("hex"),
    typeof source.getHeader()?.parentSession === "string",
  ));
  const copy = await copySessionBranch(sourcePath, liveLeafId, nameFor);
  return { sessionId: copy.sessionId, path: copy.path, name: copy.name };
}

/**
 * The same copy as a side chat (ADR 0007, `lib/side-session.ts`): the metadata
 * entry goes directly after the header, where the list's bounded head read
 * finds it, with the first copied entry chained under it, and the hidden
 * boundary message goes last, as the new leaf. A parent reads its tool pin from
 * the whole file, and the copy holds one branch, so the pin is written again
 * before the boundary: one set on another branch still binds the side chat. The
 * copy is brand new and has no wrapper yet, so this is the only rewrite it ever
 * gets: the lines are laid out before the file is written, once.
 */
export async function createSideSession(
  sourcePath: string,
  liveLeafId?: LeafSource,
  name: string = SIDE_SESSION_NAME,
): Promise<{ sessionId: string; path: string }> {
  const copy = await copySessionBranch(sourcePath, liveLeafId, () => name, (plan) => {
    const [header, first, ...rest] = plan.lines;
    const firstEntry = { ...plan.entryOf(first) } as { parentId?: string | null };
    const metadata = createSideMetadataEntry(plan.sourceSessionId, `side-${randomUUID()}`, firstEntry.parentId ?? null);
    firstEntry.parentId = metadata.id;
    const leaf = plan.entryOf(rest.at(-1) ?? first) as { id: string };
    const pin = plan.toolSelection && createSessionToolSelectionEntry(plan.toolSelection, `side-tools-${randomUUID()}`, leaf.id);
    // The tools the side chat may run, so the boundary message names them
    // (its request sends the parent's full loadout instead, ADR 0007).
    const permittedTools = sideExecutableToolNames(plan.toolSelection, plan.branchSystemMessages);
    const boundary = createSideBoundaryEntry(`side-boundary-${randomUUID()}`, pin?.id ?? leaf.id, permittedTools);
    const added = [...(pin ? [pin] : []), boundary].map((entry) => JSON.stringify(entry));
    return [header, JSON.stringify(metadata), JSON.stringify(firstEntry), ...rest, ...added];
  });
  return { sessionId: copy.sessionId, path: copy.path };
}

/**
 * pi's Fork for a session whose folder is gone (pi 1.5.2, `switchToForkedSession()`):
 * `SessionManager.forkFrom()` copies the whole file, every branch and its
 * `session_info` names, into a new session of `targetCwd`, filed under that
 * folder's session directory, header `parentSession` = the source. The source
 * stays as it was. Like the sidebar's Fork, it runs on disk with no runtime,
 * and refuses what that refuses: a subagent's or side chat's metadata would
 * fold the copy into a family it no longer belongs to. Also the row menu's
 * "Copy to another project…" (#2569), for a source whose folder is still there,
 * as `pi --fork` in another folder does. Its own folder is refused
 * (`cwd-same`): the row menu's Fork is for that.
 */
export function forkSessionIntoCwd(sourcePath: string, targetCwd: string): { sessionId: string; path: string } {
  if (!existsSync(sourcePath)) throw new SessionForkError("not_found", "Session not found");
  let isDirectory = false;
  try {
    isDirectory = statSync(targetCwd).isDirectory();
  } catch {
    // Missing or unreadable: refused below.
  }
  if (!isDirectory) throw new SessionForkError("cwd-invalid", `Directory does not exist: ${targetCwd}`);

  const source = SessionManager.open(sourcePath);
  const sourceCwd = source.getCwd();
  if (sourceCwd && samePath(realPathOrResolved(sourceCwd), realPathOrResolved(targetCwd))) {
    throw new SessionForkError("cwd-same", `The session is already in this folder: ${targetCwd}`);
  }
  const entries = source.getEntries();
  if (readSubagentRun(entries, "", sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  if (readSideRelation(entries)) throw new SessionForkError("side", "A side chat cannot be forked");
  if (!entries.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }

  const fork = SessionManager.forkFrom(sourcePath, targetCwd);
  const path = fork.getSessionFile();
  if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
  return { sessionId: fork.getSessionId(), path };
}

type LeafSource = string | null | (() => string | null | undefined);

/** What the copy's name is made from: a view of the source, or pi's manager of it. */
type ForkSource = Pick<SessionManager, "getSessionId" | "getHeader">;

/** A line of the copy: text, or a line of the source by its byte range, copied as it is. */
type CopyLine = string | { start: number; length: number };

interface BranchCopyPlan {
  lines: CopyLine[];
  /** The entry a line holds, parsed whole. */
  entryOf: (line: CopyLine) => Record<string, unknown>;
  sessionId: string;
  path: string;
  name: string | undefined;
  sourceSessionId: string;
  toolSelection: string[] | undefined;
  branchSystemMessages: ReturnType<typeof collectBranchSystemMessages>;
}

type CopyResult = Omit<BranchCopyPlan, "lines" | "entryOf">;

/**
 * The branch copy, through the source's view (lib/session-view.ts): the lines
 * are laid out synchronously, with the leaf read in that same step, and copied
 * from the source by byte range, asynchronously. The bytes a range names never
 * change while the file only grows, which is checked again once they are
 * copied. A source the view leaves to pi, or one replaced meanwhile, is copied
 * through pi's own `createBranchedSession()`, synchronously, as before.
 */
async function copySessionBranch(
  sourcePath: string,
  liveLeafId: LeafSource | undefined,
  nameFor: (source: ForkSource) => string | undefined,
  rewrite?: (plan: BranchCopyPlan) => CopyLine[],
): Promise<CopyResult> {
  const readLeaf = () => (typeof liveLeafId === "function" ? liveLeafId() : liveLeafId);
  // SessionManager.open() of a missing path silently starts an empty session.
  if (!existsSync(sourcePath)) throw missingSource(readLeaf() !== undefined);
  const view = await loadSessionView(sourcePath);
  // From here to the plan, no await: the leaf and the file are read together.
  const leafId = readLeaf();
  if (!view || view.refreshSync() === null) return copyWithSessionManager(sourcePath, leafId, nameFor, rewrite);
  const plan = planBranchCopy(view, leafId, nameFor);
  const point = view.checkpoint();
  const lines = rewrite ? rewrite(plan) : plan.lines;
  await writeCopy(view, point, lines, plan.path);
  const { sessionId, path, name, sourceSessionId, toolSelection, branchSystemMessages } = plan;
  return { sessionId, path, name, sourceSessionId, toolSelection, branchSystemMessages };
}

function missingSource(live: boolean): SessionForkError {
  return live
    ? new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.")
    : new SessionForkError("not_found", "Session not found");
}

/** The refusals of a branch copy, the same for either way of making it. */
function checkBranch(branch: readonly SessionEntry[], sourcePath: string): void {
  // A copy carrying a subagent's metadata would be read as that subagent and
  // folded, out of sight, into its parent's family.
  if (readSubagentRun(branch, "", sourcePath)) {
    throw new SessionForkError("subagent", "A subagent session cannot be forked");
  }
  // The same read for a side chat: forking it would leak its parent's context
  // into a visible session (ADR 0007; promote is the intended path).
  if (readSideRelation(branch)) {
    throw new SessionForkError("side", "A side chat cannot be forked");
  }
  if (!branch.some((entry) => entry.type === "message")) {
    throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  }
}

/** pi's short entry id (SessionManager's generateId()), unique among `taken`. */
function generateEntryId(taken: { has(id: string): boolean }): string {
  for (let i = 0; i < 100; i++) {
    const id = randomUUID().slice(0, 8);
    if (!taken.has(id)) return id;
  }
  return randomUUID();
}

/**
 * The lines pi's `createBranchedSession(leafId)` writes for the view's file,
 * then the `session_info` entry `appendSessionInfo(name)` appends: a new
 * header; the branch without its label entries, each rechained under the
 * previous one it keeps (a compaction's `firstKeptEntryId` moved off a dropped
 * label); then the labels of the copied entries as new label entries. pi writes
 * an entry with `JSON.stringify({ ...entry, parentId })`, so a line whose
 * parent stays is the source's own line, and only the others are written again.
 */
function planBranchCopy(
  view: SessionFileView,
  leafId: string | null | undefined,
  nameFor: (source: ForkSource) => string | undefined,
): BranchCopyPlan {
  const sourcePath = view.getSessionFile();
  const leaf = leafId === undefined ? view.getLeafId() : leafId;
  if (!leaf) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  // The wrapper's leaf is an entry not written yet.
  if (!view.getEntry(leaf)) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }
  const branch = view.getBranch(leaf);
  checkBranch(branch, sourcePath);

  const name = nameFor(view);
  const sourceSessionId = view.getSessionId();
  const toolSelection = readSessionToolSelection(view.getEntries());
  const branchSystemMessages = collectBranchSystemMessages(branch);

  const lines: CopyLine[] = [];
  const kept: SessionEntry[] = [];
  const replacementByLabelId = new Map<string, string>();
  const pendingLabelIds: string[] = [];
  let pathParentId: string | null = null;
  for (const entry of branch) {
    if (entry.type === "label") {
      pendingLabelIds.push(entry.id);
      continue;
    }
    for (const labelId of pendingLabelIds) replacementByLabelId.set(labelId, entry.id);
    pendingLabelIds.length = 0;
    const firstKeptEntryId = entry.type === "compaction"
      ? entry.firstKeptEntryId === entry.id ? entry.id : (replacementByLabelId.get(entry.firstKeptEntryId) ?? entry.firstKeptEntryId)
      : undefined;
    const range = view.lineRange(entry);
    const same = range && Object.hasOwn(entry, "parentId") && entry.parentId === pathParentId
      && (entry.type !== "compaction" || firstKeptEntryId === entry.firstKeptEntryId);
    if (same) {
      lines.push({ start: range.start, length: range.length });
    } else {
      const [whole] = view.fullEntries([entry]);
      lines.push(JSON.stringify(entry.type === "compaction"
        ? { ...whole, parentId: pathParentId, firstKeptEntryId }
        : { ...whole, parentId: pathParentId }));
    }
    kept.push(entry);
    pathParentId = entry.id;
  }

  const sessionId = uuidv7();
  const timestamp = new Date().toISOString();
  const path = join(dirname(sourcePath), `${timestamp.replace(/[:.]/g, "-")}_${sessionId}.jsonl`);
  const cwd = view.getHeader().cwd;
  // pi resolves the header's cwd as its manager's (a `~`, a file URL, a Windows shell path).
  const header = {
    type: "session",
    version: CURRENT_SESSION_VERSION,
    id: sessionId,
    timestamp,
    cwd: SessionManager.inMemory(typeof cwd === "string" ? cwd : undefined).getCwd(),
    parentSession: sourcePath,
  };

  const ids = new Set(kept.map((entry) => entry.id));
  let parentId: string | null = kept.at(-1)?.id || null;
  for (const [targetId, label] of view.getLabels()) {
    if (!ids.has(targetId)) continue;
    const labelEntry = { type: "label", id: generateEntryId(ids), parentId, timestamp: view.getLabelTimestamp(targetId), targetId, label };
    ids.add(labelEntry.id);
    lines.push(JSON.stringify(labelEntry));
    parentId = labelEntry.id;
  }
  if (name) {
    const info = { type: "session_info", id: generateEntryId(ids), parentId, timestamp: new Date().toISOString(), name: name.replace(/[\r\n]+/g, " ").trim() };
    lines.push(JSON.stringify(info));
  }
  lines.unshift(JSON.stringify(header));

  const entryOf = (line: CopyLine): Record<string, unknown> => {
    if (typeof line === "string") return JSON.parse(line) as Record<string, unknown>;
    const entry = kept.find((candidate) => view.lineRange(candidate)?.start === line.start);
    return (entry ? view.fullEntries([entry])[0] : {}) as unknown as Record<string, unknown>;
  };
  return { lines, entryOf, sessionId, path, name, sourceSessionId, toolSelection, branchSystemMessages };
}

const COPY_CHUNK_BYTES = 4 * 1024 * 1024;

/**
 * Writes the copy beside its final name and renames it into place, so no list
 * scan meets half a file. Source ranges next to each other are copied as one.
 * The source must still hold the bytes the view had read when the copy was
 * planned (`point`): checked once they are copied, as a rewrite meanwhile
 * would have changed them. Appends meanwhile, and other reads carrying the
 * view on over them, change nothing the copy took.
 */
async function writeCopy(view: SessionFileView, point: GrowthPoint, lines: readonly CopyLine[], path: string): Promise<void> {
  const partial = `${path}.${randomBytes(4).toString("hex")}.partial`;
  const source = await open(view.getSessionFile(), "r");
  try {
    const target = await open(partial, "wx");
    try {
      const chunk = Buffer.allocUnsafe(COPY_CHUNK_BYTES);
      let pendingText: string[] = [];
      const flushText = async () => {
        if (pendingText.length === 0) return;
        await target.write(pendingText.join(""));
        pendingText = [];
      };
      for (let index = 0; index < lines.length; index++) {
        const line = lines[index];
        if (typeof line === "string") {
          pendingText.push(line, "\n");
          continue;
        }
        await flushText();
        // A run of consecutive source lines, newlines included.
        const start = line.start;
        let end = line.start + line.length + 1;
        while (index + 1 < lines.length) {
          const next = lines[index + 1];
          if (typeof next === "string" || next.start !== end) break;
          end = next.start + next.length + 1;
          index++;
        }
        for (let position = start; position < end;) {
          const { bytesRead } = await source.read(chunk, 0, Math.min(chunk.length, end - position), position);
          if (bytesRead <= 0) throw new Error("The session file ended before its copy did");
          await target.write(chunk.subarray(0, bytesRead));
          position += bytesRead;
        }
      }
      await flushText();
    } finally {
      await target.close();
    }
    if (!(await view.stillHolds(point))) throw new Error("The session file was rewritten while it was copied");
    await rename(partial, path);
  } catch (error) {
    await unlink(partial).catch(() => {});
    throw error;
  } finally {
    await source.close();
  }
}

/** The copy through pi's own `createBranchedSession()`, for a source the view leaves to pi. */
function copyWithSessionManager(
  sourcePath: string,
  leafIdRead: string | null | undefined,
  nameFor: (source: ForkSource) => string | undefined,
  rewrite?: (plan: BranchCopyPlan) => CopyLine[],
): CopyResult {
  // The copy goes beside the source, where its family is. Since pi 1.8, open()
  // without a session directory files new sessions under the cwd's default one.
  const manager = SessionManager.open(sourcePath, dirname(sourcePath));
  const leafId = leafIdRead !== undefined ? leafIdRead : manager.getLeafId();
  if (!leafId) throw new SessionForkError("empty", "Nothing to fork: the session has no messages");
  // The wrapper's leaf is an entry not written yet.
  if (!manager.getEntry(leafId)) {
    throw new SessionForkError("unsaved", "This session has not been saved yet. Send a message before forking it.");
  }

  const branch = manager.getBranch(leafId);
  checkBranch(branch, sourcePath);

  // Read before createBranchedSession() repoints the instance to the copy.
  const name = nameFor(manager);
  const sourceSessionId = manager.getSessionId();
  const toolSelection = readSessionToolSelection(manager.getEntries());
  const branchSystemMessages = collectBranchSystemMessages(branch);
  const path = manager.createBranchedSession(leafId);
  // Appended to the copy's file; a shell-only copy keeps it in memory until
  // it is written below.
  if (name) manager.appendSessionInfo(name);
  if (path && !existsSync(path)) {
    // pi writes the copy only once it has a user or assistant message; a
    // shell-only branch (pi-web keeps those sessions) is written here.
    writeUnflushedSession(manager, path);
  }
  if (!path || !existsSync(path)) throw new Error("Failed to fork the session");
  const result = { sessionId: manager.getSessionId(), path, name, sourceSessionId, toolSelection, branchSystemMessages };
  if (rewrite) {
    const lines = rewrite({
      ...result,
      lines: readFileSync(path, "utf8").trimEnd().split("\n"),
      entryOf: (line) => JSON.parse(line as string) as Record<string, unknown>,
    });
    writeFileSync(path, lines.join("\n") + "\n", { encoding: "utf8" });
  }
  return result;
}

/** The branch's system messages: they carry the prompt and the tool loadout. */
function collectBranchSystemMessages(branch: ReturnType<SessionManager["getBranch"]>) {
  return branch.flatMap((entry) => (entry.type === "message" && entry.message.role === "system" ? [entry.message] : []));
}
