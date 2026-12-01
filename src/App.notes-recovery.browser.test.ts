// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  annotationsPreferenceKey,
  bookmarksPreferenceKey,
  noteMetaPreferenceKey,
  SALVAGED_NOTES_RECOVERY_STORAGE_KEY,
} from './lib/reader/notes-backup';
import type * as ThemesModule from './lib/themes/themes';

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    getPlatform: () => 'web',
    isNativePlatform: () => false,
  },
}));

vi.mock('./lib/github/releases', () => ({
  fetchLatestGithubRelease: vi.fn(async () => null),
}));

vi.mock('./lib/themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: vi.fn(async () => true),
    skeletonThemes: ['fennec', 'vintage'],
  };
});

const BROWSER_STORAGE_KEY = 'turnleaf_browser_database_v1';

describe('App.svelte durable reading-notes recovery across browser crash, relaunch, and restore failure', () => {
  let unmountCurrent: (() => void) | null = null;
  let flushCurrent: (() => void) | null = null;

  function unmountActive(): void {
    const fn = unmountCurrent;
    unmountCurrent = null;
    fn?.();
  }

  async function settle(): Promise<void> {
    for (let i = 0; i < 8; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    flushCurrent?.();
  }

  async function mountColdApp(): Promise<void> {
    const svelte = await import('svelte');
    const { default: App } = await import('./App.svelte');
    const instance = svelte.mount(App, { target: document.body });
    flushCurrent = svelte.flushSync;
    unmountCurrent = () => {
      svelte.unmount(instance);
    };
  }

  beforeEach(() => {
    vi.resetModules();
    window.localStorage.clear();
    document.body.innerHTML = '';
    Element.prototype.animate ??= (() => {
      const anim = {
        cancel() {},
        finish() {},
        onfinish: null as (() => void) | null,
      };
      queueMicrotask(() => anim.onfinish?.());
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;
  });

  afterEach(() => {
    unmountCurrent?.();
    unmountCurrent = null;
    flushCurrent = null;
    vi.restoreAllMocks();
  });

  it('keeps durable recovery in browser storage across post-delete restore failure and relaunch, and replays idempotently', async () => {
    const database = await import('./lib/database/database');
    const { clearDiagnostics, exportDiagnostics } = await import('./lib/diagnostics/log');
    await clearDiagnostics();
    vi.spyOn(window, 'confirm').mockReturnValue(true);

    const bookId = 'browser-server:1:42';
    const savedBookmark = {
      id: 'epubcfi(/6/4!/4/2)|ch1.xhtml',
      cfi: 'epubcfi(/6/4!/4/2)',
      href: 'ch1.xhtml',
      percentage: 0.35,
      label: 'Browser chapter bookmark',
      savedAt: '2026-03-10T00:00:00.000Z',
    };
    const savedAnnotation = {
      id: 'ann-browser-1',
      cfi: 'epubcfi(/6/4!/4/8)',
      excerpt: 'Light is the left hand of darkness.',
      note: 'Opening epigraph',
      createdAt: '2026-03-10T00:05:00.000Z',
    };

    await database.setPreferences(
      new Map([
        [bookmarksPreferenceKey(bookId), JSON.stringify([savedBookmark])],
        [annotationsPreferenceKey(bookId), JSON.stringify([savedAnnotation])],
        [
          noteMetaPreferenceKey(bookId),
          JSON.stringify({
            title: 'The Left Hand of Darkness',
            author: 'Ursula K. Le Guin',
            series: 'Hainish Cycle',
          }),
        ],
      ]),
    );

    // Simulate startup failure reading server config while note preferences remain salvageable.
    vi.spyOn(database, 'getServer').mockRejectedValueOnce(new Error('Corrupt server config entry'));

    await mountColdApp();
    await settle();

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Turnleaf could not open its local data',
    );

    const originalSetItem = Storage.prototype.setItem;
    let failRecoveryWrite = true;
    let failBrowserRestoreWrite = false;
    let browserDbWriteCount = 0;

    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (this === window.localStorage && key === SALVAGED_NOTES_RECOVERY_STORAGE_KEY) {
        if (failRecoveryWrite) {
          throw new Error('QuotaExceededError: recovery write blocked');
        }
      }
      if (this === window.localStorage && key === BROWSER_STORAGE_KEY) {
        browserDbWriteCount += 1;
        // During repairLocalData: 1st write is resetLocalDatabase() wiping state;
        // 2nd write is restoreReadingNotesBackup() writing restored notes.
        if (failBrowserRestoreWrite && browserDbWriteCount >= 2) {
          throw new Error('QuotaExceededError: restore commit failed');
        }
      }
      return originalSetItem.call(this, key, value);
    });

    const findButton = (label: string) =>
      [...document.querySelectorAll('button')].find((btn) => btn.textContent?.includes(label));

    // 1. If persisting the durable recovery copy fails, reset must abort before wiping local data.
    window.localStorage.removeItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY);
    findButton('Reset local data')!.click();
    await settle();

    expect(browserDbWriteCount).toBe(0);
    expect(window.localStorage.getItem(BROWSER_STORAGE_KEY)).toContain('Browser chapter bookmark');

    // 2. Allow durable recovery write, let resetLocalDatabase() wipe turnleaf_browser_database_v1,
    // and fail the post-reset restore write.
    failRecoveryWrite = false;
    failBrowserRestoreWrite = true;
    browserDbWriteCount = 0;

    findButton('Reset local data')!.click();
    await settle();

    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      'Local data was reset, but Turnleaf could not restore your saved bookmarks and notes.',
    );
    expect(exportDiagnostics({ appVersion: '0.4.0', platform: 'web' })).toContain(
      'startup endpoint=local/database detail=notes-restore-failed',
    );
    // Main browser DB was wiped by reset, but the durable recovery copy survived on storage!
    expect(window.localStorage.getItem(BROWSER_STORAGE_KEY) ?? '').not.toContain(
      'Browser chapter bookmark',
    );
    const durableCopyRaw = window.localStorage.getItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY);
    expect(durableCopyRaw).toContain('Browser chapter bookmark');
    expect(durableCopyRaw).toContain('Opening epigraph');

    // 3. Simulate browser crash/kill and fresh relaunch (unmount + resetModules + fresh mount).
    unmountCurrent?.();
    unmountCurrent = null;
    document.body.innerHTML = '';
    failBrowserRestoreWrite = false;
    vi.restoreAllMocks();

    vi.resetModules();
    const relaunchedDb = await import('./lib/database/database');
    await mountColdApp();
    await settle();

    expect(document.querySelector('#connection-error')).toBeTruthy();
    expect(window.localStorage.getItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY)).toBeNull();

    const restoredPrefs = await relaunchedDb.getPreferences([
      bookmarksPreferenceKey(bookId),
      annotationsPreferenceKey(bookId),
    ]);
    expect(JSON.parse(restoredPrefs.get(bookmarksPreferenceKey(bookId)) ?? '[]')).toEqual([
      savedBookmark,
    ]);
    expect(JSON.parse(restoredPrefs.get(annotationsPreferenceKey(bookId)) ?? '[]')).toEqual([
      savedAnnotation,
    ]);

    // 4. Simulate a crash after restore committed but before durable recovery cleanup finished:
    // replaying the same durable recovery copy on another relaunch must be strictly idempotent.
    unmountCurrent?.();
    unmountCurrent = null;
    document.body.innerHTML = '';
    window.localStorage.setItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY, durableCopyRaw!);

    vi.resetModules();
    const replayDb = await import('./lib/database/database');
    await mountColdApp();
    await settle();

    expect(window.localStorage.getItem(SALVAGED_NOTES_RECOVERY_STORAGE_KEY)).toBeNull();
    const replayedPrefs = await replayDb.getPreferences([
      bookmarksPreferenceKey(bookId),
      annotationsPreferenceKey(bookId),
    ]);
    expect(JSON.parse(replayedPrefs.get(bookmarksPreferenceKey(bookId)) ?? '[]')).toEqual([
      savedBookmark,
    ]);
    expect(JSON.parse(replayedPrefs.get(annotationsPreferenceKey(bookId)) ?? '[]')).toEqual([
      savedAnnotation,
    ]);
  });
});
