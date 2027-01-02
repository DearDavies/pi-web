import { CURRENT_SESSION_VERSION } from "@earendil-works/pi-coding-agent";
import { closeSync, fstatSync, openSync, readSync, statSync } from "fs";
import { open } from "fs/promises";
import { resolve as resolvePath } from "path";
import type { SessionEntry, SessionHeader } from "./types";
import { isRecord } from "./is-record";
import { sessionPathKey } from "./session-path";

// ---------------------------------------------------------------------------
// A read-only view of a session file, for the routes that read an idle session
// (GET /api/sessions/[id], its context pages, POST /api/sessions/stats, a
// single entry, the sidebar's Fork).
//
// pi's SessionManager.open() parses every line in one synchronous call: 1.1 s
// and a blocked server for a 400 MB session, again on every read of a file too
// large to cache. Most of those bytes are tool results, thinking and tool call
// arguments, which only the 50 or so entries a page shows need in full. The
// view reads the file in one asynchronous pass that yields between reads, and
// keeps each entry slim: a message line of an assistant reply, a tool result or
// a `!` command has its long strings under body keys (`SLIM_KEYS`, and
// anything inside `arguments`) replaced by `SLIM_PLACEHOLDER`, found by hopping
// from quote to quote on the line's bytes, so the structure, every id, usage,
// timestamp, role and block type stays exactly what JSON.parse() gives. Every
// other line is parsed whole. Each entry keeps its line's byte range, and
// `fullEntries()` parses the lines a page shows when asked.
//
// What reads a slim entry must read only what it keeps: tree structure, types,
// roles, usage, settings, labels, names, custom entries, user messages (kept
// whole), the number and types of a reply's blocks. Anything the reader sends
// (message bodies, the tree's previews) goes through `fullEntries()`.
//
// Anything pi would read differently is left to SessionManager (`null` from
// the build): a header pi rejects, a version pi migrates (and rewrites), a last
// line with no newline (pi appends one to the file).
// ---------------------------------------------------------------------------

/** Placeholder for a long body string of a slim entry: non-empty, as the string it stands for. */
export const SLIM_PLACEHOLDER = "\u2026";
/** Strings up to this many bytes stay in a slim entry. */
const SLIM_STRING_MIN_BYTES = 256;
/** Lines shorter than this are parsed whole: no body in them is worth a second read. */
const SLIM_LINE_MIN_BYTES = 2048;
/** Keys whose long string values a slim entry leaves out. Also any string inside `arguments`. */
export const SLIM_KEYS: ReadonlySet<string> = new Set([
  "text", "thinking", "thinkingSignature", "textSignature", "signature", "data", "content",
  "output", "diff", "arguments", "partialJson", "encrypted_content",
]);
/** Message roles whose lines may be slimmed: nothing that reads a slim entry reads their bodies. */
const SLIM_ROLES = new Set(["assistant", "toolResult", "bashExecution"]);
const MESSAGE_LINE_PREFIX = Buffer.from('{"type":"message",');
const READ_CHUNK_BYTES = 2 * 1024 * 1024;
/** A pass yields to other requests once it has held the event loop this long. */
const SLICE_MS = 8;
/** Bytes before the view's end compared to tell a file that only grew from one rewritten. */
const GROWTH_SAMPLE_BYTES = 512;

interface ParsedLine {
  entry: SessionEntry;
  start: number;
  length: number;
  slim: boolean;
  /** What this entry keeps in memory, roughly: the bytes it was parsed from. */
  retained: number;
}

interface TreeNode {
  entry: SessionEntry;
  children: TreeNode[];
  label?: string;
  labelTimestamp?: string;
}

// The lines `fullEntries()` parsed last, by slim entry, within PARSED_LINES_MAX_BYTES of
// line bytes across every view: a session's page is read whole on every open and every
// revalidation. A slim entry names its line for good (a rewritten file gets a new view).
const PARSED_LINES_MAX_BYTES = 16 * 1024 * 1024;

declare global {
  var __piSessionViewParsed: { lines: Map<SessionEntry, { entry: SessionEntry; bytes: number }>; bytes: number } | undefined;
}

function parsedLines(): Map<SessionEntry, { entry: SessionEntry; bytes: number }> {
  return (globalThis.__piSessionViewParsed ??= { lines: new Map(), bytes: 0 }).lines;
}

