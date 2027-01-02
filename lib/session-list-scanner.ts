// Cache session-list metadata without building the SDK's unused allMessagesText.
// Normal listings rescan only new/changed files; summary listings reuse whatever
// the index already holds and fall back to header/stat metadata for the files
// that changed, which a later normal listing hydrates. A file that only grew
// since its last scan is parsed from where that scan stopped (#1259).
// ponytail: size/mtime fingerprints miss same-size edits with restored mtime,
// and the resume check compares only the inode, the header line and the bytes
// before the resume offset: an in-place edit that keeps all three (same-length,
// same inode), then an append, reads as an append, and the stale row persists
// across later appends until a change that does not grow the file, or replaces
// it, forces a full read. Use content hashes if detecting those edits becomes
// necessary.
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, unlinkSync } from "node:fs";
import { open, readdir, readFile, rename, stat, unlink } from "node:fs/promises";
import type { FileHandle } from "node:fs/promises";
import type { Dirent } from "node:fs";
import { basename, dirname, join, normalize } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { isRecord } from "./is-record";
import { messageRoleBytes, SESSION_READ_CHUNK_BYTES } from "./session-line";
import { userMessageLabel } from "./session-reference-block";
import { applySplices, recordListChange, type Splice } from "./list-splices";
import { readSessionRelation, storedRelation, type ScannedRelation } from "./session-relation";

const CATALOG_FIRST_MESSAGE_MAX = 500;

/**
 * The list's first message is for the row title and the subagent filter, never
 * the whole prompt: a pasted document or an expanded skill made one row 300 KB
 * and the list several MB, fetched again by every open tab after each run. Skills
 * and quoted sessions are collapsed before the cut, since their closing tags can
 * be far beyond it, and the cut never splits a surrogate pair.
 */
export function catalogFirstMessage(text: string): string {
	const display = userMessageLabel(text);
	if (display.length <= CATALOG_FIRST_MESSAGE_MAX) return display;
	const last = display.charCodeAt(CATALOG_FIRST_MESSAGE_MAX - 1);
	return display.slice(0, last >= 0xd800 && last <= 0xdbff ? CATALOG_FIRST_MESSAGE_MAX - 1 : CATALOG_FIRST_MESSAGE_MAX);
}

export interface ScannedSessionInfo {
	path: string;
	id: string;
	cwd: string;
	name?: string;
	created: Date;
	modified: Date;
	messageCount: number;
	firstMessage: string;
	parentSessionPath?: string;
	/** True when only header/stat metadata was available for this listing. */
	detailsPending?: boolean;
}

interface Fingerprint {
	size: number;
	mtimeMs: number;
}

const SUMMARY_HEADER_MAX_BYTES = 64 * 1024;
/** The header is the first line, so a summary reads this much before the rest of the window. */
const SUMMARY_HEADER_READ_BYTES = 4 * 1024;

/**
 * Where the next scan of a file that only grew picks up. `offset` is just past
 * the last newline-terminated line parsed; the row's own name, count and first
 * message are the running totals (a scan that counted an unterminated last line
 * keeps no resume point). `check` hashes the header line, [0, headerEnd), with
 * the RESUME_SAMPLE_BYTES before `offset`: a rewrite in place fails it. `ino`
 * catches a file replaced by a rename (sed -i, editors, git checkout, a backup
 * restored), whatever its bytes.
 */
interface ResumePoint {
	ino: number;
	offset: number;
	headerEnd: number;
	check: string;
	/** False while no user message had text: the row shows "(no messages)". */
	hasFirstMessage: boolean;
	lastActivityTime?: number;
}

interface IndexEntry {
	fp: Fingerprint;
	info: ScannedSessionInfo;
	resume?: ResumePoint;
	/**
	 * The row's relation (readSessionRelation()), read for a row with a parent
	 * and valid for the same fingerprint: a subagent's status is in its tail, so
	 * it changes with the file. Absent while unknown: an index written before
	 * relations were kept, or a read that failed.
	 */
	relation?: ScannedRelation;
}

type RawEntry = Record<string, unknown>;

// Bump on any change to what foldEntry() counts: a resumed scan adds to totals
// counted under the rules its prefix was scanned with.
const INDEX_FORMAT_VERSION = 2;
/** A trailing throttle: a run's rescans rewrite the index once per window. */
const INDEX_PERSIST_DELAY_MS = 5_000;
const RESUME_SAMPLE_BYTES = 512;
const NEWLINE = Buffer.from("\n");
const MESSAGE_ENTRY = Buffer.from('{"type":"message",');
const MESSAGE_ENTRY_END = Buffer.from("}}");
const USER_ROLE = Buffer.from('user"');
const ASSISTANT_ROLE = Buffer.from('assistant"');

declare global {
	var __piWebScanIndex: Map<string, IndexEntry> | undefined;
	var __piWebScanIndexLoad: Promise<void> | undefined;
	var __piWebScanIndexSave: PendingIndexSave | undefined;
	var __piWebScanIndexWrite: Promise<void> | undefined;
	var __piWebSessionListing: Listing | undefined;
	var __piWebPendingRelations: Map<string, { fp: Fingerprint; relation: ScannedRelation }> | undefined;
	/** How many full listings have started: orders them, whatever order they land in. */
	var __piWebFullListingSeq: number | undefined;
	/** The summary scans in flight: full listings let them go first. */
	var __piWebSummaryScans: Set<Promise<unknown>> | undefined;
	/** Per full listing in flight, the paths relistings put in place since it started. */
	var __piWebFullListingsInFlight: Set<Set<string>> | undefined;
}

/** A queued index write: where it goes and what, both fixed by the last scan that changed it. */
interface PendingIndexSave {
	path: string;
	entries: Array<[string, IndexEntry]>;
	timer: NodeJS.Timeout;
}

function parseLine(line: string): RawEntry | null {
	if (!line.trim()) return null;
	try {
		const entry = JSON.parse(line) as RawEntry;
		return entry && typeof entry === "object" ? entry : null;
	} catch {
		return null;
	}
}

/**
 * The first parseable line of `chunk`: the header (or null when that line is no
 * header), or undefined when no line decided it and the last one may be cut off.
 * Decoded a line at a time, so a cut never splits a multibyte character.
 */
function firstSummaryEntry(chunk: Buffer, complete: boolean): RawEntry | null | undefined {
	for (let start = 0; start < chunk.length;) {
		const end = chunk.indexOf(NEWLINE, start);
		if (end === -1 && !complete) return undefined;
		const line = chunk.subarray(start, end === -1 ? chunk.length : end).toString("utf8").replace(/\r$/, "");
		const entry = parseLine(line);
		if (entry) return entry.type === "session" ? entry : null;
		if (end === -1) break;
		start = end + 1;
	}
	return complete ? null : undefined;
}

