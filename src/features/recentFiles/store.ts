import { create } from 'zustand';

import { isResumablePath } from '@/features/updates/resumeAfterUpdate';

/**
 * The documents opened most recently from disk, newest first, for the File
 * menu and the start screen. Paths only: the name is the path's last segment,
 * so there is nothing to drift out of step with the file.
 *
 * Unlike the per-file reading positions this list is keyed by readable paths,
 * because reopening needs them; that is the whole point of it, and why it is
 * capped short and can be cleared from the File menu.
 */
const KEY = 'folio.recentDocuments';
const VERSION = 1;
export const MAX_RECENT_DOCUMENTS = 8;
/** Longer than any real path; a guard against a corrupted or hostile value. */
const MAX_PATH = 4096;

export interface RecentDocument {
  path: string;
  /** The file name, for display. */
  name: string;
  /** The containing folder, for display and to tell same-named files apart. */
  folder: string;
}

function isValidPath(path: unknown): path is string {
  // The same rule the update resume and Continue apply: a path that is not
  // safe to hand to the file read later is not written now, and not trusted
  // on the way back.
  return typeof path === 'string' && path.length <= MAX_PATH && isResumablePath(path);
}

/** Windows paths compare case-insensitively and with either slash. */
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => (/^[a-z]:/i.test(p) ? p.replace(/\//g, '\\').toLowerCase() : p);
  return norm(a) === norm(b);
}

export function describeRecent(path: string): RecentDocument {
  const cut = Math.max(path.lastIndexOf('\\'), path.lastIndexOf('/'));
  return { path, name: path.slice(cut + 1), folder: path.slice(0, Math.max(cut, 0)) };
}

function sanitize(raw: unknown): string[] {
  if (typeof raw !== 'object' || raw === null) return [];
  const { v, paths } = raw as Record<string, unknown>;
  if (v !== VERSION || !Array.isArray(paths)) return [];
  const out: string[] = [];
  for (const path of paths) {
    if (!isValidPath(path) || out.some((p) => samePath(p, path))) continue;
    out.push(path);
    if (out.length === MAX_RECENT_DOCUMENTS) break;
  }
  return out;
}

function load(): string[] {
  try {
    const raw = localStorage.getItem(KEY);
    return raw ? sanitize(JSON.parse(raw)) : [];
  } catch {
    return [];
  }
}

function save(paths: string[]): void {
  try {
    if (paths.length === 0) localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, JSON.stringify({ v: VERSION, paths }));
  } catch {
    // Storage disabled or full. The list is a convenience; losing it is fine.
  }
}

interface RecentDocumentsState {
  /** Newest first. */
  paths: string[];
  /** Move (or add) a path to the front. Ignores a path that fails validation. */
  remember(path: string): void;
  /** Drop a path, e.g. one that no longer opens. */
  forget(path: string): void;
  clear(): void;
}

export const useRecentDocumentsStore = create<RecentDocumentsState>((set, get) => ({
  paths: load(),
  remember(path) {
    if (!isValidPath(path)) return;
    const paths = [path, ...get().paths.filter((p) => !samePath(p, path))].slice(
      0,
      MAX_RECENT_DOCUMENTS,
    );
    save(paths);
    set({ paths });
  },
  forget(path) {
    const paths = get().paths.filter((p) => !samePath(p, path));
    save(paths);
    set({ paths });
  },
  clear() {
    save([]);
    set({ paths: [] });
  },
}));

/** Re-read storage, for tests that seed it after the store was created. */
export function reloadRecentDocuments(): void {
  useRecentDocumentsStore.setState({ paths: load() });
}

export { samePath as isSameDocumentPath };