function keepParsedLine(lines: Map<SessionEntry, { entry: SessionEntry; bytes: number }>, slim: SessionEntry, entry: SessionEntry, bytes: number): void {
  const state = globalThis.__piSessionViewParsed!;
  if (bytes > PARSED_LINES_MAX_BYTES / 4) return;
  lines.set(slim, { entry, bytes });
  state.bytes += bytes;
  while (state.bytes > PARSED_LINES_MAX_BYTES) {
    const [oldest, kept] = lines.entries().next().value!;
    lines.delete(oldest);
    state.bytes -= kept.bytes;
  }
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Replaces the long body strings of one message line and parses what is left.
 * Undefined when nothing was left out (parse the line whole), null when the
 * line is not JSON the hop can follow (parse it whole too: pi skips what fails).
 * `s` is the line decoded as latin1, so its indexes are byte offsets.
 */
function parseSlimLine(buf: Buffer, start: number, end: number): { entry: SessionEntry; bytes: number } | null | undefined {
  const s = buf.toString("latin1", start, end);
  const n = s.length;
  // Per open container: 0 object, 1 array, and the span of the key it sits
  // under. Keys are kept as spans of `s`, read only for a long value.
  const kinds: number[] = [];
  const underStart: number[] = [];
  const underEnd: number[] = [];
  // The depth of the outermost container under `arguments`, -1 outside one.
  let argumentsDepth = -1;
  let keyStart = -1;
  let keyEnd = -1;
  let expectKey = false;
  let pieces: string[] | undefined;
  let copiedTo = 0;
  let index = 0;
  while (index < n) {
    const quote = s.indexOf('"', index);
    const stop = quote === -1 ? n : quote;
    for (let at = index; at < stop; at++) {
      const c = s.charCodeAt(at);
      if (c === 123 || c === 91) { // { [
        const depth = kinds.length;
        const inArray = depth > 0 && kinds[depth - 1] === 1;
        const from = inArray ? underStart[depth - 1] : keyStart;
        const to = inArray ? underEnd[depth - 1] : keyEnd;
        kinds.push(c === 123 ? 0 : 1);
        underStart.push(from);
        underEnd.push(to);
        if (argumentsDepth === -1 && to - from === 9 && s.startsWith("arguments", from)) argumentsDepth = depth;
        expectKey = c === 123;
        keyStart = keyEnd = -1;
      } else if (c === 125 || c === 93) { // } ]
        kinds.pop();
        underStart.pop();
        underEnd.pop();
        if (argumentsDepth >= kinds.length) argumentsDepth = -1;
        expectKey = false;
      } else if (c === 44) { // ,
        expectKey = kinds[kinds.length - 1] === 0;
      } else if (c === 58) { // :
        expectKey = false;
      }
    }
    if (quote === -1) break;
    // The string ends at the next quote after an even run of backslashes.
    let close = s.indexOf('"', quote + 1);
    while (close !== -1 && s.charCodeAt(close - 1) === 92) {
      let backslashes = 1;
      for (let at = close - 2; s.charCodeAt(at) === 92; at--) backslashes++;
      if ((backslashes & 1) === 0) break;
      close = s.indexOf('"', close + 1);
    }
    if (close === -1) return null;
    const depth = kinds.length;
    const inObject = depth > 0 && kinds[depth - 1] === 0;
    if (expectKey && inObject) {
      keyStart = quote + 1;
      keyEnd = close;
      expectKey = false;
    } else if (close - quote - 1 > SLIM_STRING_MIN_BYTES && (argumentsDepth !== -1 || isSlimKey(
      s, inObject ? keyStart : underStart[depth - 1] ?? -1, inObject ? keyEnd : underEnd[depth - 1] ?? -1,
    ))) {
      // Cut at quotes, so a multi-byte character is never split.
      (pieces ??= []).push(buf.toString("utf8", start + copiedTo, start + quote), SLIM_PLACEHOLDER_JSON);
      copiedTo = close + 1;
    }
    index = close + 1;
  }
  if (!pieces) return undefined;
  pieces.push(buf.toString("utf8", start + copiedTo, end));
  const text = pieces.join("");
  try {
    return { entry: JSON.parse(text) as SessionEntry, bytes: text.length };
  } catch {
    return null;
  }
}

const SLIM_PLACEHOLDER_JSON = JSON.stringify(SLIM_PLACEHOLDER);

function isSlimKey(s: string, from: number, to: number): boolean {
  return from >= 0 && to - from <= 32 && SLIM_KEYS.has(s.slice(from, to));
}

/** One line as pi's loader reads it: JSON, or nothing (blank, malformed, a falsy value). */
function parseLine(buf: Buffer, start: number, end: number, absoluteStart: number): ParsedLine | undefined {
  const length = end - start;
  if (length >= SLIM_LINE_MIN_BYTES && buf.compare(MESSAGE_LINE_PREFIX, 0, MESSAGE_LINE_PREFIX.length, start, start + MESSAGE_LINE_PREFIX.length) === 0) {
    const slim = parseSlimLine(buf, start, end);
    const message = slim && isRecord(slim.entry) ? (slim.entry as { message?: unknown }).message : undefined;
    if (slim && isRecord(message) && typeof message.role === "string" && SLIM_ROLES.has(message.role)) {
      return { entry: slim.entry, start: absoluteStart, length, slim: true, retained: slim.bytes };
    }
  }
  let entry: unknown;
  try {
    entry = JSON.parse(buf.toString("utf8", start, end));
  } catch {
    return undefined;
  }
  if (!entry) return undefined;
  return { entry: entry as SessionEntry, start: absoluteStart, length, slim: false, retained: length };
}

/**
 * Lines of `[from, to)` of a file, read synchronously a chunk per `next()`,
 * each handed to `onLine` with its byte range. "torn" when the last line does
 * not end with a newline.
 */
function forEachLine(
  read: (buffer: Buffer, position: number) => number,
  from: number,
  to: number,
  onLine: (buf: Buffer, start: number, end: number, absoluteStart: number) => void,
): { next: () => "more" | "done" | "torn" } {
  const chunk = Buffer.allocUnsafe(Math.min(READ_CHUNK_BYTES, Math.max(1, to - from)));
  let position = from;
  // A line that spans chunks: its earlier pieces, copied, and where it starts.
  let pending: Buffer[] = [];
  let pendingStart = from;
  return {
    next: () => {
      if (position >= to) return pending.length > 0 ? "torn" : "done";
      const bytesRead = read(chunk.subarray(0, Math.min(chunk.length, to - position)), position);
      if (bytesRead <= 0) return pending.length > 0 ? "torn" : "done";
      const data = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
        if (pending.length > 0) {
          const line = Buffer.concat([...pending, data.subarray(0, newline)]);
          onLine(line, 0, line.length, pendingStart);
          pending = [];
        } else {
          onLine(data, lineStart, newline, position + lineStart);
        }
        lineStart = newline + 1;
      }
      if (lineStart < data.length) {
        if (pending.length === 0) pendingStart = position + lineStart;
        pending.push(Buffer.from(data.subarray(lineStart)));
      }
      position += bytesRead;
      return "more";
    },
  };
}

