import type { BranchPreview } from "@/lib/types";
import { withoutMessageSignatures } from "./message-signatures";
import { isRecord } from "./is-record";
import { userMessageLabel } from "./session-reference-block";
import { sliceText } from "./text-cut";
import { readEntryLabels, type EntryLabels } from "./entry-labels";
import { memoAcrossAppends, RECOMPUTE, type AppendMemo, type FoldableSession } from "./session-entry-fold";
import { fullEntriesOf } from "./session-view";
import type { SessionEntry } from "./types";

// BranchNavigator still traverses recursively, so keep the response tree shallow.
export const MAX_PROJECTED_TREE_DEPTH = 200;
const MAX_BRANCH_PREVIEW_LENGTH = 40;

type ProjectableEntry = {
  id: string;
  type: string;
  message?: unknown;
};

/** Wire format for `tree=summary`: navigation structure without any body. */
export interface SummaryTreeNode {
  entry: {
    id: string;
    parentId: string | null;
    type: string;
    timestamp: string;
  };
  children: SummaryTreeNode[];
  compressedEntryIds?: string[];
  /** How many entries the node folds, when `compressedEntryIds` keeps only some of them. */
  compressedCount?: number;
  branchPreview?: BranchPreview;
}

/** Loose input shape: accepts the SDK tree as well as the projected tree. */
interface SummaryInputNode {
  entry: { id: string; type: string; parentId?: string | null; timestamp?: string };
  children: SummaryInputNode[];
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
}

/**
 * Strip message payloads from a projected tree, keeping only navigation
 * fields: entry id/parent/type/timestamp, children, compressed ids, and the
 * bounded preview. Responses with base64 images, tool outputs, or long
 * thinking blocks never leak through the summary path.
 *
 * `keepEntryId` names the folded ids a reader needs (the branch panel looks
 * up the leaf and the labeled entries in them); the others go, their number
 * kept as `compressedCount`. A linear session's every id went out on every
 * read: 11 bytes an entry, 178 KB at 16.5k entries.
 *
 * Iterative with an explicit stack: a linear session's projected tree can be
 * thousands of levels deep (see MAX_PROJECTED_TREE_DEPTH), and recursion
 * would overflow the call stack exactly like the TUI bug this module guards
 * against elsewhere.
 */
export function toSummaryTree(
  nodes: readonly SummaryInputNode[],
  options: { keepEntryId?: (entryId: string) => boolean } = {},
): SummaryTreeNode[] {
  const summaryRoots: SummaryTreeNode[] = [];
  // Frames pair each input node with the summary node under construction.
  const stack: Array<{ input: SummaryInputNode; into: SummaryTreeNode[] } | { input: SummaryInputNode; summary: SummaryTreeNode }> = [];
  for (let i = nodes.length - 1; i >= 0; i--) stack.push({ input: nodes[i], into: summaryRoots });

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const { input } = frame;
    const compressed = input.compressedEntryIds ?? [];
    const kept = options.keepEntryId ? compressed.filter(options.keepEntryId) : compressed;
    const summary: SummaryTreeNode = {
      entry: {
        id: input.entry.id,
        parentId: input.entry.parentId ?? null,
        type: input.entry.type,
        timestamp: input.entry.timestamp ?? "",
      },
      children: [],
      ...(kept.length ? { compressedEntryIds: kept } : {}),
      ...(kept.length < compressed.length ? { compressedCount: compressed.length } : {}),
      ...(input.branchPreview ? { branchPreview: input.branchPreview } : {}),
    };
    (frame as { into?: SummaryTreeNode[] }).into!.push(summary);
    for (let i = input.children.length - 1; i >= 0; i--) {
      stack.push({ input: input.children[i], into: summary.children });
    }
  }
  return summaryRoots;
}

type ProjectableTreeNode<T> = {
  entry: ProjectableEntry;
  children: T[];
  compressedEntryIds?: string[];
  branchPreview?: BranchPreview;
};

function appendPreviewText(current: string, value: unknown): string {
  if (typeof value !== "string" || current.length > MAX_BRANCH_PREVIEW_LENGTH) return current;
  const normalized = value.replace(/\s+/g, " ").trim();
  if (!normalized) return current;
  const separator = current ? " " : "";
  const prefix = current + separator;
  if (prefix.length >= MAX_BRANCH_PREVIEW_LENGTH + 1) {
    return prefix.slice(0, MAX_BRANCH_PREVIEW_LENGTH + 1);
  }
  const remaining = MAX_BRANCH_PREVIEW_LENGTH + 1 - prefix.length;
  return prefix + normalized.slice(0, remaining);
}

