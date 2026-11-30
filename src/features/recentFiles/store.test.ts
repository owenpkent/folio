import { beforeEach, describe, expect, it } from 'vitest';

import {
  describeRecent,
  MAX_RECENT_DOCUMENTS,
  recentLabels,
  reloadRecentDocuments,
  useRecentDocumentsStore,
} from './store';

const KEY = 'folio.recentDocuments';
const store = () => useRecentDocumentsStore.getState();

describe('recent documents', () => {
  beforeEach(() => {
    localStorage.clear();
    reloadRecentDocuments();
  });

  it('puts the newest first and persists it', () => {
    store().remember('C:\\docs\\a.pdf');
    store().remember('C:\\docs\\b.pdf');
    expect(store().paths).toEqual(['C:\\docs\\b.pdf', 'C:\\docs\\a.pdf']);
    reloadRecentDocuments();
    expect(store().paths).toEqual(['C:\\docs\\b.pdf', 'C:\\docs\\a.pdf']);
  });

  it('moves a reopened file to the front, matching Windows paths case-insensitively', () => {
    store().remember('C:\\docs\\a.pdf');
    store().remember('C:\\docs\\b.pdf');
    store().remember('c:/Docs/A.pdf');
    expect(store().paths).toEqual(['c:/Docs/A.pdf', 'C:\\docs\\b.pdf']);
  });

  it('keeps POSIX paths case-sensitive', () => {
    store().remember('/home/u/a.pdf');
    store().remember('/home/u/A.pdf');
    expect(store().paths).toHaveLength(2);
  });

  it(`keeps at most ${MAX_RECENT_DOCUMENTS}`, () => {
    for (let i = 0; i < MAX_RECENT_DOCUMENTS + 3; i++) store().remember(`/d/${i}.pdf`);
    expect(store().paths).toHaveLength(MAX_RECENT_DOCUMENTS);
    expect(store().paths[0]).toBe(`/d/${MAX_RECENT_DOCUMENTS + 2}.pdf`);
  });

  it('ignores paths it would not reopen', () => {
    store().remember('\\\\server\\share\\a.pdf');
    store().remember('relative.pdf');
    store().remember('C:\\docs\\notes.txt');
    expect(store().paths).toEqual([]);
  });

  it('forgets one path, and clears all of them', () => {
    store().remember('/d/a.pdf');
    store().remember('/d/b.pdf');
    store().forget('/d/a.pdf');
    expect(store().paths).toEqual(['/d/b.pdf']);
    store().clear();
    expect(store().paths).toEqual([]);
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it('drops invalid stored entries and unknown versions', () => {
    localStorage.setItem(
      KEY,
      JSON.stringify({ v: 1, paths: ['/d/a.pdf', 42, '\\\\evil\\x.pdf', '/d/a.pdf', '/d/b.pdf'] }),
    );
    reloadRecentDocuments();
    expect(store().paths).toEqual(['/d/a.pdf', '/d/b.pdf']);
    localStorage.setItem(KEY, JSON.stringify({ v: 2, paths: ['/d/a.pdf'] }));
    reloadRecentDocuments();
    expect(store().paths).toEqual([]);
    localStorage.setItem(KEY, '{not json');
    reloadRecentDocuments();
    expect(store().paths).toEqual([]);
  });

  it('splits a path into name and folder', () => {
    expect(describeRecent('C:\\docs\\tax\\return.pdf')).toEqual({
      path: 'C:\\docs\\tax\\return.pdf',
      name: 'return.pdf',
      folder: 'C:\\docs\\tax',
    });
    expect(describeRecent('/home/u/a.pdf').folder).toBe('/home/u');
  });

  it('keeps a backslash in a POSIX file name', () => {
    expect(describeRecent('/docs/2025\\tax.pdf')).toMatchObject({
      name: '2025\\tax.pdf',
      folder: '/docs',
    });
    expect(describeRecent('/docs/2025/tax.pdf')).toMatchObject({
      name: 'tax.pdf',
      folder: '/docs/2025',
    });
    expect(recentLabels(['/docs/2025\\tax.pdf', '/docs/2025/tax.pdf'])).toEqual([
      '2025\\tax.pdf',
      'tax.pdf',
    ]);
  });

  it('labels same-named files by the fewest folders that tell them apart', () => {
    expect(
      recentLabels([
        'C:\\a\\x\\2025\\invoice.pdf',
        'C:\\a\\y\\2025\\invoice.pdf',
        'C:\\a\\x\\2026\\invoice.pdf',
        'C:\\a\\report.pdf',
      ]),
    ).toEqual([
      'invoice.pdf (x\\2025)',
      'invoice.pdf (y\\2025)',
      'invoice.pdf (2026)',
      'report.pdf',
    ]);
  });
});
