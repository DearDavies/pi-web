/** The user and assistant messages a read of the history's end holds (the session routes' own default). */
export const HISTORY_PAGE_SIZE = 50;
export const CHAT_SCROLL_TAIL_TOLERANCE = 8;
export const CHAT_SCROLL_REATTACH_TOLERANCE = 96;

export function captureScrollDistance(scrollHeight: number, scrollTop: number): number {
  return scrollHeight - scrollTop;
}

export function restoreScrollTop(scrollHeight: number, savedDistance: number): number {
  return Math.max(0, scrollHeight - savedDistance);
}

/** A stretch of steps inside a running turn, whose rows are one level down (`components/TranscriptRows.tsx`). */
export const TRANSCRIPT_STEPS_CLASS = "transcript-steps";

/**
 * The transcript's rows in order, those inside a stretch of steps with the rest.
 * With `viewportTop`, a stretch that ends above the view is left out: measuring
 * a row inside one that is skipped off screen lays the whole stretch out.
 */
function* transcriptRowElements(rows: Element, viewportTop = -Infinity): Generator<HTMLElement> {
  for (const row of Array.from(rows.children) as HTMLElement[]) {
    if (!row.classList.contains(TRANSCRIPT_STEPS_CLASS)) yield row;
    else if (viewportTop === -Infinity || row.getBoundingClientRect().bottom > viewportTop + 1) yield* Array.from(row.children) as HTMLElement[];
  }
}

/** The row of an entry, if it is on the page and not folded into its turn. */
export function transcriptEntryRow(rows: Element, entryId: string): HTMLElement | undefined {
  for (const row of transcriptRowElements(rows)) {
    if (row.dataset.entryId === entryId) return row;
  }
  return undefined;
}

/** The entry rows and where they are, down to the first below the view's top: what a scroll position is read from. */
export function transcriptScrollCandidates(rows: Element, viewportTop: number): { entryId: string; top: number; bottom: number }[] {
  const candidates = [];
  for (const row of transcriptRowElements(rows, viewportTop)) {
    const { entryId } = row.dataset;
    if (!entryId) continue;
    const { top, bottom } = row.getBoundingClientRect();
    candidates.push({ entryId, top, bottom });
    if (top > viewportTop) break;
  }
  return candidates;
}

/**
 * Where the reader is while rows are about to land above them: the entry row at
 * the top of the view, named by its entry id rather than its DOM node, and its
 * offset from the view's top. A page that lands brings the turn's missing anchor
 * and merges a leading segment into it, so React rebuilds that segment's DOM
 * row; the entry id finds the row wherever it is. A reader at the tail (rows
 * keep landing below them) falls back to the distance from the bottom, and so
 * does a view with no entry row in it.
 */
export interface ScrollAnchor {
  entryId: string | null;
  offset: number;
  distance: number;
}

/** The reader's place in the transcript, to put back once rows land above it. */
export function captureScrollAnchor(container: Element, rows: Element): ScrollAnchor {
  const { scrollTop, clientHeight, scrollHeight } = container;
  const distance = captureScrollDistance(scrollHeight, scrollTop);
  const fromTheBottom = { entryId: null, offset: 0, distance };
  if (isScrollAtTail(scrollTop, clientHeight, scrollHeight)) return fromTheBottom;
  const viewportTop = container.getBoundingClientRect().top;
  for (const row of transcriptRowElements(rows, viewportTop)) {
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= viewportTop + 1) continue;
    const { entryId } = row.dataset;
    if (entryId) return { entryId, offset: rect.top - viewportTop, distance };
  }
  return fromTheBottom;
}

/** Puts the reader back where they were: their entry row, else by the distance from the bottom. */
export function restoreScrollAnchor(container: Element, rows: Element, anchor: ScrollAnchor): void {
  const row = anchor.entryId ? transcriptEntryRow(rows, anchor.entryId) : undefined;
  if (row) {
    container.scrollTop = Math.max(
      0,
      row.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop - anchor.offset,
    );
    return;
  }
  container.scrollTop = restoreScrollTop(container.scrollHeight, anchor.distance);
}

export function isScrollAtTail(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance = CHAT_SCROLL_TAIL_TOLERANCE,
): boolean {
  return scrollTop + clientHeight >= scrollHeight - tolerance;
}

