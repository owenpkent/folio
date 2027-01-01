import { useCallback, useEffect, useLayoutEffect, useRef } from 'react';

import { announce } from '@/a11y/announcer';
import { getEngine } from '@/core/pdf';
import { primePageSizeEstimate, subscribePageSizes } from '@/core/pdf/pageSizes';
import { NATIVE_CONTEXT_MENU_TARGETS, useContextMenu } from '@/features/contextmenu';
import { AddressHint, copyTargetAt, useTrackAddressHover } from '@/features/links';
import { watchDevicePixelRatio } from '@/hooks/watchDevicePixelRatio';
import { getPageScale, syncFitScale } from '@/state/pageScale';
import { focusViewer, setViewerElement } from '@/state/viewerElement';
import { describeAutoScrollSpeed, useViewerStore } from '@/state/viewerStore';
import { useDocumentStore } from '@/state/documentStore';

import { EmptyState } from './EmptyState';
import { Page } from './Page';

function announceSpeed(): void {
  announce(
    `Auto-scroll speed ${describeAutoScrollSpeed(useViewerStore.getState().autoScrollSpeed)}`,
  );
}

// How long a scroll-to-page request keeps re-aiming at its target. Closed on a
// timer rather than on a scroll-settled signal because `scrollend` is not in
// every webview this ships in, and measurements for a deep jump keep landing
// for a moment after the animation itself has stopped.
const RE_AIM_WINDOW_MS = 4000;

/**
 * Keeps the store's `scale` at the current page's while a fit mode is on, so
 * the zoom readout and the zoom steps speak for the page being read.
 *
 * A component of its own so that following the reader from page to page
 * re-renders this and not the viewer, whose render walks every page in the
 * document. An effect rather than a store listener: the listener would set the
 * scale from inside the set that moved the page, and everything subscribed
 * after it would then see the page and the zoom change as one step.
 */
function FitScaleSync() {
  const fitMode = useViewerStore((s) => s.fitMode);
  const fitBox = useViewerStore((s) => s.fitBox);
  const currentPage = useViewerStore((s) => s.currentPage);

  useEffect(() => {
    syncFitScale();
  }, [fitMode, fitBox, currentPage]);
  // The current page's true size can land after it became current.
  useEffect(() => subscribePageSizes(syncFitScale), []);

  return null;
}

