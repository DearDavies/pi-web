import { buildContextEntries, SessionManager, type SessionEntry, type SessionHeader } from "@earendil-works/pi-coding-agent";
import { closeSync, fstatSync, openSync, read, readSync, statSync } from "fs";
import { resolve as resolvePath } from "path";
import { promisify } from "util";
import { SM_CACHE_LIMITS } from "./session-reader";
import { loadSessionView, SLIM_KEYS, SLIM_PLACEHOLDER } from "./session-view";

// ---------------------------------------------------------------------------
// The SessionManager of an open long session, holding a small part of its file.
//
// pi's SessionManager keeps every entry of the file whole for as long as the
// session is open: 543 MB of heap for a 390 MB session, so a few of them ran the
// server out of memory. The model needs only its context (the branch from the
// newest compaction's firstKeptEntryId on). Every other entry keeps its
// structure, ids, roles, usage, types and short strings, while its long body
// strings (the keys of `SLIM_KEYS`, anything inside `arguments`, a user image's
// `data`) become accessor properties that read the entry's line back from the
// file: same key, same order, enumerable, configurable, with a setter that puts
// a plain value back. JSON.stringify, structuredClone, spread and Object.keys
// give what they gave before, as anything that reads the value gets it.
//
// The file is read through a descriptor held from the parse on, so a file
// replaced by a rename (pi-web's atomic rewrites) or deleted keeps the bytes the
// ranges name; each line read is checked to be its entry by id. Reads go through
// a window of neighbouring lines and a small cache of parsed lines per file, so
// a reader walking every entry costs about one parse of the file.
//
// Nothing held by the agent's context is ever released: the context's entries
// are parsed whole at the start, and `settleLazyBodies()` (after a compaction or
// a move in the tree) releases what left the context, checked against its line
// value by value, and reads back whole what came into it.
// ---------------------------------------------------------------------------

/** Exported so tests can shrink it; production never reassigns it. */
export const LAZY_BODY_LIMITS = {
  /**
   * Smaller files are opened by pi as they are: a few dozen MB of heap, and a read hands its
   * manager to the start. From here on reads go through the file's view, whose pass a start
   * takes over (`SM_CACHE_LIMITS.maxFileBytes`).
   */
  minFileBytes: SM_CACHE_LIMITS.maxFileBytes,
};
/** A string up to this many characters stays in memory. */
const BODY_MIN_CHARS = 256;
const READ_WINDOW_BYTES = 256 * 1024;
/** Parsed lines kept per file, by their byte length. */
const WHOLE_LINES_MAX_BYTES = 2 * 1024 * 1024;
const SLICE_MS = 8;
/** Roles whose long body strings may be released, and for a user message only its images. */
const BODY_ROLES = new Set(["assistant", "toolResult", "bashExecution"]);

const LINE = Symbol("pi-web.bodyLine");

interface BodyLine {
  file: BodyFile;
  start: number;
  length: number;
  /** The entry whose containers carry this line: where a read finds its path. */
  entry: SessionEntry;
}

const closeOnCollect = new FinalizationRegistry<number>((fd) => {
  try {
    closeSync(fd);
  } catch {
    // Already closed.
  }
});

class BodyFile {
  private window: { start: number; bytes: Buffer } | undefined;
  private readonly whole = new Map<BodyLine, { entry: SessionEntry; bytes: number }>();
  private wholeBytes = 0;
  private warned = false;

  constructor(readonly path: string, public fd: number | undefined) {
    closeOnCollect.register(this, fd!, this);
  }

  /** Once the session is closed: whoever still holds an entry reads it by the file's path. */
  close(): void {
    if (this.fd === undefined) return;
    closeOnCollect.unregister(this);
    closeSync(this.fd);
    this.fd = undefined;
    this.window = undefined;
    this.whole.clear();
    this.wholeBytes = 0;
  }

  private read(bytes: Buffer, from: number): number {
    if (this.fd !== undefined) return readSync(this.fd, bytes, 0, bytes.length, from);
    const fd = openSync(this.path, "r");
    try {
      return readSync(fd, bytes, 0, bytes.length, from);
    } finally {
      closeSync(fd);
    }
  }