export function getLiveFollowAttached(
  wasAttached: boolean,
  previousScrollTop: number,
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  reattachTolerance = CHAT_SCROLL_REATTACH_TOLERANCE,
): boolean {
  if (isScrollAtTail(scrollTop, clientHeight, scrollHeight)) return true;
  if (scrollTop < previousScrollTop) return false;
  if (
    !wasAttached
    && scrollTop > previousScrollTop
    && isScrollAtTail(scrollTop, clientHeight, scrollHeight, reattachTolerance)
  ) return true;
  return wasAttached;
}

export function shouldShowScrollToLatest(
  scrollTop: number,
  clientHeight: number,
  scrollHeight: number,
  tolerance = CHAT_SCROLL_TAIL_TOLERANCE,
): boolean {
  if (scrollHeight <= clientHeight) return false;
  return !isScrollAtTail(scrollTop, clientHeight, scrollHeight, tolerance);
}

export function getPromptAnchorSpacerHeight(
  targetTop: number,
  contentEnd: number,
  clientHeight: number,
): number {
  const clampedTargetTop = Math.max(0, targetTop);
  if (clampedTargetTop === 0) return 0;

  return Math.max(0, Math.ceil(
    clampedTargetTop + clientHeight - Math.max(0, contentEnd),
  ));
}

/**
 * Where the loaded history is not one stretch: a search hit far up loads the rows around it,
 * not every row down to the tail that follows the session (`sliceAcrossGap()` in
 * lib/session-reader.ts). The rows above the gap and the tail below it are each a stretch of the
 * branch; the history's cursor, `hasMore` and `turnsBefore` are those of the stretch above.
 */
export interface HistoryGap {
  /** The newest entry above the gap: a page down from it fills the gap. */
  after: string;
  /** The tail's oldest entry: a page up from it fills the gap from below. */
  before: string;
  /** The entry id of the tail's first message: where the loaded messages split. */
  tailStart: string;
  /** Turns on the branch above the tail (the minimap numbers the tail's turns from it). */
  turnsBefore: number;
}

/** The side of a gap a page fills it from: "below" the rows above it, or "above" the tail. */
export type HistoryGapSide = "above" | "below";

/**
 * The side to fill the gap from while its row is in view, null while it is not. `reached` holds
 * the side the reader is on, from where the gap was last out of view (above the view: the reader
 * came up from the tail), and keeps it while the gap stays in view. Not out of view since the
 * rows around a hit landed or a jump came to rest, the reader is on the side of the view's top:
 * the hit, above the gap, even when a folded turn puts the gap high in the view. Guessing from
 * the gap's height in the view sent a page in under a reader at the hit, and the landing, keeping
 * their distance from the end, pushed the hit out of view.
 */
export function historyGapSide(
  gap: { top: number; bottom: number },
  view: { top: number; bottom: number },
  reached: { current: HistoryGapSide | null },
): HistoryGapSide | null {
  if (gap.bottom < view.top || gap.top > view.bottom) {
    reached.current = gap.bottom < view.top ? "above" : "below";
    return null;
  }
  return reached.current ??= gap.top <= view.top ? "above" : "below";
}

/** The index of the tail's first message, -1 without a gap. */
export function historyGapIndex(entryIds: readonly string[], gap: HistoryGap | null | undefined): number {
  return gap ? entryIds.indexOf(gap.tailStart) : -1;
}

/** A stretch of the active branch: its messages, their entry ids, and what is above it. */
export interface HistoryWindow {
  messages: readonly unknown[];
  entryIds: readonly string[];
  oldestEntryId: string | null;
  hasMore: boolean;
  turnsBefore: number;
  gap?: HistoryGap | null;
}

/**
 * A new read of the branch, starting where the loaded history starts: a reader
 * up there keeps their place, with nothing gone or added above them. What is
 * above an entry never changes, so the loaded part stands as it is. A read that
 * shares no entry with it (another branch, more new messages than one read
 * holds) stays as it came.
 */
