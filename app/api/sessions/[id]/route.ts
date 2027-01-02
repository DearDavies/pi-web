import { NextResponse } from "next/server";
import { existsSync, statSync } from "fs";
import {
  attachSessionProjectInfo,
  openSessionManager,
  openSessionReader,
  fullEntriesOf,
  resolveSessionPath,
  resolveSessionIdByPath,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  buildSessionContext,
  catalogFirstMessage,
} from "@/lib/session-reader";
import { getLiveRpcSession, getStartingSessionManager, renameRpcSession, subagentDisplayStatus } from "@/lib/rpc-manager";
import { readSessionTree } from "@/lib/project-tree";
import { computeLiveSessionTotalActiveMs, computeSessionTotalActiveMs } from "@/lib/session-timing";
import { computeLiveSessionStats, computeSessionStats } from "@/lib/session-stats";
import { decisiveEntries, sessionFacts } from "@/lib/session-facts";
import { startServerPerf } from "@/lib/perf";
import { computeSessionRevision } from "@/lib/session-revision";
import { readSubagentRun, readSubagentSessionResources } from "@/lib/subagents";
import { readSideRelation, sideOwnEntries } from "@/lib/side-session";
import { readSessionToolSelection } from "@/lib/session-tool-selection";
import { deleteSessions } from "@/lib/session-delete";
import { attachTranscriptNotices, readSessionTranscriptNoticesOf } from "@/lib/transcript-notices-server";
import type { SessionEntry } from "@/lib/types";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  const perf = startServerPerf("GET /api/sessions/[id]");
  try {
    perf?.span("resolve");
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";

    // A live wrapper only reflects the appends pi-web itself made. When another
    // pi process (the TUI) writes the same session file, the in-memory index
    // stays stale. Only probe on ?force=1 (session mount / page refresh): two
    // processes writing one JSONL is unsupported, so post-turn reads must not
    // scan disk. Eviction is idle-only; mid-run the wrapper owns the write path.
    let liveWrapper = getLiveRpcSession(id);
    let wrapperRebuilt = false;
    if (force && liveWrapper?.evictIfDiskAhead()) {
      wrapperRebuilt = true;
      liveWrapper = undefined;
    }
    const liveRpc = liveWrapper;
    // Taken before any await: the start may register its wrapper meanwhile.
    const startingSm = liveRpc ? undefined : getStartingSessionManager(id);
    const resolvedPath = liveRpc || startingSm ? null : await resolveSessionPath(id);
    if (!liveRpc && !startingSm && !resolvedPath) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Without a wrapper, the file's view (lib/session-view.ts): slim entries, read whole only
    // where the reply carries them (the page, the tree's previews and kept entries).
    const sm = liveRpc?.inner.sessionManager ?? startingSm ?? await openSessionReader(resolvedPath!);
    const fullEntries = (list: readonly SessionEntry[]) => fullEntriesOf(sm, list);
    perf?.span("open");
    const filePath = liveRpc?.sessionFile || sm.getSessionFile() || resolvedPath || "";
    // What a read looks for in the whole history is folded per manager or view
    // (lib/session-facts.ts): every tab reads after every run, and a kept view is read again and
    // again. The entries are copied only for the few that need them all.
    const facts = sessionFacts(sm);
    const decisive = decisiveEntries(facts);
    const leafId = sm.getLeafId();
    const getEntry = (entryId: string) => sm.getEntry(entryId);
    const summaryTree = searchParams.get("tree") === "summary";
    // pi's notices.* (#1265): cache, cost and provider notices on the messages they follow.
    const transcriptNotices = readSessionTranscriptNoticesOf(sm, () => sm.getEntries(), liveRpc?.inner.modelRuntime);
    // Opaque freshness token for the session view cache. Derived from the
    // disk fingerprint and the actual read source; null tells the client the
    // snapshot is unstable and must not be cached as fresh.
    const latestEntry = facts.last as { id?: string } | undefined;
    const snapshotRevision = computeSessionRevision({
      filePath,
      // The notices switch changes the messages without touching the file.
      sourceId: `${liveRpc ? `runtime:${String(liveRpc.inner.sessionId)}` : "disk"}${transcriptNotices ? "+notices" : ""}`,
      entryCount: facts.count,
      latestEntryId: typeof latestEntry?.id === "string" ? latestEntry.id : null,
      leafId: leafId ?? null,
    });
    const readToolNames = () => readSubagentSessionResources(decisive)?.tools ?? readSessionToolSelection(decisive);
    // The page has this very state on screen (a prefetch, its view cache): not sent a second time.
    if (snapshotRevision && !wrapperRebuilt && searchParams.get("known") === snapshotRevision) {
      const toolNames = readToolNames();
      const answer = NextResponse.json({ sessionId: id, unchanged: true, filePath, leafId, snapshotRevision, ...(toolNames !== undefined ? { toolNames } : {}) });
      return perf?.attach(answer) ?? answer;
    }
    const { tree, labels } = readSessionTree(sm, summaryTree, () => facts.labels);
    perf?.span("tree");
    const deferThinking = searchParams.has("deferThinking");
    const deferToolResultImages = searchParams.has("deferMedia");
    const rawTail = Number(searchParams.get("tail"));
    const tail = Number.isFinite(rawTail) && rawTail > 0 ? Math.min(rawTail, 1000) : 50;
    // With a leaf id and `getEntry`, the page walks up from the leaf and reads no other entry.
    const context = attachTranscriptNotices(buildSessionContext([], leafId, {
      deferThinking,
      deferToolResultImages,
      deferUploads: searchParams.get("deferUploads") === "1",
      tail,
      sessionId: id,
      getEntry,
      fullEntries,
    }), transcriptNotices);
    perf?.span("context");
    // A side chat counts only its own entries; any other session all of them, folded per manager
    // so a read after a run reads only the entries it appended.
    const sideEntries = facts.sideMeta ? sm.getEntries() : undefined;
    const ownEntries = sideEntries && sideOwnEntries(sideEntries);
    const countsAll = ownEntries === sideEntries;
    const totalActiveMs = countsAll ? computeLiveSessionTotalActiveMs(sm) : computeSessionTotalActiveMs(ownEntries!);
    // Cumulative usage over ALL entries, including history compacted away —
    // the same aggregation the SDK's getSessionStats() uses. Lets the client
    // keep monotonic token/cost counters across compaction and page reloads.
    const stats = countsAll ? computeLiveSessionStats(sm) : computeSessionStats(ownEntries!);
    perf?.span("stats");
    const sessionName = sm.getSessionName();
    const firstUserEntry = facts.firstUser;
    const firstUserMessage = firstUserEntry?.type === "message" ? firstUserEntry.message : undefined;

    const header = sm.getHeader();
    let modified = header?.timestamp ?? new Date().toISOString();
    try { modified = statSync(filePath).mtime.toISOString(); } catch { /* use header timestamp */ }
    const parentSessionId = header?.parentSession
      ? await resolveSessionIdByPath(header.parentSession)
      : undefined;
    const subagent = header
      ? readSubagentRun(decisive, header.id, filePath)
      : null;
    const side = !subagent && header ? readSideRelation(decisive) : null;
    const toolNames = readToolNames();
    const info = header ? (await attachSessionProjectInfo([{
      path: filePath,
      id: header.id,
      cwd: header.cwd ?? "",
      name: sessionName,
      created: header.timestamp,
      modified,
      messageCount: stats.totalMessages,
      // A title, as in the session list: a pasted first prompt would go out whole with every read.
      firstMessage: catalogFirstMessage(firstUserMessage
        ? (() => {
            const c = (firstUserMessage as { content: unknown }).content;
            return typeof c === "string" ? c : (Array.isArray(c) ? (c.find((b: { type: string }) => b.type === "text") as { text: string } | undefined)?.text ?? "" : "") || "(no messages)";
          })()
        : "(no messages)"),
      parentSessionId,
      ...(subagent
        ? { relation: { kind: "subagent" as const, parentSessionId: subagent.parentSessionId, profile: subagent.profile, description: subagent.description, status: subagentDisplayStatus(header.id, subagent.status) } }
        : side
          ? { relation: { kind: "side" as const, ...side } }
          : header.parentSession
            ? { relation: { kind: "fork" as const, ...(parentSessionId ? { originSessionId: parentSessionId } : {}) } }
            : {}),
      transient: !filePath || !existsSync(filePath),
    }]))[0] : null;

    return perf?.attach(NextResponse.json(
      {
        sessionId: id,
        filePath,
        info,
        leafId,
        tree,
        ...(summaryTree ? { treeFormat: "summary" as const } : {}),
        snapshotRevision,
        context,
        stats,
        totalActiveMs,
        ...(labels ? { labels } : {}),
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
      },
    )) ?? NextResponse.json(
      {
        sessionId: id,
        filePath,
        info,
        leafId,
        tree,
        ...(summaryTree ? { treeFormat: "summary" as const } : {}),
        snapshotRevision,
        context,
        stats,
        totalActiveMs,
        ...(labels ? { labels } : {}),
        ...(toolNames !== undefined ? { toolNames } : {}),
        ...(wrapperRebuilt ? { wrapperRebuilt: true } : {}),
      },
    );
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// PATCH /api/sessions/[id]  body: { name: string }
export async function PATCH(
  req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { name } = await req.json() as { name?: string };
    if (typeof name !== "string") {
      return NextResponse.json({ error: "name is required" }, { status: 400 });
    }
    const filePath = await resolveSessionPath(id);
    const trimmed = name.trim();
    // A session a wrapper holds is renamed in it, never on disk behind its back (#1388).
    const renamed = await renameRpcSession(id, trimmed, () => {
      if (!filePath) return false;
      // No wrapper: appendSessionInfo on a fresh manager, bypassing the cache.
      const sm = openSessionManager(filePath, { mutable: true });
      sm.appendSessionInfo(trimmed);
      invalidateSessionManagerCache(filePath);
      invalidateSessionListCache(filePath);
      return true;
    });
    if (!renamed) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

// DELETE /api/sessions/[id] - the session and the subagent sessions below it (lib/session-delete.ts).
export async function DELETE(
  _req: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params;
  try {
    const { missing } = await deleteSessions([id]);
    if (missing.length > 0) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }
    return NextResponse.json({ ok: true });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