/**
 * Read only the first physical line needed to identify a session file: 4 KB
 * first, the rest of the 64 KB window only when the header runs past it. A
 * cold summary of 2000 files read 128 MB of windows for one line each.
 */
async function readSessionHeaderSummary(filePath: string): Promise<RawEntry | null> {
	let handle: FileHandle | undefined;
	try {
		handle = await open(filePath, "r");
		const head = Buffer.allocUnsafe(SUMMARY_HEADER_READ_BYTES);
		const { bytesRead } = await handle.read(head, 0, head.length, 0);
		if (bytesRead <= 0) return null;
		const first = firstSummaryEntry(head.subarray(0, bytesRead), bytesRead < head.length);
		if (first !== undefined) return first;
		const rest = Buffer.allocUnsafe(SUMMARY_HEADER_MAX_BYTES - bytesRead);
		const more = await handle.read(rest, 0, rest.length, bytesRead);
		const window = Buffer.concat([head.subarray(0, bytesRead), rest.subarray(0, more.bytesRead)]);
		return firstSummaryEntry(window, true) ?? null;
	} catch {
		return null;
	} finally {
		await handle?.close().catch(() => undefined);
	}
}

function hasMatchingFingerprint(
	cached: IndexEntry | undefined,
	fingerprint: Fingerprint,
): cached is IndexEntry {
	return Boolean(
		cached
		&& cached.fp.size === fingerprint.size
		&& cached.fp.mtimeMs === fingerprint.mtimeMs,
	);
}

/** Only a file larger than at its last scan may resume where that scan stopped. */
function hasGrown(cached: IndexEntry | undefined, fingerprint: Fingerprint): cached is IndexEntry {
	return Boolean(
		cached?.resume
		&& fingerprint.size > cached.fp.size
		&& fingerprint.size >= cached.resume.offset,
	);
}

/** Build a session row from the header alone, without parsing the transcript. */
async function deferredSessionInfo(
	filePath: string,
	fingerprint: Fingerprint,
): Promise<ScannedSessionInfo | null> {
	const header = await readSessionHeaderSummary(filePath);
	if (
		!header
		|| typeof header.id !== "string"
		|| typeof header.cwd !== "string"
		|| typeof header.timestamp !== "string"
	) return null;

	const created = new Date(header.timestamp);
	if (!Number.isFinite(created.getTime())) return null;

	return {
		path: filePath,
		id: header.id,
		cwd: header.cwd,
		created,
		modified: new Date(fingerprint.mtimeMs),
		messageCount: 0,
		firstMessage: "",
		...(typeof header.parentSession === "string" ? { parentSessionPath: header.parentSession } : {}),
		detailsPending: true,
	};
}

function extractTextContent(message: RawEntry): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(block): block is { type: string; text: string } =>
				!!block &&
				typeof block === "object" &&
				(block as RawEntry).type === "text" &&
				typeof (block as RawEntry).text === "string",
		)
		.map((block) => block.text)
		.join(" ");
}

function activityTimeOf(entry: RawEntry): number | undefined {
	const message = entry.message as RawEntry | undefined;
	if (
		!message ||
		typeof message.role !== "string" ||
		!("content" in message) ||
		(message.role !== "user" && message.role !== "assistant")
	) {
		return undefined;
	}
	if (typeof message.timestamp === "number") return message.timestamp;
	const t = new Date(entry.timestamp as string).getTime();
	return Number.isNaN(t) ? undefined : t;
}

interface SessionHeader {
	id: string;
	cwd: string;
	created: Date;
	parentSessionPath?: string;
	/** NaN unless the header's timestamp is a string. */
	time: number;
	/** The header line and its newline, kept when a later scan may resume. */
	head?: Buffer;
}

interface ScanTotals {
	name?: string;
	messageCount: number;
	firstMessage: string;
	lastActivityTime?: number;
}

function readHeader(entry: RawEntry, head: Buffer | undefined): SessionHeader {
	return {
		id: entry.id as string,
		cwd: typeof entry.cwd === "string" ? entry.cwd : "",
		created: new Date(entry.timestamp as string),
		parentSessionPath: typeof entry.parentSession === "string" ? entry.parentSession : undefined,
		time: typeof entry.timestamp === "string" ? new Date(entry.timestamp).getTime() : NaN,
		// A resumed scan rebuilds the header from the row, which holds it
		// faithfully only for a string id and timestamp.
		head: typeof entry.id === "string" && typeof entry.timestamp === "string" ? head : undefined,
	};
}

// Uses the SDK's buildSessionInfo() semantics for displayed metadata. A change
// to these rules must bump INDEX_FORMAT_VERSION (resumed totals keep the old ones).
function foldEntry(totals: ScanTotals, entry: RawEntry, formatFirstMessage: (text: string) => string): void {
	if (entry.type === "session_info") {
		totals.name =
			typeof entry.name === "string" && entry.name.trim()
				? entry.name.trim()
				: undefined;
	}
	if (entry.type !== "message") return;
	totals.messageCount++;

	const activityTime = activityTimeOf(entry);
	if (typeof activityTime === "number") {
		totals.lastActivityTime = Math.max(totals.lastActivityTime ?? 0, activityTime);
	}

	if (totals.firstMessage) return;
	const message = entry.message as RawEntry | undefined;
	if (
		!message ||
		typeof message.role !== "string" ||
		!("content" in message)
	)
		return;
	if (message.role !== "user") return;
	totals.firstMessage = formatFirstMessage(extractTextContent(message));
}

/**
 * Whether a line is the message of neither the user nor the model, from its bytes alone. All
 * foldEntry() takes from one is that it is there, and tool results are most of a session file:
 * decoding and parsing them was a third of a first list. A line in another order, cut off or
 * holding a lone \r is parsed.
 */
function isOtherRoleMessage(line: Buffer): boolean {
	if (!line.subarray(0, MESSAGE_ENTRY.length).equals(MESSAGE_ENTRY)) return false;
	const role = messageRoleBytes(line);
	return role !== undefined
		&& !role.subarray(0, USER_ROLE.length).equals(USER_ROLE)
		&& !role.subarray(0, ASSISTANT_ROLE.length).equals(ASSISTANT_ROLE)
		&& line.subarray(-MESSAGE_ENTRY_END.length).equals(MESSAGE_ENTRY_END)
		&& !line.includes(0x0d);
}

function sampleCheck(head: Buffer, tail: Buffer): string {
	return createHash("sha1").update(head).update(tail).digest("base64");
}

/** Drop leading parts not needed for the last RESUME_SAMPLE_BYTES of `parts`. */
function keepLastBytes(parts: Buffer[]): Buffer[] {
	let total = 0;
	for (const part of parts) total += part.length;
	let first = 0;
	while (first < parts.length - 1 && total - parts[first].length >= RESUME_SAMPLE_BYTES) {
		total -= parts[first].length;
		first++;
	}
	return first > 0 ? parts.slice(first) : parts;
}

