import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as PdfCore from '@/core/pdf';
import { contentKey } from '@/core/document/contentKey';
import { announce } from '@/a11y/announcer';
import { pushToast } from '@/components/common/toastStore';
import {
  capturePositionForSave,
  findPosition,
  readLastDocument,
  recordPositionForBytes,
  setReadingPosition,
} from '@/features/readingPosition';

let numPages = 100;
// Null: every file gets its own, as most real PDFs do. Set to share one.
let engineFingerprint: string | null = null;
vi.mock('@/core/pdf', async (orig) => {
  const actual = (await orig()) as typeof PdfCore;
  return {
    ...actual,
    getEngine: () => ({
      loadDocument: async (source: PdfCore.DocumentSource) => ({
        numPages,
        fingerprint: engineFingerprint ?? `engine-${source.name}`,
        name: source.name ?? 'x.pdf',
      }),
      getMetadata: async () => ({ pageCount: numPages }),
      getOutline: async () => [],
      closeDocument: async () => {},
    }),
  };
});
vi.mock('@/a11y/announcer', () => ({ announce: vi.fn() }));
const dismissToast = vi.hoisted(() => vi.fn());
vi.mock('@/components/common/toastStore', () => ({
  pushToast: vi.fn(() => 'toast-1'),
  useToastStore: { getState: () => ({ dismiss: dismissToast }) },
}));

import { useDocumentStore } from './documentStore';
import { setViewerElement } from './viewerElement';
import { useViewerStore } from './viewerStore';
import { closeDocument, loadSource } from './actions';

const POSITIONS = 'folio.readingPositions';
const pdf = (body: string) => new TextEncoder().encode(`%PDF-1.7\n${body}`);
const keyOf = async (body: string) => (await contentKey({ kind: 'bytes', data: pdf(body) }))!;
const open = (body: string, options?: Parameters<typeof loadSource>[1], path?: string) =>
  loadSource({ kind: 'bytes', data: pdf(body), name: `${body}.pdf`, path }, options);
/** The start screen's Continue: straight back to the remembered page. */
const RESUME = { resume: true };
/**
 * Stands in for the mounted viewer, which takes a jump request (clearing it)
 * from inside the set that made it. Subscribed before anything else, as the
 * viewer is before the recorder installs, so it hears the jump first.
 */
let viewerTakesJumps = false;
useViewerStore.subscribe((state, previous) => {
  if (!viewerTakesJumps) return;
  if (state.pendingScrollPage != null && state.pendingScrollPage !== previous.pendingScrollPage)
    useViewerStore.getState().clearPendingScroll();
});
/** The scrollable viewer, so reader input can come from inside it. */
let viewer: HTMLElement;
/** The reader scrolling: a wheel over the viewer, then the indicator moving. */
const scrollTo = (page: number) => {
  viewer.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
  useViewerStore.getState().setCurrentPage(page);
};
/** The page indicator moving on its own, as a relayout does. */
const indicatorTo = (page: number) => useViewerStore.getState().setCurrentPage(page);
const pageOf = async (body: string) =>
  findPosition({ fingerprint: await keyOf(body), idKey: null, pathKey: null }, 1000)?.page ?? null;
const remember = async (body: string, page: number) =>
  setReadingPosition(
    { fingerprint: await keyOf(body), idKey: null, pathKey: null },
    { page, scale: 1.2, fitMode: 'width' },
  );

beforeEach(async () => {
  numPages = 100;
  engineFingerprint = null;
  // Close first: it flushes the last test's position, which must not land in
  // this test's storage.
  await closeDocument();
  localStorage.clear();
  viewerTakesJumps = false;
  document.body.replaceChildren();
  viewer = document.createElement('div');
  document.body.appendChild(viewer);
  setViewerElement(viewer);
  useViewerStore.getState().reset();
  vi.useFakeTimers();
  vi.mocked(announce).mockClear();
  vi.mocked(pushToast).mockClear();
  dismissToast.mockClear();
});

/** The "You left off" offer's button, from the last toast pushed. */
const offerButton = () => {
  const action = vi.mocked(pushToast).mock.lastCall?.[2];
  if (!action) throw new Error('no offer was made');
  return action;
};
afterEach(() => vi.useRealTimers());

