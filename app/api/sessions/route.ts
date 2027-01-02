import { NextResponse } from "next/server";
import {
  attachSessionProjectInfo,
  getSessionListVersion,
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
} from "@/lib/session-reader";
import {
  getAwaitingInputRpcSessionIds,
  getCompletionNotificationSuppressedRpcSessionIds,
  getRpcSessionInfos,
  getRunningRpcSessionIds,
  withSubagentDisplayStatus,
} from "@/lib/rpc-manager";
import { serialiseNewRows, sessionListAnswer, sessionListRows } from "@/lib/session-list-answer";
import { applySplices, listChangeOf } from "@/lib/list-splices";
import type { SessionInfo } from "@/lib/types";
import { startServerPerf } from "@/lib/perf";

export const dynamic = "force-dynamic";

// The cached persisted list (one array per build), sorted and with its ids, once.
interface PersistedView {
  sorted: SessionInfo[];
  ids: Set<string>;
  /** The ids in list order, to tell whether a taken-out id is still listed. */
  idList: string[];
}

const persistedViews = new WeakMap<SessionInfo[], PersistedView>();

/**
 * Whether `sessions[index]` is in mergeSessionLists() order with its neighbours: newest activity
 * first, which the scanner's order gives. Checked on code units, which order `toISOString()`
 * strings of one length (years 0-9999) as localeCompare() does, since only digits differ between
 * them, at the same places.
 */
function inOrderAt(sessions: readonly SessionInfo[], index: number): boolean {
  const modified = sessions[index].modified;
  return modified.length === 24
    && (index === 0 || sessions[index - 1].modified >= modified)
    && (index === sessions.length - 1 || modified >= sessions[index + 1].modified);
}

/**
 * The view of a list spliced from one already viewed in order: only its new rows need checking
 * (a row taken out of an ordered list leaves it ordered), and the ids change by those rows.
 */
function splicedView(persisted: SessionInfo[]): PersistedView | undefined {
  const change = listChangeOf(persisted);
  const before = change && persistedViews.get(change.previous as SessionInfo[]);
  if (!change || !before || before.sorted !== change.previous) return undefined;
  const inserted = change.splices.flatMap((splice) => splice.insert);
  if (!inserted.every((session) => {
    const index = persisted.indexOf(session);
    return index !== -1 && inOrderAt(persisted, index);
  })) return undefined;
  const { next: idList, removed } = applySplices(before.idList, change.splices, (session) => session.id);
  const ids = new Set(before.ids);
  for (const id of removed) if (!idList.includes(id)) ids.delete(id);
  for (const session of inserted) ids.add(session.id);
  return { sorted: persisted, ids, idList };
}

function persistedView(persisted: SessionInfo[]): PersistedView {
  let view = persistedViews.get(persisted) ?? splicedView(persisted);
  if (!view) {
    // Already in order, the sort changes nothing: 16,000 localeCompare() calls after every build.
    const ordered = persisted.every((_, index) => inOrderAt(persisted, index));
    const idList = persisted.map((session) => session.id);
    view = { sorted: ordered ? persisted : mergeSessionLists(persisted, []), ids: new Set(idList), idList };
  }
  persistedViews.set(persisted, view);
  return view;
}

/** Sent in pieces: encoding a whole 11 MB list at once blocked the event loop ~30 ms. */
const BODY_CHUNK = 256 * 1024;

function textStream(parts: readonly string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let part = 0;
  let offset = 0;
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      while (part < parts.length && offset >= parts[part].length) {
        part++;
        offset = 0;
      }
      if (part >= parts.length) {
        controller.close();
        return;
      }
      const text = parts[part];
      let end = Math.min(text.length, offset + BODY_CHUNK);
      // Never between the halves of a surrogate pair.
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      controller.enqueue(encoder.encode(text.slice(offset, end)));
      offset = end;
    },
  });
}

export async function GET(req: Request) {
  const perf = startServerPerf("GET /api/sessions");
  try {
    const searchParams = new URL(req.url).searchParams;
    const force = searchParams.get("force") === "1";
    // `summary=1` serves header/stat metadata so the sidebar can paint without
    // waiting for every session transcript to be parsed.
    const summary = searchParams.get("summary") === "1";
    perf?.span("start");
    const persistedSessionsPromise = summary
      ? listSessionSummaries()
      : listAllSessions({ force });
    // Capture before awaiting: mutations during the scan still require a later refresh.
    const sessionListVersion = getSessionListVersion();
    const persisted = persistedView(await persistedSessionsPromise);
    // A persisted row wins over a live one (mergeSessionLists()): only the others are read.
    const runtimeSessions = await attachSessionProjectInfo(getRpcSessionInfos({ listed: persisted.ids }));
    perf?.span("scan+projects");
    const sessions = withSubagentDisplayStatus(
      runtimeSessions.length > 0 ? mergeSessionLists(persisted.sorted, runtimeSessions) : persisted.sorted,
    );
    // A summary has its token too: the page then asks for what changed since it, the rows
    // still waiting for their details among them, not for the whole list a second time.
    await serialiseNewRows(sessions);
    const answer = sessionListAnswer(sessions);
    const { array, removed, after } = sessionListRows(answer, searchParams.get("since"));
    const rest = JSON.stringify({
      ...(removed ? { removedSessionIds: removed, afterSessionIds: after } : {}),
      listToken: answer.token,
      sessionListVersion,
      runningSessionIds: getRunningRpcSessionIds(),
      awaitingInputSessionIds: getAwaitingInputRpcSessionIds(),
      completionNotificationSuppressedSessionIds: getCompletionNotificationSuppressedRpcSessionIds(),
    });
    const response = new NextResponse(textStream(['{"sessions":', array, ",", rest.slice(1)]), {
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
    return perf?.attach(response) ?? response;
  } catch (error) {
    return NextResponse.json(
      { error: String(error) },
      { status: 500, headers: { "Cache-Control": "no-store" } },
    );
  }
}