/**
 * One newline-free run of bytes split into lines as the scan's readline read
 * did on Node 22: \r\n and a lone \r end a line. U+2028 and U+2029, which
 * JSON.stringify leaves raw and Node 24's readline splits on, stay inside the
 * line, as pi's own loader keeps them.
 */
function linesOf(bytes: Buffer): string[] {
	const text = bytes.toString("utf8");
	return text.includes("\r") ? text.split("\r") : [text];
}

interface LineScan {
	/** Just past the last newline read. */
	offset: number;
	/** The RESUME_SAMPLE_BYTES before `offset` (fewer near the start). */
	sample: Buffer;
	/** The bytes after the last newline: a line its writer may still be appending. */
	rest: Buffer;
}

/**
 * Hand each newline-terminated line from `start` on to `onLine`, with the
 * offset just past its newline. Returns null when `onLine` returns false.
 */
async function readLines(
	filePath: string,
	start: number,
	sample: Buffer,
	onLine: (bytes: Buffer, end: number) => boolean,
): Promise<LineScan | null> {
	let offset = start;
	let pending: Buffer[] = [];
	// The bytes read up to `offset`, as views, trimmed to what the sample needs
	// once per chunk (not per line: a full scan of short lines stays as fast).
	let read = [sample];
	for await (const chunk of createReadStream(filePath, { start, highWaterMark: SESSION_READ_CHUNK_BYTES }) as AsyncIterable<Buffer>) {
		let newline = chunk.indexOf(0x0a);
		if (newline === -1) {
			pending.push(chunk);
			continue;
		}
		const carried = pending;
		let lineStart = 0;
		while (newline !== -1) {
			const piece = chunk.subarray(lineStart, newline);
			const bytes = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece;
			pending = [];
			offset += bytes.length + 1;
			if (!onLine(bytes, offset)) return null;
			lineStart = newline + 1;
			newline = chunk.indexOf(0x0a, lineStart);
		}
		read = keepLastBytes([...read, ...carried, chunk.subarray(0, lineStart)]);
		if (lineStart < chunk.length) pending.push(chunk.subarray(lineStart));
	}
	const joined = Buffer.concat(read);
	return {
		offset,
		sample: joined.subarray(Math.max(0, joined.length - RESUME_SAMPLE_BYTES)),
		rest: Buffer.concat(pending),
	};
}

/**
 * The header line and the bytes before the resume offset, when they still hash
 * to the resume point's check; null sends the caller to a full scan.
 */
async function readResumeSample(
	filePath: string,
	resume: ResumePoint,
): Promise<{ head: Buffer; tail: Buffer } | null> {
	const handle = await open(filePath, "r");
	try {
		const tailStart = Math.max(0, resume.offset - RESUME_SAMPLE_BYTES);
		const head = Buffer.alloc(resume.headerEnd);
		const tail = Buffer.alloc(resume.offset - tailStart);
		const headRead = await handle.read(head, 0, head.length, 0);
		const tailRead = await handle.read(tail, 0, tail.length, tailStart);
		if (headRead.bytesRead !== head.length || tailRead.bytesRead !== tail.length) return null;
		return sampleCheck(head, tail) === resume.check ? { head, tail } : null;
	} finally {
		await handle.close();
	}
}

/**
 * Scan a session file for its row, from where `previous` stopped when the
 * file only grew since and its sampled prefix is unchanged, else from byte 0.
 * Either way the row is the one a full read of the file gives.
 */
async function scanSessionFile(
	filePath: string,
	formatFirstMessage: (text: string) => string,
	previous?: IndexEntry,
): Promise<Omit<IndexEntry, "fp"> | null> {
	try {
		const stats = await stat(filePath);
		const resumed = previous?.resume && previous.resume.ino === stats.ino
			? await readResumeSample(filePath, previous.resume)
			: null;
		let header: SessionHeader | null = null;
		let headerEnd = 0;
		let start = 0;
		let sample: Buffer = Buffer.alloc(0);
		const totals: ScanTotals = { messageCount: 0, firstMessage: "" };
		if (previous?.resume && resumed) {
			const { info, resume } = previous;
			start = resume.offset;
			sample = resumed.tail;
			header = {
				id: info.id,
				cwd: info.cwd,
				created: new Date(info.created.getTime()),
				parentSessionPath: info.parentSessionPath,
				time: info.created.getTime(),
				head: resumed.head,
			};
			headerEnd = resume.headerEnd;
			totals.name = info.name;
			totals.messageCount = info.messageCount;
			totals.firstMessage = resume.hasFirstMessage ? info.firstMessage : "";
			totals.lastActivityTime = resume.lastActivityTime;
		}

		let restCounted = false;
		const parseLines = (bytes: Buffer, end: number | null): boolean => {
			if (header && end !== null && isOtherRoleMessage(bytes)) {
				totals.messageCount++;
				return true;
			}
			for (const line of linesOf(bytes)) {
				const entry = parseLine(line);
				if (!entry) continue;
				if (end === null) restCounted = true;
				if (!header) {
					if (entry.type !== "session") return false;
					// Only a header on the file's first line is sampled for resuming.
					const firstLine = end !== null && end === bytes.length + 1;
					header = readHeader(entry, firstLine ? Buffer.concat([bytes, NEWLINE]) : undefined);
					headerEnd = firstLine ? end : 0;
					continue;
				}
				foldEntry(totals, entry, formatFirstMessage);
			}
			return true;
		};

		const scan = await readLines(filePath, start, sample, parseLines);
		// The unterminated rest counts for this listing, as it did when the scan
		// read lines with readline; a resume point is kept only when it changed nothing.
		if (!scan || (scan.rest.length > 0 && !parseLines(scan.rest, null))) return null;
		if (!header) return null;
		const { id, cwd, created, parentSessionPath, time, head } = header;

		const modified =
			typeof totals.lastActivityTime === "number" && totals.lastActivityTime > 0
				? new Date(totals.lastActivityTime)
				: !Number.isNaN(time)
					? new Date(time)
					: stats.mtime;

		return {
			info: {
				path: filePath,
				id,
				cwd,
				name: totals.name,
				parentSessionPath,
				created,
				modified,
				messageCount: totals.messageCount,
				firstMessage: totals.firstMessage || "(no messages)",
			},
			// An inode of 0 (no stable one on this filesystem) never resumes.
			resume: head && headerEnd > 0 && !restCounted && stats.ino > 0
				? {
					ino: stats.ino,
					offset: scan.offset,
					headerEnd,
					check: sampleCheck(head, scan.sample),
					hasFirstMessage: totals.firstMessage !== "",
					...(totals.lastActivityTime !== undefined ? { lastActivityTime: totals.lastActivityTime } : {}),
				}
				: undefined,
		};
	} catch {
		return null;
	}
}

