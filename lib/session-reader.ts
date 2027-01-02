import {
  SessionManager,
  getAgentDir,
} from "@earendil-works/pi-coding-agent";
import { closeSync, type Dirent, existsSync, fstatSync, openSync, readSync, statSync } from "fs";
import { readdir } from "fs/promises";
import { isAbsolute, join, normalize as normalizePath, relative, resolve as resolvePath, sep } from "path";
import type { AgentMessage, SessionEntry, SessionHeader, SessionInfo, SessionContext, SourceImageContent } from "./types";
import { normalizeToolCalls } from "./normalize";
import { withoutMessageSignatures } from "./message-signatures";
import { withoutRepeatedToolDetails } from "./tool-result-display";
import { getBlankExchanges, getThinkingPreview, getTurnAnchors, isBlankUserMessage, isEmptyReply, type TurnAnchorMessage } from "./message-display";
import { projectIdentityKey } from "./project-identity";
import { sessionPathKey } from "./session-path";
import { MAX_TOOL_RESULT_IMAGE_BYTES, TOOL_RESULT_IMAGE_MIMES } from "./tool-result-images";
import { resolveProject, type ProjectInfo } from "./worktree";
import { readSubagentParentSessionId } from "./subagents";
import { readSideRelation } from "./side-session";
import { catalogFirstMessage, checkSessionMembership, listSessionsIncremental, relistSessionFiles, scanSessionFileInfo, scannedRelation, type ScannedSessionInfo } from "./session-list-scanner";
import { applySplices, listChangeOf, recordListChange } from "./list-splices";
import { readSessionRelation, type ScannedRelation } from "./session-relation";
import { SESSION_ID_PATTERN } from "./session-ui-state-shared";
import { isRecord } from "./is-record";
import { base64DecodedBytes } from "./image-content";
import { cachedSessionView, fullEntriesOf, invalidateSessionView, loadSessionView, type SessionFileView } from "./session-view";
import { computeLiveSessionStats } from "./session-stats";
import { computeLiveSessionTotalActiveMs } from "./session-timing";
import { readSessionTree } from "./project-tree";
import { sessionFacts } from "./session-facts";

export { fullEntriesOf };

export { catalogFirstMessage, getAgentDir };

const SESSION_HEADER_MAX_BYTES = 64 * 1024;
const SESSION_RELATION_MAX_LINES = 2;
// Bounded probe for the newest entry id; never reads a whole session file.
const SESSION_TAIL_PROBE_MAX_BYTES = 64 * 1024;