  /** A line's text through the window, which a miss moves to the lines after it (or before, for a reader going back). */
  text(start: number, length: number): string | undefined {
    let window = this.window;
    if (!window || start < window.start || start + length > window.start + window.bytes.length) {
      const size = Math.max(length, READ_WINDOW_BYTES);
      const from = window && start + length <= window.start ? Math.max(0, start + length - size) : start;
      const bytes = Buffer.allocUnsafe(size);
      let bytesRead: number;
      try {
        bytesRead = this.read(bytes, from);
      } catch {
        return undefined;
      }
      window = this.window = { start: from, bytes: bytes.subarray(0, bytesRead) };
      if (start + length > from + bytesRead) return undefined;
    }
    return window.bytes.toString("utf8", start - window.start, start - window.start + length);
  }

  /** The line's entry parsed whole, or undefined when the bytes there are no longer that entry. */
  wholeEntry(line: BodyLine): SessionEntry | undefined {
    const kept = this.whole.get(line);
    if (kept) {
      this.whole.delete(line);
      this.whole.set(line, kept);
      return kept.entry;
    }
    const entry = parseLine(this.text(line.start, line.length));
    if (!entry || entry.id !== line.entry.id) {
      if (!this.warned) console.error(`[pi-web] ${this.path} changed under its open session; an old entry's text could not be read back`);
      this.warned = true;
      return undefined;
    }
    if (line.length <= WHOLE_LINES_MAX_BYTES / 4) {
      this.whole.set(line, { entry, bytes: line.length });
      this.wholeBytes += line.length;
      while (this.wholeBytes > WHOLE_LINES_MAX_BYTES) {
        const [oldest, value] = this.whole.entries().next().value!;
        this.whole.delete(oldest);
        this.wholeBytes -= value.bytes;
      }
    }
    return entry;
  }
}

type Container = Record<string | number, unknown>;

function parseLine(text: string | undefined): SessionEntry | undefined {
  if (text === undefined) return undefined;
  try {
    return (JSON.parse(text) as SessionEntry | null) ?? undefined;
  } catch {
    return undefined;
  }
}

/** The keys from `root` down to `target`, over data properties only (reading an accessor would read the file). */
function pathTo(root: unknown, target: object): (string | number)[] | undefined {
  if (root === target) return [];
  if (!root || typeof root !== "object") return undefined;
  for (const key of Object.keys(root)) {
    const descriptor = Object.getOwnPropertyDescriptor(root, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.value || typeof descriptor.value !== "object") continue;
    const rest = pathTo(descriptor.value, target);
    if (rest) return [key, ...rest];
  }
  return undefined;
}

function bodyOf(container: object, key: string): unknown {
  const line = (container as { [LINE]?: BodyLine })[LINE];
  const whole = line?.file.wholeEntry(line);
  const path = whole && pathTo(line!.entry, container);
  let at: unknown = whole;
  for (const step of path ?? []) at = at && typeof at === "object" ? (at as Container)[step] : undefined;
  const value = path && at && typeof at === "object" ? (at as Container)[key] : undefined;
  // What the slim parse left in the file's stead, when the file no longer has it.
  return typeof value === "string" ? value : SLIM_PLACEHOLDER;
}

const accessors = new Map<string, PropertyDescriptor>();

/** One getter and setter pair per key, shared, so containers of one shape share one hidden class. */
function accessorFor(key: string): PropertyDescriptor {
  let accessor = accessors.get(key);
  if (!accessor) {
    accessor = {
      get(this: object) { return bodyOf(this, key); },
      set(this: object, value: unknown) {
        Object.defineProperty(this, key, { value, writable: true, enumerable: true, configurable: true });
      },
      enumerable: true,
      configurable: true,
    };
    accessors.set(key, accessor);
  }
  return accessor;
}

function isLazy(container: object, key: string): boolean {
  const descriptor = Object.getOwnPropertyDescriptor(container, key);
  return descriptor?.get !== undefined && descriptor.get === accessors.get(key)?.get;
}

function markLine(container: object, line: BodyLine): void {
  Object.defineProperty(container, LINE, { value: line, writable: true, configurable: true });
}

/**
 * `value` with every string `lazy()` picks as an accessor, in containers built anew in the same
 * key order: an existing object turned into one with accessors drops to a slow dictionary of
 * properties (500 bytes an object against 66). Values nothing was picked in are kept as they are.
 */
