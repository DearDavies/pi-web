import { isBlankUserMessage } from "./message-display";
import { foldSessionEntries, type FoldableSession } from "./session-entry-fold";
import { SIDE_META_TYPE } from "./side-session";
import { SUBAGENT_META_TYPE, SUBAGENT_RESULT_TYPE, SUBAGENT_STATUS_TYPE } from "./subagents";
import { isSessionToolSelectionEntry } from "./session-tool-selection";
import type { SessionEntry } from "./types";

/**
 * The few entries of a session that its reads look for in the whole history:
 * each reader (`readSubagentRun()`, `readSideRelation()`,
 * `readSessionToolSelection()`, `readEntryLabels()`, the first prompt) gives
 * the same answer over them as over every entry, since it looks for the first
 * or the last entry of its kind, and a normal session has none of most kinds,
 * so the search ran to the end on every read. Folded per session manager or
 * file view (lib/session-view.ts: none of these entries is slim)
 * (`foldSessionEntries()`): a read after a run looks at the appended entries
 * only. What it holds is bounded by the session's label entries plus six.
 */
export interface SessionFacts {
  /** `getEntries().length`: a file with a repeated id has more entries than `getEntryCount()`. */
  count: number;
  /** The newest entry in file order. */
  last: SessionEntry | undefined;
  /** The first user message with something in it, as the session list titles a session. */
  firstUser: SessionEntry | undefined;
  /** The first subagent and side metadata, the last subagent lifecycle entry, the last valid tool pin or clear. */
  subagentMeta: SessionEntry | undefined;
  sideMeta: SessionEntry | undefined;
  lifecycle: SessionEntry | undefined;
  toolSelection: SessionEntry | undefined;
  /** Every label entry, in file order. */
  labels: SessionEntry[];
}

const factsBySession = new WeakMap<object, { count: number; last: SessionEntry | undefined; state: SessionFacts }>();

function emptyFacts(): SessionFacts {
  return {
    count: 0,
    last: undefined,
    firstUser: undefined,
    subagentMeta: undefined,
    sideMeta: undefined,
    lifecycle: undefined,
    toolSelection: undefined,
    labels: [],
  };
}

function addFact(facts: SessionFacts, entry: SessionEntry): void {
  facts.count += 1;
  facts.last = entry;
  if (entry.type === "label") {
    facts.labels.push(entry);
  } else if (entry.type === "message") {
    if (!facts.firstUser && entry.message.role === "user" && !isBlankUserMessage(entry.message)) facts.firstUser = entry;
  } else if (entry.type === "custom") {
    if (entry.customType === SUBAGENT_META_TYPE) facts.subagentMeta ??= entry;
    else if (entry.customType === SIDE_META_TYPE) facts.sideMeta ??= entry;
    else if (entry.customType === SUBAGENT_RESULT_TYPE || entry.customType === SUBAGENT_STATUS_TYPE) facts.lifecycle = entry;
    else if (isSessionToolSelectionEntry(entry)) facts.toolSelection = entry;
  }
}

/** A session's facts; the cache's own object, so callers only read it. */
export function sessionFacts(manager: FoldableSession<SessionEntry>): SessionFacts {
  return foldSessionEntries(manager, factsBySession, emptyFacts, addFact);
}

/** The metadata, lifecycle and tool entries, in file order: what the custom-entry readers take in place of every entry. */
export function decisiveEntries(facts: SessionFacts): SessionEntry[] {
  return [facts.subagentMeta, facts.sideMeta, facts.lifecycle, facts.toolSelection]
    .filter((entry): entry is SessionEntry => entry !== undefined);
}