function readBoundedLines(filePath: string, maxBytes: number, maxLines: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const chunks: Buffer[] = [];
    let position = 0;
    let newlineCount = 0;
    let reachedEof = false;

    while (position < maxBytes && newlineCount < maxLines) {
      const buffer = Buffer.allocUnsafe(Math.min(4096, maxBytes - position));
      const bytesRead = readSync(fd, buffer, 0, buffer.length, position);
      if (bytesRead === 0) {
        reachedEof = true;
        break;
      }
      position += bytesRead;
      const data = buffer.subarray(0, bytesRead);
      let end = data.length;
      for (let index = 0; index < data.length; index += 1) {
        if (data[index] !== 0x0a) continue;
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
  } finally {
    closeSync(fd);
  }
}

function readBoundedTailLines(filePath: string, maxBytes: number): string[] {
  const fd = openSync(filePath, "r");
  try {
    const fileSize = fstatSync(fd).size;
    const start = Math.max(0, fileSize - maxBytes);
    const buffer = Buffer.allocUnsafe(fileSize - start);
    const bytesRead = readSync(fd, buffer, 0, buffer.length, start);
    if (bytesRead === 0) return [];

    const lines = buffer.subarray(0, bytesRead).toString("utf8").split("\n");
    if (start > 0) {
      const previousByte = Buffer.allocUnsafe(1);
      readSync(fd, previousByte, 0, 1, start - 1);
      if (previousByte[0] !== 0x0a) lines.shift();
    }
    if (lines.at(-1) === "") lines.pop();
    return lines.map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  } finally {
    closeSync(fd);
  }
}

function parseSessionEntries(lines: readonly string[]): SessionEntry[] {
  return lines.flatMap((line) => {
    try {
      const entry = JSON.parse(line) as SessionEntry;
      return [entry];
    } catch {
      return [];
    }
  });
}

/**
 * Entry id carried by one serialized JSONL line, or undefined when the line is
 * the session header, malformed, or a torn trailing write mid-append.
 *
 * The header carries the session id rather than an entry id, and the SDK's entry
 * index excludes it — treating it as an entry would evict a fresh wrapper.
 */
function readEntryId(line: string): string | undefined {
  try {
    const entry = JSON.parse(line) as { type?: unknown; id?: unknown };
    if (entry.type === "session") return undefined;
    return typeof entry.id === "string" && entry.id ? entry.id : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Newest entry id recorded on disk, read from a bounded tail so large sessions
 * stay cheap. Undefined when the file is absent (a wrapper that has not flushed
 * its first message yet) or unreadable.
 *
 * Used only on ?force=1 session reads (mount / page refresh). An id the
 * in-memory wrapper never saw means another pi process appended to the file.
 */
export function readLatestSessionEntryId(filePath: string | undefined): string | undefined {
  if (!filePath) return undefined;
  let lines: string[];
  try {
    lines = readBoundedTailLines(filePath, SESSION_TAIL_PROBE_MAX_BYTES);
  } catch {
    return undefined;
  }
  // Walk backwards so a torn trailing line falls back to the previous entry.
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const entryId = readEntryId(lines[index]);
    if (entryId) return entryId;
  }
  return undefined;
}

/**
 * A session file's header, and the session it hangs under when it is a subagent's or a side
 * chat's. Reads two lines, not the file: pi-web writes the entry that names the parent right after
 * the header. A subagent's holds its prompt too, so that line is read whole however long it is.
 */
export function readSessionHead(filePath: string): { header: SessionHeader; familyParentId: string | null } | null {
  const [header, ...entries] = parseSessionEntries(
    readBoundedLines(filePath, Number.POSITIVE_INFINITY, SESSION_RELATION_MAX_LINES),
  ) as [SessionHeader | undefined, ...SessionEntry[]];
  if (header?.type !== "session" || typeof header.id !== "string") return null;
  const familyParentId = readSubagentParentSessionId(entries) ?? readSideRelation(entries)?.parentSessionId ?? null;
  return { header, familyParentId };
}

async function resolveProjects(cwds: Iterable<string>): Promise<Map<string, ProjectInfo>> {
  const projectByCwd = new Map<string, ProjectInfo>();
  await Promise.all([...cwds].map(async (cwd) => {
    projectByCwd.set(cwd, await resolveProject(cwd));
  }));
  return projectByCwd;
}

function withProjectInfo(session: SessionInfo, project: ProjectInfo | undefined): SessionInfo {
  const projectRoot = project?.projectRoot ?? session.cwd;
  return {
    ...session,
    projectRoot,
    projectKey: projectIdentityKey(projectRoot),
    ...(project?.branch ? { branch: project.branch } : {}),
    ...(project?.isWorktree ? { isWorktree: true } : {}),
  };
}

export async function attachSessionProjectInfo(sessions: SessionInfo[]): Promise<SessionInfo[]> {
  const projectByCwd = await resolveProjects(new Set(sessions.map((s) => s.cwd).filter(Boolean)));
  return sessions.map((session) => withProjectInfo(session, session.cwd ? projectByCwd.get(session.cwd) : undefined));
}

export function mergeSessionLists(
  persistedSessions: SessionInfo[],
  supplementalSessions: SessionInfo[],
): SessionInfo[] {
  const byId = new Map(supplementalSessions.map((session) => [session.id, session]));
  // A disk scan is authoritative once the JSONL exists. In particular, this
  // replaces a transient registry snapshot without briefly rendering two rows.
  for (const session of persistedSessions) byId.set(session.id, session);
  return [...byId.values()].sort((a, b) => b.modified.localeCompare(a.modified));
}

/**
 * `relation` is the scanner's (scannedRelation()): a subagent's run or a side
 * chat's parent, read once per file version and kept in its index, so a list
 * rebuild reads no session file for it.
 */
function mapScannedSession(
  scanned: ScannedSessionInfo,
  relation: ScannedRelation | undefined,
  pathToId: Map<string, string>,
  originKey = scanned.parentSessionPath ? sessionPathKey(scanned.parentSessionPath) : undefined,
): SessionInfo {
  cacheSessionPath(scanned.id, scanned.path);
  const originSessionId = originKey !== undefined ? pathToId.get(originKey) : undefined;
  const detailsPending = scanned.detailsPending === true;
  return {
    path: scanned.path,
    id: scanned.id,
    cwd: scanned.cwd,
    name: scanned.name,
    created: scanned.created.toISOString(),
    modified: scanned.modified.toISOString(),
    messageCount: scanned.messageCount,
    firstMessage: scanned.firstMessage,
    parentSessionId: originSessionId,
    ...(relation?.kind === "subagent"
      ? { relation: { kind: "subagent" as const, parentSessionId: relation.parentSessionId, profile: relation.profile, description: relation.description, status: relation.status } }
      : relation?.kind === "side"
        ? { relation: { kind: "side" as const, parentSessionId: relation.parentSessionId } }
        : scanned.parentSessionPath
          ? { relation: { kind: "fork" as const, ...(originSessionId ? { originSessionId } : {}) } }
          : {}),
    transient: false,
    ...(detailsPending ? { detailsPending: true } : {}),
  };
}

/** A built row and what it was built from besides its scanned row. */
interface BuiltRow {
  row: SessionInfo;
  project: ProjectInfo | undefined;
  /** The key of the path its origin id was looked up under, and the id found. */
  originKey?: string;
  originId?: string;
}

/**
 * Rows by the scanned row they were built from. A row is reused only while
 * its project and its origin id are still the ones it was built with, so a
 * row built by any earlier build is right to reuse; entries go with their
 * scanned rows.
 */
const builtRows = new WeakMap<ScannedSessionInfo, BuiltRow>();

/** The last list built from a scan, kept so the next one rebuilds only the rows that changed. */
interface BuiltList {
  scanned: readonly ScannedSessionInfo[];
  rows: SessionInfo[];
  /** Session id by path key, over every row of `scanned`. */
  pathToId: Map<string, string>;
  /** Rows per cwd. */
  cwds: Map<string, number>;
  projects: Map<string, ProjectInfo>;
  /**
   * The rows of the build before: held until the next build, so what the route keeps per list
   * (by list, weakly) is still there when it follows this build's splices from them.
   */
  previousRows?: SessionInfo[];
  /** invalidateSessionPathCache() calls when it was built, and the path cache then. */
  pathInvalidations: number;
  pathCache: Map<string, string>;
}

declare global {
  var __piSessionListBuild: BuiltList | undefined;
  var __piSessionPathInvalidations: number | undefined;
}

function sameProject(a: ProjectInfo | undefined, b: ProjectInfo | undefined): boolean {
  return a === b || (!!a && !!b && a.projectRoot === b.projectRoot && a.branch === b.branch && a.isWorktree === b.isWorktree);
}

/** How long the row loop of a build may run before it lets other requests in. */
const BUILD_SLICE_MS = 8;

/**
 * The list's rows for a scan. The scanner hands back the same row object while
 * its file is unchanged, and the splices that made its list from the one
 * before, so a build redoes the path index and the cwd counts for those rows
 * alone and, while no project or origin id changed, splices the new rows into
 * the previous list; the others stay the earlier objects, whose JSON the list
 * answer already holds. Rebuilding every row for one changed session cost
 * ~170 ms of blocked event loop on 16,000 sessions.
 */
async function buildSessionList(scanned: readonly ScannedSessionInfo[], options: { keep?: boolean } = {}): Promise<SessionInfo[]> {
  // A snapshot: builds may overlap (a summary and a full listing), each works from what it started with.
  const previous = globalThis.__piSessionListBuild;
  const change = previous && previous.scanned !== scanned ? listChangeOf(scanned) : undefined;
  const delta = previous && change?.previous === previous.scanned
    ? { splices: change.splices, removed: applySplices(previous.scanned, change.splices, (session) => session).removed }
    : undefined;

  let cwds: Map<string, number>;
  let pathToId: Map<string, string>;
  let changedKeys = false;
  if (previous && previous.scanned === scanned) {
    ({ cwds, pathToId } = previous);
  } else if (previous && delta) {
    const added = delta.splices.flatMap((splice) => splice.insert);
    cwds = new Map(previous.cwds);
    for (const session of delta.removed) {
      if (!session.cwd) continue;
      const count = (cwds.get(session.cwd) ?? 0) - 1;
      if (count > 0) cwds.set(session.cwd, count);
      else cwds.delete(session.cwd);
    }
    for (const session of added) {
      if (session.cwd) cwds.set(session.cwd, (cwds.get(session.cwd) ?? 0) + 1);
    }
    // Only rows that came or went can change what a path key names.
    const named = new Map<string, string | undefined>();
    for (const session of delta.removed) named.set(sessionPathKey(session.path), undefined);
    for (const session of added) named.set(sessionPathKey(session.path), session.id);
    pathToId = previous.pathToId;
    for (const [key, id] of named) {
      if (pathToId.get(key) === id) continue;
      // A copy: an overlapping build may still be reading the previous one.
      if (pathToId === previous.pathToId) pathToId = new Map(previous.pathToId);
      if (id === undefined) pathToId.delete(key);
      else pathToId.set(key, id);
    }
    changedKeys = pathToId !== previous.pathToId;
  } else {
    cwds = new Map();
    pathToId = new Map();
    for (const session of scanned) {
      if (session.cwd) cwds.set(session.cwd, (cwds.get(session.cwd) ?? 0) + 1);
      pathToId.set(sessionPathKey(session.path), session.id);
    }
  }
  const projects = await resolveProjects(cwds.keys());
  const pathInvalidations = globalThis.__piSessionPathInvalidations ?? 0;
  const pathCache = getPathCache();
  const pathsKept = previous?.pathInvalidations === pathInvalidations && previous.pathCache === pathCache;
  const projectsKept = !!previous && [...projects].every(([cwd, project]) => sameProject(previous.projects.get(cwd), project));
  const record = (rows: SessionInfo[]) => {
    if (options.keep !== false) {
      globalThis.__piSessionListBuild = { scanned, rows, previousRows: previous?.rows, pathToId, cwds, projects, pathInvalidations, pathCache };
    }
    return rows;
  };
  if (previous?.scanned === scanned && pathsKept && projectsKept) return previous.rows;

  const buildRow = (session: ScannedSessionInfo): SessionInfo => {
    const project = session.cwd ? projects.get(session.cwd) : undefined;
    const built = builtRows.get(session);
    if (
      built
      && sameProject(built.project, project)
      && (built.originKey === undefined || pathToId.get(built.originKey) === built.originId)
    ) {
      // A kept row skips mapScannedSession(), and so its cacheSessionPath():
      // needed again only after a path was dropped from the cache.
      if (!pathsKept && pathCache.get(session.id) !== session.path) cacheSessionPath(session.id, session.path);
      return built.row;
    }
    const originKey = session.parentSessionPath ? sessionPathKey(session.parentSessionPath) : undefined;
    const row = withProjectInfo(mapScannedSession(session, scannedRelation(session), pathToId, originKey), project);
    builtRows.set(session, {
      row,
      project,
      ...(originKey !== undefined ? { originKey, originId: pathToId.get(originKey) } : {}),
    });
    return row;
  };

  // The rows that changed, into the previous list: no other row's project,
  // origin id or cached path can have changed.
  if (previous && delta && pathsKept && projectsKept && !changedKeys) {
    const { next, splices } = applySplices(previous.rows, delta.splices, buildRow);
    recordListChange(next, previous.rows, splices);
    return record(next);
  }

  const rows = new Array<SessionInfo>(scanned.length);
  let sliceStart = performance.now();
  for (let index = 0; index < scanned.length; index++) {
    rows[index] = buildRow(scanned[index]);
    // A first build makes every row: let other requests in between slices.
    if ((index & 255) === 255 && performance.now() - sliceStart > BUILD_SLICE_MS) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      sliceStart = performance.now();
    }
  }
  return record(rows);
}

/**
 * One session's catalogue row, read the way listAllSessions() reads it
 * (project info, `modified` as the last message time), so the row a caller
 * shows at once is not moved by the next list refresh. Only the file itself
 * is scanned: a fork's `originSessionId` is the caller's to add.
 */
export async function readSessionInfo(filePath: string): Promise<SessionInfo | null> {
  const scanned = await scanSessionFileInfo(filePath, catalogFirstMessage);
  if (!scanned) return null;
  let relation: ScannedRelation | undefined;
  if (scanned.parentSessionPath) {
    try {
      relation = await readSessionRelation(scanned.path, scanned.id);
    } catch {
      // Malformed or concurrently removed: shown as a fork, as the list does.
    }
  }
  const projects = await resolveProjects(scanned.cwd ? [scanned.cwd] : []);
  const pathToId = new Map([[sessionPathKey(scanned.path), scanned.id]]);
  return withProjectInfo(mapScannedSession(scanned, relation, pathToId), scanned.cwd ? projects.get(scanned.cwd) : undefined);
}

/**
 * What changed since the last list build: the session files invalidations
 * named, or `all` after one that named none. At most CHANGED_PATHS_MAX paths;
 * past that, a full listing is as cheap.
 */
interface SessionListChanges {
  paths: Set<string>;
  all: boolean;
}

const CHANGED_PATHS_MAX = 256;

function takeSessionListChanges(): SessionListChanges {
  const changes = globalThis.__piSessionListChanges ?? { paths: new Set(), all: false };
  globalThis.__piSessionListChanges = { paths: new Set(), all: false };
  return changes;
}

/** Adds the changes a build took to `changes`: one that failed puts them back. */
function addSessionListChanges(changes: SessionListChanges, taken: SessionListChanges): void {
  changes.all ||= taken.all;
  for (const path of taken.paths) changes.paths.add(path);
  if (changes.paths.size > CHANGED_PATHS_MAX) {
    changes.all = true;
    changes.paths.clear();
  }
}

/**
 * A list after invalidations that all named their files rescans only those
 * (relistSessionFiles()); any other, or one FULL_LISTING_MS after the last
 * full listing, stats every file. The open sessions' files are looked at too: a
 * run appends all through and names its file only at its end.
 *
 * Builds may overlap, and the last one started is the one kept: it looks at what the
 * unfinished ones took too, or a rename, fork or delete only they knew of stayed out of the
 * list until its next full listing.
 */
async function loadAllSessions(): Promise<SessionInfo[]> {
  const changes = takeSessionListChanges();
  const loading = (globalThis.__piSessionListLoading ??= new Set());
  for (const unfinished of loading) addSessionListChanges(changes, unfinished);
  loading.add(changes);
  try {
    const openFiles = [...(globalThis.__piSessions?.values() ?? [])].flatMap(({ sessionFile }) => sessionFile || []);
    const scanned = (changes.all ? null : await relistSessionFiles(changes.paths, openFiles)) ?? await listSessionsIncremental();
    return await buildSessionList(scanned);
  } catch (error) {
    addSessionListChanges(globalThis.__piSessionListChanges ??= { paths: new Set(), all: false }, changes);
    throw error;
  } finally {
    loading.delete(changes);
  }
}

/**
 * Return a cheap catalogue for the first paint. Changed files contribute only
 * header/stat metadata; a normal listAllSessions() call hydrates the exact
 * counts, names, and first messages afterwards.
 */
export async function listSessionSummaries(): Promise<SessionInfo[]> {
  const scanned = await listSessionsIncremental({ deferDetails: true });
  // Header-only rows are replaced by the full listing that follows: kept as the build to
  // start from, all 16,000 of a first start stayed alive through it and made its many
  // collections a third dearer.
  return buildSessionList(scanned, { keep: !scanned.some((session) => session.detailsPending) });
}

export async function listAllSessions(options: { force?: boolean; allowStale?: boolean } = {}): Promise<SessionInfo[]> {
  if (options.force) invalidateSessionListCache();
  const generation = globalThis.__piSessionListGeneration ?? 0;

  // Return cached result if still fresh (avoids re-scanning session files
  // and re-spawning git processes on every page load).
  const cache = globalThis.__piSessionListCache;
  if (cache && cache.generation === generation && Date.now() - cache.ts < SESSION_LIST_CACHE_TTL_MS) {
    return cache.data;
  }

  // Callers that only need session metadata — mapping search hits onto sidebar
  // rows, for example — can take the previous scan and let the rebuild happen in
  // the background. A rebuild costs hundreds of milliseconds because it re-reads
  // every forked and subagent session, and it is triggered by ordinary agent
  // activity rather than by anything the caller did.
  if (options.allowStale && cache) {
    void listAllSessions().catch(() => undefined);
    return cache.data;
  }

  // Coalescing dedup: concurrent callers share the same in-flight promise
  // only while it belongs to the current cache generation.
  if (globalThis.__piSessionListPromise && globalThis.__piSessionListPromiseGeneration === generation) {
    return globalThis.__piSessionListPromise;
  }

  const loadPromise = loadAllSessions().then((data) => {
    // If a mutation invalidated this scan, make this caller join (or start) a
    // scan for the current generation. Returning the stale result here made a
    // refresh race indistinguishable from a successful refresh.
    if ((globalThis.__piSessionListGeneration ?? 0) !== generation) {
      return listAllSessions();
    }
    globalThis.__piSessionListCache = { data, ts: Date.now(), generation };
    return data;
  });
  const trackedPromise = loadPromise.finally(() => {
    if (globalThis.__piSessionListPromise === trackedPromise) {
      globalThis.__piSessionListPromise = undefined;
      globalThis.__piSessionListPromiseGeneration = undefined;
    }
  });

  globalThis.__piSessionListPromise = trackedPromise;
  globalThis.__piSessionListPromiseGeneration = generation;
  return trackedPromise;
}

// ============================================================================
// Session path caches, stored in globalThis for hot-reload safety.
// ============================================================================
declare global {
  var __piSessionPathCache: Map<string, string> | undefined;
  var __piPathToSessionIdCache: Map<string, string> | undefined;
  var __piSessionListPromise: Promise<SessionInfo[]> | undefined;
  var __piSessionListPromiseGeneration: number | undefined;
  var __piSessionListGeneration: number | undefined;
  var __piSessionListCache: { data: SessionInfo[]; ts: number; generation: number } | undefined;
  var __piSessionListChanges: SessionListChanges | undefined;
  /** What the list builds under way took, until each is done. */
  var __piSessionListLoading: Set<SessionListChanges> | undefined;
}

const SESSION_LIST_CACHE_TTL_MS = 30_000;

function defaultSessionsDir(): string {
  return join(getAgentDir(), "sessions");
}

function resolvePathWithinDefaultSessions(
  filePath: string,
  sessionsDir = resolvePath(defaultSessionsDir()),
): string | null {
  const candidatePath = resolvePath(filePath);
  const relativePath = relative(sessionsDir, candidatePath);
  return relativePath !== ""
    && relativePath !== ".."
    && !relativePath.startsWith(`..${sep}`)
    && !isAbsolute(relativePath)
    ? candidatePath
    : null;
}

async function findSessionPathById(sessionId: string): Promise<string | null> {
  // The filename is only a candidate hint; the bounded header check remains
  // authoritative so future layouts and malformed files use the full fallback.
  if (!SESSION_ID_PATTERN.test(sessionId)) return null;

  let projectDirs: Dirent[];
  const sessionsDir = resolvePath(defaultSessionsDir());
  try {
    projectDirs = await readdir(sessionsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  const suffix = `_${sessionId}.jsonl`;
  let match: string | undefined;
  for (const projectDir of projectDirs) {
    if (!projectDir.isDirectory() && !projectDir.isSymbolicLink()) continue;
    const projectPath = resolvePathWithinDefaultSessions(
      join(sessionsDir, projectDir.name),
      sessionsDir,
    );
    if (!projectPath) continue;

    let files: string[];
    try {
      files = await readdir(projectPath);
    } catch {
      continue;
    }

    for (const file of files) {
      if (!file.endsWith(suffix)) continue;
      const candidate = resolvePathWithinDefaultSessions(
        join(projectPath, file),
        sessionsDir,
      );
      if (!candidate) continue;
      try {
        if (readSessionHeader(candidate)?.id !== sessionId) continue;
      } catch {
        continue;
      }
      // Do not choose between duplicate candidates; retain the existing
      // catalogue fallback for its current resolution semantics.
      if (match && match !== candidate) return null;
      match = candidate;
    }
  }

  return match ?? null;
}

function findSessionIdByPath(filePath: string): string | undefined {
  if (!filePath.endsWith(".jsonl")) return undefined;
  const candidate = resolvePathWithinDefaultSessions(filePath);
  if (!candidate) return undefined;
  try {
    const sessionId = readSessionHeader(candidate)?.id;
    if (!sessionId) return undefined;
    cacheSessionPath(sessionId, candidate);
    return sessionId;
  } catch {
    return undefined;
  }
}

/**
 * Mark the list stale. `changedPath`, the session file the caller changed,
 * lets the next list rescan just that file (see loadAllSessions()); without
 * one, the next list stats every file, as a delete, a move or a write to
 * several files needs.
 */
export function invalidateSessionListCache(changedPath?: string): void {
  globalThis.__piSessionListGeneration = (globalThis.__piSessionListGeneration ?? 0) + 1;
  const changes = (globalThis.__piSessionListChanges ??= { paths: new Set(), all: false });
  if (!changedPath) changes.all = true;
  else if (!changes.all) {
    changes.paths.add(changedPath);
    if (changes.paths.size > CHANGED_PATHS_MAX) {
      changes.all = true;
      changes.paths.clear();
    }
  }
  // The previous scan is kept, not discarded: it is no longer fresh, but it is
  // still a complete catalogue apart from sessions created moments ago. Callers
  // that pass `allowStale` read it instead of paying for a rebuild.
}

export function getSessionListVersion(): number {
  // Session files another process (the pi CLI) creates or deletes bump no
  // version. Every poll of the version may start a filename check instead.
  void checkSessionMembership(defaultSessionsDir(), () => invalidateSessionListCache());
  return globalThis.__piSessionListGeneration ?? 0;
}

function getPathCache(): Map<string, string> {
  if (!globalThis.__piSessionPathCache) globalThis.__piSessionPathCache = new Map();
  return globalThis.__piSessionPathCache;
}

function getPathToIdCache(): Map<string, string> {
  if (!globalThis.__piPathToSessionIdCache) globalThis.__piPathToSessionIdCache = new Map();
  return globalThis.__piPathToSessionIdCache;
}

// ---------------------------------------------------------------------------
// Read-only SessionManager cache.
//
// The history routes read an idle session through its view (lib/session-view.ts,
// `openSessionReader()`); this cache serves what needs every entry whole (a `#`
// mention's transcript, the file routes' reference checks) and the files the
// view leaves to pi.
//
// Opening a large session (SessionManager.open -> full JSONL parse + index
// build) costs 150ms for a small session and ~1.1s for an 82MB one. Detail/
// context/pagination routes re-open the same file on every request whenever no
// live runtime wrapper exists, so a fingerprint-validated cache turns repeat
// opens into ~1ms map hits.
//
// Budget: a count cap alone is not enough. Parsed entries retain 1.1 to
// 1.5 times the file's size in heap (measured: 94MB for 82MB, 22MB for 15MB),
// so twelve large sessions would pin over 1GB. Entries are therefore also capped by the
// summed on-disk size of the cached files, and a single session larger than
// SM_CACHE_LIMITS.maxFileBytes is served fresh instead of being cached — one
// oversize session must not evict every useful entry. What nobody read for
// SM_CACHE_LIMITS.idleMs is dropped too: a glance at a few long sessions held
// up to ~370MB until the server stopped, and slowed every full GC.
//
// Safety: cached managers are READ-ONLY views. Any write path must go through
// a live wrapper or SessionManager.open directly — call openSessionManager
// with { mutable: true } (bypasses the cache) for those. The fingerprint
// (size + mtimeMs + inode) invalidates on external appends (TUI writes) and
// replacements, and invalidateSessionManagerCache(filePath) is called on
// delete/rename.
//
// A session's start takes the manager a read just parsed (takeSessionManager()),
// a file over maxFileBytes included, which waits for it in a one-slot handoff.
// A view cannot be handed over: pi has no public way to build a file-backed
// manager from entries already read, so after a view the start parses. That is
// why openSessionReader() reads a file this cache keeps through its manager.
// ---------------------------------------------------------------------------

interface SmCacheEntry {
  sm: unknown;
  fingerprint: string;
  /** On-disk size, the proxy for this entry's retained heap. */
  bytes: number;
  usedAt: number;
}

declare global {
  var __piSmCache: Map<string, SmCacheEntry> | undefined;
  var __piSmCacheTimer: ReturnType<typeof setTimeout> | undefined;
  var __piSmHandoff: (Omit<SmCacheEntry, "usedAt"> & { pathKey: string; timer: ReturnType<typeof setTimeout> }) | undefined;
}

/** How long an oversize read keeps its manager for the start that usually follows it. */
const SM_HANDOFF_MS = 10_000;

/**
 * Cache budget. Exported so tests can shrink it to values they can actually
 * produce on disk; production never reassigns these.
 */
export const SM_CACHE_LIMITS = {
  /** Most sessions held at once. */
  maxEntries: 12,
  /** Summed on-disk size of cached sessions. */
  maxTotalBytes: 256 * 1024 * 1024,
  /** A session larger than this is never cached — it would evict everything else. */
  maxFileBytes: 64 * 1024 * 1024,
  /** An entry nobody read for this long is dropped. */
  idleMs: 10 * 60_000,
};

function getSmCache(): Map<string, SmCacheEntry> {
  if (!globalThis.__piSmCache) globalThis.__piSmCache = new Map();
  return globalThis.__piSmCache;
}

function sessionFileStats(filePath: string): { fingerprint: string; bytes: number } | null {
  try {
    const stats = statSync(filePath);
    return { fingerprint: `${stats.size}:${stats.mtimeMs}:${stats.ino}`, bytes: stats.size };
  } catch {
    return null;
  }
}

/** Drops what nobody read for SM_CACHE_LIMITS.idleMs, and looks again while anything is held. */
function scheduleSmCacheExpiry(cache: Map<string, SmCacheEntry>): void {
  if (globalThis.__piSmCacheTimer !== undefined) return;
  // Least recently used first (see the touch in openSessionManager()).
  const oldest = cache.values().next().value;
  if (!oldest) return;
  globalThis.__piSmCacheTimer = setTimeout(() => {
    globalThis.__piSmCacheTimer = undefined;
    for (const [pathKey, entry] of cache) {
      if (Date.now() - entry.usedAt < SM_CACHE_LIMITS.idleMs) break;
      cache.delete(pathKey);
    }
    scheduleSmCacheExpiry(cache);
  }, Math.max(1, oldest.usedAt + SM_CACHE_LIMITS.idleMs - Date.now()));
  globalThis.__piSmCacheTimer.unref?.();
}

/** Evict least-recently-used entries until both the count and byte caps hold. */
function evictSmCache(cache: Map<string, SmCacheEntry>): void {
  let total = 0;
  for (const entry of cache.values()) total += entry.bytes;
  while (cache.size > SM_CACHE_LIMITS.maxEntries || total > SM_CACHE_LIMITS.maxTotalBytes) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    total -= cache.get(oldestKey)?.bytes ?? 0;
    cache.delete(oldestKey);
  }
}

function clearSmHandoff(pathKey?: string): void {
  const handoff = globalThis.__piSmHandoff;
  if (!handoff || (pathKey !== undefined && handoff.pathKey !== pathKey)) return;
  clearTimeout(handoff.timer);
  globalThis.__piSmHandoff = undefined;
}

/** Holds one oversize manager briefly: the page's read of a session comes just before its start. */
function stashSmHandoff(pathKey: string, sm: SessionManager, stats: { fingerprint: string; bytes: number }): void {
  clearSmHandoff();
  const timer = setTimeout(() => clearSmHandoff(pathKey), SM_HANDOFF_MS);
  timer.unref?.();
  globalThis.__piSmHandoff = { pathKey, sm, ...stats, timer };
}

export function invalidateSessionManagerCache(filePath?: string): void {
  const cache = getSmCache();
  if (filePath === undefined) {
    cache.clear();
    clearSmHandoff();
    invalidateSessionView();
    return;
  }
  // A file's view stays: it checks its file on every read and carries on over what a wrapper or
  // a rename appends, where this cache's manager would be stale. A delete drops it.
  const pathKey = sessionPathKey(filePath);
  cache.delete(pathKey);
  clearSmHandoff(pathKey);
}

/** For a full heap: lets go of every cached read, but not of one that waits for its session's start. */
export function dropSessionManagerCache(): void {
  getSmCache().clear();
}

/**
 * The manager a read parsed, for the session's start to write through instead of parsing the
 * file again: only while the file is unchanged since that parse, and for the same path, since
 * `SessionManager.open(path, undefined)` is how both open it. It leaves the cache whether taken
 * or not, as the wrapper appends to it. Handing it over is safe because every reader takes what
 * it needs synchronously (`getEntries()` copies) and keeps no manager across an await.
 */
export function takeSessionManager(filePath: string): SessionManager | undefined {
  const pathKey = sessionPathKey(filePath);
  const cache = getSmCache();
  const cached = cache.get(pathKey);
  cache.delete(pathKey);
  const handoff = globalThis.__piSmHandoff?.pathKey === pathKey ? globalThis.__piSmHandoff : undefined;
  clearSmHandoff(pathKey);
  const stats = sessionFileStats(filePath);
  const resolved = resolvePath(filePath);
  for (const candidate of [cached, handoff]) {
    const sm = candidate?.sm as SessionManager | undefined;
    if (sm && candidate?.fingerprint === stats?.fingerprint && sm.getSessionFile() === resolved) return sm;
  }
  return undefined;
}

/**
 * Open a session file, reusing a cached read-only SessionManager when the
 * on-disk fingerprint is unchanged. Pass { mutable: true } when the caller
 * intends to append/branch/rewrite — that path always opens fresh.
 */
export function openSessionManager(
  filePath: string,
  options: { mutable?: boolean } = {},
): SessionManager {
  if (options.mutable) return SessionManager.open(filePath, undefined);

  const cache = getSmCache();
  const pathKey = sessionPathKey(filePath);
  const stats = sessionFileStats(filePath);
  if (stats === null) {
    cache.delete(pathKey);
    return SessionManager.open(filePath, undefined);
  }

  const cached = cache.get(pathKey);
  if (cached && cached.fingerprint === stats.fingerprint) {
    // LRU touch.
    cache.delete(pathKey);
    cached.usedAt = Date.now();
    cache.set(pathKey, cached);
    return cached.sm as SessionManager;
  }

  const sm = SessionManager.open(filePath, undefined);
  if (stats.bytes > SM_CACHE_LIMITS.maxFileBytes) {
    // Too large to hold: drop any stale entry for this path and serve fresh.
    cache.delete(pathKey);
    stashSmHandoff(pathKey, sm, stats);
    return sm;
  }
  cache.set(pathKey, { sm, fingerprint: stats.fingerprint, bytes: stats.bytes, usedAt: Date.now() });
  evictSmCache(cache);
  scheduleSmCacheExpiry(cache);
  return sm;
}

/** The read cache's fingerprint of a session file (size, mtime, inode); null when it is gone. */
export function sessionFileFingerprint(filePath: string): string | null {
  return sessionFileStats(filePath)?.fingerprint ?? null;
}

/**
 * A read that leaves the cache as it was: its manager when current, else a parse nobody keeps.
 * For a poll over many settled sessions, which would otherwise evict every session being read.
 */
export function peekSessionManager(filePath: string): SessionManager {
  const cached = getSmCache().get(sessionPathKey(filePath));
  return cached && cached.fingerprint === sessionFileFingerprint(filePath)
    ? cached.sm as SessionManager
    : SessionManager.open(filePath, undefined);
}

export async function resolveSessionPath(sessionId: string): Promise<string | null> {
  const cached = getPathCache().get(sessionId);
  if (cached) return cached;

  const targetedPath = await findSessionPathById(sessionId);
  if (targetedPath) {
    cacheSessionPath(sessionId, targetedPath);
    return getPathCache().get(sessionId) ?? null;
  }

  // Unknown layouts, malformed candidates, and duplicate IDs retain the
  // existing authoritative catalogue scan instead of negative-caching a miss.
  await listAllSessions();
  return getPathCache().get(sessionId) ?? null;
}

export async function resolveSessionIdByPath(filePath: string): Promise<string | undefined> {
  const pathKey = sessionPathKey(filePath);
  const cached = getPathToIdCache().get(pathKey);
  if (cached) return cached;

  const targetedId = findSessionIdByPath(filePath);
  if (targetedId) return targetedId;

  await listAllSessions();
  return getPathToIdCache().get(pathKey);
}

/**
 * The listed row for `filePath`, or null when Pi Web does not list that file.
 * Accepts only a session file from `listAllSessions()` (with one forced rescan when
 * the path sits inside the default sessions directory and wasn't in the cached list),
 * and checks that the file still exists on disk.
 */
export async function resolveListedSessionByPath(filePath: string): Promise<SessionInfo | null> {
  if (typeof filePath !== "string" || !filePath || filePath.includes("\0")) return null;
  const candidate = resolvePathWithinDefaultSessions(filePath);
  if (!candidate) return null;
  const targetKey = sessionPathKey(candidate);
  const findIn = (sessions: readonly SessionInfo[]) =>
    sessions.find((session) => sessionPathKey(session.path) === targetKey);
  let match = findIn(await listAllSessions());
  if (!match) {
    match = findIn(await listAllSessions({ force: true }));
  }
  return match && existsSync(match.path) ? match : null;
}

export function cacheSessionPath(sessionId: string, filePath: string): void {
  const normalizedPath = normalizePath(filePath);
  const pathKey = sessionPathKey(normalizedPath);
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const previousPath = pathCache.get(sessionId);
  const previousPathKey = previousPath ? sessionPathKey(previousPath) : undefined;
  const previousSessionId = reverseCache.get(pathKey);
  const previousOwnerPath = previousSessionId ? pathCache.get(previousSessionId) : undefined;
  if (previousPathKey && previousPathKey !== pathKey && reverseCache.get(previousPathKey) === sessionId) {
    reverseCache.delete(previousPathKey);
  }
  if (
    previousSessionId &&
    previousSessionId !== sessionId &&
    previousOwnerPath &&
    sessionPathKey(previousOwnerPath) === pathKey
  ) {
    pathCache.delete(previousSessionId);
  }
  pathCache.set(sessionId, normalizedPath);
  reverseCache.set(pathKey, sessionId);
}

export function invalidateSessionPathCache(sessionId: string): void {
  // The next list build restores the paths of the sessions it still lists.
  globalThis.__piSessionPathInvalidations = (globalThis.__piSessionPathInvalidations ?? 0) + 1;
  const pathCache = getPathCache();
  const reverseCache = getPathToIdCache();
  const filePath = pathCache.get(sessionId);
  pathCache.delete(sessionId);
  const pathKey = filePath ? sessionPathKey(filePath) : undefined;
  if (pathKey && reverseCache.get(pathKey) === sessionId) {
    reverseCache.delete(pathKey);
  }
}

export function readSessionHeader(filePath: string): SessionHeader | null {
  const firstLine = readBoundedLines(filePath, SESSION_HEADER_MAX_BYTES, 1)[0]?.trimEnd();
  if (!firstLine) return null;
  try {
    const header = JSON.parse(firstLine) as SessionHeader;
    return header.type === "session" ? header : null;
  } catch {
    return null;
  }
}

export function getSessionEntries(filePath: string): SessionEntry[] {
  const entries = openSessionManager(filePath).getEntries();
  return entries;
}

/**
 * What the history routes read a session file through: its view (lib/session-view.ts), whose
 * entries are slim, or pi's SessionManager for a file the view leaves to pi. Whatever goes out
 * in a reply is taken through `fullEntriesOf()`.
 */
export type SessionReader = SessionManager | SessionFileView;

/**
 * A session file for the history routes, kept between reads. A file this module's manager
 * cache keeps (up to SM_CACHE_LIMITS.maxFileBytes) is read through that manager, as the start
 * that follows a pick takes it instead of parsing again; a view there would only add its pass
 * to the start's parse. A larger file, or one whose view is already kept, goes through its
 * view (`loadSessionView()`): the manager of such a file is not kept, so every read would parse.
 */
export async function openSessionReader(filePath: string): Promise<SessionReader> {
  const stats = sessionFileStats(filePath);
  const cached = getSmCache().get(sessionPathKey(filePath));
  if (stats && cached && cached.fingerprint === stats.fingerprint) return openSessionManager(filePath);
  if (!stats || (stats.bytes <= SM_CACHE_LIMITS.maxFileBytes && !cachedSessionView(filePath))) {
    return openSessionManager(filePath);
  }
  for (let attempt = 0; attempt < 3; attempt++) {
    const view = await loadSessionView(filePath);
    if (!view) break;
    await warmSessionReads(view);
    // A delete of the parent, or a sync tool, may have put another file in its place during
    // those: the view's bodies are at the old file's offsets. The routes answer with no await
    // after this.
    if (view.holds()) return view;
  }
  return openSessionManager(filePath);
}

const warming = new WeakMap<object, Promise<void>>();

/**
 * The folds over every entry that the first read of a view would run in one synchronous step
 * (62 ms at 50,000 entries: the tree, the usage and active-time totals, the turns above the
 * page), run once per view, each in a turn of its own. They are kept per state of the
 * session, so the read that follows finds them done. Concurrent first reads wait for the same.
 */
function warmSessionReads(view: SessionFileView): Promise<void> {
  let warm = warming.get(view);
  if (!warm) {
    warm = (async () => {
      const steps = [
        () => readSessionTree(view, true, () => sessionFacts(view).labels),
        () => computeLiveSessionStats(view),
        () => computeLiveSessionTotalActiveMs(view),
        () => {
          const leaf = view.getLeafEntry();
          if (leaf) countTurnsBefore([leaf], (id) => view.getEntry(id));
        },
      ];
      for (const step of steps) {
        await new Promise<void>((resolve) => setImmediate(resolve));
        step();
      }
    })();
    warming.set(view, warm);
  }
  return warm;
}

/**
 * `openSessionReader()` that leaves the caches as they were, for a poll over many settled
 * sessions: a kept manager when current, else a view nobody keeps, which no start takes.
 */
export async function peekSessionReader(filePath: string): Promise<SessionReader> {
  const cached = getSmCache().get(sessionPathKey(filePath));
  if (cached && cached.fingerprint === sessionFileFingerprint(filePath)) return cached.sm as SessionManager;
  return (await loadSessionView(filePath, { keep: false })) ?? peekSessionManager(filePath);
}

/**
 * One entry of a session file by id, for routes that answer from a single entry (a deferred
 * thinking block or tool-result image), through `openSessionReader()`: the cached manager of
 * a file it keeps, else the entry's line alone through the file's view. A file the view leaves
 * to pi (a legacy version, whose migration gives entries their ids) goes through `SessionManager`.
 */
export async function readSessionEntry(filePath: string, entryId: string): Promise<SessionEntry | undefined> {
  if (!entryId) return undefined;
  const reader = await openSessionReader(filePath);
  const entry = reader.getEntry(entryId) as SessionEntry | undefined;
  return entry ? fullEntriesOf(reader, [entry])[0] : undefined;
}

export function getLatestModelChange(entries: readonly SessionEntry[]): SessionContext["model"] {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "model_change") {
      return { provider: entry.provider, modelId: entry.modelId };
    }
  }
  return null;
}

