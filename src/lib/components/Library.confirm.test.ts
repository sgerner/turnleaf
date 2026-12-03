// @vitest-environment jsdom

import { types } from 'node:util';
import { mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ConnectionStatus } from '@capacitor/network';
import type * as BookLabelsModule from '../a11y/book-labels';
import type * as DatabaseModule from '../database/database';
import type * as NativeDownloadModule from '../downloads/native-download';
import type * as ThemesModule from '../themes/themes';

const {
  backListeners,
  mockExitApp,
  mockGetNetworkStatus,
  mockDownloadEpub,
  mockDeleteDownloadedEpub,
  mockClearDownloadedBooks,
  mockListDownloadedEpubs,
  mockClearCoverCache,
  mockRemoveApiKey,
  mockMarkBookCompleted,
  mockOpenBookLabel,
  mockRemoveDownload,
} = vi.hoisted(() => ({
  backListeners: [] as Array<() => void>,
  mockExitApp: vi.fn(async () => {}),
  mockGetNetworkStatus: vi.fn<() => Promise<ConnectionStatus>>(async () => ({
    connected: false,
    connectionType: 'none',
  })),
  mockDownloadEpub: vi.fn(),
  mockDeleteDownloadedEpub: vi.fn(async (_path: string) => {}),
  mockClearDownloadedBooks: vi.fn(async () => {}),
  mockListDownloadedEpubs: vi.fn<typeof NativeDownloadModule.listDownloadedEpubs>(async () => null),
  mockClearCoverCache: vi.fn(async () => {}),
  mockRemoveApiKey: vi.fn(async () => {}),
  mockMarkBookCompleted: vi.fn<typeof DatabaseModule.markBookCompleted>(),
  mockOpenBookLabel: vi.fn<typeof BookLabelsModule.openBookLabel>(),
  mockRemoveDownload: vi.fn<typeof DatabaseModule.removeDownload>(),
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: mockGetNetworkStatus,
    addListener: vi.fn(async () => ({ remove: vi.fn(async () => {}) })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async (eventName: string, callback: () => void) => {
      if (eventName === 'backButton') backListeners.push(callback);
      return {
        remove: vi.fn(async () => {
          const index = backListeners.indexOf(callback);
          if (index >= 0) backListeners.splice(index, 1);
        }),
      };
    }),
    exitApp: mockExitApp,
  },
}));

