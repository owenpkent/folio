import { contentKey } from '@/core/document/contentKey';
import { useDocumentStore } from '@/state/documentStore';
import { useViewerStore } from '@/state/viewerStore';

import { pathAlias, type PositionKeys } from './aliases';
import { writeLastDocument } from './lastDocument';
import { isContentKey, setReadingPosition, type ReadingPosition } from './store';

/** Scrolling fires currentPage on every page boundary; storage waits for a pause. */
const DEBOUNCE_MS = 500;
/**
 * How long after a zoom or fit change a page-indicator change is taken for
 * the layout settling rather than the reader moving: zoomed out until several
 * pages fit, the viewport's midpoint lands on page 2 with the scroll still at
 * the top. Generous, because the relayout runs over a few frames.
 */
const LAYOUT_SETTLE_MS = 1000;
/** When the zoom or fit last changed (any scale, fit modes' included). */
let layoutChangedAt = Number.NEGATIVE_INFINITY;

/**
 * The document whose position is being recorded. Null whenever nothing should
 * be: between documents, and while a load is resetting the viewer. That is the
 * guard against the transient page 1 from viewer.reset() overwriting the stored
 * position: the load only starts tracking after it has restored.
 */
let active: PositionKeys | null = null;
/**
 * Counts document sessions: it moves on every time recording starts or stops,
 * so on each open, switch and close. A value read earlier that still equals it
 * means the same document has been open the whole time in between.
 */
let session = 0;
let pending = false;
/**
 * A remembered page the reader was offered ("You left off at page N") and has
 * not yet gone to or away from. Until they turn a page, it is still where they
 * read to: a zoom or a save on page 1 records it, not page 1. Cleared by any
 * page change, and by an edit that renumbers pages (see forgetOfferedPage).
 */
let offered: number | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let installed = false;

function install(): void {
  if (installed) return;
  installed = true;
  let { currentPage, fitMode, scale, pendingScrollPage } = useViewerStore.getState();
  useViewerStore.subscribe((state) => {
    // In a fit mode the scale is derived from the window and changes on every
    // resize; only a hand-picked zoom is the reader's own to remember.
    const pageMoved = state.currentPage !== currentPage;
    if (active && (state.fitMode !== fitMode || state.scale !== scale))
      layoutChangedAt = Date.now();
    // A jump (goToPage sets a new pending scroll alongside the page) is always
    // the reader's doing; an indicator change right after a zoom is the layout's.
    const jumped =
      state.pendingScrollPage !== null && state.pendingScrollPage !== pendingScrollPage;
    const readerMoved = pageMoved && (jumped || Date.now() - layoutChangedAt >= LAYOUT_SETTLE_MS);
    const changed =
      pageMoved ||
      state.fitMode !== fitMode ||
      (state.fitMode === 'custom' && state.scale !== scale);
    ({ currentPage, fitMode, scale, pendingScrollPage } = state);
    if (!changed || !active) return;
    if (readerMoved) offered = null;
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(flushReadingPosition, DEBOUNCE_MS);
  });
  // The debounce would otherwise lose the last half second on a quit or reload.
  window.addEventListener('pagehide', flushReadingPosition);
}

/** Write the viewer's position under this document, and the start-screen note. */
function record(keys: PositionKeys): void {
  const { currentPage, scale, fitMode } = useViewerStore.getState();
  const page = offered ?? currentPage;
  setReadingPosition(keys, { page, scale, fitMode });
  writeNote(page);
}

function writeNote(page: number): void {
  const { sourcePath, info } = useDocumentStore.getState();
  if (sourcePath && info) writeLastDocument({ path: sourcePath, name: info.name, page });
}

/** Write any pending position now, under the document it was read in. */
export function flushReadingPosition(): void {
  clearTimeout(timer);
  timer = undefined;
  if (active && pending) record(active);
  pending = false;
}