/** An entry by id: a live `SessionManager`'s `getEntry()`, which needs no index of every entry. */
export type EntryLookup = (id: string) => SessionEntry | undefined;

function entryLookup(entries: readonly SessionEntry[], getEntry: EntryLookup | undefined): EntryLookup {
  if (getEntry) return getEntry;
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) byId.set(e.id, e);
  return (id) => byId.get(id);
}

/** The nearest of each on the path from the root down to an entry. */
interface BranchSettings {
  thinkingLevel?: string;
  modelChange?: NonNullable<SessionContext["model"]>;
  responseModel?: NonNullable<SessionContext["model"]>;
}

// Keyed by the entry object, which pi never changes: a reloaded file gets new ones.
const settingsAtEntry = new WeakMap<SessionEntry, BranchSettings>();

/**
 * The settings on the branch down to `leaf`, from the leaf up: it stops once it
 * has a thinking level and a model change, or at an entry read before (the
 * previous read's leaf, a few entries up while a run appends). The model change
 * is usually the session's first entry, so a walk without that would cover the
 * whole branch on every read.
 */
function branchSettings(leaf: SessionEntry, getEntry: EntryLookup): BranchSettings {
  const cached = settingsAtEntry.get(leaf);
  if (cached) return cached;
  const found: BranchSettings = {};
  for (let current: SessionEntry | undefined = leaf; current; current = current.parentId ? getEntry(current.parentId) : undefined) {
    const above = current === leaf ? undefined : settingsAtEntry.get(current);
    if (above) {
      found.thinkingLevel ??= above.thinkingLevel;
      found.modelChange ??= above.modelChange;
      found.responseModel ??= above.responseModel;
      break;
    }
    if (current.type === "thinking_level_change") found.thinkingLevel ??= current.thinkingLevel;
    if (current.type === "model_change") found.modelChange ??= { provider: current.provider, modelId: current.modelId };
    if (!found.responseModel && current.type === "message" && current.message.role === "assistant") {
      const message = current.message as { provider?: unknown; model?: unknown };
      if (typeof message.provider === "string" && typeof message.model === "string") {
        found.responseModel = { provider: message.provider, modelId: message.model };
      }
    }
    if (found.thinkingLevel !== undefined && found.modelChange) break;
  }
  settingsAtEntry.set(leaf, found);
  return found;
}

