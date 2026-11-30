import { useEffect, useState, type DragEvent } from 'react';

import { announce } from '@/a11y/announcer';
import { commandRegistry } from '@/commands';
import { Button, pushToast } from '@/components/common';
import { describeUnreadable, isTauri, readFileBatch } from '@/core/document/openDocument';
import { openRecentDocument } from '@/features/fileopen/openRecent';
import { onLastDocumentCleared, readLastDocument } from '@/features/readingPosition';
import {
  describeRecent,
  isSameDocumentPath,
  useRecentDocumentsStore,
} from '@/features/recentFiles';
import { openDocumentViaPicker, openDroppedPdfs } from '@/state/actions';
import { useDocumentStore } from '@/state/documentStore';

/**
 * Shown when no document is open: a splash screen with the Folio brand and,
 * once startup file handling has settled, the open-a-document controls. While
 * `booting` (the OS may still hand us a launch file) only the brand shows, so
 * double-clicking a PDF never flashes the open UI before the document loads.
 */
export function EmptyState() {
  const booting = useDocumentStore((s) => s.booting);
  const [dragging, setDragging] = useState(false);
  // Read once: the note changes only while a document is open, never under
  // this screen. Desktop only, because the note is a path to reopen from disk.
  const [last, setLast] = useState(() => (isTauri() ? readLastDocument() : null));

  // Cleared from anywhere (a File-menu reopen of the same file that failed):
  // stop offering it here too.
  useEffect(() => onLastDocumentCleared(() => setLast(null)), []);
  // Live, so a file that fails to open drops out of the list at once.
  const recentPaths = useRecentDocumentsStore((st) => st.paths);
  // Continue already offers the last document; the list is the ones before it.
  const recents = isTauri()
    ? recentPaths
        .filter((path) => !last || !isSameDocumentPath(path, last.path))
        .map(describeRecent)
    : [];

  const onContinue = async () => {
    if (!last) return;
    // The remembered position is applied by the load itself.
    // The button names the page, so clicking it goes there: no offer.
    if (!(await openRecentDocument(last.path, { resume: true }))) setLast(null);
  };

  const onDrop = async (e: DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files ?? []).filter(
      (file) => file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf'),
    );
    if (files.length === 0) return;
    // Same dispatch point the Tauri native drop listener uses (App.tsx): one
    // PDF opens normally, two or more open the combine modal. Kept in sync
    // here rather than re-implemented, and guarded the same way -- a file
    // that fails to read must not drop the rest on the floor, which is what
    // Promise.all did here until readFileBatch replaced it.
    try {
      const { sources, failed } = await readFileBatch(files);
      if (failed.length > 0) {
        const message = describeUnreadable(failed);
        pushToast(message, 'error');
        announce(message, true);
      }
      if (sources.length > 0) await openDroppedPdfs(sources);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not read the file';
      pushToast(`Could not open: ${message}`, 'error');
      announce(`Could not open the dropped file: ${message}`, true);
    }
  };

  return (
    <div
      className={`folio-empty${dragging ? ' is-dragging' : ''}`}
      onDragOver={(e) => {
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <div className="folio-empty__card">
        <svg
          className="folio-empty__logo"
          viewBox="0 0 48 48"
          role="img"
          aria-hidden="true"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinejoin="round"
          strokeLinecap="round"
        >
          <path d="M10 6h20l8 8v28H10Z" />
          <path d="M30 6v8h8" />
          <path d="M17 22h14M17 29h14M17 36h9" />
        </svg>
        <h1 className="folio-empty__title">Folio</h1>
        <p className="folio-empty__subtitle">A world-class, open-source PDF viewer</p>
        {!booting && (
          <div className="folio-empty__actions">
            {last && (
              <Button variant="primary" className="folio-empty__continue" onClick={onContinue}>
                Continue: {last.name}, page {last.page}
              </Button>
            )}
            <Button variant={last ? 'ghost' : 'primary'} onClick={() => openDocumentViaPicker()}>
              Open document…
            </Button>
            {recents.length > 0 && (
              <nav className="folio-empty__recent" aria-labelledby="folio-empty-recent-heading">
                <h2 id="folio-empty-recent-heading" className="folio-empty__recent-heading">
                  Recent
                </h2>
                <ul className="folio-empty__recent-list">
                  {recents.map((recent) => (
                    <li key={recent.path}>
                      <button
                        type="button"
                        className="folio-empty__recent-item"
                        title={recent.path}
                        onClick={() => void openRecentDocument(recent.path)}
                      >
                        <span className="folio-empty__recent-name">{recent.name}</span>
                        <span className="folio-empty__recent-folder">{recent.folder}</span>
                      </button>
                    </li>
                  ))}
                </ul>
              </nav>
            )}
            <p className="folio-empty__hint">
              Drag a PDF here, or press <kbd>Ctrl/Cmd&nbsp;+&nbsp;O</kbd>
            </p>
            {isTauri() && (
              <Button
                variant="ghost"
                className="folio-empty__default"
                onClick={() => commandRegistry.execute('file.setDefaultViewer')}
              >
                Make Folio your default PDF viewer
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