/**
 * Start recording the viewer's position under this document. Call after restoring.
 *
 * @param offeredPage A remembered page the reader was offered rather than taken
 *   to. Continue keeps naming it until the reader moves: opening a document to
 *   glance at its first page is no reason to forget where they had read to.
 */
export function startReadingPosition(keys: PositionKeys, offeredPage?: number): void {
  flushReadingPosition();
  session += 1;
  active = isContentKey(keys.fingerprint) ? keys : null;
  offered = active && offeredPage !== undefined ? offeredPage : null;
  layoutChangedAt = Number.NEGATIVE_INFINITY;
  install();
  // Opening is enough to make this the document to continue, scrolled or not.
  // Only the note: the position itself was just read from storage.
  if (active) writeNote(offered ?? useViewerStore.getState().currentPage);
}

/** Flush and stop. Call before the stores reset or another document loads. */
export function stopReadingPosition(): void {
  flushReadingPosition();
  session += 1;
  active = null;
  offered = null;
}

/**
 * The offered page no longer names the same content (a page was deleted or
 * moved before it), so stop recording it in place of the current page.
 */
export function forgetOfferedPage(): void {
  if (offered === null) return;
  offered = null;
  // Now, not on the next page turn: a save that follows records where the
  // reader is, and Continue must name that same page, not the stale offer.
  if (active) {
    clearTimeout(timer);
    pending = false;
    record(active);
  }
}

/**
 * Whose position a save is about, taken at the moment its bytes are exported.
 * A save outlives that moment (a native write, a file dialog the user may sit
 * on, hashing), and another document can be open by the time it finishes.
 */
export interface SavedPositionContext {
  session: number;
  /** The exported document's trailer /ID digest, so a later fallback by /ID finds the written file. */
  idKey: string | null;
  position: ReadingPosition;
}

/**
 * Call while the document mutation lock is still held for the export: opening
 * and closing a document take that lock too, so the viewer and the recorder
 * are certain to be describing the document the bytes came from.
 */
export function capturePositionForSave(): SavedPositionContext {
  const { currentPage, scale, fitMode } = useViewerStore.getState();
  return {
    session,
    idKey: active?.idKey ?? null,
    position: { page: offered ?? currentPage, scale, fitMode },
  };
}

/**
 * Saving rewrites the file, which changes its hash, so the next open would find
 * nothing. Record the saved document's position under the written bytes' key
 * as well.
 *
 * Everything about the saved document comes from `saved`, never from the
 * viewer or the recorder as they are when this runs: by then they may describe
 * a different document, and its page would be filed under this file's hash.
 */
export async function recordPositionForBytes(
  bytes: Uint8Array,
  path: string | null,
  saved: SavedPositionContext,
  { follow = false }: { follow?: boolean } = {},
): Promise<void> {
  try {
    const fingerprint = await contentKey({ kind: 'bytes', data: bytes });
    if (!fingerprint) return;
    const pathKey = path ? await pathAlias(path) : null;
    // Read after the awaits above, which is the point: still the same session
    // means the saved document never stopped being the open one.
    const stillOpen = saved.session === session;
    // The same /ID as the document that was saved: the written file is that
    // document, so a later fallback by /ID should land on it too.
    const keys: PositionKeys = { fingerprint, idKey: saved.idKey, pathKey };
    // Still open: where the reader is now, who may have read on while the
    // write was in flight. Otherwise: where they were when the bytes were made.
    setReadingPosition(keys, stillOpen ? capturePositionForSave().position : saved.position);
    // A save in place replaced the file on disk, so reading on from here is
    // reading that file. Left on the as-opened hash, the rest of the session
    // would be filed under bytes that no longer exist, and the next open would
    // match this save-time snapshot exactly and resume at the page it was
    // saved on rather than the page the reader stopped at.
    if (follow && stillOpen && active) active = keys;
  } catch {
    // A convenience; never fail a save over it.
  }
}