/** A size the view reached, and the bytes just before it (up to GROWTH_SAMPLE_BYTES). */
export interface GrowthPoint {
  size: number;
  tail: Buffer;
}

interface FileStamp {
  size: number;
  ino: number;
  fingerprint: string;
}

function stampOf(stats: { size: number; ino: number; mtimeMs: number }): FileStamp {
  // The same fingerprint as the read-only SessionManager cache's.
  return { size: stats.size, ino: stats.ino, fingerprint: `${stats.size}:${stats.mtimeMs}:${stats.ino}` };
}

export class SessionFileView {
  readonly filePath: string;
  private header: SessionHeader;
  private readonly fileEntries: SessionEntry[] = [];
  private readonly lineOf = new Map<SessionEntry, { start: number; length: number; slim: boolean }>();
  private readonly byId = new Map<string, SessionEntry>();
  private readonly labelsById = new Map<string, string>();
  private readonly labelTimestampsById = new Map<string, string>();
  private leafId: string | null = null;
  private nameCache: { length: number; name: string | undefined } | undefined;
  /** Bytes covered, always up to a newline. */
  size = 0;
  ino = 0;
  fingerprint = "";
  /** Rough heap this view holds, for the cache's budget. */
  retainedBytes = 0;
  private headerEnd = 0;
  private headerBytes: Buffer = Buffer.alloc(0);
  private tailSample: Buffer = Buffer.alloc(0);

  private constructor(filePath: string, header: SessionHeader) {
    this.filePath = filePath;
    this.header = header;
  }