export function getSessionSettings(
  entries: readonly SessionEntry[],
  leafId?: string | null,
  getEntry?: EntryLookup,
): Pick<SessionContext, "thinkingLevel" | "model"> {
  if (leafId === null) return { thinkingLevel: "off", model: null };
  const byId = entryLookup(entries, getEntry);
  const leaf = leafId === undefined ? entries[entries.length - 1] : byId(leafId);
  if (!leaf) return { thinkingLevel: "off", model: null };
  const found = branchSettings(leaf, byId);
  return {
    thinkingLevel: found.thinkingLevel ?? "off",
    model: found.modelChange ?? found.responseModel ?? null,
  };
}


export interface BuildSessionContextOptions {
  deferThinking?: boolean;
  deferToolResultImages?: boolean;
  deferUploads?: boolean;
  tail?: number;
  excludeLeaf?: boolean;
  /**
   * An older entry on the branch the page must reach (a search hit): `tail` counts from it. Far
   * above the leaf, the page is a window around it instead, with a gap below (`gapAfter`).
   */
  through?: string;
  /**
   * The newest entry of a part loaded above a gap. The page fills the gap below the leaf: from
   * the leaf up, stopping at this entry, or with `down` from this entry toward the leaf.
   */
  gapAfter?: string;
  down?: boolean;
  /** Session id used to build lazy URLs for historical images. */
  sessionId?: string;
  /** The live manager's `getEntry()`: the page walks only its own part of the branch. */
  getEntry?: EntryLookup;
  /**
   * The page's entries whole, when `entries` are a view's slim ones (`fullEntriesOf()`): the
   * walk and the turn count read the slim entries, the messages are made from these.
   */
  fullEntries?: (page: readonly SessionEntry[]) => readonly SessionEntry[];
}

