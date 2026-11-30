import { clearLastDocument, readLastDocument } from '@/features/readingPosition';
import { isSameDocumentPath, useRecentDocumentsStore } from '@/features/recentFiles';

import { openPath } from './openFromLaunch';

/**
 * Reopen a document Folio offered by path: a recent file, or the start
 * screen's Continue. openPath reports a failure the way every other open does
 * (a toast). A file that no longer opens (moved, deleted, a drive that is not
 * plugged in) is not worth offering again, so it leaves both lists. One that
 * was not tried, because another open or edit held the document, stays.
 *
 * @param resume Go straight back to the remembered page (Continue) rather
 *   than offering it (a recent file).
 * @returns Whether the document is now open.
 */
export async function openRecentDocument(
  path: string,
  { resume = false }: { resume?: boolean } = {},
): Promise<boolean> {
  const result = await openPath(path, { resume });
  if (result === 'opened') return true;
  // Refused because another change held the document: the file is fine, and
  // the reader can try again in a moment.
  if (result === 'busy') return false;
  useRecentDocumentsStore.getState().forget(path);
  const last = readLastDocument();
  if (last && isSameDocumentPath(last.path, path)) clearLastDocument();
  return false;
}