/** A tool call as pi's `/tree` names it: the tool, then its command, path or pattern, else its first text argument. */
function toolCallLabel(call: Record<string, unknown>): string {
  const args = isRecord(call.arguments) ? call.arguments : {};
  const target = [args.command, args.path, args.file_path, args.pattern, ...Object.values(args)]
    .find((value) => typeof value === "string" && value.trim());
  return appendPreviewText(appendPreviewText("", call.name), target);
}

export function previewForEntry(entry: ProjectableEntry): BranchPreview | undefined {
  if (entry.type !== "message" || !isRecord(entry.message) || typeof entry.message.role !== "string") {
    return undefined;
  }
  // Transcript system messages (Pi >= 0.86) carry the prompt text, not a turn.
  if (entry.message.role === "system") return undefined;

  const { content, role: messageRole } = entry.message;
  const label = (value: unknown) => (messageRole === "user" && typeof value === "string" ? userMessageLabel(value) : value);
  let text = "";
  let hasImage = false;
  let toolCall: Record<string, unknown> | undefined;
  if (typeof content === "string") {
    text = appendPreviewText(text, label(content));
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!isRecord(block)) continue;
      if (block.type === "image") hasImage = true;
      if (block.type === "toolCall") toolCall ??= block;
      if (block.type === "text") text = appendPreviewText(text, label(block.text));
      if (text.length > MAX_BRANCH_PREVIEW_LENGTH) break;
    }
  }

  // A branch off a step starts at the next reply, often only a tool call or an error.
  if (!text && toolCall) text = toolCallLabel(toolCall);
  if (!text && messageRole === "assistant") text = appendPreviewText("", entry.message.errorMessage);

  if (text.length > MAX_BRANCH_PREVIEW_LENGTH) {
    text = `${sliceText(text, 0, MAX_BRANCH_PREVIEW_LENGTH)}…`;
  } else if (!text) {
    text = hasImage
      ? "[image]"
      : entry.message.role === "assistant"
        ? "[assistant]"
        : "message";
  }

  const role = entry.message.role === "user" || entry.message.role === "assistant"
    ? entry.message.role
    : undefined;
  return { ...(role ? { role } : {}), text };
}

/**
 * Project the session tree into the shallow navigation tree sent to the client.
 * Keeps roots, branch points, and leaves while contracting single-child chains
 * without recursive traversal. Contracted entry IDs are attached to the next
 * visible node so the UI can still recognize an active leaf inside the chain.
 *
 * A tree of a view's slim entries (lib/session-view.ts) names how to read an
 * entry whole: `previewOf` for the entries a preview is made from, `bodyOf`
 * for the kept nodes' entries, when the reply carries them.
 */
export function projectTreeForResponse<T extends ProjectableTreeNode<T>>(
  nodes: T[],
  read: { previewOf?: (entry: T["entry"]) => ProjectableEntry; bodyOf?: (entry: T["entry"]) => T["entry"] } = {},
): T[] {
  const previewOf = read.previewOf
    ? (entry: ProjectableEntry) => previewForEntry(entry.type === "message" ? read.previewOf!(entry as T["entry"]) : entry)
    : previewForEntry;
  const keep = new Set<T>();
  const roots = new Set(nodes);
  const seen = new Set<T>();
  const stack = [...nodes];

  while (stack.length > 0) {
    const node = stack.pop()!;
    if (seen.has(node)) continue;
    seen.add(node);

    if (
      roots.has(node) ||
      node.children.length !== 1
    ) {
      keep.add(node);
    }

    for (const child of node.children) {
      stack.push(child);
    }
  }

  const cloneNode = (node: T, compressedEntryIds?: string[], branchPreview?: BranchPreview): T => {
    const entry = read.bodyOf && node.entry.type === "message" ? read.bodyOf(node.entry) : node.entry;
    const message = entry.type === "message"
      ? withoutMessageSignatures(entry.message)
      : entry.message;
    return {
      ...node,
      entry: message === entry.message ? entry : { ...entry, message },
      children: [],
      ...(compressedEntryIds?.length ? { compressedEntryIds } : {}),
      ...(branchPreview ? { branchPreview } : {}),
    };
  };
  const projectedRoots = nodes.map((node) => cloneNode(node, undefined, previewOf(node.entry)));
  const tasks = nodes.map((source, index) => ({
    source,
    projected: projectedRoots[index],
    depth: 1,
  }));

  const appendFlattenedKeptDescendants = (source: T, projectedParent: T) => {
    const pending = [{
      node: source,
      compressedEntryIds: [] as string[],
      branchPreview: undefined as BranchPreview | undefined,
    }];
    const flattenedSeen = new Set<T>();

    while (pending.length > 0) {
      const { node, compressedEntryIds, branchPreview } = pending.pop()!;
      if (flattenedSeen.has(node)) continue;
      flattenedSeen.add(node);
      const nextPreview = branchPreview ?? previewOf(node.entry);

      if (keep.has(node)) {
        projectedParent.children.push(cloneNode(node, compressedEntryIds, nextPreview));
      }

      for (let i = node.children.length - 1; i >= 0; i--) {
        pending.push({
          node: node.children[i],
          compressedEntryIds: keep.has(node)
            ? []
            : [...compressedEntryIds, node.entry.id],
          branchPreview: keep.has(node) ? undefined : nextPreview,
        });
      }
    }
  };

  while (tasks.length > 0) {
    const { source, projected, depth } = tasks.pop()!;

    for (const sourceChild of source.children) {
      let child = sourceChild;

      if (depth >= MAX_PROJECTED_TREE_DEPTH) {
        appendFlattenedKeptDescendants(child, projected);
        continue;
      }

      const compressedEntryIds: string[] = [];
      let branchPreview = previewOf(child.entry);
      while (!keep.has(child) && child.children.length === 1) {
        compressedEntryIds.push(child.entry.id);
        child = child.children[0];
        branchPreview ??= previewOf(child.entry);
      }

      if (!keep.has(child)) {
        continue;
      }

      const projectedChild = cloneNode(child, compressedEntryIds, branchPreview);
      projected.children.push(projectedChild);
      tasks.push({ source: child, projected: projectedChild, depth: depth + 1 });
    }
  }

  return projectedRoots;
}