/** Fork naming needs the original first message, not the catalogue preview. */
export async function scanSessionFileInfo(
	filePath: string,
	formatFirstMessage: (text: string) => string = (text) => text,
): Promise<ScannedSessionInfo | null> {
	return (await scanSessionFile(filePath, formatFirstMessage))?.info ?? null;
}

async function enumerateSessionFiles(sessionsDir: string): Promise<string[]> {
	let dirs: Dirent[];
	try {
		const entries = await readdir(sessionsDir, { withFileTypes: true });
		dirs = entries.filter(
			(entry) => entry.isDirectory() || entry.isSymbolicLink(),
		);
	} catch {
		return [];
	}

	const files: string[] = [];
	for (const dir of dirs) {
		const dirPath = join(sessionsDir, dir.name);
		try {
			for (const f of await readdir(dirPath)) {
				if (f.endsWith(".jsonl")) files.push(join(dirPath, f));
			}
		} catch {
			// unreadable project dir: same skip-as-absent semantics as the SDK
		}
	}
	return files;
}

const MAX_CONCURRENT_SCANS = 10;

async function runPool<T>(items: T[], worker: (item: T) => Promise<void>) {
	let next = 0;
	const inFlight = new Set<Promise<void>>();
	while (next < items.length || inFlight.size > 0) {
		while (next < items.length && inFlight.size < MAX_CONCURRENT_SCANS) {
			const item = items[next++];
			const task = worker(item).finally(() => inFlight.delete(task));
			inFlight.add(task);
		}
		if (inFlight.size > 0) await Promise.race(inFlight);
	}
}

/** Let other requests run between slices of a long synchronous pass. */
const yieldToEventLoop = () => new Promise<void>((resolve) => setImmediate(resolve));
/** How long one slice of the index load or write may run before it yields. */
const SLICE_MS = 8;

function getIndex(): Map<string, IndexEntry> {
	if (!globalThis.__piWebScanIndex) globalThis.__piWebScanIndex = new Map();
	return globalThis.__piWebScanIndex;
}

/**
 * The relation of each row the index or a listing produced, by the row object:
 * kept beside the row rather than on it, so a row stays the SDK's shape.
 */
const infoRelations = new WeakMap<ScannedSessionInfo, ScannedRelation>();

/**
 * A row's relation, or undefined when it has no parent or its relation could
 * not be read (the list then shows it as a fork, as a failed read did before).
 */
export function scannedRelation(info: ScannedSessionInfo): ScannedRelation | undefined {
	return infoRelations.get(info);
}

function setIndexEntry(filePath: string, entry: IndexEntry): void {
	getIndex().set(filePath, entry);
	if (entry.relation !== undefined) infoRelations.set(entry.info, entry.relation);
}

/**
 * Relations read for a summary's header-only rows, by path and fingerprint, so
 * the full listing after it does not read the same files again. Emptied by
 * every full listing; at most one entry per session file.
 */
function pendingRelations() {
	return (globalThis.__piWebPendingRelations ??= new Map());
}

async function readRelation(filePath: string, sessionId: string, fp: Fingerprint): Promise<ScannedRelation | undefined> {
	const pending = pendingRelations().get(filePath);
	if (pending && pending.fp.size === fp.size && pending.fp.mtimeMs === fp.mtimeMs) return pending.relation;
	try {
		return await readSessionRelation(filePath, sessionId);
	} catch {
		// Malformed or concurrently removed: read it again next time.
		return undefined;
	}
}

/** The entry with its relation, read when its row has a parent and it is not known yet. */
async function relateEntry(filePath: string, entry: IndexEntry): Promise<IndexEntry> {
	if (!entry.info.parentSessionPath || entry.relation !== undefined) return entry;
	const relation = await readRelation(filePath, entry.info.id, entry.fp);
	// A new row object too: whatever was built from the row without its relation is built again.
	return relation === undefined ? entry : { ...entry, info: { ...entry.info }, relation };
}

function indexFilePath(agentDir = getAgentDir()): string {
	return join(agentDir, "pi-web-session-index.json");
}

/** A persisted resume point, or undefined when it is missing or malformed (the entry stays). */
function readResumePoint(value: unknown): ResumePoint | undefined {
	if (!isRecord(value)) return undefined;
	const { ino, offset, headerEnd, check, hasFirstMessage, lastActivityTime } = value;
	if (
		typeof ino !== "number" || !Number.isFinite(ino) || ino <= 0 ||
		typeof headerEnd !== "number" || !Number.isSafeInteger(headerEnd) || headerEnd <= 0 ||
		typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < headerEnd ||
		typeof check !== "string" ||
		typeof hasFirstMessage !== "boolean" ||
		(lastActivityTime !== undefined && (typeof lastActivityTime !== "number" || !Number.isFinite(lastActivityTime)))
	) return undefined;
	return {
		ino,
		offset,
		headerEnd,
		check,
		hasFirstMessage,
		...(lastActivityTime !== undefined ? { lastActivityTime } : {}),
	};
}

/** One persisted entry, or null when it is malformed (it is dropped, the file rescanned). */
function readIndexEntry(pathKey: string, entry: unknown, version: number): IndexEntry | null {
	if (!isRecord(entry) || !isRecord(entry.fp) || !isRecord(entry.info)) return null;
	const { fp, info } = entry;
	if (
		typeof fp.size !== "number" || !Number.isSafeInteger(fp.size) || fp.size < 0 ||
		typeof fp.mtimeMs !== "number" || !Number.isFinite(fp.mtimeMs) ||
		info.path !== pathKey ||
		typeof info.id !== "string" ||
		typeof info.cwd !== "string" ||
		typeof info.firstMessage !== "string" ||
		(info.name !== undefined && typeof info.name !== "string") ||
		(info.parentSessionPath !== undefined && typeof info.parentSessionPath !== "string") ||
		typeof info.messageCount !== "number" || !Number.isSafeInteger(info.messageCount) || info.messageCount < 0 ||
		typeof info.created !== "string" || typeof info.modified !== "string"
	) return null;
	const created = new Date(info.created);
	const modified = new Date(info.modified);
	if (!Number.isFinite(created.getTime()) || !Number.isFinite(modified.getTime())) return null;
	const relation = info.parentSessionPath !== undefined ? storedRelation(entry.relation) : undefined;
	return {
		fp: { size: fp.size, mtimeMs: fp.mtimeMs },
		info: {
			path: pathKey,
			id: info.id,
			cwd: info.cwd,
			name: info.name,
			parentSessionPath: info.parentSessionPath,
			// Upgrade v1 in memory without rereading transcripts. The next save writes v2.
			firstMessage: version === 1 ? catalogFirstMessage(info.firstMessage) : info.firstMessage,
			messageCount: info.messageCount,
			created,
			modified,
		},
		// Entries from before resume points get one full scan when they change.
		resume: readResumePoint(entry.resume),
		...(relation !== undefined ? { relation } : {}),
	};
}