vi.mock('../a11y/book-labels', async (importOriginal) => {
  const actual = await importOriginal<typeof BookLabelsModule>();
  mockOpenBookLabel.mockImplementation(actual.openBookLabel);
  return {
    ...actual,
    openBookLabel: mockOpenBookLabel,
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  mockMarkBookCompleted.mockImplementation(actual.markBookCompleted);
  mockRemoveDownload.mockImplementation(actual.removeDownload);
  return {
    ...actual,
    markBookCompleted: mockMarkBookCompleted,
    removeDownload: mockRemoveDownload,
  };
});

vi.mock('../downloads/native-download', async (importOriginal) => {
  const actual = await importOriginal<typeof NativeDownloadModule>();
  return {
    ...actual,
    cacheCover: vi.fn(),
    clearCoverCache: mockClearCoverCache,
    clearDownloadedBooks: mockClearDownloadedBooks,
    cleanupInterruptedEpubDownloads: vi.fn(async () => {}),
    deleteDownloadedEpub: mockDeleteDownloadedEpub,
    deleteDownloadedEpubs: async (paths: readonly string[]) => {
      const removedPaths = [...new Set(paths)];
      await Promise.all(removedPaths.map((path) => mockDeleteDownloadedEpub(path)));
      return { removedPaths, failedPaths: [] };
    },
    downloadEpub: mockDownloadEpub,
    listDownloadedEpubs: mockListDownloadedEpubs,
    verifyDownloadedEpub: vi.fn(),
  };
});

vi.mock('../native/credentials', () => ({
  removeApiKey: mockRemoveApiKey,
  saveApiKey: vi.fn(async () => {}),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

import {
  getBooks,
  getPendingSync,
  getReadingState,
  reconcileBooks,
  resetLocalDatabase,
  saveLocalProgress,
  saveServer,
  setPreference,
  type BookRecord,
  type ServerConfig,
} from '../database/database';
import { clearDiagnostics, getDiagnosticCount, recordDiagnostic } from '../diagnostics/log';
import Library from './Library.svelte';

class MemoryStorage implements Storage {
  private readonly values = new Map<string, string>();
  get length(): number {
    return this.values.size;
  }
  clear(): void {
    this.values.clear();
  }
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
}

async function flushUi(): Promise<void> {
  await tick();
  await new Promise((resolve) => window.requestAnimationFrame(() => resolve(undefined)));
  await tick();
  await Promise.resolve();
  await tick();
}

const server: ServerConfig = {
  id: 'primary',
  displayName: 'Home Kavita',
  baseUrl: 'https://kavita.example.com',
  credentialRef: 'server_primary_api_key',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

const activeBook: BookRecord = {
  id: 'primary:1:10',
  serverId: 'primary',
  libraryId: 1,
  seriesId: 1,
  volumeId: 10,
  chapterId: 100,
  title: 'The Left Hand of Darkness',
  author: 'Ursula K. Le Guin',
  series: 'Hainish Cycle',
  descriptionHtml: null,
  format: 'epub',
  pages: 200,
  pagesRead: 80,
  createdAt: '2026-01-01T00:00:00.000Z',
  lastReadAt: '2026-01-02T00:00:00.000Z',
  downloadPath: 'books/primary-1-10.epub',
  downloadStatus: 'available',
  fileSize: 2_097_152,
  remoteAvailable: true,
};

const serverRemovedBook: BookRecord = {
  ...activeBook,
  id: 'primary:2:20',
  seriesId: 2,
  volumeId: 20,
  chapterId: 200,
  title: 'Out of Print Edition',
  pagesRead: 0,
  lastReadAt: null,
  downloadPath: 'books/primary-2-20.epub',
  remoteAvailable: false,
};

describe('Library destructive action confirmations', () => {
  let host: HTMLDivElement;
  let mounted: ReturnType<typeof mount> | null = null;

  beforeEach(async () => {
    Element.prototype.animate ??= (() => {
      const animation = {
        onfinish: null as (() => void) | null,
        cancel: () => {},
        finish: () => {},
      };
      queueMicrotask(() => animation.onfinish?.());
      return animation as unknown as Animation;
    }) as typeof Element.prototype.animate;

    vi.stubGlobal('localStorage', new MemoryStorage());
    await resetLocalDatabase();
    vi.clearAllMocks();
    mockGetNetworkStatus.mockResolvedValue({ connected: false, connectionType: 'none' });
    mockListDownloadedEpubs.mockResolvedValue(null);
    backListeners.length = 0;

    await saveServer(server);
    await reconcileBooks(server.id, [activeBook, serverRemovedBook]);
    // Mark serverRemovedBook as remoteAvailable: false via a reconcile without it while downloaded
    await reconcileBooks(server.id, [activeBook]);
    await saveLocalProgress(activeBook, 'epubcfi(/6/4!/4/2)', '/body/p[4]', 0.4);

    document.body.innerHTML = '';
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it('gates Mark as read before updating progress, restores trigger focus on cancel/Back/Escape, emits onOverlayActiveChange, and focuses the adjacent card when hidden', async () => {
    const onOverlayActiveChange = vi.fn();
    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
        onOverlayActiveChange,
      },
    });
    await flushUi();
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(false);

    const initialCatalogBook = mockOpenBookLabel.mock.calls
      .map(([book]) => book)
      .find((book) => book.id === activeBook.id);
    expect(initialCatalogBook).toBeDefined();
    expect(types.isProxy(initialCatalogBook)).toBe(false);

    const actionsTrigger = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Book actions for The Left Hand of Darkness"]',
    )!;
    actionsTrigger.focus();
    actionsTrigger.click();
    await flushUi();
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(true);
    onOverlayActiveChange.mockClear();

    const markReadButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Mark as read',
    )!;
    markReadButton.focus();
    markReadButton.click();
    await flushUi();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    const bookActionsDialog = host.querySelector<HTMLElement>(
      '[aria-labelledby="book-actions-title"]',
    )!;
    expect(dialog).not.toBeNull();
    expect(bookActionsDialog.parentElement?.inert).toBe(true);
    expect(dialog?.closest('[inert]')).toBeNull();
    expect(dialog?.textContent).toContain('Mark “The Left Hand of Darkness” as read?');
    expect(dialog?.textContent).toContain('40% complete');
    expect(dialog?.textContent).toContain('Hide completed is active');
    expect(onOverlayActiveChange).not.toHaveBeenCalledWith(false);

    // Progress has NOT been overwritten yet
    const stateBefore = await getReadingState(activeBook.id);
    expect(stateBefore?.percentage).toBe(0.4);
    expect(stateBefore?.cfi).toBe('epubcfi(/6/4!/4/2)');

    // Escape dismisses ConfirmDialog, keeps Book actions open, and restores focus to Mark as read
    dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(bookActionsDialog.parentElement?.inert).toBe(false);
    expect(document.activeElement).toBe(markReadButton);
    expect(onOverlayActiveChange).not.toHaveBeenCalledWith(false);

    // Reopen and verify Android Back dismisses ConfirmDialog, keeps Book actions open, and restores focus
    markReadButton.click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    backListeners.at(-1)?.();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(document.activeElement).toBe(markReadButton);
    expect(onOverlayActiveChange).not.toHaveBeenCalledWith(false);

    // Confirming marks book completed, hides the card (hideCompleted=true), emits overlay inactive, and moves focus to the adjacent card in #library-results
    markReadButton.click();
    await flushUi();
    const confirmButton = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Mark as read')!;
    confirmButton.click();
    await flushUi();

    const stateAfter = await getReadingState(activeBook.id);
    expect(stateAfter?.percentage).toBe(1);
    expect(stateAfter?.cfi).toBe('');
    const pending = await getPendingSync(server.id);
    expect(JSON.parse(pending[0]!.payload).pageNum).toBe(activeBook.pages);
    expect(
      host.querySelector('[aria-label^="Book actions for The Left Hand of Darkness"]'),
    ).toBeNull();
    expect(onOverlayActiveChange).toHaveBeenLastCalledWith(false);
    expect(document.activeElement).toBe(
      host.querySelector<HTMLButtonElement>('[data-book-open][aria-label*="Out of Print Edition"]'),
    );

    const hideCompletedButton = [...host.querySelectorAll<HTMLButtonElement>('button')].find(
      (button) => button.textContent?.includes('Hide completed'),
    );
    expect(hideCompletedButton).toBeDefined();
    hideCompletedButton!.click();
    await flushUi();

    const updatedCatalogBook = mockOpenBookLabel.mock.calls
      .map(([book]) => book)
      .filter((book) => book.id === activeBook.id)
      .at(-1);
    expect(updatedCatalogBook).toBeDefined();
    expect(types.isProxy(updatedCatalogBook)).toBe(false);
    expect(updatedCatalogBook).not.toBe(initialCatalogBook);
    expect(updatedCatalogBook?.pagesRead).toBe(activeBook.pages);
    expect(initialCatalogBook?.pagesRead).toBe(activeBook.pagesRead);
  });

  it('gates Remove download only when remoteAvailable is false and removes immediately when remoteAvailable is true', async () => {
    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    // 1. remoteAvailable === true removes immediately on one click without ConfirmDialog
    host
      .querySelector<HTMLButtonElement>(
        '[aria-label^="Book actions for The Left Hand of Darkness"]',
      )!
      .click();
    await flushUi();
    const removeActive = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove download',
    )!;
    removeActive.click();
    await flushUi();

    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mockDeleteDownloadedEpub).toHaveBeenCalledWith('books/primary-1-10.epub');

    // 2. remoteAvailable === false opens ConfirmDialog before deleting the sole local copy
    mockDeleteDownloadedEpub.mockClear();
    const removedActions = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Book actions for Out of Print Edition"]',
    )!;
    removedActions.focus();
    removedActions.click();
    await flushUi();

    const removeUnavailable = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove download',
    )!;
    removeUnavailable.focus();
    removeUnavailable.click();
    await flushUi();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).toContain('Kavita no longer serves this book');
    expect(dialog?.textContent).toContain('permanently removes this book');
    expect(mockDeleteDownloadedEpub).not.toHaveBeenCalled();

    // Escape cancels sole-copy deletion, keeps Book actions open, and restores focus to Remove download
    dialog!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mockDeleteDownloadedEpub).not.toHaveBeenCalled();
    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(document.activeElement).toBe(removeUnavailable);

    // Reopen and confirm permanent removal: deletes the file, drops the card from displayableBooks, and focuses the remaining card's enabled control
    removeUnavailable.click();
    await flushUi();
    const reopenedDialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const confirmPermanent = Array.from(reopenedDialog.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Remove permanently',
    )!;
    confirmPermanent.click();
    await flushUi();

    expect(mockDeleteDownloadedEpub).toHaveBeenCalledWith('books/primary-2-20.epub');
    expect(host.querySelector('[aria-label="Book actions for Out of Print Edition"]')).toBeNull();
    expect(document.activeElement).toBe(
      host.querySelector<HTMLButtonElement>(
        '[aria-label^="Book actions for The Left Hand of Darkness"]',
      ),
    );
  });

  it('replaces window.confirm in Remove all downloaded books and inline confirmDeleteServer with ConfirmDialog', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm');
    const onServerDeleted = vi.fn();

    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted,
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();

    const removeAllButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove all downloaded books',
    )!;
    removeAllButton.focus();
    removeAllButton.click();
    await flushUi();

    expect(confirmSpy).not.toHaveBeenCalled();
    const removeAllDialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(removeAllDialog).not.toBeNull();
    expect(removeAllDialog?.textContent).toContain('Remove 2 downloaded books?');
    expect(removeAllDialog?.textContent).toContain('1 book is no longer available on Kavita');

    // Cancel restores focus to Remove all downloaded books inside Settings
    removeAllDialog!.querySelector<HTMLButtonElement>('button')!.click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(removeAllButton);

    // Confirm Remove all downloaded books
    removeAllButton.click();
    await flushUi();
    const confirmRemoveAll = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Remove downloads')!;
    confirmRemoveAll.click();
    await flushUi();

    const booksAfterRemoveAll = await getBooks(server.id);
    expect(booksAfterRemoveAll.every((book) => book.downloadPath === null)).toBe(true);

    // Reopen Settings and test Delete server via ConfirmDialog alongside shared DiagnosticsPanel
    await clearDiagnostics();
    recordDiagnostic({
      category: 'download',
      endpoint: '/api/Download/chapter',
      detail: 'network-error',
    });
    expect(getDiagnosticCount()).toBe(1);

    host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    const settingsDialog = host.querySelector<HTMLElement>(
      '[aria-labelledby="library-settings-title"]',
    )!;
    const settingsHeader = settingsDialog.querySelector<HTMLElement>('.dialog-header')!;
    const settingsBody = settingsDialog.querySelector<HTMLElement>('.dialog-body')!;
    expect(settingsHeader.classList.contains('shrink-0')).toBe(true);
    expect(settingsHeader.classList.contains('sticky')).toBe(false);
    expect(settingsBody.classList.contains('flex-1')).toBe(true);
    expect(settingsBody.classList.contains('min-h-0')).toBe(true);
    expect(settingsBody.classList.contains('overflow-y-auto')).toBe(true);
    expect(settingsBody.contains(settingsHeader)).toBe(false);
    expect(
      settingsDialog.querySelector('[aria-labelledby="library-settings-diagnostics-title"]'),
    ).not.toBeNull();

    const deleteServerButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Delete server',
    )!;
    deleteServerButton.focus();
    deleteServerButton.click();
    await flushUi();

    const deleteServerDialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(deleteServerDialog).not.toBeNull();
    expect(deleteServerDialog?.textContent).toContain('Delete this server?');
    expect(settingsDialog.parentElement?.inert).toBe(true);
    expect(deleteServerDialog!.closest('[inert]')).toBeNull();
    expect(getDiagnosticCount()).toBe(1);

    // Escape dismisses ConfirmDialog, restores DialogShell interactivity, preserves diagnostics, and restores focus
    deleteServerDialog!.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }),
    );
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(settingsDialog.parentElement?.inert).toBe(false);
    expect(getDiagnosticCount()).toBe(1);
    expect(document.activeElement).toBe(deleteServerButton);

    // Android Back dismisses ConfirmDialog without closing Settings DialogShell and restores focus
    deleteServerButton.click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(settingsDialog.parentElement?.inert).toBe(true);
    backListeners.at(-1)?.();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(host.querySelector('[aria-labelledby="library-settings-title"]')).not.toBeNull();
    expect(settingsDialog.parentElement?.inert).toBe(false);
    expect(getDiagnosticCount()).toBe(1);
    expect(document.activeElement).toBe(deleteServerButton);

    // Cancelling via Cancel button preserves diagnostics and restores focus to Delete server
    deleteServerButton.click();
    await flushUi();
    host
      .querySelector<HTMLElement>('[role="alertdialog"]')!
      .querySelector<HTMLButtonElement>('button')!
      .click();
    await flushUi();
    expect(getDiagnosticCount()).toBe(1);
    expect(document.activeElement).toBe(deleteServerButton);

    deleteServerButton.click();
    await flushUi();
    const confirmDeleteServer = Array.from(
      host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button'),
    ).find((button) => button.textContent?.trim() === 'Delete now')!;
    confirmDeleteServer.click();
    await flushUi();

    expect(mockRemoveApiKey).toHaveBeenCalledWith(server.credentialRef);
    expect(getDiagnosticCount()).toBe(0);
    expect(onServerDeleted).toHaveBeenCalledOnce();
  });

  it('coordinates persisted library filter preferences with Mark as read and Remove download focus behavior', async () => {
    await setPreference('libraryHideCompleted', 'false');
    await setPreference('libraryDownloadedOnly', 'true');

    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    const menuTrigger = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Book actions for The Left Hand of Darkness"]',
    )!;
    menuTrigger.focus();
    menuTrigger.click();
    await flushUi();

    const markReadButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Mark as read',
    )!;
    markReadButton.click();
    await flushUi();

    const dialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(dialog).not.toBeNull();
    expect(dialog?.textContent).not.toContain('Hide completed is active');

    const confirmMarkRead = Array.from(dialog!.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Mark as read',
    )!;
    confirmMarkRead.click();
    await flushUi();

    // Card stays visible when persisted libraryHideCompleted is false, updates savedBook completion state in place, and restores focus to its menu trigger
    const remainingTrigger = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Book actions for The Left Hand of Darkness"]',
    );
    expect(remainingTrigger).not.toBeNull();
    expect(document.activeElement).toBe(remainingTrigger);

    // Reopening Mark as read reflects 100% completion (not stale 40% complete) from in-place savedBook state
    remainingTrigger!.click();
    await flushUi();
    Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Mark as read')!
      .click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')?.textContent).not.toContain('40% complete');
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'overwrites any saved reading position with 100% completion',
    );
    host.querySelector<HTMLButtonElement>('[role="alertdialog"] button')!.click();
    await flushUi();

    // Removing a server-available download while persisted libraryDownloadedOnly is true runs immediately and focuses the adjacent card
    const removeButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove download',
    )!;
    removeButton.click();
    await flushUi();

    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mockDeleteDownloadedEpub).toHaveBeenCalledWith(activeBook.downloadPath);
    expect(
      host.querySelector('[aria-label^="Book actions for The Left Hand of Darkness"]'),
    ).toBeNull();
    expect(document.activeElement).toBe(
      host.querySelector<HTMLButtonElement>('[data-book-open][aria-label*="Out of Print Edition"]'),
    );
  });

  it('guards Remove download and Remove all downloaded books while downloadActive or cleanupInProgress is active', async () => {
    mockGetNetworkStatus.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    vi.spyOn(globalThis, 'fetch').mockRejectedValue(new TypeError('Failed to fetch'));

    const undownloadedBook: BookRecord = {
      ...activeBook,
      id: 'primary:3:30',
      seriesId: 3,
      volumeId: 30,
      chapterId: 300,
      title: 'A Wizard of Earthsea',
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: null,
      downloadStatus: 'none',
      fileSize: null,
      remoteAvailable: true,
    };
    await reconcileBooks(server.id, [activeBook, undownloadedBook]);

    let finishDownload: ((value: { relativePath: string; size: number }) => void) | null = null;
    mockDownloadEpub.mockImplementationOnce(
      () =>
        new Promise<{ relativePath: string; size: number }>((resolve) => {
          finishDownload = resolve;
        }),
    );

    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    // Start an in-flight download so downloadingBookId is set
    host
      .querySelector<HTMLButtonElement>('[data-book-open][aria-label*="A Wizard of Earthsea"]')!
      .click();
    await flushUi();

    // Settings disables Remove all downloaded books while downloadingBookId is active
    host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Remove all downloaded books',
      )!.disabled,
    ).toBe(true);
    host.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click();
    await flushUi();

    // Attempting to remove a sole offline copy while downloadingBookId is active skips ConfirmDialog and shows the busy guard
    host
      .querySelector<HTMLButtonElement>('[aria-label^="Book actions for Out of Print Edition"]')!
      .click();
    await flushUi();
    Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Remove download')!
      .click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mockDeleteDownloadedEpub).not.toHaveBeenCalled();
    expect(host.textContent).toContain(
      'Wait for the current download or cleanup to finish before removing a book.',
    );

    // Fail markDownloaded + initial file cleanup so failedDownloadCleanupPath renders Retry cleanup
    vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new Error('QuotaExceededError');
    });
    mockDeleteDownloadedEpub.mockRejectedValueOnce(new Error('EBUSY'));
    finishDownload!({ relativePath: 'books/primary-3-30.epub', size: 1024 });
    await flushUi();

    let finishCleanup: (() => void) | null = null;
    mockDeleteDownloadedEpub.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishCleanup = resolve;
        }),
    );

    const retryCleanupButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Retry cleanup',
    )!;
    retryCleanupButton.click();
    await flushUi();

    // While cleanupInProgress is true, Settings disables Remove all downloaded books and Remove download skips ConfirmDialog
    host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Remove all downloaded books',
      )!.disabled,
    ).toBe(true);
    host.querySelector<HTMLButtonElement>('[aria-label="Close settings"]')!.click();
    await flushUi();

    mockDeleteDownloadedEpub.mockClear();
    host
      .querySelector<HTMLButtonElement>('[aria-label^="Book actions for Out of Print Edition"]')!
      .click();
    await flushUi();
    Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Remove download')!
      .click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(mockDeleteDownloadedEpub).not.toHaveBeenCalled();

    // Once cleanup finishes, Remove all downloaded books becomes enabled again
    finishCleanup!();
    await flushUi();
    host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    expect(
      Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Remove all downloaded books',
      )!.disabled,
    ).toBe(false);
  });

  it('revalidates Remove all downloaded books when a catalog refresh changes candidate IDs or sole-offline-copy availability before confirmation', async () => {
    const refreshActiveBook: BookRecord = {
      ...activeBook,
      id: 'primary:1:100',
      seriesId: 1,
      volumeId: 10,
      chapterId: 100,
      downloadPath: 'books/primary-1-100.epub',
    };
    const secondBook: BookRecord = {
      ...refreshActiveBook,
      id: 'primary:3:300',
      seriesId: 3,
      volumeId: 30,
      chapterId: 300,
      title: 'The Tombs of Atuan',
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: 'books/primary-3-300.epub',
      downloadStatus: 'available',
      fileSize: 1_048_576,
      remoteAvailable: true,
    };

    await resetLocalDatabase();
    await saveServer(server);
    await reconcileBooks(server.id, [refreshActiveBook, secondBook]);

    let catalogResponseBooks: BookRecord[] = [refreshActiveBook, secondBook];
    let pauseSeriesFetch: Promise<void> | null = null;
    let notifySeriesFetchEntered: (() => void) | null = null;

    mockGetNetworkStatus.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      const jsonResponse = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        notifySeriesFetchEntered?.();
        if (pauseSeriesFetch) await pauseSeriesFetch;
        return jsonResponse(
          catalogResponseBooks.map((book) => ({
            id: book.seriesId,
            libraryId: book.libraryId,
            name: book.title,
            format: 3,
            pages: book.pages,
            pagesRead: book.pagesRead,
          })),
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        const book = catalogResponseBooks.find((entry) => entry.seriesId === seriesId);
        if (!book) return jsonResponse({}, 404);
        return jsonResponse({
          volumes: [
            {
              id: book.volumeId,
              chapters: [
                {
                  id: book.chapterId,
                  volumeId: book.volumeId,
                  title: book.title,
                  titleName: book.title,
                  pages: book.pages,
                  pagesRead: book.pagesRead,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: book.fileSize ?? 4096 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Series/metadata') {
        return jsonResponse({ writers: [{ name: 'Ursula K. Le Guin' }] });
      }
      return jsonResponse({});
    });

    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    const refreshButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    )!;
    await vi.waitFor(() => expect(refreshButton.disabled).toBe(false));

    // 1. Start a refresh that remaps secondBook's chapter ID (primary:3:300 -> primary:3:301) while counts stay 2 downloaded / 0 missing
    let releaseRefresh!: () => void;
    pauseSeriesFetch = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const enteredRefresh = new Promise<void>((resolve) => {
      notifySeriesFetchEntered = resolve;
    });
    catalogResponseBooks = [
      refreshActiveBook,
      {
        ...secondBook,
        id: 'primary:3:301',
        chapterId: 301,
      },
    ];

    refreshButton.click();
    await enteredRefresh;

    // Open Settings -> Remove all downloaded books BEFORE the refresh completes
    host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    const removeAllTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove all downloaded books',
    )!;
    removeAllTrigger.focus();
    removeAllTrigger.click();
    await flushUi();

    const initialDialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(initialDialog.textContent).toContain('Remove 2 downloaded books?');
    expect(initialDialog.textContent).not.toContain('no longer available on Kavita');

    // Finish the catalog refresh while the confirmation dialog is open
    pauseSeriesFetch = null;
    notifySeriesFetchEntered = null;
    releaseRefresh();
    await vi.waitFor(async () => {
      const saved = await getBooks(server.id);
      expect(saved.some((item) => item.id === 'primary:3:301')).toBe(true);
    });
    await flushUi();

    // First confirmation detects changed candidate IDs even though count is still 2, refuses to delete, and requires fresh confirmation
    const confirmRemoveAll = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
        (button) => button.textContent?.trim() === 'Remove downloads',
      )!;
    confirmRemoveAll().click();
    await flushUi();

    expect(mockDeleteDownloadedEpub).not.toHaveBeenCalled();
    expect(mockClearDownloadedBooks).not.toHaveBeenCalled();
    const revalidatedDialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(revalidatedDialog).not.toBeNull();
    expect(revalidatedDialog?.querySelector('[role="alert"]')?.textContent).toContain(
      'Downloaded books changed while this confirmation was open. Review the updated warning and confirm again.',
    );

    // Canceling after revalidation preserves both downloads and restores focus to Remove all downloaded books
    const cancelRemoveAll = Array.from(
      revalidatedDialog!.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Cancel')!;
    cancelRemoveAll.click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')).toBeNull();
    expect(document.activeElement).toBe(removeAllTrigger);
    expect((await getBooks(server.id)).filter((item) => Boolean(item.downloadPath))).toHaveLength(
      2,
    );

    // 2. Reopen, refresh so refreshActiveBook becomes sole offline copy (remoteAvailable -> false), then confirm twice to delete
    removeAllTrigger.click();
    await flushUi();
    expect(host.querySelector('[role="alertdialog"]')?.textContent).not.toContain(
      'no longer available on Kavita',
    );

    catalogResponseBooks = [
      {
        ...secondBook,
        id: 'primary:3:301',
        chapterId: 301,
      },
    ];
    refreshButton.click();
    await vi.waitFor(async () => {
      const saved = await getBooks(server.id);
      expect(saved.find((item) => item.id === refreshActiveBook.id)?.remoteAvailable).toBe(false);
    });
    await flushUi();

    // First click re-surfaces the updated sole-offline-copy warning without deleting
    confirmRemoveAll().click();
    await flushUi();
    expect(mockDeleteDownloadedEpub).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain(
      'Downloaded books changed while this confirmation was open. Review the updated warning and confirm again.',
    );
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain(
      '1 book is no longer available on Kavita and will be permanently removed from your library.',
    );

    // Second click confirms the updated candidate set and deletes both downloads
    confirmRemoveAll().click();
    await vi.waitFor(() => expect(host.querySelector('[role="alertdialog"]')).toBeNull());
    await flushUi();
    expect(mockDeleteDownloadedEpub).toHaveBeenCalledTimes(2);
    expect(mockClearDownloadedBooks).not.toHaveBeenCalled();
    expect(host.querySelector('[aria-label="Close settings"]')).toBeNull();
  });

  it('blocks Android Back, Escape, and repeat attempts while Mark as read or single-download removal is deferred', async () => {
    const secondAvailableBook: BookRecord = {
      ...activeBook,
      id: 'primary:4:40',
      seriesId: 4,
      volumeId: 40,
      chapterId: 400,
      title: 'Tehanu',
      pagesRead: 10,
      downloadPath: 'books/primary-4-40.epub',
      downloadStatus: 'available',
      remoteAvailable: true,
    };
    await reconcileBooks(server.id, [activeBook, secondAvailableBook]);

    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    // 1. Deferred Mark as read confirmation
    host
      .querySelector<HTMLButtonElement>(
        '[aria-label^="Book actions for The Left Hand of Darkness"]',
      )!
      .click();
    await flushUi();
    Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Mark as read')!
      .click();
    await flushUi();

    let finishMarkDone!: () => void;
    mockMarkBookCompleted.mockImplementationOnce(
      async (book) =>
        new Promise<void>((resolve) => {
          finishMarkDone = () => {
            resolve();
          };
          void book;
        }),
    );

    const markDoneDialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const markDoneConfirmBtn = Array.from(
      markDoneDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Mark as read')!;
    markDoneConfirmBtn.click();
    await flushUi();

    expect(markDoneConfirmBtn.disabled).toBe(true);
    // Attempt repeat click, Escape, and Android Back while deferred
    markDoneConfirmBtn.click();
    markDoneDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    for (const listener of backListeners) listener();
    await flushUi();

    expect(mockMarkBookCompleted).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(mockExitApp).not.toHaveBeenCalled();

    finishMarkDone();
    await vi.waitFor(() => expect(host.querySelector('[role="alertdialog"]')).toBeNull());
    await flushUi();
    expect(host.querySelector('#book-actions-title')).toBeNull();

    // 2. Deferred confirmed sole-offline-copy removal (remoteAvailable === false)
    host
      .querySelector<HTMLButtonElement>('[aria-label^="Book actions for Out of Print Edition"]')!
      .click();
    await flushUi();
    Array.from(host.querySelectorAll<HTMLButtonElement>('button'))
      .find((button) => button.textContent?.trim() === 'Remove download')!
      .click();
    await flushUi();

    let finishPermanentRemove!: () => void;
    mockDeleteDownloadedEpub.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishPermanentRemove = resolve;
        }),
    );

    const removeDialog = host.querySelector<HTMLElement>('[role="alertdialog"]')!;
    const removePermanentBtn = Array.from(
      removeDialog.querySelectorAll<HTMLButtonElement>('button'),
    ).find((button) => button.textContent?.trim() === 'Remove permanently')!;
    removePermanentBtn.click();
    await flushUi();

    expect(removePermanentBtn.disabled).toBe(true);
    removePermanentBtn.click();
    removeDialog.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    for (const listener of backListeners) listener();
    await flushUi();

    expect(mockDeleteDownloadedEpub).toHaveBeenCalledOnce();
    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(mockExitApp).not.toHaveBeenCalled();

    finishPermanentRemove();
    await vi.waitFor(() => expect(host.querySelector('[role="alertdialog"]')).toBeNull());
    await flushUi();
    expect(host.querySelector('#book-actions-title')).toBeNull();

    // 3. Deferred unconfirmed single-download removal (remoteAvailable === true)
    mockDeleteDownloadedEpub.mockClear();
    host.querySelector<HTMLButtonElement>('[aria-label^="Book actions for Tehanu"]')!.click();
    await flushUi();

    let finishSingleRemove!: () => void;
    mockDeleteDownloadedEpub.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishSingleRemove = resolve;
        }),
    );

    const removeDownloadBtn = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove download',
    )!;
    removeDownloadBtn.click();
    await flushUi();

    expect(removeDownloadBtn.disabled).toBe(true);
    removeDownloadBtn.click();
    host
      .querySelector<HTMLElement>('[aria-labelledby="book-actions-title"]')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    for (const listener of backListeners) listener();
    await flushUi();

    expect(mockDeleteDownloadedEpub).toHaveBeenCalledOnce();
    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(mockExitApp).not.toHaveBeenCalled();

    finishSingleRemove();
    await vi.waitFor(() => expect(host.querySelector('#book-actions-title')).toBeNull());
  });

  it('keeps confirmation and Book actions open with an actionable error when single-book removal fails, then closes on successful retry', async () => {
    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    // 1. Sole-offline-copy ConfirmDialog: file deletion failure -> DB status failure -> successful retry
    host
      .querySelector<HTMLButtonElement>('[aria-label^="Book actions for Out of Print Edition"]')!
      .click();
    await flushUi();
    const removeMenuTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove download',
    )!;
    removeMenuTrigger.focus();
    removeMenuTrigger.click();
    await flushUi();

    mockDeleteDownloadedEpub.mockRejectedValueOnce(new Error('Storage locked'));

    const getRemovePermanentBtn = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
        (button) => button.textContent?.trim() === 'Remove permanently',
      )!;

    getRemovePermanentBtn().click();
    await flushUi();

    // Confirmation dialog and Book actions stay open with actionable retry alert
    const failedDialog = host.querySelector<HTMLElement>('[role="alertdialog"]');
    expect(failedDialog).not.toBeNull();
    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(failedDialog?.querySelector('[role="alert"]')?.textContent).toContain(
      'Could not remove Out of Print Edition: Storage locked. Try again.',
    );
    expect(getRemovePermanentBtn().disabled).toBe(false);
    expect((await getBooks(server.id)).some((item) => item.id === serverRemovedBook.id)).toBe(true);

    // Retry where file deletes cleanly, then removeDownload fails -> surfaces status retry alert while staying open
    mockRemoveDownload.mockRejectedValueOnce(new Error('Database locked'));
    getRemovePermanentBtn().click();
    await flushUi();

    expect(host.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(host.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain(
      "Out of Print Edition's file was removed, but Turnleaf could not update its saved status. Try removing it again.",
    );

    // Final retry succeeds -> removes book, closes confirmation + Book actions, and restores focus to the adjacent card
    getRemovePermanentBtn().click();
    await vi.waitFor(() => expect(host.querySelector('[role="alertdialog"]')).toBeNull());
    await flushUi();

    expect(host.querySelector('#book-actions-title')).toBeNull();
    expect((await getBooks(server.id)).some((item) => item.id === serverRemovedBook.id)).toBe(
      false,
    );
    expect(document.activeElement).toBe(
      host.querySelector<HTMLButtonElement>(
        '[data-book-open][aria-label*="The Left Hand of Darkness"]',
      ),
    );

    // 2. Server-available Book actions removal: failure keeps Book actions open with alert -> retry closes cleanly
    const activeActionsTrigger = host.querySelector<HTMLButtonElement>(
      '[aria-label^="Book actions for The Left Hand of Darkness"]',
    )!;
    activeActionsTrigger.focus();
    activeActionsTrigger.click();
    await flushUi();

    mockDeleteDownloadedEpub.mockRejectedValueOnce(new Error('Disk busy'));
    const getRemoveDownloadBtn = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
        (button) => button.textContent?.trim() === 'Remove download',
      )!;

    getRemoveDownloadBtn().click();
    await flushUi();

    expect(host.querySelector('#book-actions-title')).not.toBeNull();
    expect(host.querySelector('#book-actions-error[role="alert"]')?.textContent).toContain(
      'Could not remove The Left Hand of Darkness: Disk busy. Try again.',
    );
    expect(
      (await getBooks(server.id)).find((item) => item.id === activeBook.id)?.downloadPath,
    ).toBe(activeBook.downloadPath);

    // Retry succeeds and closes Book actions
    getRemoveDownloadBtn().click();
    await vi.waitFor(() => expect(host.querySelector('#book-actions-title')).toBeNull());
    await flushUi();
    expect(
      (await getBooks(server.id)).find((item) => item.id === activeBook.id)?.downloadPath,
    ).toBeNull();
  });

  it('preserves the last local copy when a catalog refresh commits changed availability during deferred disk listing in Remove all downloaded books', async () => {
    const refreshActiveBook: BookRecord = {
      ...activeBook,
      id: 'primary:1:100',
      seriesId: 1,
      volumeId: 10,
      chapterId: 100,
      downloadPath: 'books/primary-1-100.epub',
      remoteAvailable: true,
    };
    const secondBook: BookRecord = {
      ...refreshActiveBook,
      id: 'primary:3:300',
      seriesId: 3,
      volumeId: 30,
      chapterId: 300,
      title: 'The Tombs of Atuan',
      pagesRead: 0,
      lastReadAt: null,
      downloadPath: 'books/primary-3-300.epub',
      downloadStatus: 'available',
      fileSize: 1_048_576,
      remoteAvailable: true,
    };
    const diskListing: NativeDownloadModule.LocalBookFile[] = [
      { relativePath: 'books/primary-1-100.epub', size: 2_097_152 },
      { relativePath: 'books/primary-3-300.epub', size: 1_048_576 },
    ];

    await resetLocalDatabase();
    await saveServer(server);
    await reconcileBooks(server.id, [refreshActiveBook, secondBook]);
    mockListDownloadedEpubs.mockResolvedValue(diskListing);

    let catalogResponseBooks: BookRecord[] = [refreshActiveBook, secondBook];
    mockGetNetworkStatus.mockResolvedValue({ connected: true, connectionType: 'wifi' });
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
      );
      const jsonResponse = (body: unknown, status = 200) =>
        new Response(JSON.stringify(body), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      if (url.pathname === '/api/Library/libraries') {
        return jsonResponse([{ id: 1, name: 'Books', type: 2 }]);
      }
      if (url.pathname === '/api/Series/v2') {
        return jsonResponse(
          catalogResponseBooks.map((book) => ({
            id: book.seriesId,
            libraryId: book.libraryId,
            name: book.title,
            format: 3,
            pages: book.pages,
            pagesRead: book.pagesRead,
          })),
        );
      }
      if (url.pathname === '/api/Series/series-detail') {
        const seriesId = Number(url.searchParams.get('seriesId'));
        const book = catalogResponseBooks.find((entry) => entry.seriesId === seriesId);
        if (!book) return jsonResponse({}, 404);
        return jsonResponse({
          volumes: [
            {
              id: book.volumeId,
              chapters: [
                {
                  id: book.chapterId,
                  volumeId: book.volumeId,
                  title: book.title,
                  titleName: book.title,
                  pages: book.pages,
                  pagesRead: book.pagesRead,
                  format: 3,
                  files: [{ id: 1, format: 3, extension: '.epub', bytes: book.fileSize ?? 4096 }],
                },
              ],
            },
          ],
        });
      }
      if (url.pathname === '/api/Series/metadata') {
        return jsonResponse({ writers: [{ name: 'Ursula K. Le Guin' }] });
      }
      return jsonResponse({});
    });

    mounted = mount(Library, {
      target: host,
      props: {
        server,
        apiKey: 'secret-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    await flushUi();

    const refreshButton = host.querySelector<HTMLButtonElement>(
      'button[aria-label="Refresh library"]',
    )!;
    await vi.waitFor(() => expect(refreshButton.disabled).toBe(false));

    host.querySelector<HTMLButtonElement>('[aria-label="Open settings"]')!.click();
    await flushUi();
    const removeAllTrigger = Array.from(host.querySelectorAll<HTMLButtonElement>('button')).find(
      (button) => button.textContent?.trim() === 'Remove all downloaded books',
    )!;
    removeAllTrigger.focus();
    removeAllTrigger.click();
    await flushUi();

    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain(
      'Remove 2 downloaded books?',
    );
    expect(host.querySelector('[role="alertdialog"]')?.textContent).not.toContain(
      'no longer available on Kavita',
    );

    // Defer the disk listing inside removeAllDownloads so a catalog refresh can commit during the wait
    let notifyListingEntered!: () => void;
    let releaseListing!: (files: NativeDownloadModule.LocalBookFile[]) => void;
    const enteredListing = new Promise<void>((resolve) => {
      notifyListingEntered = resolve;
    });
    mockListDownloadedEpubs.mockImplementationOnce(
      () =>
        new Promise<NativeDownloadModule.LocalBookFile[]>((resolve) => {
          notifyListingEntered();
          releaseListing = resolve;
        }),
    );

    const confirmRemoveAll = () =>
      Array.from(host.querySelectorAll<HTMLButtonElement>('[role="alertdialog"] button')).find(
        (button) => button.textContent?.trim() === 'Remove downloads',
      )!;
    confirmRemoveAll().click();
    await enteredListing;

    // Commit changed availability (refreshActiveBook removed on Kavita -> remoteAvailable: false) while removal awaits disk listing
    catalogResponseBooks = [secondBook];
    refreshButton.click();
    await vi.waitFor(async () => {
      const saved = await getBooks(server.id);
      expect(saved.find((item) => item.id === refreshActiveBook.id)?.remoteAvailable).toBe(false);
    });

    // Finish disk listing: revalidation must detect the newly committed sole-offline-copy status and abort deletion
    releaseListing(diskListing);
    await vi.waitFor(() => {
      expect(host.querySelector('[role="alertdialog"] [role="alert"]')?.textContent).toContain(
        'Downloaded books changed while this confirmation was open. Review the updated warning and confirm again.',
      );
    });
    await flushUi();

    expect(mockDeleteDownloadedEpub).not.toHaveBeenCalled();
    expect(mockClearDownloadedBooks).not.toHaveBeenCalled();
    expect(host.querySelector('[role="alertdialog"]')?.textContent).toContain(
      '1 book is no longer available on Kavita and will be permanently removed from your library.',
    );
    await vi.waitFor(() => expect(document.activeElement?.textContent?.trim()).toBe('Cancel'));

    const survivingBooks = await getBooks(server.id);
    expect(survivingBooks.find((item) => item.id === refreshActiveBook.id)?.downloadPath).toBe(
      refreshActiveBook.downloadPath,
    );
    expect(survivingBooks.find((item) => item.id === secondBook.id)?.downloadPath).toBe(
      secondBook.downloadPath,
    );

    // Also verify catalog reconciliation waits behind candidate validation/deletion once confirmed
    let notifyDeleteEntered!: () => void;
    let releaseDelete!: () => void;
    const enteredDelete = new Promise<void>((resolve) => {
      notifyDeleteEntered = resolve;
    });
    mockDeleteDownloadedEpub.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          notifyDeleteEntered();
          releaseDelete = resolve;
        }),
    );

    await vi.waitFor(() => expect(refreshButton.disabled).toBe(false));
    confirmRemoveAll().click();
    await enteredDelete;

    // Start another refresh that omits secondBook while deletion is in flight: reconcileBooks must wait behind deletion
    catalogResponseBooks = [];
    refreshButton.click();
    await flushUi();
    expect(
      (await getBooks(server.id)).find((item) => item.id === secondBook.id)?.remoteAvailable,
    ).toBe(true);

    releaseDelete();
    await vi.waitFor(() => expect(host.querySelector('[role="alertdialog"]')).toBeNull());
    await flushUi();

    expect(mockDeleteDownloadedEpub).toHaveBeenCalledTimes(2);
    expect(mockClearDownloadedBooks).not.toHaveBeenCalled();
    expect((await getBooks(server.id)).every((item) => item.downloadPath === null)).toBe(true);
  });
});