/**
 * Where a session's leaf sits in its summary tree, when the leaf is a tree leaf
 * under a parent: the node a run's next entries take over.
 */
export interface SummaryLeafSlot {
  /** Child indexes from the root list down to the leaf's node. */
  path: number[];
  leafId: string;
  /** Every id the node folds, `compressedCount` or the kept ones. */
  compressedCount: number;
  keptIds: string[];
  preview?: BranchPreview;
}

/**
 * The leaf's slot in `summary`, built from `source` (pi's `getTree()`), or
 * undefined when the leaf is not a tree leaf (a moved leaf with children) or
 * is a root: there, entries under it change the tree's shape, not one node.
 */
export function findSummaryLeafSlot(
  source: readonly { entry: { id: string }; children: readonly unknown[] }[],
  summary: SummaryTreeNode[],
  leafId: string | null,
): SummaryLeafSlot | undefined {
  if (!leafId || source.some((root) => root.entry.id === leafId)) return undefined;
  const pending = [...source];
  let leaf: (typeof source)[number] | undefined;
  while (!leaf && pending.length > 0) {
    const node = pending.pop()!;
    if (node.entry.id === leafId) leaf = node;
    else for (const child of node.children as typeof source) pending.push(child);
  }
  if (!leaf || leaf.children.length > 0) return undefined;
  // Each list knows the list and index it hangs from, so the path is built once, for the match.
  type List = { siblings: SummaryTreeNode[]; up?: List; index: number };
  const lists: List[] = [{ siblings: summary, index: -1 }];
  while (lists.length > 0) {
    const list = lists.pop()!;
    const index = list.siblings.findIndex((node) => node.entry.id === leafId);
    if (index >= 0) {
      const node = list.siblings[index];
      const path = [index];
      for (let at: List | undefined = list; at?.up; at = at.up) path.unshift(at.index);
      return {
        path,
        leafId,
        compressedCount: node.compressedCount ?? node.compressedEntryIds?.length ?? 0,
        keptIds: node.compressedEntryIds ?? [],
        ...(node.branchPreview ? { preview: node.branchPreview } : {}),
      };
    }
    list.siblings.forEach((node, childIndex) => lists.push({ siblings: node.children, up: list, index: childIndex }));
  }
  return undefined;
}

/**
 * The summary tree after `appended` went on under the leaf of `slot`: the old
 * leaf now has one child, so it joins the chain the node folds, and the newest
 * entry becomes the node, as `projectTreeForResponse()` and `toSummaryTree()`
 * would build it again (the same ids kept: the labeled ones, and the leaf is the
 * node itself). Undefined when a label entry came with them: labels decide
 * which folded ids stay, so the tree is built again.
 *
 * A new tree and slot, never a change to `tree`: an earlier read may still hold
 * it across an await before it serializes, and its leaf must stay in it. Only
 * the nodes on the path to the leaf are copied; the rest is shared.
 */