export function fromLoadedStart<W extends HistoryWindow>(read: W, loaded: Pick<W, keyof HistoryWindow>): W {
  const above = loaded.entryIds.indexOf(read.entryIds[0]);
  const extra = read.entryIds.indexOf(loaded.entryIds[0]);
  if (above < 0 && extra < 0) return read;
  // A read that starts in the tail keeps the gap above it; one that reaches above the tail spans it.
  const split = historyGapIndex(loaded.entryIds, loaded.gap);
  const gap = split < 0 || above < split ? undefined
    : above === split ? { ...loaded.gap!, before: read.oldestEntryId ?? loaded.gap!.before, turnsBefore: read.turnsBefore } : loaded.gap!;
  return {
    ...read,
    messages: [...loaded.messages.slice(0, Math.max(above, 0)), ...read.messages.slice(Math.max(extra, 0))],
    entryIds: [...loaded.entryIds.slice(0, Math.max(above, 0)), ...read.entryIds.slice(Math.max(extra, 0))],
    oldestEntryId: loaded.oldestEntryId,
    hasMore: loaded.hasMore,
    turnsBefore: loaded.turnsBefore,
    ...(gap ? { gap } : {}),
  };
}

/** How many messages an older page put above the ones `shown`; 0 when anything else changed too. */
export function messagesAddedAbove(
  shown: Pick<HistoryWindow, "messages" | "entryIds">,
  now: Pick<HistoryWindow, "messages" | "entryIds">,
): number {
  const added = now.entryIds.indexOf(shown.entryIds[0]);
  return added > 0 && now.messages.length === added + shown.messages.length && now.messages.at(-1) === shown.messages.at(-1) ? added : 0;
}

// Older history, page by page. The cursor of the older page asked for last is
// kept until the next cursor renders: the page lands, and loadingOlderRef
// clears, a moment before that render, and an observer report in between still
// holds this cursor.

/** Loads the older page before `before`, noting it as the page asked for last. */
export async function loadOlderHistoryPage<T>(
  requestedCursorRef: { current: string | null },
  before: string,
  load: () => Promise<T>,
): Promise<T> {
  requestedCursorRef.current = before;
  const context = await load();
  // Nothing landed, so the same page may be asked for again.
  if (!context && requestedCursorRef.current === before) requestedCursorRef.current = null;
  return context;
}

/** A new cursor rendered: forget the page asked for unless it is that one. */
export function forgetRequestedCursor(requestedCursorRef: { current: string | null }, historyCursor: string | null | undefined): void {
  // A reloaded history can come back to a cursor asked for before.
  if (historyCursor !== requestedCursorRef.current) requestedCursorRef.current = null;
}

/** What the sentinel at the top of the message list acts on when it comes into view. */
export interface HistorySentinelState {
  loadingOlderRef: { current: boolean };
  /** Notes where the reader is, to put them back once rows land above them. */
  captureScrollAnchor: () => void;
  requestedCursorRef: { current: string | null };
  hasEarlierMessages: boolean;
  historyCursor: string | null | undefined;
  /** Read when the sentinel shows. */
  sessionId: () => string | null | undefined;
  loadOlderPage: (sessionId: string, before: string) => Promise<unknown>;
}

/** The sentinel's IntersectionObserver report: load the next page of older messages. */
export function onHistorySentinel(entries: readonly { isIntersecting: boolean }[], state: HistorySentinelState): void {
  const { loadingOlderRef } = state;
  // One callback can carry several reports, oldest first: a landed page pushed the
  // sentinel out of view and the reader was back at the top before it ran. The
  // last is where the sentinel is now, and no other report comes while it stays.
  if (!entries[entries.length - 1]?.isIntersecting) return;
  // Skip while a page is already loading.
  if (loadingOlderRef.current || !state.hasEarlierMessages) return;
  // Fetch the previous page from the server and prepend it (loadContext
  // handles prepend + scroll anchoring).
  const oldestId = state.historyCursor;
  // Its page already landed; the next cursor has not rendered yet.
  if (!oldestId || oldestId === state.requestedCursorRef.current) return;
  const sid = state.sessionId();
  if (!sid) return;
  loadingOlderRef.current = true;
  state.captureScrollAnchor();
  void state.loadOlderPage(sid, oldestId).finally(() => {
    loadingOlderRef.current = false;
  });
}