  // What pi's SessionManager answers, for the same file, computed its way.

  getSessionFile(): string { return this.filePath; }
  getSessionId(): string { return this.header.id; }
  getHeader(): SessionHeader { return this.header; }
  getLeafId(): string | null { return this.leafId; }
  getLeafEntry(): SessionEntry | undefined { return this.leafId ? this.byId.get(this.leafId) : undefined; }
  getEntry(id: string): SessionEntry | undefined { return this.byId.get(id); }
  getEntryCount(): number { return this.byId.size; }
  /** A copy, as pi's: a growing view appends to its own list. */
  getEntries(): SessionEntry[] { return this.fileEntries.slice(); }
  getLabel(id: string): string | undefined { return this.labelsById.get(id); }
  getLabelTimestamp(id: string): string | undefined { return this.labelTimestampsById.get(id); }
  getLabels(): ReadonlyMap<string, string> { return this.labelsById; }

  getSessionName(): string | undefined {
    const entries = this.fileEntries;
    const from = this.nameCache && this.nameCache.length <= entries.length ? this.nameCache.length : 0;
    let name = from > 0 ? this.nameCache!.name : undefined;
    for (let i = entries.length - 1; i >= from; i--) {
      const entry = entries[i];
      if (entry.type === "session_info") {
        name = entry.name?.trim() || undefined;
        break;
      }
    }
    this.nameCache = { length: entries.length, name };
    return name;
  }

  getBranch(fromId?: string | null): SessionEntry[] {
    const path: SessionEntry[] = [];
    const startId = fromId ?? this.leafId;
    let current = startId ? this.byId.get(startId) : undefined;
    while (current) {
      path.push(current);
      current = current.parentId ? this.byId.get(current.parentId) : undefined;
    }
    path.reverse();
    return path;
  }

  /** pi's `getTree()`, over the slim entries. */
  getTree(): TreeNode[] {
    const entries = this.fileEntries;
    const nodeMap = new Map<string, TreeNode>();
    const roots: TreeNode[] = [];
    for (const entry of entries) {
      nodeMap.set(entry.id, { entry, children: [], label: this.labelsById.get(entry.id), labelTimestamp: this.labelTimestampsById.get(entry.id) });
    }
    for (const entry of entries) {
      const node = nodeMap.get(entry.id)!;
      if (entry.parentId === null || entry.parentId === entry.id) {
        roots.push(node);
      } else {
        const parent = nodeMap.get(entry.parentId);
        if (parent) parent.children.push(node);
        else roots.push(node);
      }
    }
    const stack = [...roots];
    while (stack.length > 0) {
      const node = stack.pop()!;
      node.children.sort((a, b) => new Date(a.entry.timestamp).getTime() - new Date(b.entry.timestamp).getTime());
      stack.push(...node.children);
    }
    return roots;
  }

  // What only the view has.

  /** Whether `entry` left its body out, so `fullEntries()` reads its line. */
  isSlim(entry: SessionEntry): boolean {
    return this.lineOf.get(entry)?.slim === true;
  }

  /** The byte range of an entry's line (without its newline). */
  lineRange(entry: SessionEntry): { start: number; length: number } | undefined {
    return this.lineOf.get(entry);
  }