export function buildSessionContext(
  entries: readonly SessionEntry[],
  leafId?: string | null,
  options: BuildSessionContextOptions = {},
): SessionContext {
  const { tail, excludeLeaf, through } = options;
  // History pages retain the original branch order, including compacted messages.
  // SDK context filtering can drop a page's messages when firstKeptEntryId is outside it.
  const getEntry = entryLookup(entries, options.getEntry);
  const window = leafId === null || !tail || tail <= 0 ? undefined : sliceAcrossGap(entries, leafId ?? null, tail, options, getEntry);
  const sliced = window?.page ?? (leafId === null ? [] : sliceActiveBranch(
    entries, leafId ?? null, tail && tail > 0 ? tail : entries.length, excludeLeaf, through, getEntry,
  ));
  const hasMore = Boolean(tail && tail > 0 && sliced[0]?.parentId);
  // A page below a gap starts under loaded rows: nothing counts turns from it.
  const turnsBefore = hasMore && !options.down ? countTurnsBefore(sliced, getEntry) : 0;

  // Convert messages and their IDs together to keep fork/navigation targets aligned.
  const converted: { message: AgentMessage; entryId: string }[] = [];
  for (const entry of options.fullEntries ? options.fullEntries(sliced) : sliced) {
    const message = entryToUiMessage(entry, options);
    if (message) converted.push({ message, entryId: entry.id });
  }
  const blank = getBlankExchanges(converted.map(({ message }) => message));
  const shown = converted.filter((_, idx) => !blank[idx]);

  return {
    messages: shown.map(({ message }) => message),
    entryIds: shown.map(({ entryId }) => entryId),
    oldestEntryId: sliced[0]?.id ?? null,
    hasMore,
    turnsBefore,
    ...(window ? { gapAfter: window.gapAfter } : {}),
    ...getSessionSettings(entries, leafId, getEntry),
  };
}

