import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as OpenDocument from '@/core/document/openDocument';

const tauri = vi.hoisted(() => ({ value: true }));
vi.mock('@/core/document/openDocument', async (orig) => ({
  ...(await orig<typeof OpenDocument>()),
  isTauri: () => tauri.value,
}));

import { commandRegistry } from '@/commands';
import { reloadRecentDocuments, useRecentDocumentsStore } from '@/features/recentFiles';
import { useDocumentStore } from '@/state/documentStore';

import { MenuBar } from './MenuBar';

function stubMatchMedia() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

const openRecent = vi.fn();
const fileMenu = () => {
  fireEvent.click(screen.getByRole('menuitem', { name: 'File' }));
  return screen.getByRole('menu', { name: 'File' });
};

describe('MenuBar recent files', () => {
  beforeEach(() => {
    stubMatchMedia();
    tauri.value = true;
    localStorage.clear();
    reloadRecentDocuments();
    useDocumentStore.setState({ status: 'empty' });
    openRecent.mockReset();
    commandRegistry.register({ id: 'file.openRecent', title: 'Open recent', run: openRecent });
    commandRegistry.register({
      id: 'file.clearRecent',
      title: 'Clear recent files',
      run: () => useRecentDocumentsStore.getState().clear(),
    });
  });

  afterEach(() => {
    cleanup();
    commandRegistry.unregister('file.openRecent');
    commandRegistry.unregister('file.clearRecent');
  });

  it('lists recent files newest first and opens the one picked', () => {
    useRecentDocumentsStore.getState().remember('C:\\docs\\a.pdf');
    useRecentDocumentsStore.getState().remember('C:\\docs\\b.pdf');
    render(<MenuBar />);
    const menu = fileMenu();
    const names = within(menu)
      .getAllByRole('menuitem')
      .map((row) => row.textContent);
    expect(names.indexOf('b.pdf')).toBeLessThan(names.indexOf('a.pdf'));
    fireEvent.click(within(menu).getByRole('menuitem', { name: 'a.pdf' }));
    expect(openRecent).toHaveBeenCalledWith({ args: { path: 'C:\\docs\\a.pdf' } });
  });

  it('names a recent file by the folder that tells it apart from a same-named one', () => {
    const shared = 'C:\\Users\\someone\\Documents\\Accounts\\Invoices';
    useRecentDocumentsStore.getState().remember(`${shared}\\2025\\invoice.pdf`);
    useRecentDocumentsStore.getState().remember(`${shared}\\2026\\invoice.pdf`);
    render(<MenuBar />);
    const menu = fileMenu();
    expect(within(menu).getByRole('menuitem', { name: 'invoice.pdf (2026)' })).toBeEnabled();
    expect(within(menu).getByRole('menuitem', { name: 'invoice.pdf (2025)' })).toBeEnabled();
  });

  it('clears the list from the menu', () => {
    useRecentDocumentsStore.getState().remember('/d/a.pdf');
    render(<MenuBar />);
    fireEvent.click(within(fileMenu()).getByRole('menuitem', { name: 'Clear recent files' }));
    expect(useRecentDocumentsStore.getState().paths).toEqual([]);
    expect(within(fileMenu()).queryByRole('menuitem', { name: 'a.pdf' })).toBeNull();
  });

  it('shows nothing extra with no recent files, or in the browser build', () => {
    render(<MenuBar />);
    expect(within(fileMenu()).queryByRole('menuitem', { name: 'Clear recent files' })).toBeNull();
    cleanup();
    tauri.value = false;
    useRecentDocumentsStore.getState().remember('/d/a.pdf');
    render(<MenuBar />);
    expect(within(fileMenu()).queryByRole('menuitem', { name: 'a.pdf' })).toBeNull();
  });
});