/**
 * How persistIndex() lays the index out: still one JSON document, with each
 * entry on a line of its own, so a load parses one line at a time and yields
 * between slices. Parsing 16,000 entries (21 MB) at once blocked ~80 ms.
 */
const INDEX_HEAD = `{"version":${INDEX_FORMAT_VERSION},"entries":{\n`;
const INDEX_TAIL = "\n}}";

/**
 * Fill the index from its file, once per process, without blocking: read
 * asynchronously, then parsed a slice at a time. A file in another layout (an
 * older pi-web's, one JSON line) is parsed whole, once; one that does not
 * parse loads nothing, as before.
 */
function loadPersistedIndex(): Promise<void> {
	return (globalThis.__piWebScanIndexLoad ??= (() => {
		const path = indexFilePath();
		void removeLeftoverWrites(path);
		return readPersistedIndex(path).catch(() => {
			// corrupt index => cold rebuild, never an error surfaced to callers
			getIndex().clear();
		});
	})());
}

/** A temp file this much older than its write's length is no one's write in flight. */
const LEFTOVER_WRITE_MS = 60_000;

/**
 * Remove the temp files of index writes a process did not finish: one killed
 * in the middle (SIGKILL, a crash) never reaches the write's own cleanup or
 * the exit hook, and the file, up to the index's size, stayed in the agent dir.
 */
async function removeLeftoverWrites(path: string): Promise<void> {
	const prefix = `.${basename(path)}-`;
	try {
		for (const name of await readdir(dirname(path))) {
			if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
			const tempPath = join(dirname(path), name);
			if (Date.now() - (await stat(tempPath)).mtimeMs > LEFTOVER_WRITE_MS) await unlink(tempPath);
		}
	} catch {
		// best-effort, as the write itself is
	}
}

async function readPersistedIndex(path: string): Promise<void> {
	let bytes: Buffer;
	try {
		bytes = await readFile(path);
	} catch {
		return;
	}
	const index = getIndex();
	const lines = bytes.subarray(0, INDEX_HEAD.length).toString("utf8") === INDEX_HEAD
		&& bytes.subarray(bytes.length - INDEX_TAIL.length).toString("utf8") === INDEX_TAIL;
	if (!lines) {
		const parsed: unknown = JSON.parse(bytes.toString("utf8"));
		if (!isRecord(parsed) || (parsed.version !== 1 && parsed.version !== INDEX_FORMAT_VERSION) || !isRecord(parsed.entries)) return;
		let sliceStart = performance.now();
		for (const [pathKey, value] of Object.entries(parsed.entries)) {
			const entry = readIndexEntry(pathKey, value, parsed.version);
			if (entry) setIndexEntry(pathKey, entry);
			if (performance.now() - sliceStart > SLICE_MS) {
				await yieldToEventLoop();
				sliceStart = performance.now();
			}
		}
		return;
	}
	const end = bytes.length - INDEX_TAIL.length;
	let sliceStart = performance.now();
	for (let start = INDEX_HEAD.length; start < end;) {
		let lineEnd = bytes.indexOf(0x0a, start);
		if (lineEnd === -1 || lineEnd > end) lineEnd = end;
		let line = bytes.subarray(start, lineEnd).toString("utf8");
		start = lineEnd + 1;
		if (line.endsWith(",")) line = line.slice(0, -1);
		// One `"path":{…}` member: a line that is not one fails the whole file, as JSON.parse would.
		const member: unknown = JSON.parse(`{${line}}`);
		if (!isRecord(member)) continue;
		for (const [pathKey, value] of Object.entries(member)) {
			const entry = readIndexEntry(pathKey, value, INDEX_FORMAT_VERSION);
			if (entry) setIndexEntry(pathKey, entry);
			else index.delete(pathKey);
		}
		if (performance.now() - sliceStart > SLICE_MS) {
			await yieldToEventLoop();
			sliceStart = performance.now();
		}
	}
}

/** A write's pieces: each is encoded at once, in the event loop. */
const WRITE_CHUNK = 256 * 1024;
/** The write has no one waiting for it: shorter slices than a load's. */
const WRITE_SLICE_MS = 4;

/**
 * Write the index through a temp file renamed into place, a slice at a time:
 * serialising and writing 16,000 entries at once blocked the event loop
 * ~120 ms every 5 s while sessions ran. Writes run one after another, so the
 * newest always lands last.
 */
async function writeIndex(path: string, entries: Array<[string, IndexEntry]>): Promise<void> {
	const tempPath = join(dirname(path), `.${basename(path)}-${randomUUID()}.tmp`);
	let handle: FileHandle | undefined;
	// The write spans many event-loop turns: an exit in between skips the finally below.
	const removeOnExit = () => {
		try {
			unlinkSync(tempPath);
		} catch {
			// not created yet, or already renamed
		}
	};
	process.once("exit", removeOnExit);
	try {
		handle = await open(tempPath, "wx", 0o600);
		let chunk = INDEX_HEAD;
		let sliceStart = performance.now();
		for (let i = 0; i < entries.length; i++) {
			const [pathKey, entry] = entries[i];
			chunk += `${i > 0 ? ",\n" : ""}${JSON.stringify(pathKey)}:${JSON.stringify(entry)}`;
			if (chunk.length >= WRITE_CHUNK || performance.now() - sliceStart > WRITE_SLICE_MS) {
				await handle.write(chunk);
				chunk = "";
				sliceStart = performance.now();
			}
		}
		await handle.write(chunk + INDEX_TAIL);
		await handle.sync();
		await handle.close();
		handle = undefined;
		await rename(tempPath, path);
	} finally {
		process.off("exit", removeOnExit);
		await handle?.close().catch(() => undefined);
		await unlink(tempPath).catch(() => undefined);
	}
}

function persistIndex(): Promise<void> {
	const pending = globalThis.__piWebScanIndexSave;
	const previous = globalThis.__piWebScanIndexWrite ?? Promise.resolve();
	if (!pending) return previous;
	clearTimeout(pending.timer);
	globalThis.__piWebScanIndexSave = undefined;
	const write = previous
		.then(() => writeIndex(pending.path, pending.entries))
		// persistence is best-effort; the in-memory index remains authoritative
		.catch(() => undefined);
	globalThis.__piWebScanIndexWrite = write;
	return write;
}

/**
 * Write the index to `path` once INDEX_PERSIST_DELAY_MS has passed, with what
 * it holds now. Later scans of the same agent dir only replace what is written;
 * a scan of another one sends the pending write to its own dir first.
 */