/**
 * The fields of entryToUiMessage()'s result that getTurnAnchors() reads,
 * without converting the entry's body.
 */
function turnAnchorShape(entry: SessionEntry): TurnAnchorMessage | null {
  switch (entry.type) {
    case "message":
      return entry.message.role === "system" ? null : entry.message as AgentMessage;
    case "compaction":
      return { role: "custom", customType: "compaction", display: true };
    case "branch_summary":
      return entry.summary ? { role: "user" } : null;
    case "custom_message":
      return { role: "custom", customType: entry.customType, display: entry.display };
    default:
      return null;
  }
}

/**
 * Turns on the branch above a page (`page[0]` is its oldest entry): the anchors
 * the chat would group by (#791), from getTurnAnchors() over the branch down to
 * the page's end. The minimap numbers loaded turns from it, so a turn keeps its
 * number as older pages load. An anchor at the page's start that only the reply
 * above it makes one (an extension's message that opened a run) counts too:
 * the chat has no reply above its first message, so it shows that turn as the
 * page's leading segment, like a turn whose anchor is on the page above.
 */
function countTurnsBefore(page: readonly SessionEntry[], getEntry: EntryLookup): number {
  // Up to the nearest user message counted before, or the root: see turnsBeforeUser.
  const aboveEntries: SessionEntry[] = [];
  let base = 0;
  let current = page[0]?.parentId ? getEntry(page[0].parentId) : undefined;
  while (current) {
    aboveEntries.push(current);
    const known = turnsBeforeUser.get(current);
    if (known !== undefined) {
      base = known;
      break;
    }
    current = current.parentId ? getEntry(current.parentId) : undefined;
  }
  aboveEntries.reverse();
  const shaped = (list: readonly SessionEntry[]) => list.flatMap((entry) => {
    const shape = turnAnchorShape(entry);
    return shape ? [{ entry, shape }] : [];
  });
  const above = shaped(aboveEntries);
  const shown = shaped(page);
  // Left out as buildSessionContext() leaves them out of the pages.
  const blank = getBlankExchanges([...above, ...shown].map(({ shape }) => shape));
  const aboveShown = above.filter((_, idx) => !blank[idx]);
  const pageShown = shown.filter((_, idx) => !blank[above.length + idx]);
  const branchShown = [...aboveShown, ...pageShown];
  const onBranch = getTurnAnchors(branchShown.map(({ shape }) => shape));
  const onPage = getTurnAnchors(pageShown.map(({ shape }) => shape));
  let turns = 0;
  let anchors = 0;
  for (let idx = 0; idx < onBranch.length; idx++) {
    const { entry, shape } = branchShown[idx];
    if (shape.role === "user" && !isBlankUserMessage(shape)) turnsBeforeUser.set(entry, base + anchors);
    if (onBranch[idx]) anchors++;
    if (onBranch[idx] && (idx < aboveShown.length || !onPage[idx - aboveShown.length])) turns++;
  }
  return base + turns;
}

