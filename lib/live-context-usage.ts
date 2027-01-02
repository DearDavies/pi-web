import { calculateContextTokens, estimateTokens, sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";
import type { ContextUsage, ModelLike } from "./pi-types";
import { memoAcrossAppends, RECOMPUTE, type AppendMemo, type FoldableSession } from "./session-entry-fold";
import type { SessionEntry } from "./types";

type ProjectedMessage = ReturnType<typeof sessionEntryToContextMessages>[number];

/** What `liveContextUsage()` reads of pi's `AgentSession`. */
export interface ContextUsageSource {
  readonly sessionManager: FoldableSession<SessionEntry>;
  readonly model: ModelLike | undefined;
  readonly routedModel?: { model: ModelLike };
  getContextUsage(): ContextUsage | undefined;
}

const usageBySession = new WeakMap<object, AppendMemo<SessionEntry, ContextUsage | undefined>>();

/** pi's `getAssistantUsage()` (core/compaction), which the package does not export. */
function assistantUsage(message: ProjectedMessage) {
  if (message.role !== "assistant" || !("usage" in message)) return undefined;
  if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
  return message.usage && calculateContextTokens(message.usage) > 0 ? message.usage : undefined;
}

/**
 * pi's `getContextUsage()` carried on over the entries a run appended since the
 * last read. pi projects and estimates the whole branch for it (28 ms at 50k
 * entries), and the page reads it with every status poll and after every model
 * step, so each step paid it again. Appended entries only add messages at the
 * projection's end: the estimate is the newest valid reply's usage plus every
 * message after it (pi's `estimateContextTokens()`), so new messages add their
 * estimates, or start from a reply of their own. What changes the rest of the
 * projection or the trust in that usage is read again by pi: a compaction, a
 * context edit, a system message (the replayed prompt), a usage pi did not know
 * yet (`tokens: null` after a compaction), and a moved leaf or another model
 * whose limits apply (pi's `_limitsModel()`: the routed one, else `model`).
 * One small record per session manager, dropped with it.
 */
export function liveContextUsage(session: ContextUsageSource): ContextUsage | undefined {
  const limitsModel = session.routedModel?.model ?? session.model;
  return memoAcrossAppends(
    session.sessionManager,
    usageBySession,
    [limitsModel, limitsModel?.contextWindow],
    () => session.getContextUsage(),
    extendContextUsage,
  );
}

/** `usage` after `appended` went onto its branch, or `RECOMPUTE` where only pi can tell. */
export function extendContextUsage(
  usage: ContextUsage | undefined,
  appended: readonly SessionEntry[],
): ContextUsage | undefined | typeof RECOMPUTE {
  // No model or no context window: no entry changes that.
  if (!usage) return usage;
  // Sums of whole numbers are exact in any order; anything else pi adds up itself.
  if (usage.tokens === null || !Number.isInteger(usage.tokens)) return RECOMPUTE;
  const messages: ProjectedMessage[] = [];
  for (const entry of appended) {
    if (entry.type === "compaction" || entry.type === "context_edit") return RECOMPUTE;
    messages.push(...sessionEntryToContextMessages(entry as Parameters<typeof sessionEntryToContextMessages>[0]));
  }
  if (messages.some((message) => message.role === "system")) return RECOMPUTE;
  let start = 0;
  let tokens = usage.tokens;
  for (let index = messages.length - 1; index >= 0; index--) {
    const latest = assistantUsage(messages[index]);
    if (!latest) continue;
    tokens = calculateContextTokens(latest);
    if (!Number.isInteger(tokens)) return RECOMPUTE;
    start = index + 1;
    break;
  }
  for (let index = start; index < messages.length; index++) tokens += estimateTokens(messages[index]);
  return { tokens, contextWindow: usage.contextWindow, percent: (tokens / usage.contextWindow) * 100 };
}