  /**
   * `entries` with each slim one parsed whole from its line: what pi's
   * SessionManager holds for it. A line the view parsed whole is returned as
   * it is. Reads the file synchronously, a line at a time: a page is a few
   * hundred lines, and the routes build their answer in one synchronous step.
   */
  fullEntries<T extends SessionEntry>(entries: readonly T[]): T[] {
    const parsed = parsedLines();
    let fd: number | undefined;
    try {
      return entries.map((entry) => {
        const line = this.lineOf.get(entry);
        if (!line?.slim) return entry;
        const kept = parsed.get(entry);
        if (kept) {
          // Least recently used first.
          parsed.delete(entry);
          parsed.set(entry, kept);
          return kept.entry as T;
        }
        fd ??= openSync(this.filePath, "r");
        const buffer = Buffer.allocUnsafe(line.length);
        const bytesRead = readSync(fd, buffer, 0, line.length, line.start);
        let whole: T;
        try {
          whole = JSON.parse(buffer.toString("utf8", 0, bytesRead)) as T;
        } catch {
          // The line changed under a view whose fingerprint still held: keep what the view read.
          return entry;
        }
        keepParsedLine(parsed, entry, whole, line.length);
        return whole;
      });
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  private push(line: ParsedLine): void {
    const { entry } = line;
    // pi's getEntries() and index leave out every `session` entry, not only the header.
    if (entry.type === ("session" as string)) return;
    this.fileEntries.push(entry);
    this.lineOf.set(entry, { start: line.start, length: line.length, slim: line.slim });
    this.byId.set(entry.id, entry);
    this.leafId = entry.id;
    this.retainedBytes += line.retained + 160;
    if (entry.type === "label") {
      if (entry.label) {
        this.labelsById.set(entry.targetId, entry.label);
        this.labelTimestampsById.set(entry.targetId, entry.timestamp);
      } else {
        this.labelsById.delete(entry.targetId);
        this.labelTimestampsById.delete(entry.targetId);
      }
    }
  }

  private async sample(read: (buffer: Buffer, position: number) => Promise<number>, end: number): Promise<Buffer> {
    const start = Math.max(this.headerEnd, end - GROWTH_SAMPLE_BYTES);
    const buffer = Buffer.alloc(end - start);
    const bytesRead = await read(buffer, start);
    return buffer.subarray(0, bytesRead);
  }

  /**
   * Reads a whole file into a new view, yielding between reads; null when pi
   * would read it differently (see the top of this file) or it is gone.
   */
  static async build(filePath: string): Promise<SessionFileView | null> {
    const resolved = resolvePath(filePath);
    let handle;
    try {
      handle = await open(resolved, "r");
    } catch {
      return null;
    }
    try {
      const stamp = stampOf(await handle.stat());
      if (stamp.size === 0) return null;
      const lines: ParsedLine[] = [];
      let sliceStart = performance.now();
      const result = await readLinesAsync(handle, 0, stamp.size, (buf, start, end, absoluteStart) => {
        const line = parseLine(buf, start, end, absoluteStart);
        if (line) lines.push(line);
      }, async () => {
        if (performance.now() - sliceStart < SLICE_MS) return;
        await yieldToLoop();
        sliceStart = performance.now();
      });
      if (result !== "done") return null;
      const first = lines[0]?.entry as unknown as SessionHeader | undefined;
      if (!first || first.type !== "session" || typeof first.id !== "string") return null;
      if ((first.version ?? 1) < CURRENT_SESSION_VERSION) return null;
      const view = new SessionFileView(resolved, first);
      view.headerEnd = lines[0].start + lines[0].length + 1;
      for (let i = 1; i < lines.length; i++) view.push(lines[i]);
      view.size = stamp.size;
      view.ino = stamp.ino;
      view.fingerprint = stamp.fingerprint;
      const read = async (buffer: Buffer, position: number) => (await handle.read(buffer, 0, buffer.length, position)).bytesRead;
      view.headerBytes = Buffer.alloc(view.headerEnd);
      await read(view.headerBytes, 0);
      view.tailSample = await view.sample(read, view.size);
      return view;
    } finally {
      await handle.close();
    }
  }

  /**
   * Carries the view on over what was appended to its file since it was read,
   * when the file only grew: the same inode, a larger size, the same header and
   * the same bytes before the old end (the list scanner's ResumePoint checks).
   * "unchanged" when the fingerprint holds, "grown" after carrying on, null when
   * the file changed any other way or its new tail is torn: read it again.
   * The new entries land all at once, so a reader never sees half of them.
   */
  async refresh(): Promise<"unchanged" | "grown" | null> {
    // One pass at a time: two passes from the same offset would both read the same new lines,
    // and the one that lands second would find the view moved and could not tell that from a
    // rewrite. A queued pass starts from wherever the one before it left the view.
    const pass = this.refreshQueue.then(() => this.refreshPass());
    this.refreshQueue = pass.catch(() => null);
    return pass;
  }

  private refreshQueue: Promise<unknown> = Promise.resolve();

  private async refreshPass(): Promise<"unchanged" | "grown" | null> {
    let handle;
    try {
      handle = await open(this.filePath, "r");
    } catch {
      return null;
    }
    try {
      let grown = false;
      for (;;) {
        // `refreshSync()` may carry the view on at any await below. What this pass read since
        // is then stale (a stat taken before it would even look like a file that shrank), so
        // it starts again from where the view was left.
        const from = this.size;
        const before = { size: from, tail: this.tailSample };
        const stamp = stampOf(await handle.stat());
        if (this.size !== from) {
          grown = true;
          continue;
        }
        if (stamp.fingerprint === this.fingerprint) return grown ? "grown" : "unchanged";
        if (!this.grewOnly(stamp)) return null;
        const read = async (buffer: Buffer, position: number) => (await handle.read(buffer, 0, buffer.length, position)).bytesRead;
        if (!(await this.prefixHolds(read, before))) return null;
        const lines: ParsedLine[] = [];
        let sliceStart = performance.now();
        const result = await readLinesAsync(handle, from, stamp.size, (buf, start, end, absoluteStart) => {
          const line = parseLine(buf, start, end, absoluteStart);
          if (line) lines.push(line);
        }, async () => {
          if (performance.now() - sliceStart < SLICE_MS) return;
          await yieldToLoop();
          sliceStart = performance.now();
        });
        const tail = result === "done" ? await this.sample(read, stamp.size) : undefined;
        if (this.size !== from) {
          grown = true;
          continue;
        }
        if (!tail) return null;
        // No await between the check above and this.
        this.apply(lines, stamp, tail);
        return "grown";
      }
    } finally {
      await handle.close();
    }
  }

  /** Where the view stands, for `stillHolds()`: its size and the bytes just before it. */
  checkpoint(): GrowthPoint {
    return { size: this.size, tail: this.tailSample };
  }

  /**
   * Whether the file still holds, unchanged, every byte the view had read at `point`: the same
   * inode, at least that size, the same header and the same bytes before it. What a copy by
   * byte range needs, whatever was appended meanwhile and however far other reads carried the
   * view on (a torn line being appended included).
   */
  async stillHolds(point: GrowthPoint): Promise<boolean> {
    let handle;
    try {
      handle = await open(this.filePath, "r");
    } catch {
      return false;
    }
    try {
      const stats = await handle.stat();
      if (stats.ino !== this.ino || stats.ino <= 0 || stats.size < point.size) return false;
      return await this.prefixHolds(async (buffer, position) => (await handle.read(buffer, 0, buffer.length, position)).bytesRead, point);
    } finally {
      await handle.close();
    }
  }

  /** Whether the file at the view's path is still the one it read, whatever was appended: its bodies are read from there. */
  holds(): boolean {
    let fd: number;
    try {
      fd = openSync(this.filePath, "r");
    } catch {
      return false;
    }
    try {
      const stamp = stampOf(fstatSync(fd));
      return stamp.fingerprint === this.fingerprint || (this.grewOnly(stamp) && this.prefixHoldsSync(fd));
    } finally {
      closeSync(fd);
    }
  }

  private prefixHoldsSync(fd: number): boolean {
    const head = Buffer.alloc(this.headerEnd);
    readSync(fd, head, 0, head.length, 0);
    const before = Buffer.alloc(this.tailSample.length);
    readSync(fd, before, 0, before.length, this.size - before.length);
    return head.equals(this.headerBytes) && before.equals(this.tailSample);
  }

  /**
   * `refresh()` done synchronously, for a caller that needs the file as it is
   * at this very moment (the Fork, against a running wrapper's leaf). It reads
   * only what was appended since the view was last carried on.
   */
  refreshSync(): "unchanged" | "grown" | null {
    let fd: number;
    try {
      fd = openSync(this.filePath, "r");
    } catch {
      return null;
    }
    try {
      let stats;
      try {
        stats = statSync(this.filePath);
      } catch {
        return null;
      }
      const stamp = stampOf(stats);
      if (stamp.fingerprint === this.fingerprint) return "unchanged";
      if (!this.grewOnly(stamp)) return null;
      if (!this.prefixHoldsSync(fd)) return null;
      const readAt = (buffer: Buffer, position: number) => readSync(fd, buffer, 0, buffer.length, position);
      const lines: ParsedLine[] = [];
      const reader = forEachLine(readAt, this.size, stamp.size, (buf, start, end, absoluteStart) => {
        const line = parseLine(buf, start, end, absoluteStart);
        if (line) lines.push(line);
      });
      let state: "more" | "done" | "torn";
      do state = reader.next(); while (state === "more");
      if (state !== "done") return null;
      const tailStart = Math.max(this.headerEnd, stamp.size - GROWTH_SAMPLE_BYTES);
      const tail = Buffer.alloc(stamp.size - tailStart);
      readAt(tail, tailStart);
      this.apply(lines, stamp, tail);
      return "grown";
    } finally {
      closeSync(fd);
    }
  }

  private grewOnly(stamp: FileStamp): boolean {
    return stamp.ino === this.ino && stamp.ino > 0 && stamp.size > this.size;
  }

  private async prefixHolds(read: (buffer: Buffer, position: number) => Promise<number>, point: GrowthPoint): Promise<boolean> {
    const head = Buffer.alloc(this.headerEnd);
    if (await read(head, 0) !== head.length || !head.equals(this.headerBytes)) return false;
    const before = Buffer.alloc(point.tail.length);
    if (await read(before, point.size - point.tail.length) !== before.length) return false;
    return before.equals(point.tail);
  }

  private apply(lines: readonly ParsedLine[], stamp: FileStamp, tail: Buffer): void {
    for (const line of lines) this.push(line);
    this.size = stamp.size;
    this.fingerprint = stamp.fingerprint;
    this.tailSample = tail;
  }
}

/**
 * The async twin of `forEachLine()`: reads chunks with `handle`, the next one while the lines
 * of the current one are handled, and runs `pause` after each.
 */
async function readLinesAsync(
  handle: import("fs/promises").FileHandle,
  from: number,
  to: number,
  onLine: (buf: Buffer, start: number, end: number, absoluteStart: number) => void,
  pause: () => Promise<void>,
): Promise<"done" | "torn"> {
  const size = Math.min(READ_CHUNK_BYTES, Math.max(1, to - from));
  const chunks = [Buffer.allocUnsafe(size), Buffer.allocUnsafe(size)];
  const readAt = (chunk: Buffer, at: number) => at < to
    ? handle.read(chunk, 0, Math.min(chunk.length, to - at), at).then(({ bytesRead }) => bytesRead)
    : Promise.resolve(0);
  let position = from;
  let pending: Buffer[] = [];
  let pendingStart = from;
  let turn = 0;
  let reading = readAt(chunks[0], position);
  for (;;) {
    const bytesRead = await reading;
    if (bytesRead <= 0) break;
    const data = chunks[turn].subarray(0, bytesRead);
    turn ^= 1;
    reading = readAt(chunks[turn], position + bytesRead);
    let lineStart = 0;
    for (let newline = data.indexOf(0x0a); newline !== -1; newline = data.indexOf(0x0a, lineStart)) {
      if (pending.length > 0) {
        const line = Buffer.concat([...pending, data.subarray(0, newline)]);
        onLine(line, 0, line.length, pendingStart);
        pending = [];
      } else {
        onLine(data, lineStart, newline, position + lineStart);
      }
      lineStart = newline + 1;
    }
    if (lineStart < data.length) {
      if (pending.length === 0) pendingStart = position + lineStart;
      pending.push(Buffer.from(data.subarray(lineStart)));
    }
    position += bytesRead;
    await pause();
  }
  await reading;
  return pending.length > 0 || position < to ? "torn" : "done";
}

// ---------------------------------------------------------------------------
// The views kept between reads, by path. A view holds a few percent of its
// file (64 MB of heap for a 390 MB file of 50,000 entries, `retainedBytes` 49
// MB), so a file of any size is kept, within these limits: a count, the summed
// `retainedBytes`, and an idle expiry. One over half the budget is not kept.
// Reads of a file whose fingerprint holds cost a stat; a file that only grew is
// carried on over its new lines; concurrent reads of one file share one pass.
// ---------------------------------------------------------------------------

interface ViewCacheEntry {
  view: SessionFileView;
  usedAt: number;
}

declare global {
  var __piSessionViews: Map<string, ViewCacheEntry> | undefined;
  var __piSessionViewLoads: Map<string, Promise<SessionFileView | null>> | undefined;
  var __piSessionViewTimer: ReturnType<typeof setTimeout> | undefined;
}

/** Exported so tests can shrink it; production never reassigns these. */
export const SESSION_VIEW_LIMITS = {
  maxEntries: 24,
  maxTotalBytes: 256 * 1024 * 1024,
  idleMs: 10 * 60_000,
};

function viewCache(): Map<string, ViewCacheEntry> {
  return globalThis.__piSessionViews ??= new Map();
}

function viewLoads(): Map<string, Promise<SessionFileView | null>> {
  return globalThis.__piSessionViewLoads ??= new Map();
}

function scheduleViewExpiry(cache: Map<string, ViewCacheEntry>): void {
  if (globalThis.__piSessionViewTimer !== undefined) return;
  const oldest = cache.values().next().value;
  if (!oldest) return;
  globalThis.__piSessionViewTimer = setTimeout(() => {
    globalThis.__piSessionViewTimer = undefined;
    for (const [key, entry] of cache) {
      if (Date.now() - entry.usedAt < SESSION_VIEW_LIMITS.idleMs) break;
      cache.delete(key);
    }
    scheduleViewExpiry(cache);
  }, Math.max(1, oldest.usedAt + SESSION_VIEW_LIMITS.idleMs - Date.now()));
  globalThis.__piSessionViewTimer.unref?.();
}

function keepView(key: string, view: SessionFileView): void {
  const cache = viewCache();
  cache.delete(key);
  if (view.retainedBytes > SESSION_VIEW_LIMITS.maxTotalBytes / 2) return;
  cache.set(key, { view, usedAt: Date.now() });
  let total = 0;
  for (const entry of cache.values()) total += entry.view.retainedBytes;
  while (cache.size > SESSION_VIEW_LIMITS.maxEntries || total > SESSION_VIEW_LIMITS.maxTotalBytes) {
    const [oldestKey, oldest] = cache.entries().next().value!;
    total -= oldest.view.retainedBytes;
    cache.delete(oldestKey);
  }
  scheduleViewExpiry(cache);
}

function currentFingerprint(filePath: string): string | null {
  try {
    const stats = statSync(filePath);
    return `${stats.size}:${stats.mtimeMs}:${stats.ino}`;
  } catch {
    return null;
  }
}

/**
 * The view of a session file as it is now, from the cache when its fingerprint
 * holds, carried on when the file only grew, else read again; null when pi
 * must read it (a legacy version, a torn last line, not a session) or it is
 * gone. `keep: false` reads without adding to the cache (a poll over many
 * settled files), though a view already kept is still carried on.
 */
export async function loadSessionView(filePath: string, options: { keep?: boolean } = {}): Promise<SessionFileView | null> {
  const keep = options.keep !== false;
  const key = sessionPathKey(resolvePath(filePath));
  const loads = viewLoads();
  // A pass under way for this file: wait for it, then answer from what it left.
  const running = loads.get(key);
  if (running) await running.catch(() => null);
  const cache = viewCache();
  const fingerprint = currentFingerprint(filePath);
  if (fingerprint === null) {
    cache.delete(key);
    return null;
  }
  const cached = cache.get(key);
  if (cached && cached.view.fingerprint === fingerprint) {
    if (keep) {
      cache.delete(key);
      cached.usedAt = Date.now();
      cache.set(key, cached);
    }
    return cached.view;
  }
  const again = loads.get(key);
  if (again) return again;
  const load = (async () => {
    if (cached && await cached.view.refresh()) return cached.view;
    return SessionFileView.build(filePath);
  })();
  loads.set(key, load);
  try {
    const view = await load;
    if (!view) cache.delete(key);
    else if (keep || cache.has(key)) keepView(key, view);
    return view;
  } finally {
    if (loads.get(key) === load) loads.delete(key);
  }
}

/** The kept view of a file, without reading anything; undefined when none is kept. */
export function cachedSessionView(filePath: string): SessionFileView | undefined {
  return viewCache().get(sessionPathKey(resolvePath(filePath)))?.view;
}

/** Drops the kept view of a file (deleted, renamed, rewritten), or every view. */
export function invalidateSessionView(filePath?: string): void {
  if (filePath === undefined) viewCache().clear();
  else viewCache().delete(sessionPathKey(resolvePath(filePath)));
}

/**
 * `entries` as pi's SessionManager holds them: a view's slim entries parsed whole from their
 * lines, anything else as it is. By shape, not class: a route bundle may carry its own copy of
 * this module, while the kept views are shared between them.
 */
export function fullEntriesOf<T extends SessionEntry>(reader: object, entries: readonly T[]): readonly T[] {
  const view = reader as Partial<Pick<SessionFileView, "fullEntries">>;
  return typeof view.fullEntries === "function" ? view.fullEntries(entries) : entries;
}