async function queueIndexPersist(path: string): Promise<void> {
	const entries = [...getIndex()];
	const pending = globalThis.__piWebScanIndexSave;
	if (pending?.path === path) {
		pending.entries = entries;
		return;
	}
	if (pending) await persistIndex();
	const timer = setTimeout(persistIndex, INDEX_PERSIST_DELAY_MS);
	// A pending write never holds a process open: a lost one means a rescan.
	timer.unref?.();
	globalThis.__piWebScanIndexSave = { path, entries, timer };
}

// ============================================================================
// Listings: the rows of the last full listing, in order, so a listing where a
// few files changed re-sorts nothing and a relisting of named files touches
// only those.
// ============================================================================

interface ListedRow {
	info: ScannedSessionInfo;
	mtimeMs: number;
}

interface Listing {
	agentDir: string;
	/** When the last full listing (a stat of every file) started. */
	at: number;
	/** That full listing's place in start order (__piWebFullListingSeq). */
	seq: number;
	/** Sorted by compareRows(). */
	rows: ListedRow[];
	byPath: Map<string, ListedRow>;
	infos: ScannedSessionInfo[];
}

/**
 * How long a relisting of named files may build on the last full listing.
 * Only a full listing sees what another process (the pi CLI) appended to a
 * file nobody named, so such an append shows in the first listing built this
 * long or longer after the last full one.
 */
export const FULL_LISTING_MS = 30_000;
/** More changed rows than this are sorted again with the rest rather than put in place one by one. */
const SPLICE_MAX = 256;

// Preserve catalogue order for timestamp ties, independently of cache hits
// and the order in which concurrent file reads complete. Since pi 0.86 the
// SDK reads files newest-mtime first (then reverse filename) so resume can
// show results progressively, and its stable sort keeps that order for
// sessions with equal activity time.
function compareRows(a: ListedRow, b: ListedRow): number {
	return b.info.modified.getTime() - a.info.modified.getTime()
		|| b.mtimeMs - a.mtimeMs
		|| basename(b.info.path).localeCompare(basename(a.info.path));
}

/**
 * `rows` with the rows of `replace`'s paths taken out (`before` gives each
 * path's row in `rows`) and its rows (null for a file that left) put where the
 * sort puts them, with the splices that did it. Null when one compares equal
 * to a neighbour: only a full sort knows their order (the files' listing order).
 */
function spliceRows(
	rows: readonly ListedRow[],
	replace: ReadonlyMap<string, ListedRow | null>,
	before: (filePath: string) => ListedRow | undefined,
): { rows: ListedRow[]; splices: Splice<ListedRow>[] } | null {
	const next = rows.slice();
	const splices: Splice<ListedRow>[] = [];
	for (const [filePath, row] of replace) {
		const old = before(filePath);
		if (old) {
			const at = next.indexOf(old);
			if (at === -1) return null;
			next.splice(at, 1);
			splices.push({ index: at, remove: 1, insert: [] });
		}
		if (!row) continue;
		let low = 0;
		let high = next.length;
		while (low < high) {
			const middle = (low + high) >>> 1;
			if (compareRows(next[middle], row) < 0) low = middle + 1;
			else high = middle;
		}
		if ((low > 0 && compareRows(next[low - 1], row) === 0) || (low < next.length && compareRows(row, next[low]) === 0)) return null;
		next.splice(low, 0, row);
		splices.push({ index: low, remove: 0, insert: [row] });
	}
	return { rows: next, splices };
}

/**
 * The listing after `previous` with `spliced` applied, its rows array carrying
 * the same splices for whoever kept the previous one (listChangeOf()).
 */
function splicedListing(
	previous: Listing,
	at: number,
	spliced: { rows: ListedRow[]; splices: Splice<ListedRow>[] },
	byPath: Map<string, ListedRow>,
): Listing {
	const { next: infos, splices } = applySplices(previous.infos, spliced.splices, (row) => row.info);
	recordListChange(infos, previous.infos, splices);
	return { agentDir: previous.agentDir, at, seq: previous.seq, rows: spliced.rows, byPath, infos };
}

function listingOf(agentDir: string, at: number, seq: number, rows: ListedRow[]): Listing {
	return { agentDir, at, seq, rows, byPath: new Map(rows.map((row) => [row.info.path, row])), infos: rows.map((row) => row.info) };
}

function fullListingsInFlight(): Set<Set<string>> {
	return (globalThis.__piWebFullListingsInFlight ??= new Set());
}

/**
 * Like SessionManager.listAll(), but with catalogue titles instead of full
 * first prompts. Rescans only files whose (size, mtimeMs) changed since the
 * last pass. Output ordering matches the SDK
 * catalogue (modified descending).
 */
export async function listSessionsIncremental(
	options: { deferDetails?: boolean } = {},
): Promise<ScannedSessionInfo[]> {
	await loadPersistedIndex();
	if (options.deferDetails) {
		const summary = scanAllSessionFiles(true);
		const summaries = (globalThis.__piWebSummaryScans ??= new Set());
		summaries.add(summary);
		return summary.finally(() => summaries.delete(summary));
	}
	const seq = (globalThis.__piWebFullListingSeq = (globalThis.__piWebFullListingSeq ?? 0) + 1);
	const relisted = new Set<string>();
	fullListingsInFlight().add(relisted);
	try {
		return await scanAllSessionFiles(false, seq, relisted);
	} finally {
		fullListingsInFlight().delete(relisted);
	}
}

/**
 * A page opens on the summary, and its other first requests (the file panel,
 * trust, models) start a full listing beside it. Both read through the same few
 * file threads, and a first full listing reads every file whole: the sidebar
 * then came when that one was done (16,000 sessions: 17 s). So a full listing
 * starts no file while a summary runs; what the summary read of a file's
 * relation it takes over.
 */
async function summariesFirst(): Promise<void> {
	while (globalThis.__piWebSummaryScans?.size) await Promise.allSettled(globalThis.__piWebSummaryScans);
}

/**
 * A full listing: every file stated, changed ones scanned. `seq` and `relisted`
 * (both for a listing that is kept, not a summary's) order it against the
 * other listings that land while it runs.
 */