describe('resuming a remembered page', () => {
  it('opens at the top and offers the remembered page', async () => {
    await remember('a', 47);
    await open('a');
    expect(useViewerStore.getState().currentPage).toBe(1);
    expect(announce).toHaveBeenCalledWith('Opened a.pdf, 100 pages, you left off at page 47');
    expect(pushToast).toHaveBeenCalledWith(
      'You left off at page 47.',
      'info',
      expect.objectContaining({ label: 'Go to page 47' }),
      { sticky: true },
    );
    offerButton().onClick();
    expect(useViewerStore.getState().currentPage).toBe(47);
  });

  it('withdraws the offer when another document opens, and never applies it there', async () => {
    await remember('a', 47);
    await open('a');
    const { onClick } = offerButton();
    await open('b');
    expect(dismissToast).toHaveBeenCalledWith('toast-1');
    onClick();
    expect(useViewerStore.getState().currentPage).toBe(1);
  });

  it('keeps the offered page when the reader does not move', async () => {
    const path = 'C:\\docs\\a.pdf';
    await remember('a', 47);
    await open('a', undefined, path);
    expect(readLastDocument()?.page).toBe(47);
    await closeDocument();
    expect(await pageOf('a')).toBe(47);
    expect(readLastDocument()?.page).toBe(47);
  });

  it('keeps the offered page through a zoom and a save until the reader moves', async () => {
    const path = 'C:\\docs\\a.pdf';
    await remember('a', 47);
    await open('a', undefined, path);
    useViewerStore.setState({ fitMode: 'custom', scale: 2 });
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(47);
    expect(readLastDocument()?.page).toBe(47);
    expect(capturePositionForSave().position.page).toBe(47);
    // Turning a page is the reader's answer: from then on it is where they are.
    scrollTo(3);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(3);
    expect(capturePositionForSave().position.page).toBe(3);
  });

  it('keeps the offered page when a zoom alone moves the page indicator', async () => {
    await remember('a', 47);
    await open('a');
    vi.advanceTimersByTime(2000);
    // Zoomed out until several pages fit: the midpoint lands on page 2.
    useViewerStore.setState({ fitMode: 'custom', scale: 0.25 });
    vi.advanceTimersByTime(100);
    indicatorTo(2);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(47);
    // A real move later still counts.
    scrollTo(4);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(4);
  });

  it('keeps the offered page when opening at a saved low zoom moves the indicator', async () => {
    const path = 'C:\\docs\\a.pdf';
    setReadingPosition(
      { fingerprint: await keyOf('a'), idKey: null, pathKey: null },
      { page: 5, scale: 0.25, fitMode: 'custom' },
    );
    await open('a', undefined, path);
    expect(useViewerStore.getState().scale).toBe(0.25);
    // Several pages fit, so the midpoint lands on page 2 with no scrolling at all.
    indicatorTo(2);
    vi.advanceTimersByTime(2000);
    expect(await pageOf('a')).toBe(5);
    expect(readLastDocument()?.page).toBe(5);
  });

  it('counts a scroll straight after a zoom as the reader moving', async () => {
    const path = 'C:\\docs\\a.pdf';
    await remember('a', 5);
    await open('a', undefined, path);
    useViewerStore.setState({ fitMode: 'custom', scale: 0.25 });
    scrollTo(3);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(3);
    expect(readLastDocument()?.page).toBe(3);
  });

  it('does not count input from before a zoom, or a Ctrl+wheel zoom, as moving', async () => {
    await remember('a', 47);
    await open('a');
    viewer.dispatchEvent(new WheelEvent('wheel', { bubbles: true }));
    useViewerStore.setState({ fitMode: 'custom', scale: 0.5 });
    indicatorTo(2);
    viewer.dispatchEvent(new WheelEvent('wheel', { bubbles: true, ctrlKey: true }));
    useViewerStore.setState({ scale: 0.25 });
    indicatorTo(3);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(47);
  });

  it('counts a jump the viewer takes at once, as the page box makes', async () => {
    const path = 'C:\\docs\\a.pdf';
    await remember('a', 5);
    await open('a', undefined, path);
    viewerTakesJumps = true;
    useViewerStore.getState().goToPage(3);
    expect(useViewerStore.getState().pendingScrollPage).toBeNull();
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(3);
    expect(readLastDocument()?.page).toBe(3);
  });

  it('counts tabbing into a form field on a page as the reader moving', async () => {
    await remember('a', 5);
    await open('a');
    // Folio focusing the viewer itself is not a move.
    viewer.tabIndex = 0;
    viewer.focus();
    indicatorTo(2);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(5);
    const field = document.createElement('input');
    viewer.appendChild(field);
    field.focus();
    indicatorTo(4);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(4);
  });

  it('counts the scroll keys as the reader moving', async () => {
    await remember('a', 47);
    await open('a');
    viewer.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageDown', bubbles: true }));
    indicatorTo(2);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(2);
  });

  it('reads on from where auto-scroll starts, so a later edit and save agree', async () => {
    const path = 'C:\\docs\\a.pdf';
    await remember('a', 6);
    await open('a', undefined, path);
    useViewerStore.setState({ autoScroll: true });
    useViewerStore.setState({ autoScroll: false });
    expect(readLastDocument()?.page).toBe(1);
    useDocumentStore.getState().bumpDocVersion();
    expect(readLastDocument()?.page).toBe(1);
    expect(capturePositionForSave().position.page).toBe(1);
  });

  it('names the current page in Continue as soon as an edit drops the offer', async () => {
    const path = 'C:\\docs\\a.pdf';
    await remember('a', 47);
    await open('a', undefined, path);
    expect(readLastDocument()?.page).toBe(47);
    useDocumentStore.getState().bumpDocVersion();
    expect(readLastDocument()?.page).toBe(1);
    expect(capturePositionForSave().position.page).toBe(1);
  });

  it('withdraws the offer when auto-scroll starts', async () => {
    await remember('a', 47);
    await open('a');
    useViewerStore.setState({ autoScroll: true });
    expect(dismissToast).toHaveBeenCalledWith('toast-1');
  });

  it('withdraws the offer when an edit renumbers the pages', async () => {
    await remember('a', 47);
    await open('a');
    const { onClick } = offerButton();
    useDocumentStore.getState().bumpDocVersion();
    expect(dismissToast).toHaveBeenCalledWith('toast-1');
    onClick();
    expect(useViewerStore.getState().currentPage).toBe(1);
    // Nor is the old number recorded in place of where the reader is.
    expect(capturePositionForSave().position.page).toBe(1);
  });

  it('scrolls to the top when it offers, even reopening the document on screen', async () => {
    await remember('a', 47);
    await open('a', RESUME);
    useViewerStore.getState().clearPendingScroll();
    await open('a');
    expect(useViewerStore.getState()).toMatchObject({ currentPage: 1, pendingScrollPage: 1 });
  });

  it('gives the viewer keyboard focus after taking the offer', async () => {
    const viewer = document.createElement('div');
    viewer.tabIndex = 0;
    document.body.appendChild(viewer);
    setViewerElement(viewer);
    try {
      await remember('a', 47);
      await open('a');
      offerButton().onClick();
      expect(document.activeElement).toBe(viewer);
    } finally {
      setViewerElement(null);
      viewer.remove();
    }
  });

  it('jumps straight there for Continue, announced once, without a toast', async () => {
    await remember('a', 47);
    await open('a', RESUME);
    expect(useViewerStore.getState().currentPage).toBe(47);
    expect(useViewerStore.getState().pendingScrollPage).toBe(47);
    expect(announce).toHaveBeenCalledTimes(1);
    expect(announce).toHaveBeenCalledWith('Opened a.pdf, 100 pages, resumed at page 47');
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('lets an explicit page win, still offering a different remembered one', async () => {
    const path = 'C:\\docs\\a.pdf';
    await remember('a', 47);
    // The post-update restart, with an offer still outstanding before it.
    await open('a', { page: 12 }, path);
    expect(useViewerStore.getState().currentPage).toBe(12);
    expect(announce).toHaveBeenCalledWith('Opened a.pdf, 100 pages, you left off at page 47');
    expect(pushToast).toHaveBeenCalledTimes(1);
    // Continue names the page it would open.
    expect(readLastDocument()?.page).toBe(47);
    expect(await pageOf('a')).toBe(47);
  });

  it('opens at an explicit page that is the remembered one without an offer', async () => {
    await remember('a', 12);
    await open('a', { page: 12 });
    expect(useViewerStore.getState().currentPage).toBe(12);
    expect(announce).toHaveBeenCalledWith('Opened a.pdf, 100 pages');
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('ignores a remembered page past the end', async () => {
    await remember('a', 47);
    numPages = 10;
    await open('a');
    expect(useViewerStore.getState().currentPage).toBe(1);
    expect(announce).toHaveBeenCalledWith('Opened a.pdf, 10 pages');
  });

  it('does not resume a document with no entry', async () => {
    await open('a');
    expect(useViewerStore.getState().currentPage).toBe(1);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it('restores a hand-picked zoom along with the page', async () => {
    await open('a');
    useViewerStore.setState({ fitMode: 'custom', scale: 2 });
    scrollTo(5);
    await closeDocument();
    await open('a', RESUME);
    expect(useViewerStore.getState()).toMatchObject({
      currentPage: 5,
      fitMode: 'custom',
      scale: 2,
    });
  });

  it('restores the zoom alone at page 1, without a resume message', async () => {
    await open('a');
    useViewerStore.setState({ fitMode: 'custom', scale: 3 });
    vi.advanceTimersByTime(500);
    await closeDocument();
    await open('a');
    expect(useViewerStore.getState()).toMatchObject({
      currentPage: 1,
      fitMode: 'custom',
      scale: 3,
    });
    expect(pushToast).not.toHaveBeenCalled();
  });
});

describe('recording the position', () => {
  it('writes after the debounce, not before', async () => {
    await open('a');
    scrollTo(5);
    scrollTo(6);
    vi.advanceTimersByTime(499);
    expect(await pageOf('a')).toBeNull();
    vi.advanceTimersByTime(1);
    expect(await pageOf('a')).toBe(6);
  });

  it('does not let the reset to page 1 during a load erase the stored page', async () => {
    await open('a');
    scrollTo(30);
    await open('a', RESUME);
    expect(useViewerStore.getState().currentPage).toBe(30);
    vi.advanceTimersByTime(1000);
    expect(await pageOf('a')).toBe(30);
  });

  it('flushes on close, before the stores reset', async () => {
    await open('a');
    scrollTo(8);
    await closeDocument();
    expect(await pageOf('a')).toBe(8);
    vi.advanceTimersByTime(1000);
    expect(await pageOf('a')).toBe(8);
  });

  it('flushes the old document when another loads, under the old key', async () => {
    await open('a');
    scrollTo(8);
    await open('b');
    expect(await pageOf('a')).toBe(8);
    expect(await pageOf('b')).toBeNull();
    vi.advanceTimersByTime(1000);
    expect(await pageOf('b')).toBeNull();
  });

  it('flushes on pagehide', async () => {
    await open('a');
    scrollTo(21);
    window.dispatchEvent(new Event('pagehide'));
    expect(await pageOf('a')).toBe(21);
  });

  it('forgets the page when the reader scrolls back to the top', async () => {
    await remember('a', 47);
    await open('a', RESUME);
    scrollTo(1);
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBeNull();
  });

  it('records a zoom change', async () => {
    await open('a');
    useViewerStore.setState({ fitMode: 'page' });
    vi.advanceTimersByTime(500);
    expect(await pageOf('a')).toBe(1);
  });

  it('files the position under the written bytes after a save', async () => {
    await open('a');
    scrollTo(14);
    await recordPositionForBytes(pdf('a, edited'), null, capturePositionForSave());
    expect(await pageOf('a, edited')).toBe(14);
  });

  it('keeps recording under the saved file after a save in place', async () => {
    await open('a');
    scrollTo(14);
    await recordPositionForBytes(pdf('a, saved'), null, capturePositionForSave(), {
      follow: true,
    });
    scrollTo(60);
    await closeDocument();
    // Not the save-time snapshot: the file on disk is now 'a, saved', and the
    // reader stopped at 60.
    expect(await pageOf('a, saved')).toBe(60);
  });

  it('leaves recording on the open file after saving a copy', async () => {
    await open('a');
    scrollTo(14);
    await recordPositionForBytes(pdf('a, copy'), null, capturePositionForSave());
    scrollTo(60);
    await closeDocument();
    expect(await pageOf('a, copy')).toBe(14);
    expect(await pageOf('a')).toBe(60);
  });

  // A save outlives its export: the native write and the hashing are awaited
  // with the lock released, so another document can be the open one before
  // they finish. `saved` is what the export captures while it holds the lock.
  it('files a save that finishes after a switch under the saved document, not the open one', async () => {
    await open('a');
    scrollTo(14);
    const saved = capturePositionForSave();
    await open('b');
    scrollTo(8);
    await recordPositionForBytes(pdf('a, saved'), null, saved, { follow: true });
    scrollTo(25);
    await closeDocument();
    // A's written file is at A's page, not at the page B was on or went to.
    expect(await pageOf('a, saved')).toBe(14);
    expect(await pageOf('a')).toBe(14);
    // And B went on being recorded as B: following the save would have filed
    // the rest of its session under A's hash.
    expect(await pageOf('b')).toBe(25);
  });

  it('files a copy that is written after a switch at the saved document page', async () => {
    await open('a');
    scrollTo(14);
    const saved = capturePositionForSave();
    await open('b');
    scrollTo(31);
    await recordPositionForBytes(pdf('a, copy'), null, saved);
    await closeDocument();
    expect(await pageOf('a, copy')).toBe(14);
    expect(await pageOf('b')).toBe(31);
  });

  it('files the page the reader has reached when the saved document is still open', async () => {
    await open('a');
    scrollTo(14);
    const saved = capturePositionForSave();
    // Read on while the write is in flight.
    scrollTo(20);
    await recordPositionForBytes(pdf('a, saved'), null, saved, { follow: true });
    expect(await pageOf('a, saved')).toBe(20);
  });

  it('does not let a returned-to document inherit a save from its earlier session', async () => {
    await open('a');
    scrollTo(14);
    const saved = capturePositionForSave();
    await closeDocument();
    await open('a');
    scrollTo(40);
    await recordPositionForBytes(pdf('a, saved'), null, saved, { follow: true });
    scrollTo(50);
    await closeDocument();
    // The same file reopened is a new session: its bytes are whatever was on
    // disk when it was read, so it keeps recording under its own hash.
    expect(await pageOf('a, saved')).toBe(14);
    expect(await pageOf('a')).toBe(50);
  });
});

describe('finding a document whose bytes changed', () => {
  it('resumes a re-saved file (new hash, same trailer id)', async () => {
    engineFingerprint = 'ID-ONE';
    await open('a');
    scrollTo(30);
    await closeDocument();

    await open('a, re-saved by another program', RESUME);
    expect(useViewerStore.getState().currentPage).toBe(30);
    expect(announce).toHaveBeenLastCalledWith(
      'Opened a, re-saved by another program.pdf, 100 pages, resumed at page 30',
    );
    // Filed under the new hash too, so the next open is an exact match.
    expect(await pageOf('a, re-saved by another program')).toBe(30);
  });

  it('resumes a replaced file (new id, same path), ignoring Windows case and slashes', async () => {
    engineFingerprint = 'ID-ONE';
    await open('a', undefined, 'C:\\Docs\\Report.pdf');
    scrollTo(30);
    await closeDocument();

    engineFingerprint = 'ID-TWO';
    await open('b', RESUME, 'c:/docs/report.pdf');
    expect(useViewerStore.getState().currentPage).toBe(30);
  });

  it('does not resume an unrelated file at another path', async () => {
    engineFingerprint = 'ID-ONE';
    await open('a', undefined, 'C:\\Docs\\Report.pdf');
    scrollTo(30);
    await closeDocument();

    engineFingerprint = 'ID-TWO';
    await open('b', undefined, 'C:\\Docs\\Other.pdf');
    expect(useViewerStore.getState().currentPage).toBe(1);
  });

  it('ignores a fallback page past the end of the new file', async () => {
    engineFingerprint = 'ID-ONE';
    await open('a');
    scrollTo(60);
    await closeDocument();

    numPages = 20;
    await open('a, shorter', RESUME);
    expect(useViewerStore.getState().currentPage).toBe(1);
  });

  it('never stores a path or file name in the position list', async () => {
    const path = 'C:\\Users\\someone\\Secret Plans\\budget.pdf';
    await open('a', undefined, path);
    scrollTo(30);
    await closeDocument();
    await recordPositionForBytes(pdf('a, saved'), path, capturePositionForSave());

    const raw = localStorage.getItem(POSITIONS)!;
    expect(raw).toBeTruthy();
    for (const text of [path, path.replace(/\\/g, '/'), 'Secret Plans', 'budget', 'someone']) {
      expect(raw.toLowerCase()).not.toContain(text.toLowerCase());
    }
  });
});

describe('the last document note', () => {
  const path = 'C:\\docs\\statement.pdf';

  it('is written on open and kept when the document is closed', async () => {
    await open('statement', undefined, path);
    expect(readLastDocument()).toEqual({ path, name: 'statement.pdf', page: 1 });
    scrollTo(12);
    await closeDocument();
    expect(readLastDocument()).toEqual({ path, name: 'statement.pdf', page: 12 });
  });

  it('is not written for a document without a path', async () => {
    await open('a');
    scrollTo(4);
    await closeDocument();
    expect(readLastDocument()).toBeNull();
    expect(useDocumentStore.getState().sourcePath).toBeNull();
  });
});