/** The scrollable document surface: fit/zoom, lazy pages, current-page tracking. */
export function PdfViewer() {
  const status = useDocumentStore((s) => s.status);
  const error = useDocumentStore((s) => s.error);
  const fingerprint = useDocumentStore((s) => s.info?.fingerprint);
  // A page operation keeps the fingerprint (it is the same logical document)
  // but can change what page 1 is, and page 1's size is the layout estimate for
  // every page not yet measured.
  const docVersion = useDocumentStore((s) => s.docVersion);

  const numPages = useViewerStore((s) => s.numPages);
  const scale = useViewerStore((s) => s.scale);
  const handMode = useViewerStore((s) => s.handMode);
  const autoScroll = useViewerStore((s) => s.autoScroll);
  const openContextMenu = useContextMenu((s) => s.openMenu);
  const setContextMenuTarget = useContextMenu((s) => s.setTarget);
  // Hand mode turns every drag into a pan, so a hint chasing the pointer there
  // is noise on top of a gesture that is not about the text.
  const addressHover = useTrackAddressHover(scale, !handMode);

  const containerRef = useRef<HTMLDivElement>(null);
  const panRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  // Bumped on every right-click so a slow address resolve landing after a
  // second right-click has already opened the menu somewhere else cannot fill
  // in a target that belongs to the older position.
  const contextMenuGeneration = useRef(0);

  // The room a page has to fit into: the scroller's content box. Published to
  // the store because every page works out its own fit scale from it.
  const measureFitBox = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const style = getComputedStyle(container);
    const px = (value: string) => parseFloat(value) || 0;
    const padX = px(style.paddingLeft) + px(style.paddingRight);
    const padY = px(style.paddingTop) + px(style.paddingBottom);
    useViewerStore.getState().setFitBox({
      width: container.clientWidth - padX,
      height: container.clientHeight - padY,
    });
  }, []);

  // Publish the scroller so commands can scroll and focus it. Runs on every
  // status change because the element only exists outside the empty state.
  useEffect(() => {
    setViewerElement(containerRef.current);
    return () => setViewerElement(null);
  }, [status]);

  // Focus the viewer once a document is up, so the browser's scroll keys have
  // somewhere to act. Without this, focus stays on <body>, which cannot scroll
  // (.folio-app is overflow:hidden) and every scroll key silently does nothing.
  useEffect(() => {
    if (status === 'ready') focusViewer();
  }, [status, fingerprint]);

  // Grab the natural (100%) size of page 1 when a document loads.
  useEffect(() => {
    if (status !== 'ready') return;
    let cancelled = false;
    getEngine()
      .getPageDimensions(1, 1)
      .then((d) => {
        if (cancelled) return;
        // Page 1's size doubles as the layout estimate for every page not yet
        // measured, so the scrollbar is honest from the first frame without
        // measuring the whole document. Each page's fit scale is worked out
        // from its own size (this one until it is measured), in pageScale.ts.
        primePageSizeEstimate(d);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [status, fingerprint, docVersion]);

  // Measure the fit box when the scroller appears and whenever it resizes.
  // Keyed on `status` for the same reason as the effects around it: the
  // scroller only exists outside the empty state, so an observer attached once
  // on mount never saw it in a session that started with no document open.
  // A layout effect, so the first measure lands before the pages paint at a
  // scale that is about to change.
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    measureFitBox();
    const observer = new ResizeObserver(() => measureFitBox());
    observer.observe(container);
    return () => {
      observer.disconnect();
      useViewerStore.getState().setFitBox(null);
    };
  }, [status, measureFitBox]);

  // Track the current page from scroll position. Uses viewport-relative rects
  // (so it does not depend on offsetParent) and a capture-phase scroll listener
  // (so it fires whether the viewer element or an ancestor is the scroller, e.g.
  // inside the VS Code webview).
  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let raf = 0;
    const update = () => {
      raf = 0;
      const pages = container.querySelectorAll<HTMLElement>('.folio-page');
      if (pages.length === 0) return;
      const cr = container.getBoundingClientRect();
      const mid = cr.top + container.clientHeight / 2;
      let current = 0;
      for (const el of pages) {
        const r = el.getBoundingClientRect();
        // Skip pages that have not measured yet (0 height), or the last such
        // page would be picked before layout settles.
        if (r.height < 1) continue;
        if (r.top <= mid && r.bottom > mid) {
          current = Number(el.dataset.pageNumber);
          break;
        }
        if (r.bottom <= mid) current = Number(el.dataset.pageNumber);
      }
      const viewer = useViewerStore.getState();
      if (current && current !== viewer.currentPage) viewer.setCurrentPage(current);
    };
    const onScroll = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    // Capture phase catches scroll from whichever element actually scrolls,
    // since scroll events do not bubble.
    window.addEventListener('scroll', onScroll, { passive: true, capture: true });
    // Recompute when page heights arrive (they are measured asynchronously), so
    // the initial page is correct without waiting for a scroll.
    const pagesEl = container.querySelector('.folio-pages');
    const ro = pagesEl ? new ResizeObserver(onScroll) : null;
    if (pagesEl && ro) ro.observe(pagesEl);
    update();
    return () => {
      window.removeEventListener('scroll', onScroll, { capture: true });
      ro?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
    // Depend on `status`: the container only exists once the document leaves the
    // empty state, so the listener must (re)attach when that element appears.
  }, [status]);

  // Re-rasterise every page when devicePixelRatio changes — dragging the window
  // to a monitor of a different scale leaves canvases baked at the old ratio,
  // which the OS then stretches (blur). devicePixelRatio has no change event of
  // its own, so the detection lives in watchDevicePixelRatio; see there for why
  // it brackets the ratio with a range query rather than testing it for equality
  // (an equality query built from a fractional ratio may never match, which is
  // exactly the fractional-scaling case the feature exists for).
  useEffect(() => watchDevicePixelRatio(() => useViewerStore.getState().bumpRenderNonce()), []);

  // Honor scroll-to-page requests (outline clicks, page box, next/prev).
  //
  // Requests are taken off the store by hand rather than through a rendered
  // selector: taking one clears pendingScrollPage, so an effect keyed on that
  // value re-ran on its own clear and its cleanup tore the re-aim subscription
  // below down before a single measurement could arrive, which left every jump
  // sitting at the estimated offset. Keyed on `status` for the same reason as
  // the effects above: the container exists only outside the empty state.
  useEffect(() => {
    // Teardown for the request still re-aiming, if there is one.
    let endReAim: (() => void) | null = null;

    const run = (page: number) => {
      // A newer request supersedes whatever the last one was still chasing.
      endReAim?.();
      const container = containerRef.current;
      const el = container?.querySelector<HTMLElement>(`.folio-page[data-page-number="${page}"]`);
      // A request that cannot be served yet is left pending rather than
      // consumed. Opening a document straight to a page issues one in the gap
      // between the store being marked ready and React committing the pages
      // for it, and the subscription that hears it there is the one attached
      // before that commit -- with no container and no page element to scroll
      // to. Clearing at that point threw the request away, and the effect that
      // re-attached on the commit a moment later found nothing pending, so the
      // jump was lost and the reader landed on page 1. Taking it only on the
      // pass that actually scrolls leaves it there for that re-attach to find.
      if (!container || !el) return;
      useViewerStore.getState().clearPendingScroll();

      const targetTop = () => Math.max(0, el.offsetTop - 16);
      let aimedAt = targetTop();
      container.scrollTo({ top: aimedAt, behavior: 'smooth' });

      // Pages the user has never been near are laid out at an estimated height
      // until they measure themselves, so a jump deep into a long document aims
      // at where the target is currently believed to be. As those measurements
      // land the pages above it resize and the target moves, so re-aim whenever
      // it does. Reading offsetTop is deferred to the next frame because the
      // notification fires before React has committed the new heights, and
      // re-issuing a smooth scroll retargets the running animation rather than
      // restarting it.
      let raf = 0;
      const stop = subscribePageSizes(() => {
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          const want = targetTop();
          if (want === aimedAt) return;
          aimedAt = want;
          container.scrollTo({ top: want, behavior: 'smooth' });
        });
      });
      const timer = window.setTimeout(() => endReAim?.(), RE_AIM_WINDOW_MS);
      endReAim = () => {
        endReAim = null;
        stop();
        window.clearTimeout(timer);
        if (raf) cancelAnimationFrame(raf);
      };
    };

    // A request can be issued before this effect attaches (opening a document
    // straight to a page), so take whatever is already pending.
    const pending = useViewerStore.getState().pendingScrollPage;
    if (pending != null) run(pending);

    const unsubscribe = useViewerStore.subscribe((state, previous) => {
      if (state.pendingScrollPage != null && state.pendingScrollPage !== previous.pendingScrollPage)
        run(state.pendingScrollPage);
    });

    return () => {
      unsubscribe();
      endReAim?.();
    };
  }, [status]);

  // Auto-scroll (teleprompter): glide the page down, or up when the speed is
  // negative, while active. A floating point position is advanced every frame
  // and written straight to scrollTop — browsers keep sub-pixel scroll offsets
  // on HiDPI, so even a slow crawl moves smoothly instead of stepping a whole
  // pixel at a time. Speed is read live so
  // button/keyboard changes apply without restarting the loop. Panning pauses
  // it, manual scrolling is adopted, and reaching the end (or the top, when
  // scrolling up) switches it off.
  useEffect(() => {
    const container = containerRef.current;
    if (!autoScroll || !container) return;

    // Starting with no room to go the current way (scrolling up from the top,
    // or down from the end) would switch straight back off, taking the
    // controls with it before they could be used: start the way there is room.
    const startMax = container.scrollHeight - container.clientHeight;
    if (startMax > 0.5) {
      const startSpeed = useViewerStore.getState().autoScrollSpeed;
      if (startSpeed < 0 && container.scrollTop <= 0.5) {
        useViewerStore.getState().setAutoScrollSpeed(-startSpeed);
      } else if (startSpeed > 0 && container.scrollTop >= startMax - 0.5) {
        useViewerStore.getState().setAutoScrollSpeed(-startSpeed);
      }
    }

    let raf = 0;
    let last = 0;
    let pos = container.scrollTop; // float scroll position we own between frames
    const step = (ts: number) => {
      if (last === 0) last = ts;
      // Clamp dt so a dropped/backgrounded frame doesn't lurch the page.
      const dt = Math.min((ts - last) / 1000, 0.05);
      last = ts;
      // Hold position while the user is actively panning the page by hand, or
      // while auto-scroll is paused.
      const paused = useViewerStore.getState().autoScrollPaused;
      const maxTop = container.scrollHeight - container.clientHeight;
      // Nothing to scroll (the document fits the viewport): idle without
      // advancing or spuriously announcing the end. Stays armed, so it starts
      // gliding if the content later overflows (e.g. the user zooms in).
      if (!panRef.current && !paused && dt > 0 && maxTop > 0.5) {
        // If the user scrolled by hand (wheel, keys), adopt that position.
        if (Math.abs(container.scrollTop - pos) > 2) pos = container.scrollTop;
        // Signed: negative scrolls up.
        const speed = useViewerStore.getState().autoScrollSpeed;
        pos = Math.min(maxTop, Math.max(0, pos + speed * dt));
        container.scrollTop = pos;
        if (speed > 0 && pos >= maxTop - 0.5) {
          useViewerStore.getState().setAutoScroll(false);
          announce('Auto-scroll reached the end');
          return;
        }
        if (speed < 0 && pos <= 0.5) {
          useViewerStore.getState().setAutoScroll(false);
          announce('Auto-scroll reached the top');
          return;
        }
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);

    // While auto-scrolling, keep speed control and stop on the keyboard.
    const onKey = (e: KeyboardEvent) => {
      // Don't steal keys the command dispatcher already handled (it runs first
      // and preventDefaults its matches), and never fire on a modifier combo —
      // otherwise Ctrl/Cmd+= and Ctrl/Cmd+- would zoom *and* change speed.
      if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
      // Don't steal keys while the user is typing in a field (find box, page box).
      const el = e.target as Element | null;
      if (el?.closest('input, textarea, select, [contenteditable="true"]')) return;
      // Open menus (menu bar, toolbar, context menu) own their arrow keys.
      if (el?.closest('[role="menu"]')) return;
      // Space pauses and resumes, teleprompter style. On a focused button Space
      // is that button's own click, so leave it alone there.
      if (e.key === ' ' && !el?.closest('button, a, [role="button"]')) {
        // Holding Space repeats keydown: only the first press toggles, or a
        // held press would pause and resume again with the key repeat.
        e.preventDefault();
        if (e.repeat) return;
        useViewerStore.getState().toggleAutoScrollPaused();
        announce(
          useViewerStore.getState().autoScrollPaused ? 'Auto-scroll paused' : 'Auto-scroll playing',
        );
      } else if (e.key === 'Escape') {
        useViewerStore.getState().setAutoScroll(false);
        announce('Auto-scroll off');
        e.preventDefault();
      } else if (e.key === 'ArrowUp' || e.key === '+' || e.key === '=') {
        useViewerStore.getState().adjustAutoScrollSpeed(1.3);
        announceSpeed();
        e.preventDefault();
      } else if (e.key === 'ArrowDown' || e.key === '-' || e.key === '_') {
        useViewerStore.getState().adjustAutoScrollSpeed(1 / 1.3);
        announceSpeed();
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKey);

    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener('keydown', onKey);
    };
  }, [autoScroll]);

  // Pan the document by dragging: the hand tool with the left button, or the
  // middle button in any mode (like Acrobat / browsers). Interactive overlays
  // keep their own drag behavior; everything else pans.
  const onPanStart = (e: React.PointerEvent<HTMLDivElement>) => {
    const handLeft = handMode && e.button === 0;
    const middle = e.button === 1;
    if (!handLeft && !middle) return;
    const target = e.target as Element;
    if (target.closest('input, textarea, button, a, [data-pan-exclude]')) {
      return;
    }
    const container = containerRef.current;
    if (!container) return;
    e.preventDefault();
    // preventDefault suppresses the browser's focus-on-mousedown, which would
    // otherwise leave the scroll keys dead after a pan.
    container.focus({ preventScroll: true });
    panRef.current = {
      x: e.clientX,
      y: e.clientY,
      left: container.scrollLeft,
      top: container.scrollTop,
    };
    container.classList.add('is-grabbing');
    container.setPointerCapture(e.pointerId);
  };
  const onPanMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pan = panRef.current;
    const container = containerRef.current;
    if (!pan || !container) return;
    container.scrollLeft = pan.left - (e.clientX - pan.x);
    container.scrollTop = pan.top - (e.clientY - pan.y);
  };
  const onPanEnd = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!panRef.current) return;
    panRef.current = null;
    const container = containerRef.current;
    if (!container) return;
    container.classList.remove('is-grabbing');
    try {
      container.releasePointerCapture(e.pointerId);
    } catch {
      /* capture may already be released */
    }
  };

  // Suppress the browser's middle-click autoscroll widget so our middle-button
  // pan (onPanStart) takes over instead. preventDefault must happen on mousedown
  // for the pointer button; the pointerdown handler above starts the actual pan.
  const onMouseDownCapture = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button === 1) e.preventDefault();
  };

  // Acrobat-style right-click menu. Leave editable targets (note editor, inputs)
  // to the native menu so copy/paste there still works.
  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    const target = e.target as Element;
    if (target.closest(NATIVE_CONTEXT_MENU_TARGETS)) return;
    e.preventDefault();
    const selectionText = window.getSelection()?.toString() ?? '';

    // Where the click landed on the page, in the page element's own CSS pixels,
    // which is what the viewport converts into PDF user space.
    const pageEl = target.closest<HTMLElement>('.folio-page');
    const pageNumber = Number(pageEl?.dataset.pageNumber ?? 0);
    // Opened immediately, with no target: preventDefault has already
    // suppressed the native menu, so this cannot wait on a resolve (a page
    // viewport plus link/text lookups, a worker round trip on a cold cache)
    // without leaving the user with neither menu for that whole window. The
    // address row, if there is one, is filled in once it lands.
    openContextMenu(e.clientX, e.clientY, selectionText);
    if (!pageEl || !pageNumber) return;

    const box = pageEl.getBoundingClientRect();
    const cssX = e.clientX - box.left;
    const cssY = e.clientY - box.top;
    const mine = (contextMenuGeneration.current += 1);
    void copyTargetAt(pageNumber, cssX, cssY, getPageScale(pageNumber)).then(
      (hit) => {
        if (mine === contextMenuGeneration.current) setContextMenuTarget(hit?.target ?? null);
      },
      () => {
        // copyTargetAt never throws; this only guards against an unhandled
        // rejection if that contract is ever broken.
      },
    );
  };

  if (status === 'empty') return <EmptyState />;
  if (status === 'error') {
    return (
      <div className="folio-viewer-message" role="alert">
        Could not open document{error ? `: ${error}` : ''}.
      </div>
    );
  }

  return (
    <div
      ref={containerRef}
      className={`folio-viewer${handMode ? ' is-hand' : ''}${autoScroll ? ' is-autoscroll' : ''}`}
      role="region"
      aria-label="Document pages"
      aria-busy={status === 'loading'}
      onMouseDownCapture={onMouseDownCapture}
      onPointerDown={onPanStart}
      onPointerMove={(e) => {
        onPanMove(e);
        addressHover.onPointerMove(e);
      }}
      onPointerLeave={addressHover.onPointerLeave}
      onPointerUp={onPanEnd}
      onLostPointerCapture={onPanEnd}
      onContextMenu={onContextMenu}
      // A scrollable region must be keyboard focusable so it can be scrolled
      // with the arrow keys (WCAG 2.1.1).
      // eslint-disable-next-line jsx-a11y-x/no-noninteractive-tabindex
      tabIndex={0}
    >
      {status === 'loading' && <div className="folio-viewer-message">Opening document…</div>}
      <FitScaleSync />
      <div className="folio-pages">
        {Array.from({ length: numPages }, (_, i) => i + 1).map((pageNumber) => (
          <Page key={`${fingerprint}-${pageNumber}`} pageNumber={pageNumber} />
        ))}
        <AddressHint />
      </div>
    </div>
  );
}