function rebuilt(value: unknown, line: BodyLine, lazy: (key: string, value: string, inArguments: boolean) => boolean, inArguments: boolean): unknown {
  if (!value || typeof value !== "object") return value;
  const keys = Object.keys(value);
  let copy: Container | undefined;
  let marked = false;
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index];
    const item = (value as Container)[key];
    let next: unknown = item;
    const pick = typeof item === "string" && lazy(key, item, inArguments);
    if (!pick && item && typeof item === "object") next = rebuilt(item, line, lazy, inArguments || key === "arguments");
    if (!pick && next === item && !copy) continue;
    if (!copy) {
      copy = Array.isArray(value) ? [] as unknown as Container : {};
      for (let before = 0; before < index; before++) define(copy, keys[before], (value as Container)[keys[before]]);
    }
    if (pick) {
      Object.defineProperty(copy, key, accessorFor(key));
      marked = true;
    } else {
      define(copy, key, next);
    }
  }
  if (copy && marked) markLine(copy, line);
  return copy ?? value;
}

function define(target: Container, key: string, value: unknown): void {
  if (key === "__proto__") Object.defineProperty(target, key, { value, writable: true, enumerable: true, configurable: true });
  else target[key] = value;
}

function bodyRole(entry: SessionEntry): string | undefined {
  if (entry.type !== "message") return undefined;
  const role = (entry.message as { role?: unknown } | undefined)?.role;
  return typeof role === "string" && (BODY_ROLES.has(role) || role === "user") ? role : undefined;
}

/** Which long strings of an entry of `role` may live in the file only. */
function releasable(role: string, key: string, value: string, inArguments: boolean): boolean {
  if (value.length <= BODY_MIN_CHARS) return false;
  if (role === "user") return key === "data";
  return inArguments || SLIM_KEYS.has(key);
}

/** The entry with its message's long strings as accessors; the entry itself only when none was picked. */
function withLazyBodies(entry: SessionEntry, line: BodyLine, pick: (key: string, value: string, inArguments: boolean) => boolean): SessionEntry {
  const message = (entry as { message?: unknown }).message;
  const next = rebuilt(message, line, pick, false);
  if (next === message) return entry;
  const copy = { ...entry, message: next } as SessionEntry;
  line.entry = copy;
  return copy;
}

/**
 * In place, for an entry others may hold (pi's own, appended in this process): each long string
 * equal to the one at the same place in its line becomes an accessor. Whatever differs stays.
 */
function releaseInPlace(value: unknown, whole: unknown, line: BodyLine, role: string, inArguments: boolean): void {
  if (!value || typeof value !== "object" || !whole || typeof whole !== "object") return;
  let marked = false;
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor)) continue;
    const item = descriptor.value;
    const other = (whole as Container)[key];
    if (typeof item === "string") {
      if (item === other && releasable(role, key, item, inArguments)) {
        if (!marked) markLine(value, line);
        marked = true;
        Object.defineProperty(value, key, accessorFor(key));
      }
    } else if (item && typeof item === "object") {
      releaseInPlace(item, other, line, role, inArguments || key === "arguments");
    }
  }
}

/** Puts plain values back for every accessor in `value`; whether any was found. */
function hydrate(value: unknown): boolean {
  if (!value || typeof value !== "object") return false;
  let found = false;
  for (const key of Object.keys(value)) {
    if (isLazy(value, key)) {
      const body = (value as Container)[key];
      Object.defineProperty(value, key, { value: body, writable: true, enumerable: true, configurable: true });
      found = true;
    } else {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (descriptor && "value" in descriptor && hydrate(descriptor.value)) found = true;
    }
  }
  return found;
}

interface LazyState {
  file: BodyFile;
  /** Whole entries and their lines, released once they leave the context. */
  held: Map<SessionEntry, { start: number; length: number }>;
  /** Bytes of the file whose lines are known, up to a newline. */
  covered: number;
  pass: Promise<void>;
}

const lazyStates = new WeakMap<SessionManager, LazyState>();

/** Whether a start of this file goes through `openLazySessionManager()` first. */
export function isLazyBodyCandidate(filePath: string): boolean {
  try {
    return statSync(filePath).size > LAZY_BODY_LIMITS.minFileBytes;
  } catch {
    return false;
  }
}

