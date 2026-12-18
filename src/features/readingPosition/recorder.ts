import { contentKey } from '@/core/document/contentKey';
import { useDocumentStore } from '@/state/documentStore';
import { getViewerElement } from '@/state/viewerElement';
import { useViewerStore } from '@/state/viewerStore';

import { pathAlias, type PositionKeys } from './aliases';
import { writeLastDocument } from './lastDocument';
import { isContentKey, setReadingPosition, type ReadingPosition } from './store';

/** Scrolling fires currentPage on every page boundary; storage waits for a pause. */
const DEBOUNCE_MS = 500;
/** Keys that scroll the viewer (the browser's own, or Folio's page commands). */
const SCROLL_KEYS = new Set(['PageUp', 'PageDown', ' ', 'ArrowUp', 'ArrowDown', 'Home', 'End']);
/**
 * Whether the reader has scrolled by hand (wheel, touch, a drag, the scroll
 * keys, moving focus into the page, as tabbing through form fields does)
 * since recording started or the zoom or fit last changed. The page
 * indicator also moves on its own: zoomed out until several pages fit, the
 * viewport's midpoint lands on page 2 with the scroll still at the top, and
 * that happens on opening at a saved low zoom as much as on zooming. Only a
 * page change the reader caused answers the offer, and no timing rule can
 * tell the two apart (a scroll straight after a zoom is still the reader's).
 */
let readerInput = false;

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
 * read to: a zoom or a save on page 1 records it, not page 1. Cleared by a
 * jump, by a page change the reader caused (see readerInput), and by
 * auto-scroll or an edit that renumbers pages (see forgetOfferedPage).
 */
let offered: number | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
let installed = false;

function inViewer(target: EventTarget | null): boolean {
  const viewer = getViewerElement();
  return !!viewer && target instanceof Node && viewer.contains(target);
}

function onPointerInput(e: Event): void {
  // Ctrl+wheel and a trackpad pinch (a wheel with ctrlKey) zoom, not scroll.
  if (e.type === 'wheel' && (e as WheelEvent).ctrlKey) return;
  if (inViewer(e.target)) readerInput = true;
}

function onFocusInput(e: FocusEvent): void {
  // Focus landing on a field in a page scrolls it into view. Not the viewer
  // itself: Folio focuses that on open and after a jump, without scrolling.
  if (e.target !== getViewerElement() && inViewer(e.target)) readerInput = true;
}

function onKeyInput(e: KeyboardEvent): void {
  if (e.ctrlKey || e.metaKey || e.altKey || !SCROLL_KEYS.has(e.key)) return;
  const el = e.target instanceof Element ? e.target : null;
  if (el?.closest('input, textarea, select, [contenteditable="true"], [role="menu"]')) return;
  // Space on a button is that button's click.
  if (e.key === ' ' && el?.closest('button, a, [role="button"]')) return;
  readerInput = true;
}

function install(): void {
  if (installed) return;
  installed = true;
  for (const type of ['wheel', 'pointerdown', 'touchstart'])
    window.addEventListener(type, onPointerInput, { capture: true, passive: true });
  window.addEventListener('keydown', onKeyInput, { capture: true, passive: true });
  window.addEventListener('focusin', onFocusInput, { capture: true, passive: true });

  let { currentPage, fitMode, scale, pageJumps, autoScroll } = useViewerStore.getState();
  useViewerStore.subscribe((state) => {
    // In a fit mode the scale is derived from the window and changes on every
    // resize; only a hand-picked zoom is the reader's own to remember.
    const pageMoved = state.currentPage !== currentPage;
    // Input before a relayout did not move the reader to where it lands them.
    if (state.fitMode !== fitMode || state.scale !== scale) readerInput = false;
    // A jump (goToPage: the page box, a thumbnail, Next page) is always the
    // reader's doing. Counted rather than read off pendingScrollPage, which
    // the viewer clears before this listener ever sees it set.
    const jumped = state.pageJumps !== pageJumps;
    const readerMoved = jumped || (pageMoved && readerInput);
    const startedAutoScroll = state.autoScroll && !autoScroll;
    const changed =
      pageMoved ||
      jumped ||
      state.fitMode !== fitMode ||
      (state.fitMode === 'custom' && state.scale !== scale);
    ({ currentPage, fitMode, scale, pageJumps, autoScroll } = state);
    // Auto-scroll reads on from wherever it starts.
    if (startedAutoScroll) forgetOfferedPage();
    if (!changed || !active) return;
    if (readerMoved) offered = null;
    pending = true;
    clearTimeout(timer);
    timer = setTimeout(flushReadingPosition, DEBOUNCE_MS);
  });
  // Here rather than with the notice: the offered page outlives the notice
  // (auto-scroll withdraws it), and must still go when an edit renumbers pages.
  let { docVersion } = useDocumentStore.getState();
  useDocumentStore.subscribe((state) => {
    if (state.docVersion === docVersion) return;
    docVersion = state.docVersion;
    forgetOfferedPage();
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
  readerInput = false;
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
 * Stop recording the offered page in place of the current one: the reader has
 * started reading on (auto-scroll), or the number no longer names the same
 * content (an in-place rewrite bumped docVersion: a page deleted or moved).
 */
function forgetOfferedPage(): void {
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
