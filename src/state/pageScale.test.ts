import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// Portrait letter everywhere except page 2, a landscape sheet twice as wide.
const SIZES: Record<number, { width: number; height: number }> = {
  2: { width: 1224, height: 792 },
};
const PORTRAIT = { width: 612, height: 792 };

vi.mock('@/core/pdf/index', () => ({
  getEngine: () => ({
    getPageDimensions: async (pageNumber: number) => SIZES[pageNumber] ?? PORTRAIT,
  }),
}));

import { measurePage, primePageSizeEstimate, resetPageSizes } from '@/core/pdf/pageSizes';

import { fitScale, getPageScale, syncFitScale } from './pageScale';
import { MAX_SCALE, MIN_SCALE, useViewerStore } from './viewerStore';

/** Let the mocked engine promise and its `.then` settle. */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe('fitScale', () => {
  it('fits the width of the page it is given', () => {
    expect(fitScale('width', PORTRAIT, { width: 918, height: 400 })).toBe(1.5);
    expect(fitScale('width', SIZES[2], { width: 918, height: 400 })).toBe(0.75);
  });

  it('fits the whole page, whichever side is the tight one', () => {
    // Height is the limit for a portrait page in a wide box...
    expect(fitScale('page', PORTRAIT, { width: 1224, height: 396 })).toBe(0.5);
    // ...and width for a landscape page in the same box.
    expect(fitScale('page', { width: 2448, height: 396 }, { width: 1224, height: 396 })).toBe(0.5);
  });

  it('stays inside the zoom range', () => {
    expect(fitScale('width', PORTRAIT, { width: 10, height: 10 })).toBe(MIN_SCALE);
    expect(fitScale('width', PORTRAIT, { width: 100000, height: 10 })).toBe(MAX_SCALE);
  });

  it('has no answer for a box with no room or a page with no size', () => {
    expect(fitScale('width', PORTRAIT, { width: 0, height: 600 })).toBeNull();
    expect(fitScale('page', PORTRAIT, { width: 600, height: 0 })).toBeNull();
    expect(fitScale('width', { width: 0, height: 0 }, { width: 0, height: 0 })).toBeNull();
    expect(fitScale('width', { width: 0, height: 792 }, { width: 600, height: 600 })).toBeNull();
  });
});

describe('page scale', () => {
  beforeEach(async () => {
    resetPageSizes();
    primePageSizeEstimate(PORTRAIT);
    measurePage(2);
    await settle();
    useViewerStore.setState({ fitBox: { width: 612, height: 396 } });
  });

  afterEach(() => {
    useViewerStore.getState().reset();
    useViewerStore.setState({ fitBox: null });
    resetPageSizes();
  });

  it('fits each page to the width on its own', () => {
    useViewerStore.getState().setFitMode('width');

    expect(getPageScale(1)).toBe(1);
    expect(getPageScale(2)).toBe(0.5);
    // Not measured yet: laid out from the page 1 estimate until it is.
    expect(getPageScale(3)).toBe(1);
  });

  it('fits each whole page on its own', () => {
    useViewerStore.getState().setFitMode('page');

    expect(getPageScale(1)).toBe(0.5);
    expect(getPageScale(2)).toBe(0.5);
    useViewerStore.setState({ fitBox: { width: 612, height: 792 } });
    expect(getPageScale(1)).toBe(1);
    expect(getPageScale(2)).toBe(0.5);
  });

  it('draws every page at the one scale once the zoom is hand-picked', () => {
    useViewerStore.getState().setScale(1.25);

    expect(getPageScale(1)).toBe(1.25);
    expect(getPageScale(2)).toBe(1.25);
  });

  it('falls back to the store scale until the viewer has been measured', () => {
    useViewerStore.setState({ fitMode: 'width', fitBox: null, scale: 1.2 });

    expect(getPageScale(2)).toBe(1.2);
  });

  it('keeps the store scale at the current page in a fit mode', () => {
    useViewerStore.setState({ fitMode: 'width', currentPage: 1 });
    syncFitScale();
    expect(useViewerStore.getState().scale).toBe(1);

    useViewerStore.setState({ currentPage: 2 });
    syncFitScale();
    expect(useViewerStore.getState()).toMatchObject({ scale: 0.5, fitMode: 'width' });
  });

  it('leaves a hand-picked zoom alone', () => {
    useViewerStore.getState().setScale(3);
    useViewerStore.setState({ currentPage: 2 });
    syncFitScale();

    expect(useViewerStore.getState()).toMatchObject({ scale: 3, fitMode: 'custom' });
  });

  it('does not notify when the scale would not change', () => {
    useViewerStore.setState({ fitMode: 'width', currentPage: 1 });
    syncFitScale();
    const listener = vi.fn();
    const unsubscribe = useViewerStore.subscribe(listener);
    syncFitScale();
    unsubscribe();

    expect(listener).not.toHaveBeenCalled();
  });
});

describe('setFitBox', () => {
  afterEach(() => {
    useViewerStore.setState({ fitBox: null });
  });

  it('keeps the same object when the size has not changed', () => {
    useViewerStore.getState().setFitBox({ width: 800, height: 600 });
    const first = useViewerStore.getState().fitBox;
    useViewerStore.getState().setFitBox({ width: 800, height: 600 });
    expect(useViewerStore.getState().fitBox).toBe(first);

    useViewerStore.getState().setFitBox({ width: 801, height: 600 });
    expect(useViewerStore.getState().fitBox).toEqual({ width: 801, height: 600 });
  });
});