const yieldToLoop = () => new Promise<void>((resolve) => setImmediate(resolve));

type SessionManagerConstructor = new (
  cwd: string,
  customSessionDir: string | undefined,
  sessionFile: string,
  persist: boolean,
  newSessionOptions: undefined,
  preloadedFileEntries: unknown[],
) => SessionManager;

/**
 * `SessionManager.open(filePath, undefined)` for a long file, with what lies outside the context
 * left in the file. Null for a file up to `LAZY_BODY_LIMITS.minFileBytes` or one the view leaves to pi
 * (a legacy version, a torn last line, not a session), or one that changed during the pass:
 * open those with pi. The pass reads asynchronously, yielding every few milliseconds.
 */
export async function openLazySessionManager(filePath: string): Promise<SessionManager | null> {
  const resolved = resolvePath(filePath);
  let fd: number;
  try {
    if (statSync(resolved).size <= LAZY_BODY_LIMITS.minFileBytes) return null;
    fd = openSync(resolved, "r");
  } catch {
    return null;
  }
  let file: BodyFile | undefined;
  let kept = false;
  try {
    // The view a read of this file keeps, when there is one: its pass is the one the start needs.
    const view = await loadSessionView(resolved, { keep: false });
    if (!view || view.ino !== fstatSync(fd).ino) return null;
    const header = view.getHeader() as SessionHeader;
    const entries = view.getEntries();
    const context = new Set(buildContextEntries(entries, view.getLeafId()));
    file = new BodyFile(resolved, fd);
    const held = new Map<SessionEntry, { start: number; length: number }>();
    let sliceStart = performance.now();
    for (let index = 0; index < entries.length; index++) {
      if (performance.now() - sliceStart > SLICE_MS) {
        await yieldToLoop();
        sliceStart = performance.now();
      }
      const entry = entries[index];
      const range = view.lineRange(entry)!;
      const role = bodyRole(entry);
      if (!role) continue;
      const line: BodyLine = { file, start: range.start, length: range.length, entry };
      if (context.has(entry)) {
        // Its own copy even when the view has the line whole: a later pass releases it in place,
        // and the view's entries answer other reads.
        const parsed = parseLine(file.text(range.start, range.length));
        if (!parsed || parsed.id !== entry.id) return null;
        entries[index] = parsed;
        held.set(parsed, range);
      } else if (view.isSlim(entry)) {
        entries[index] = withLazyBodies(entry, line, (key, value) => value === SLIM_PLACEHOLDER);
      } else {
        // Parsed whole just now from this very line (a user's message, a line too short for the
        // view to slim): its long strings are what the file holds.
        entries[index] = withLazyBodies(entry, line, (key, value, inArguments) => releasable(role, key, value, inArguments));
      }
    }
    // Nothing may land between this check and the manager: pi would read what came since.
    const stats = statSync(resolved);
    if (stats.ino !== view.ino || stats.size !== view.size || fstatSync(fd).size !== view.size) return null;
    const cwd = typeof header.cwd === "string" ? header.cwd : process.cwd();
    const manager = new (SessionManager as unknown as SessionManagerConstructor)(cwd, undefined, resolved, true, undefined, [header, ...entries]);
    // pi's constructor is not public: anything but the file and entries handed in means it changed.
    if (manager.getSessionFile() !== resolved || manager.getHeader() !== header || manager.getLeafId() !== view.getLeafId() || manager.getEntries().length !== entries.length) {
      return null;
    }
    lazyStates.set(manager, { file, held, covered: view.size, pass: Promise.resolve() });
    kept = true;
    return manager;
  } finally {
    // Through the BodyFile once there is one: collected later, it closed the number again, by
    // then another file's or a socket's.
    if (!kept) {
      if (file) file.close();
      else closeSync(fd);
    }
  }
}

/**
 * Releases to the file what left the agent's context since the last pass (a compaction, a move in
 * the tree, a run that went on), and reads back whole what came into it. `contextMessages` gives
 * what the agent holds (`agent.state.messages`): none of it is ever released. Lines appended since
 * are learned through the held descriptor, so only the inode the start read counts.
 */
