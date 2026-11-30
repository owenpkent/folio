import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OpenDocument from '@/core/document/openDocument';

const tauri = vi.hoisted(() => ({ value: true }));
vi.mock('@/core/document/openDocument', async (orig) => ({
  ...(await orig<typeof OpenDocument>()),
  isTauri: () => tauri.value,
}));
const openPath = vi.hoisted(() => vi.fn());
vi.mock('@/features/fileopen/openFromLaunch', () => ({ openPath }));

import { writeLastDocument } from '@/features/readingPosition/lastDocument';
import { reloadRecentDocuments, useRecentDocumentsStore } from '@/features/recentFiles';
import { useDocumentStore } from '@/state/documentStore';

import { EmptyState } from './EmptyState';

const recentList = () => screen.getByRole('navigation', { name: 'Recent' });

describe('EmptyState recent files', () => {
  beforeEach(() => {
    localStorage.clear();
    reloadRecentDocuments();
    tauri.value = true;
    openPath.mockReset();
    useDocumentStore.setState({ booting: false });
  });
  afterEach(cleanup);

  it('lists recent files with their folders, leaving out the one Continue offers', () => {
    const store = useRecentDocumentsStore.getState();
    store.remember('C:\\docs\\old.pdf');
    store.remember('C:\\docs\\statement.pdf');
    writeLastDocument({ path: 'C:\\docs\\statement.pdf', name: 'statement.pdf', page: 3 });
    render(<EmptyState />);
    const items = within(recentList()).getAllByRole('button');
    expect(items).toHaveLength(1);
    expect(items[0]).toHaveTextContent('old.pdf');
    expect(items[0]).toHaveTextContent('C:\\docs');
    expect(items[0]).toHaveAttribute('title', 'C:\\docs\\old.pdf');
  });

  it('opens a recent file when clicked', async () => {
    useRecentDocumentsStore.getState().remember('/home/u/a.pdf');
    openPath.mockResolvedValue('opened');
    render(<EmptyState />);
    fireEvent.click(within(recentList()).getByRole('button', { name: /a\.pdf/ }));
    await waitFor(() => expect(openPath).toHaveBeenCalledWith('/home/u/a.pdf', { resume: false }));
    expect(useRecentDocumentsStore.getState().paths).toEqual(['/home/u/a.pdf']);
  });

  it('drops a file that no longer opens', async () => {
    useRecentDocumentsStore.getState().remember('/home/u/a.pdf');
    useRecentDocumentsStore.getState().remember('/home/u/b.pdf');
    openPath.mockResolvedValue('failed');
    render(<EmptyState />);
    fireEvent.click(within(recentList()).getByRole('button', { name: /a\.pdf/ }));
    await waitFor(() =>
      expect(within(recentList()).queryByRole('button', { name: /a\.pdf/ })).toBeNull(),
    );
    expect(useRecentDocumentsStore.getState().paths).toEqual(['/home/u/b.pdf']);
  });

  it('keeps a file that was not tried because another open held the document', async () => {
    useRecentDocumentsStore.getState().remember('/home/u/a.pdf');
    useRecentDocumentsStore.getState().remember('/home/u/b.pdf');
    openPath.mockResolvedValue('busy');
    render(<EmptyState />);
    fireEvent.click(within(recentList()).getByRole('button', { name: /a\.pdf/ }));
    await waitFor(() => expect(openPath).toHaveBeenCalled());
    await Promise.resolve();
    expect(useRecentDocumentsStore.getState().paths).toEqual(['/home/u/b.pdf', '/home/u/a.pdf']);
  });

  it('shows no list in the browser build', () => {
    tauri.value = false;
    useRecentDocumentsStore.getState().remember('/home/u/a.pdf');
    render(<EmptyState />);
    expect(screen.queryByRole('navigation', { name: 'Recent' })).toBeNull();
  });
});