/**
 * The turns on the branch before a user message with words (`role: "user"`,
 * not blank), by its entry object. Such a message never belongs to a blank
 * exchange and closes every stretch getTurnAnchors() weighs before it, so
 * nothing below it changes the anchors above it: the count holds for good, and
 * a later page counts on from it instead of from the root. Opening a long
 * session read its whole branch for every page and every read at a run's end
 * (11 ms at 33k entries).
 */
const turnsBeforeUser = new WeakMap<SessionEntry, number>();

/**
 * Entry that renders as a standalone visible message in the chat window:
 * user / assistant messages plus the compaction divider. toolResult entries,
 * hidden custom messages and session meta render as attachments or nothing,
 * so they must not consume the `tail` budget — counting raw entries starves
 * user messages out of the window in agent-heavy sessions (a 50-entry window
 * over a tool-heavy session can hold a single user message).
 */
function countsTowardTail(entry: SessionEntry): boolean {
  if (entry.type === "compaction") return true;
  if (entry.type !== "message") return false;
  const role = (entry as { message?: { role?: string } }).message?.role;
  return role === "user" || role === "assistant";
}

/**
 * Raw-entry ceiling for one page, so a span of tool traffic with few visible
 * anchors cannot balloon the payload. Scaled with `tail`; older history still
 * pages in via `before`.
 */
const MIN_RAW_WINDOW_ENTRIES = 200;
const rawWindowCap = (tail: number) => Math.max(MIN_RAW_WINDOW_ENTRIES, tail * 6);

/**
 * Extract the ancestor chain from `leafId` back toward the root, capped at
 * `tail` visible entries (most-recent first after the final reverse).
 * Iterative: a linear session's chain length equals its entry count, so a
 * recursive walk would overflow the stack. The result is still a valid prefix
 * of the active branch — older history is loaded on demand via pagination.
 */
export function sliceActiveBranch(
  entries: readonly SessionEntry[],
  leafId: string | null,
  tail: number,
  excludeLeaf = false,
  through?: string,
  getEntry?: EntryLookup,
  /** An entry the page stops at, not taking it: the newest above a gap. */
  stopAt?: string,
): readonly SessionEntry[] {
  if (tail <= 0) return entries;
  const byId = entryLookup(entries, getEntry);

  let leaf = leafId ? byId(leafId) : entries[entries.length - 1];
  // Pagination: `before` is the oldest entry already loaded, so the next page
  // must start at its parent to avoid duplicating `before` when prepended.
  if (excludeLeaf) leaf = leaf?.parentId ? byId(leaf.parentId) : undefined;
  if (!leaf) return [];
  const chain: SessionEntry[] = [];
  let current: SessionEntry | undefined = leaf;
  let visible = 0;
  const rawCap = rawWindowCap(tail);
  // With `through`, the page goes down to that entry whatever its size, and the window counts from there.
  let reached = !through;
  let windowStart = 0;
  while (current && current.id !== stopAt) {
    if (current.id === through) {
      reached = true;
      visible = 0;
      windowStart = chain.length;
    }
    chain.push(current);
    if (countsTowardTail(current)) visible++;
    // Never between an empty reply and what it answers: getBlankExchanges() reads the two together.
    const splitsExchange = current.type === "message" && isEmptyReply(current.message as AgentMessage);
    if (reached && (visible >= tail || chain.length - windowStart >= rawCap) && !splitsExchange) break;
    current = current.parentId ? byId(current.parentId) : undefined;
  }
  chain.reverse();
  return chain;
}
/**
 * A search hit further above the loaded rows than this many pages comes in a window of its own
 * (`sliceAcrossGap()`); a nearer one in one page down to it, as the reader would page there.
 */
const NEAR_HIT_PAGES = 2;

/** The branch strictly between `aboveId` and `belowId`, oldest first; undefined when `aboveId` is not above `belowId`. */
function branchBetween(aboveId: string, belowId: string, getEntry: EntryLookup): SessionEntry[] | undefined {
  const chain: SessionEntry[] = [];
  let id = getEntry(belowId)?.parentId;
  while (id && id !== aboveId) {
    const entry = getEntry(id);
    if (!entry) return undefined;
    chain.push(entry);
    id = entry.parentId;
  }
  return id ? chain.reverse() : undefined;
}

