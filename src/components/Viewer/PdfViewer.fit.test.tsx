import { act, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type * as PdfCore from '@/core/pdf';

// A portrait document with one landscape sheet, twice as wide, at page 2.
const PORTRAIT = { width: 612, height: 792 };
const LANDSCAPE = { width: 1224, height: 792 };

vi.mock('@/core/pdf', async (orig) => {
  const actual = (await orig()) as typeof PdfCore;
  return {
    ...actual,
    getEngine: () => ({
      getPageDimensions: async (pageNumber: number) => (pageNumber === 2 ? LANDSCAPE : PORTRAIT),
    }),
  };
});

// Stands in for the real page, keeping the one thing these tests are about:
// the scale the page would be drawn at, and the width that gives it.
vi.mock('./Page', async () => {
  const { usePageScale } = await import('@/state/pageScale');
  const { getIntrinsicSize } = await import('@/core/pdf/pageSizes');
  return {
    Page: ({ pageNumber }: { pageNumber: number }) => {
      const scale = usePageScale(pageNumber);
      const size = getIntrinsicSize(pageNumber);
      return (
        <div
          className="folio-page"
          data-page-number={pageNumber}
          data-scale={scale}
          data-width={size ? size.width * scale : ''}
        />
      );
    },
  };
});

import { measurePage, resetPageSizes } from '@/core/pdf/pageSizes';
import { useDocumentStore } from '@/state/documentStore';
import { useViewerStore } from '@/state/viewerStore';

import { PdfViewer } from './PdfViewer';

/** Let the mocked engine promises and their `.then`s settle. */
const settle = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

describe('PdfViewer fit modes', () => {
  // jsdom lays nothing out, so the scroller's size is whatever this says.
  let viewerSize = { width: 612, height: 396 };
  let resizeCallbacks: (() => void)[] = [];

  function pageAttr(container: HTMLElement, pageNumber: number, name: string): number {
    const el = container.querySelector(`.folio-page[data-page-number="${pageNumber}"]`);
    return Number(el?.getAttribute(name));
  }

  function resizeTo(width: number, height: number): void {
    viewerSize = { width, height };
    act(() => {
      for (const callback of resizeCallbacks) callback();
    });
  }

  beforeEach(() => {
    viewerSize = { width: 612, height: 396 };
    resizeCallbacks = [];
    vi.stubGlobal(
      'ResizeObserver',
      class {
        private readonly callback: () => void;
        constructor(callback: () => void) {
          this.callback = callback;
        }
        observe(): void {
          resizeCallbacks.push(this.callback);
        }
        unobserve(): void {}
        disconnect(): void {
          resizeCallbacks = resizeCallbacks.filter((c) => c !== this.callback);
        }
      },
    );
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('folio-viewer') ? viewerSize.width : 0;
    });
    vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockImplementation(function (
      this: HTMLElement,
    ) {
      return this.classList.contains('folio-viewer') ? viewerSize.height : 0;
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    useDocumentStore.getState().reset();
    useViewerStore.getState().reset();
    useViewerStore.setState({ fitBox: null });
    resetPageSizes();
  });

  /** Open the three-page document with page 2 already measured. */
  async function open() {
    useDocumentStore.setState({ status: 'ready' });
    useViewerStore.setState({ numPages: 3 });
    const view = render(<PdfViewer />);
    await settle();
    act(() => measurePage(2));
    await settle();
    return view;
  }

  it('fits every page to the width on its own', async () => {
    const { container } = await open();

    expect(pageAttr(container, 1, 'data-scale')).toBe(1);
    expect(pageAttr(container, 2, 'data-scale')).toBe(0.5);
    // Every page ends up exactly as wide as the viewer: nothing runs off the
    // side, which sizing all of them from page 1 did to the landscape sheet.
    for (const page of [1, 2, 3]) expect(pageAttr(container, page, 'data-width')).toBe(612);
  });

  it('shows the current page’s zoom, and zooms from it', async () => {
    await open();
    expect(useViewerStore.getState().scale).toBe(1);

    act(() => useViewerStore.getState().setCurrentPage(2));
    expect(useViewerStore.getState()).toMatchObject({ scale: 0.5, fitMode: 'width' });

    // One step in from the landscape page's 50% is 75%, for every page.
    act(() => useViewerStore.getState().zoomIn());
    expect(useViewerStore.getState()).toMatchObject({ scale: 0.75, fitMode: 'custom' });
  });

  it('draws every page at one scale once the zoom is hand-picked', async () => {
    const { container } = await open();

    act(() => useViewerStore.getState().setScale(2));

    for (const page of [1, 2, 3]) expect(pageAttr(container, page, 'data-scale')).toBe(2);
  });

  it('fits each whole page in fit-page mode', async () => {
    const { container } = await open();

    act(() => useViewerStore.getState().setFitMode('page'));

    // 396 tall: height limits the portrait pages, and the landscape one too
    // (612 / 1224 and 396 / 792 are both a half).
    for (const page of [1, 2, 3]) expect(pageAttr(container, page, 'data-scale')).toBe(0.5);

    resizeTo(612, 792);
    expect(pageAttr(container, 1, 'data-scale')).toBe(1);
    expect(pageAttr(container, 2, 'data-scale')).toBe(0.5);
  });

  it('refits every page when the viewer is resized', async () => {
    const { container } = await open();

    resizeTo(1224, 396);

    expect(pageAttr(container, 1, 'data-scale')).toBe(2);
    expect(pageAttr(container, 2, 'data-scale')).toBe(1);
    expect(useViewerStore.getState().scale).toBe(2);
  });

  it('follows a resize in a session that started with no document open', async () => {
    // The scroller does not exist in the empty state, so whatever watches its
    // size has to attach when it appears, not once on mount.
    const view = render(<PdfViewer />);
    expect(view.container.querySelector('.folio-viewer')).toBeNull();

    act(() => {
      useDocumentStore.setState({ status: 'ready' });
      useViewerStore.setState({ numPages: 3 });
    });
    await settle();
    expect(pageAttr(view.container, 1, 'data-scale')).toBe(1);

    resizeTo(306, 396);
    expect(pageAttr(view.container, 1, 'data-scale')).toBe(0.5);
  });
});