export function settleLazyBodies(manager: SessionManager, contextMessages: () => readonly unknown[]): Promise<void> {
  const state = lazyStates.get(manager);
  if (!state) return Promise.resolve();
  const pass = state.pass.then(() => settlePass(manager, state, contextMessages));
  state.pass = pass.catch((error) => {
    console.error("[pi-web] could not release an open session's old entries:", error instanceof Error ? error.message : error);
  });
  return state.pass;
}

/** Gives the file's descriptor back once the session is closed, after a pass still under way. */
export function closeLazyBodies(manager: SessionManager): Promise<void> {
  const state = lazyStates.get(manager);
  if (!state) return Promise.resolve();
  lazyStates.delete(manager);
  return state.pass.then(() => state.file.close());
}

const readAt = promisify(read);

async function settlePass(manager: SessionManager, state: LazyState, contextMessages: () => readonly unknown[]): Promise<void> {
  const { file } = state;
  // Closed only after every pass (`closeLazyBodies()`).
  const fd = file.fd!;
  const size = fstatSync(fd).size;
  // The lines appended since: the start's, this process's and any other writer's.
  let sliceStart = performance.now();
  let pending: Buffer[] = [];
  let pendingStart = state.covered;
  let position = state.covered;
  while (position < size) {
    const buffer = Buffer.allocUnsafe(Math.min(READ_WINDOW_BYTES * 8, size - position));
    const { bytesRead } = await readAt(fd, buffer, 0, buffer.length, position);
    if (bytesRead <= 0) break;
    const chunk = buffer.subarray(0, bytesRead);
    let lineStart = 0;
    for (let newline = chunk.indexOf(0x0a); newline !== -1; newline = chunk.indexOf(0x0a, lineStart)) {
      const start = pending.length > 0 ? pendingStart : position + lineStart;
      const bytes = pending.length > 0 ? Buffer.concat([...pending, chunk.subarray(0, newline)]) : chunk.subarray(lineStart, newline);
      pending = [];
      let id: unknown;
      try {
        id = (JSON.parse(bytes.toString("utf8")) as { id?: unknown } | null)?.id;
      } catch {
        id = undefined;
      }
      const entry = typeof id === "string" ? manager.getEntry(id) : undefined;
      if (entry && bodyRole(entry)) state.held.set(entry, { start, length: bytes.length });
      lineStart = newline + 1;
      state.covered = position + lineStart;
    }
    if (lineStart < chunk.length) {
      if (pending.length === 0) pendingStart = position + lineStart;
      pending.push(Buffer.from(chunk.subarray(lineStart)));
    }
    position += bytesRead;
    if (performance.now() - sliceStart > SLICE_MS) {
      await yieldToLoop();
      sliceStart = performance.now();
    }
  }
  // What the context holds is read again after every yield: a run may have moved it meanwhile.
  let context = new Set<SessionEntry>(manager.buildContextEntries());
  let live = new Set(contextMessages());
  for (const entry of context) {
    const message = (entry as { message?: unknown }).message;
    const line = findLine(message);
    if (line && hydrate(message)) state.held.set(entry, { start: line.start, length: line.length });
  }
  for (const [entry, range] of state.held) {
    if (performance.now() - sliceStart > SLICE_MS) {
      await yieldToLoop();
      sliceStart = performance.now();
      context = new Set<SessionEntry>(manager.buildContextEntries());
      live = new Set(contextMessages());
    }
    const message = (entry as { message?: unknown }).message;
    if (context.has(entry) || live.has(message)) continue;
    state.held.delete(entry);
    const whole = parseLine(file.text(range.start, range.length));
    if (!whole || whole.id !== entry.id) continue;
    const line: BodyLine = { file, start: range.start, length: range.length, entry };
    releaseInPlace(message, (whole as { message?: unknown }).message, line, bodyRole(entry)!, false);
  }
}

function findLine(value: unknown): BodyLine | undefined {
  if (!value || typeof value !== "object") return undefined;
  const own = (value as { [LINE]?: BodyLine })[LINE];
  if (own) return own;
  for (const key of Object.keys(value)) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    const found = descriptor && "value" in descriptor ? findLine(descriptor.value) : undefined;
    if (found) return found;
  }
  return undefined;
}
