import { constants, PerformanceObserver } from "node:perf_hooks";
import { GCProfiler, getHeapStatistics } from "node:v8";

/**
 * Closes idle sessions early when the JavaScript heap is nearly full. Each open session holds its
 * whole file in memory, and V8 ends the process at its limit (about 4 GB by default), with every
 * run in it: some twenty open 150 MB sessions were enough, all but one of them idle.
 */

/** Above this share of the heap limit idle sessions close, the longest unused first. */
const HEAP_HIGH_SHARE = 0.7;
/** Down to this share, so that the next message does not close another one. */
const HEAP_LOW_SHARE = 0.6;
/** What an open session holds besides its file: its extensions, tools and prompt. */
const SESSION_BASE_BYTES = 4 * 1024 * 1024;

export interface HeapGuardSession {
  /** When the session was last used. */
  usedAt: number;
  /** Size of its file, the proxy for what it holds. */
  bytes: number;
  /** Resolves once the session has let go of its memory. */
  close(): Promise<void>;
}

export interface HeapGuardDeps {
  /** The sessions that may close now. */
  closable(): HeapGuardSession[];
  /** Lets go of what is only there to save a read. */
  dropCaches(): void;
  heap?(): { used: number; limit: number };
}

export interface HeapGuard {
  /** A session with a file of this size was opened. */
  opened(bytes: number): void;
  /** A full collection left `used` bytes at `at` (`performance.now()`), which may be a while ago. */
  collected(used: number, at: number): void;
}

/**
 * The part of `heap_size_limit` that is for new objects only: 48 MB, and 192 MB since V8 13
 * (Node 24). What stays must fit in the rest, and with a small heap that is much less.
 */
const YOUNG_BYTES = (Number.parseInt(process.versions.v8, 10) >= 13 ? 192 : 48) * 1024 * 1024;

function readHeap(): { used: number; limit: number } {
  const { used_heap_size: used, heap_size_limit: limit } = getHeapStatistics();
  return { used, limit: limit - YOUNG_BYTES };
}

export function createHeapGuard({ closable, dropCaches, heap = readHeap }: HeapGuardDeps): HeapGuard {
  // Between collections the heap's size says little: garbage counts as used, a closed session
  // included. So it is what the last one left, and what was opened and closed since.
  let collectedUsed = 0;
  let opened: { bytes: number; at: number }[] = [];
  let closed: { bytes: number; at: number }[] = [];
  const sum = (changes: { bytes: number }[]) => changes.reduce((total, { bytes }) => total + bytes, 0);

  const check = () => {
    const { used, limit } = heap();
    let inUse = Math.min(used, collectedUsed + sum(opened)) - sum(closed);
    if (inUse <= limit * HEAP_HIGH_SHARE) return;
    dropCaches();
    let count = 0;
    for (const session of closable().sort((a, b) => a.usedAt - b.usedAt)) {
      if (inUse <= limit * HEAP_LOW_SHARE) break;
      const bytes = session.bytes + SESSION_BASE_BYTES;
      // Extensions may take seconds to shut down, and hold the session until then.
      const change = { bytes, at: Infinity };
      closed.push(change);
      void session.close().then(() => { change.at = performance.now(); });
      inUse -= bytes;
      count += 1;
    }
    if (count > 0) {
      const mb = (bytes: number) => Math.round(bytes / 1024 / 1024);
      console.warn(`[pi-web] memory is nearly full (${mb(used)} of ${mb(limit)} MB): closed ${count} idle session(s), which open again when used`);
    }
  };

  return {
    opened(bytes) {
      opened.push({ bytes: bytes + SESSION_BASE_BYTES, at: performance.now() });
      check();
    },
    collected(used, at) {
      collectedUsed = used;
      opened = opened.filter((change) => change.at > at);
      closed = closed.filter((change) => change.at > at);
      check();
    },
  };
}

/** The profiler keeps a record of every collection, small ones too, until it is read. */
const MAX_GC_RECORDS = 500;

/**
 * Tells the guard of every full collection: V8 always runs one before it gives up. The observer
 * hears of it only once the running work is done, such as the rest of a long parse and all its
 * garbage, so what the collection left comes from the profiler, which read it there and then.
 */
export function watchHeap(guard: HeapGuard): void {
  const profile = () => {
    const profiler = new GCProfiler();
    profiler.start();
    return profiler;
  };
  let profiler = profile();
  let records = 0;
  new PerformanceObserver((list) => {
    const entries = list.getEntries();
    records += entries.length;
    const full = entries.findLast((entry) =>
      (entry as unknown as { detail?: { kind?: number } }).detail?.kind === constants.NODE_PERFORMANCE_GC_MAJOR);
    if (!full && records < MAX_GC_RECORDS) return;
    const { statistics } = profiler.stop();
    profiler = profile();
    records = 0;
    const left = statistics.findLast(({ gcType }) => gcType === "MarkSweepCompact")?.afterGC.heapStatistics.usedHeapSize;
    if (full && left !== undefined) guard.collected(left, full.startTime + full.duration);
  }).observe({ entryTypes: ["gc"] });
}
