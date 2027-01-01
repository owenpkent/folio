import { useSyncExternalStore } from 'react';

import { getIntrinsicSize, subscribePageSizes } from '@/core/pdf/pageSizes';
import type { PageDimensions } from '@/core/pdf/types';

import { clampScale, useViewerStore, type FitBox, type FitMode } from './viewerStore';

/**
 * The scale each page is drawn at.
 *
 * At a hand-picked zoom that is one number for the whole document. In a fit
 * mode it is not: "fit width" means this page's width fills the viewer, so a
 * landscape sheet in a portrait document gets a smaller scale than its
 * neighbours, and every page ends up exactly as wide as the viewer. Fitting
 * everything from page 1 (what this replaced) left any wider page running off
 * the side, behind a horizontal scrollbar, in the one mode whose promise is
 * that there is none.
 *
 * `scale` in the viewer store stays the single number the zoom readout and the
 * zoom steps work from: in a fit mode the viewer keeps it at the current
 * page's scale.
 */

/** The scale at which a page of this size fits the box, or null if unknowable. */
export function fitScale(
  mode: Exclude<FitMode, 'custom'>,
  page: PageDimensions,
  box: FitBox,
): number | null {
  const byWidth = box.width / page.width;
  const next = mode === 'width' ? byWidth : Math.min(byWidth, box.height / page.height);
  // A box with no room (the viewer is hidden or not laid out yet) and a page
  // with no size both have no fit. Clamping those would shrink every page to
  // the minimum zoom, or put NaN into the layout; the caller keeps the scale
  // it already has.
  return Number.isFinite(next) && next > 0 ? clampScale(next) : null;
}

interface ScaleInputs {
  scale: number;
  fitMode: FitMode;
  fitBox: FitBox | null;
}

function scaleFor(state: ScaleInputs, size: PageDimensions | null): number {
  if (state.fitMode === 'custom' || !state.fitBox || !size) return state.scale;
  return fitScale(state.fitMode, size, state.fitBox) ?? state.scale;
}

/** The scale a page is drawn at right now. For event handlers; see the hook. */
export function getPageScale(pageNumber: number): number {
  return scaleFor(useViewerStore.getState(), getIntrinsicSize(pageNumber));
}

/**
 * The scale a page is drawn at, as a subscription.
 *
 * The selector returns a number, so a page only re-renders when its own scale
 * moves. In a fit mode that leaves every page untouched when the store's
 * `scale` follows the reader from one page size to another.
 */
export function usePageScale(pageNumber: number): number {
  const size = useSyncExternalStore(subscribePageSizes, () => getIntrinsicSize(pageNumber));
  return useViewerStore((s) => scaleFor(s, size));
}

/**
 * Bring the store's `scale` to the current page's, in a fit mode. A no-op at a
 * custom zoom, and whenever the number would not change.
 */
export function syncFitScale(): void {
  const state = useViewerStore.getState();
  if (state.fitMode === 'custom') return;
  const next = scaleFor(state, getIntrinsicSize(state.currentPage));
  // Straight into the store, not setScale: that would flip the mode to custom.
  if (next !== state.scale) useViewerStore.setState({ scale: next });
}