async function scanAllSessionFiles(deferDetails: boolean, seq = 0, relisted = new Set<string>()): Promise<ScannedSessionInfo[]> {
	const startedAt = Date.now();

	const agentDir = getAgentDir();
	const sessionsDir = join(agentDir, "sessions");
	const files = await enumerateSessionFiles(sessionsDir);
	globalThis.__piSessionMembership = { files: new Set(files) };

	const index = getIndex();
	const present = new Set(files);
	const stale: string[] = [];
	for (const known of index.keys()) {
		if (!present.has(known)) stale.push(known);
	}
	for (const pathKey of stale) index.delete(pathKey);

	const fingerprints = await statFingerprints(files);

	const deferred: Array<{ filePath: string; fp: Fingerprint; resultIndex: number }> = [];
	const changed: Array<{ filePath: string; fp: Fingerprint; resultIndex: number; previous?: IndexEntry }> = [];
	const unrelated: Array<{ filePath: string; entry: IndexEntry; resultIndex: number }> = [];
	const results: (ScannedSessionInfo | null)[] = new Array(files.length).fill(null);
	const mtimes: number[] = new Array(files.length).fill(Number.NEGATIVE_INFINITY);
	for (const [resultIndex, filePath] of files.entries()) {
		const fp = fingerprints[resultIndex];
		if (!fp) {
			index.delete(filePath);
			continue;
		}
		mtimes[resultIndex] = fp.mtimeMs;
		const cached = index.get(filePath);
		if (hasMatchingFingerprint(cached, fp)) {
			// Complete details are already in memory and the index is persisted
			// across restarts, so on the common warm path every unchanged file
			// can paint its real count and first message immediately. Blanking
			// them would cost a request to get back what we are already holding.
			results[resultIndex] = cached.info;
			if (cached.info.parentSessionPath && cached.relation === undefined) unrelated.push({ filePath, entry: cached, resultIndex });
			continue;
		}
		if (deferDetails) {
			// Header and stat only: a later normal listing fills in the transcript
			// details, so a first paint does not wait on parsing every file.
			deferred.push({ filePath, fp, resultIndex });
			continue;
		}
		// A running session's file grows on every append: parse only the tail.
		changed.push({ filePath, fp, resultIndex, previous: hasGrown(cached, fp) ? cached : undefined });
	}

	await runPool(deferred, async ({ filePath, fp, resultIndex }) => {
		const summary = await deferredSessionInfo(filePath, fp);
		if (!summary) {
			index.delete(filePath);
			return;
		}
		if (summary.parentSessionPath) {
			const relation = await readRelation(filePath, summary.id, fp);
			if (relation !== undefined) {
				infoRelations.set(summary, relation);
				pendingRelations().set(filePath, { fp, relation });
			}
		}
		results[resultIndex] = summary;
	});

	await runPool(changed, async ({ filePath, fp, resultIndex, previous }) => {
		await summariesFirst();
		const scanned = await scanSessionFile(filePath, catalogFirstMessage, previous);
		if (scanned) {
			const entry = await relateEntry(filePath, { fp, ...scanned });
			setIndexEntry(filePath, entry);
			results[resultIndex] = entry.info;
		} else {
			index.delete(filePath);
		}
	});

	// Rows an index from before relations were kept holds, or whose read failed.
	let related = 0;
	await runPool(unrelated, async ({ filePath, entry, resultIndex }) => {
		const withRelation = await relateEntry(filePath, entry);
		if (withRelation === entry || index.get(filePath) !== entry) return;
		setIndexEntry(filePath, withRelation);
		results[resultIndex] = withRelation.info;
		related++;
	});

	if (changed.length > 0 || stale.length > 0 || related > 0) await queueIndexPersist(indexFilePath(agentDir));

	let listed = results.flatMap((info, resultIndex) => (info ? [{ info, mtimeMs: mtimes[resultIndex] }] : []));
	if (deferDetails) return listed.sort(compareRows).map(({ info }) => info);

	// A relisting that landed while this ran may have seen a named file after
	// this listing's stat did: taken as this listing saw it, a new fork left the
	// list and a finished run's row went back, until the next full listing. Those
	// files are stated again now, until none came in meanwhile; nothing after
	// the last await lets another land before this one is put in place.
	if (relisted.size > 0) {
		const rows = new Map(listed.map((row) => [row.info.path, row]));
		while (relisted.size > 0) {
			const paths = [...relisted];
			relisted.clear();
			let indexChanged = false;
			await runPool(paths, async (filePath) => {
				const fresh = await freshRow(filePath);
				indexChanged ||= fresh.indexChanged;
				if (fresh.row) rows.set(filePath, fresh.row);
				else rows.delete(filePath);
			});
			if (indexChanged) await queueIndexPersist(indexFilePath(agentDir));
		}
		listed = [...rows.values()];
	}

	// A full listing reads every relation it needs itself.
	pendingRelations().clear();
	const previous = globalThis.__piWebSessionListing;
	// One that started after this one and landed first saw every file later:
	// it stays, with whatever relistings put on top of it.
	if (previous?.agentDir === agentDir && previous.seq > seq) return previous.infos;
	let listing: Listing | undefined;
	if (previous?.agentDir === agentDir) {
		const replace = new Map<string, ListedRow | null>();
		const now = new Set<string>();
		for (const row of listed) {
			now.add(row.info.path);
			const before = previous.byPath.get(row.info.path);
			if (before?.info !== row.info || before.mtimeMs !== row.mtimeMs) replace.set(row.info.path, row);
		}
		for (const row of previous.rows) {
			if (!now.has(row.info.path)) replace.set(row.info.path, null);
		}
		if (replace.size === 0) listing = { ...previous, at: startedAt, seq };
		else {
			const spliced = replace.size <= SPLICE_MAX ? spliceRows(previous.rows, replace, (filePath) => previous.byPath.get(filePath)) : null;
			if (spliced) listing = { ...splicedListing(previous, startedAt, spliced, new Map(spliced.rows.map((row) => [row.info.path, row]))), seq };
		}
	}
	listing ??= listingOf(agentDir, startedAt, seq, listed.sort(compareRows));
	globalThis.__piWebSessionListing = listing;
	return listing.infos;
}

/**
 * How many stats a listing has in flight. All 16,000 at once came back in
 * batches whose callbacks blocked the event loop 50-80 ms at a time.
 */
const STAT_BATCH = 256;

async function statFingerprints(files: readonly string[]): Promise<Array<Fingerprint | null>> {
	const fingerprints = new Array<Fingerprint | null>(files.length).fill(null);
	for (let start = 0; start < files.length; start += STAT_BATCH) {
		await Promise.all(files.slice(start, start + STAT_BATCH).map(async (filePath, offset) => {
			try {
				const s = await stat(filePath);
				fingerprints[start + offset] = { size: s.size, mtimeMs: s.mtimeMs };
			} catch {
				// gone since the directory was read
			}
		}));
	}
	return fingerprints;
}

/** Whether `filePath` is where enumerateSessionFiles() lists a session: `sessions/<dir>/<name>.jsonl`. */
function isListedSessionPath(filePath: string, sessionsDir: string): boolean {
	return filePath.endsWith(".jsonl") && normalize(filePath) === filePath && dirname(dirname(filePath)) === sessionsDir;
}