/**
 * How many of `chain`'s first entries a page read downward takes: `tail` visible ones, or the
 * raw cap. Never ending between a tool call and its results, nor before an empty reply
 * (getBlankExchanges() reads it with what it answers).
 */
function pageDownLength(chain: readonly SessionEntry[], tail: number): number {
  const rawCap = rawWindowCap(tail);
  let visible = 0;
  let length = 0;
  while (length < chain.length && visible < tail && length < rawCap) {
    if (countsTowardTail(chain[length])) visible++;
    length++;
  }
  const continues = (entry: SessionEntry) => entry.type === "message"
    && (entry.message.role === "toolResult" || isEmptyReply(entry.message as AgentMessage));
  while (length < chain.length && continues(chain[length])) length++;
  return length;
}

/**
 * The pages that leave a gap in the loaded history, or fill one; undefined for an ordinary page.
 * `leafId` is the oldest loaded entry below the gap (the page's `before`). `gapAfter` is what the
 * page leaves between it and `leafId`: the newest entry above the gap, or null once it is closed.
 */
function sliceAcrossGap(
  entries: readonly SessionEntry[],
  leafId: string | null,
  tail: number,
  { through, gapAfter, down, excludeLeaf }: BuildSessionContextOptions,
  getEntry: EntryLookup,
): { page: readonly SessionEntry[]; gapAfter: string | null } | undefined {
  if (!leafId || !excludeLeaf) return undefined;
  if (gapAfter && down) {
    const between = branchBetween(gapAfter, leafId, getEntry) ?? [];
    const length = pageDownLength(between, tail);
    return { page: between.slice(0, length), gapAfter: length < between.length ? between[length - 1].id : null };
  }
  if (gapAfter) {
    const page = sliceActiveBranch(entries, leafId, tail, true, undefined, getEntry, gapAfter);
    return { page, gapAfter: !page.length || page[0].parentId === gapAfter ? null : gapAfter };
  }
  if (!through) return undefined;
  // A hit far up: the rows around it, not every row from it down to the loaded ones.
  const between = branchBetween(through, leafId, getEntry);
  if (!between) return undefined;
  let visible = 0;
  for (const entry of between) if (countsTowardTail(entry)) visible++;
  if (visible <= NEAR_HIT_PAGES * tail && between.length <= NEAR_HIT_PAGES * rawWindowCap(tail)) return undefined;
  const length = pageDownLength(between, tail);
  const page = [...sliceActiveBranch(entries, through, Math.ceil(tail / 2), false, undefined, getEntry), ...between.slice(0, length)];
  return { page, gapAfter: page[page.length - 1].id };
}

/** Whether `entryId` is `fromId` or one of its ancestors. */
export function branchHolds(
  entries: readonly SessionEntry[],
  fromId: string | null,
  entryId: string,
  getEntry?: EntryLookup,
): boolean {
  const byId = entryLookup(entries, getEntry);
  for (let id = fromId; id; id = byId(id)?.parentId ?? null) {
    if (id === entryId) return true;
  }
  return false;
}

function parseEntryTimestamp(timestamp: string): number | undefined {
  const parsed = Date.parse(timestamp);
  return Number.isNaN(parsed) ? undefined : parsed;
}

function base64ImageInfo(block: unknown): { bytes: number; mime?: string } | null {
  if (!isRecord(block) || block.type !== "image") return null;

  let data: string | undefined;
  let mime: string | undefined;
  if (typeof block.data === "string") {
    data = block.data;
    mime = typeof block.mimeType === "string" ? block.mimeType : undefined;
  } else if (isRecord(block.source) && block.source.type === "base64" && typeof block.source.data === "string") {
    data = block.source.data;
    mime = typeof block.source.media_type === "string" ? block.source.media_type : undefined;
  }
  if (!data) return null;

  return { bytes: base64DecodedBytes(data), mime };
}

function deferHistoryImages(
  message: AgentMessage,
  sessionId: string | undefined,
  entryId: string,
): AgentMessage {
  if (message.role !== "toolResult" && message.role !== "user") return message;
  if (typeof message.content === "string") return message;
  const endpoint = message.role === "user" ? "user-image" : "tool-result-image";

  let omitted = 0;
  let bytes = 0;
  const mimes = new Set<string>();
  const content = message.content.flatMap((block, blockIndex) => {
    const image = base64ImageInfo(block);
    if (!image) return [block];

    // The original block index must match the raw entry, including its text blocks.
    if (
      sessionId &&
      image.mime &&
      TOOL_RESULT_IMAGE_MIMES.has(image.mime) &&
      image.bytes > 0 &&
      image.bytes <= MAX_TOOL_RESULT_IMAGE_BYTES
    ) {
      const source: SourceImageContent["source"] = {
        type: "url",
        media_type: image.mime,
        ...(message.role === "user" ? { uploadBytes: image.bytes } : {}),
        url: `/api/sessions/${encodeURIComponent(sessionId)}/entries/${encodeURIComponent(entryId)}/${endpoint}?blockIndex=${blockIndex}`,
      };
      return [{ type: "image", source } satisfies SourceImageContent];
    }

    if (message.role === "user") return [block];
    // Retain the old bounded fallback for callers that do not have a session id.
    omitted += 1;
    bytes += image.bytes;
    if (image.mime) mimes.add(image.mime);
    return [];
  });
  if (omitted === 0) return { ...message, content };

  const mimeText = mimes.size > 0 ? `: ${[...mimes].join(", ")}` : "";
  content.push({
    type: "text",
    text: `[${omitted} tool result image${omitted === 1 ? "" : "s"} omitted from initial history payload${mimeText}, ~${bytes} bytes]`,
  });
  return { ...message, content };
}

// Convert a session entry on the active branch into a UI message.
// Returns null for entries that do not map to chat history (metadata, non-message types).
function entryToUiMessage(
  entry: SessionEntry,
  options: BuildSessionContextOptions,
): AgentMessage | null {
  // Supported message roles: user, assistant, toolResult, bashExecution.
  // bashExecution messages enter the case "message" branch (entry.type === "message").
  // The early return at line below ("!options.deferThinking || message.role !== "assistant"")
  // passes non-assistant messages — including bashExecution — through unchanged.
  // normalizeToolCalls is a secondary guard (returns non-assistant messages as-is).
  switch (entry.type) {
    case "message": {
      // Transcript system messages carry the prompt and tool loadout (Pi >= 0.86).
      // They are provider input, not conversation, so they never render.
      if (entry.message.role === "system") return null;
      // pi stores summaries as entries of their own (below); `appendMessage()` takes no summary message.
      if (entry.message.role === "branchSummary" || entry.message.role === "compactionSummary") return null;
      const displayMessage = withoutRepeatedToolDetails(withoutMessageSignatures(entry.message));
      let message = normalizeToolCalls(displayMessage);
      if ((message.role === "user" && options.deferUploads) ||
          (message.role === "toolResult" && options.deferToolResultImages)) {
        message = deferHistoryImages(message, options.sessionId, entry.id);
      }
      const legacyContent = message.role === "assistant" ? (message as { content: unknown }).content : undefined;
      if (typeof legacyContent === "string") {
        message = { ...message, content: [{ type: "text", text: legacyContent }] } as AgentMessage;
      }
      if (!options.deferThinking || message.role !== "assistant") return message;
      const content = message.content;
      return {
        ...message,
        content: content.map((block) => (
          block.type === "thinking" && block.thinking.trim() !== ""
            ? { ...block, thinking: getThinkingPreview(block.thinking), deferred: true }
            : block
        )),
      };
    }
    case "compaction":
      return {
        role: "custom",
        customType: "compaction",
        content: entry.summary,
        display: true,
        details: {
          tokensBefore: entry.tokensBefore,
          firstKeptEntryId: entry.firstKeptEntryId,
        },
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "branch_summary":
      if (!entry.summary) return null;
      return {
        role: "user",
        content: `*The conversation briefly explored another branch and returned with this summary:*\n\n${entry.summary}`,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    case "custom_message":
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: entry.display,
        details: entry.details,
        timestamp: parseEntryTimestamp(entry.timestamp),
      };
    default:
      return null;
  }
}