export function extendSummaryTreeAtLeaf(
  tree: SummaryTreeNode[],
  slot: SummaryLeafSlot,
  appended: readonly { id: string; parentId: string | null; type: string; timestamp?: string; message?: unknown }[],
  labels: Record<string, string> | undefined,
  previewOf: (entry: ProjectableEntry) => BranchPreview | undefined = previewForEntry,
): { tree: SummaryTreeNode[]; slot: SummaryLeafSlot } | undefined {
  const leaf = appended.at(-1);
  if (!leaf || appended.some((entry) => entry.type === "label")) return undefined;
  const keptIds = labels?.[slot.leafId] ? [...slot.keptIds, slot.leafId] : slot.keptIds;
  const compressedCount = slot.compressedCount + appended.length;
  let preview = slot.preview;
  for (const entry of appended) preview ??= previewOf(entry);
  const node: SummaryTreeNode = {
    entry: { id: leaf.id, parentId: leaf.parentId ?? null, type: leaf.type, timestamp: leaf.timestamp ?? "" },
    children: [],
    ...(keptIds.length ? { compressedEntryIds: keptIds } : {}),
    ...(keptIds.length < compressedCount ? { compressedCount } : {}),
    ...(preview ? { branchPreview: preview } : {}),
  };
  const roots = [...tree];
  let siblings = roots;
  for (let depth = 0; depth < slot.path.length - 1; depth++) {
    const index = slot.path[depth];
    const copy = { ...siblings[index], children: [...siblings[index].children] };
    siblings[index] = copy;
    siblings = copy.children;
  }
  siblings[slot.path.at(-1)!] = node;
  return {
    tree: roots,
    slot: { path: slot.path, leafId: leaf.id, compressedCount, keptIds, ...(preview ? { preview } : {}) },
  };
}

/** What `readSessionTree()` reads: a `SessionManager`, or a file's view (lib/session-view.ts). */
export interface TreeSession extends FoldableSession<SessionEntry> {
  getLeafId(): string | null;
  getLabel(id: string): string | undefined;
  getTree(): SessionTreeInput[];
}

type SessionTreeInput = { entry: SessionEntry; children: SessionTreeInput[] };

interface SessionTree {
  tree: unknown;
  labels: EntryLabels | undefined;
  leafSlot?: SummaryLeafSlot;
}

const treeBySession = new WeakMap<object, AppendMemo<SessionEntry, SessionTree>>();

/**
 * The session route's tree and labels. Every entry goes into them, so they are
 * kept per state of the session: a repeated read (another tab, a prefetch, a
 * revalidation) builds neither again, and a summary read after a run moves the
 * leaf's node down the entries it appended (`extendSummaryTreeAtLeaf()`)
 * instead of building pi's `getTree()` and its projection again. A tree handed
 * out is never changed afterwards: a read that still holds it keeps its own
 * leaf. One tree per session manager or view, dropped with it. `labelEntries`
 * holds at least every label entry in file order (`readEntryLabels()`).
 *
 * A view's slim entries are read whole only where the reply carries them: the
 * previews and, in the full format, the kept nodes.
 */
export function readSessionTree(
  session: TreeSession,
  summary: boolean,
  labelEntries: () => readonly SessionEntry[],
): { tree: unknown; labels: EntryLabels | undefined } {
  const whole = (entry: unknown) => fullEntriesOf(session, [entry as SessionEntry])[0];
  const { tree, labels } = memoAcrossAppends(session, treeBySession, [summary], () => {
    // Beside the tree, not in it: the projection folds an entry into its chain, and the summary keeps no labels.
    const labels = readEntryLabels(labelEntries(), (entryId) => session.getLabel(entryId));
    const source = session.getTree();
    const projected = projectTreeForResponse(source, { previewOf: whole, ...(summary ? {} : { bodyOf: whole }) });
    if (!summary) return { labels, tree: projected };
    const leafId = session.getLeafId();
    const tree = toSummaryTree(projected, { keepEntryId: (entryId) => entryId === leafId || Boolean(labels?.[entryId]) });
    return { labels, tree, leafSlot: findSummaryLeafSlot(source, tree, leafId) };
  }, (value, appended) => {
    const next = value.leafSlot && extendSummaryTreeAtLeaf(value.tree as SummaryTreeNode[], value.leafSlot, appended, value.labels, (entry) => previewForEntry(entry.type === "message" ? whole(entry) : entry));
    return next ? { labels: value.labels, tree: next.tree, leafSlot: next.slot } : RECOMPUTE;
  });
  return { tree, labels };
}