/**
 * The last full listing with just `paths` stated and scanned again: what an
 * invalidation that names the files it changed needs, without a stat of every
 * other file. Null when only a full listing can answer: none yet, another
 * agent dir, one older than FULL_LISTING_MS, a path outside the sessions
 * folder, a row that ties with another, or a full listing that landed meanwhile.
 * `alsoCheck` are files that may have changed with nobody naming them; one
 * outside the sessions folder is passed over, as a full listing would.
 */
export async function relistSessionFiles(named: ReadonlySet<string>, alsoCheck: Iterable<string> = []): Promise<ScannedSessionInfo[] | null> {
	const listing = globalThis.__piWebSessionListing;
	const agentDir = getAgentDir();
	if (!listing || listing.agentDir !== agentDir || Date.now() - listing.at >= FULL_LISTING_MS) return null;
	const sessionsDir = join(agentDir, "sessions");
	for (const filePath of named) if (!isListedSessionPath(filePath, sessionsDir)) return null;
	const paths = new Set(named);
	for (const filePath of alsoCheck) if (isListedSessionPath(filePath, sessionsDir)) paths.add(filePath);

	const replace = new Map<string, ListedRow | null>();
	let indexChanged = false;
	await runPool([...paths], async (filePath) => {
		const fresh = await freshRow(filePath);
		indexChanged ||= fresh.indexChanged;
		const before = listing.byPath.get(filePath);
		if (before?.info === fresh.row?.info && before?.mtimeMs === fresh.row?.mtimeMs) return;
		replace.set(filePath, fresh.row);
	});
	if (indexChanged) await queueIndexPersist(indexFilePath(agentDir));
	// A full listing that landed meanwhile knows more than this one.
	if (globalThis.__piWebSessionListing !== listing) return null;
	// Full listings still running read these files earlier, maybe before this change.
	for (const inFlight of fullListingsInFlight()) for (const filePath of paths) inFlight.add(filePath);
	if (replace.size === 0) return listing.infos;
	const spliced = spliceRows(listing.rows, replace, (filePath) => listing.byPath.get(filePath));
	if (!spliced) return null;
	// The path map is the listing's own and only the newest listing is ever read: updated in place.
	for (const [filePath, row] of replace) {
		if (row) listing.byPath.set(filePath, row);
		else listing.byPath.delete(filePath);
	}
	const next = splicedListing(listing, listing.at, spliced, listing.byPath);
	globalThis.__piWebSessionListing = next;
	return next.infos;
}

/**
 * `filePath`'s row as the file is now (null when it is gone or unreadable),
 * scanned only if its fingerprint changed, with the index and the filename
 * baseline brought up to date.
 */
async function freshRow(filePath: string): Promise<{ row: ListedRow | null; indexChanged: boolean }> {
	const index = getIndex();
	let indexChanged = false;
	let fp: Fingerprint | null = null;
	try {
		const s = await stat(filePath);
		fp = { size: s.size, mtimeMs: s.mtimeMs };
	} catch {
		// gone
	}
	let entry: IndexEntry | undefined;
	if (fp) {
		const cached = index.get(filePath);
		if (hasMatchingFingerprint(cached, fp)) {
			entry = await relateEntry(filePath, cached);
			if (entry !== cached) {
				setIndexEntry(filePath, entry);
				indexChanged = true;
			}
		} else {
			const scanned = await scanSessionFile(filePath, catalogFirstMessage, hasGrown(cached, fp) ? cached : undefined);
			if (scanned) entry = await relateEntry(filePath, { fp, ...scanned });
			if (entry) setIndexEntry(filePath, entry);
			else index.delete(filePath);
			indexChanged = true;
		}
	} else if (index.delete(filePath)) indexChanged = true;
	// A listing records what it saw, as a full one does: a new baseline, so a
	// filename check that read the folder before this drops its result.
	const membership = globalThis.__piSessionMembership;
	if (membership && membership.files.has(filePath) !== (fp !== null)) {
		const files = new Set(membership.files);
		if (fp) files.add(filePath);
		else files.delete(filePath);
		globalThis.__piSessionMembership = { files };
	}
	return { row: entry && fp ? { info: entry.info, mtimeMs: fp.mtimeMs } : null, indexChanged };
}

/** Test seam: write a pending index save now instead of after its delay. */
export function flushSessionScanIndexForTests(): Promise<void> {
	return persistIndex();
}

/** Test seam: drop all in-memory index state and any pending index save. */
export function resetSessionScanIndexForTests(): void {
	clearTimeout(globalThis.__piWebScanIndexSave?.timer);
	globalThis.__piWebScanIndex = undefined;
	globalThis.__piWebScanIndexLoad = undefined;
	globalThis.__piWebScanIndexSave = undefined;
	globalThis.__piWebScanIndexWrite = undefined;
	globalThis.__piWebSessionListing = undefined;
	globalThis.__piWebPendingRelations = undefined;
	globalThis.__piWebFullListingSeq = undefined;
	globalThis.__piWebFullListingsInFlight = undefined;
	globalThis.__piSessionMembership = undefined;
	globalThis.__piSessionMembershipCheck = undefined;
}

// ============================================================================
// Filename membership: sessions another process creates or deletes.
// ============================================================================

declare global {
	/** The session files the last scan listed (or the last change a check reported). */
	var __piSessionMembership: { files: Set<string> } | undefined;
	var __piSessionMembershipCheck: { at: number; busy: boolean } | undefined;
}

export const SESSION_MEMBERSHIP_CHECK_MS = 1_000;

/**
 * Compare the session files on disk with the last scan's and call `onChange`
 * once when they differ. Directory reads only: appends to a transcript never
 * change its name, so a running session costs nothing here. At most one check
 * per SESSION_MEMBERSHIP_CHECK_MS, never two at once, and none before the
 * first scan. Returns the check's promise, or undefined when none started.
 */
export function checkSessionMembership(
	sessionsDir: string,
	onChange: () => void,
	now = Date.now(),
): Promise<void> | undefined {
	const known = globalThis.__piSessionMembership;
	const state = (globalThis.__piSessionMembershipCheck ??= { at: Number.NEGATIVE_INFINITY, busy: false });
	if (!known || state.busy || now - state.at < SESSION_MEMBERSHIP_CHECK_MS) return undefined;
	state.busy = true;
	state.at = now;
	return enumerateSessionFiles(sessionsDir)
		.then((files) => {
			// A scan recorded while this read ran replaces the baseline: drop this
			// result, the next check compares against the scan's own listing.
			if (globalThis.__piSessionMembership !== known) return;
			if (known.files.size === files.length && files.every((file) => known.files.has(file))) return;
			// Record the change so it bumps once, not on every check until a rescan.
			globalThis.__piSessionMembership = { files: new Set(files) };
			onChange();
		})
		.catch(() => undefined)
		.finally(() => {
			state.busy = false;
		});
}
