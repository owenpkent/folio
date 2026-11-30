import { clearLastDocument, readLastDocument } from '@/features/readingPosition';
import { isSameDocumentPath, useRecentDocumentsStore } from '@/features/recentFiles';

import { openPath } from './openFromLaunch';

/**
 * Reopen a document Folio offered by path: a recent file, or the start
 * screen's Continue. openPath reports a failure the way every other open does
 * (a toast). A file that no longer opens (moved, deleted, a drive that is not
 * plugged in) is not worth offering again, so it leaves both lists.
 *
 * @returns Whether the document is now open.
 */
export async function openRecentDocument(path: string): Promise<boolean> {
  if (await openPath(path)) return true;
  useRecentDocumentsStore.getState().forget(path);
  const last = readLastDocument();
  if (last && isSameDocumentPath(last.path, path)) clearLastDocument();
  return false;
}
