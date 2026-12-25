// @vitest-environment jsdom

import { Capacitor } from '@capacitor/core';
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPreferences, saveServer, setPreference, type ServerConfig } from '../database/database';
import { createBackButtonStack } from '../native/back-button';
import { resetLaunchReopenForTests } from '../library/reopen-last-book';
import { defaultAppearance, parseAppearance, serializeAppearance } from '../reader/appearance';
import type * as ThemesModule from '../themes/themes';
import Library from './Library.svelte';

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: false,
      connectionType: 'none',
    })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

const exitAppMock = vi.fn(async () => undefined);
let backStack = createBackButtonStack({ exitApp: () => void exitAppMock() });

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: () => exitAppMock(),
  },
}));

vi.mock('../downloads/native-download', () => ({
  EPUB_DOWNLOAD_ENDPOINT: '/api/Download/chapter',
  EpubTransferError: class EpubTransferError extends Error {},
  bookDownloadPath: (bookId: string) => `books/${bookId.replaceAll(':', '-')}.epub`,
  cacheCover: vi.fn(async () => 'cover'),
  clearCoverCache: vi.fn(async () => undefined),
  clearDownloadedBooks: vi.fn(async () => undefined),
  cleanupInterruptedEpubDownloads: vi.fn(async () => undefined),
  deleteDownloadedEpub: vi.fn(async () => undefined),
  downloadEpub: vi.fn(async () => ({ relativePath: 'books/book.epub', size: 1024 })),
  getCoverCacheStorageBytes: vi.fn(async () => 0),
  listDownloadedEpubs: vi.fn(async () => null),
  verifyDownloadedEpub: vi.fn(async (path: string) => ({
    relativePath: path,
    webViewUrl: `blob:${path}`,
  })),
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    skeletonThemes: ['fennec', 'vintage'],
    loadTheme: vi.fn(async () => true),
  };
});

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

const server: ServerConfig = {
  id: 'server-1',
  displayName: 'Kavita',
  baseUrl: 'https://kavita.example',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-09-01T00:00:00.000Z',
};

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  flushSync();
}

describe('Library hardware page button settings', () => {
  let stage: HTMLDivElement;
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(async () => {
    resetLaunchReopenForTests();
    exitAppMock.mockClear();
    backStack = createBackButtonStack({ exitApp: () => void exitAppMock() });
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: false });
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    if (!window.matchMedia) {
      Object.defineProperty(window, 'matchMedia', {
        configurable: true,
        value: vi.fn(() => ({
          matches: false,
          media: '',
          onchange: null,
          addListener: vi.fn(),
          removeListener: vi.fn(),
          addEventListener: vi.fn(),
          removeEventListener: vi.fn(),
          dispatchEvent: vi.fn(),
        })),
      });
    }
    if (!Element.prototype.animate) {
      Element.prototype.animate = vi.fn(() => ({
        cancel: vi.fn(),
        finish: vi.fn(),
        onfinish: null,
        oncancel: null,
        finished: Promise.resolve(),
      })) as unknown as typeof Element.prototype.animate;
    }

    stage = document.createElement('div');
    stage.className = 'app-stage';
    target = document.createElement('div');
    stage.appendChild(target);
    document.body.appendChild(stage);

    await saveServer(server);
    await setPreference('appearance', '');
  });

  afterEach(() => {
    if (instance) {
      void unmount(instance);
      instance = null;
    }
    stage.remove();
    vi.restoreAllMocks();
  });

  async function mountAndOpenSettings(): Promise<void> {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'api-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: () => {},
        onModeChange: () => {},
        onApiKeyChange: () => {},
        onServerChange: () => {},
        onServerDeleted: () => {},
        registerBackHandler: backStack.register,
      },
    });
    await settle();
    const settingsButton = target.querySelector<HTMLButtonElement>('[aria-label="Open settings"]');
    expect(settingsButton).not.toBeNull();
    settingsButton!.click();
    await settle();
  }

  it('hides hardware page button switches on web', async () => {
    vi.spyOn(Capacitor, 'isNativePlatform').mockReturnValue(false);
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('web');

    await mountAndOpenSettings();

    expect(document.querySelector('[data-setting="volume-buttons"]')).toBeNull();
    expect(document.querySelector('[data-setting="invert-hardware-buttons"]')).toBeNull();
  });

  it('loads and persists volume button settings on native without clobbering appearance', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');
    await setPreference(
      'appearance',
      serializeAppearance({
        ...defaultAppearance,
        mode: 'sepia',
        fontSize: 22,
        volumeButtons: false,
        invertHardwareButtons: true,
      }),
    );

    await mountAndOpenSettings();

    const volumeSwitch = document.querySelector<HTMLButtonElement>(
      '[data-setting="volume-buttons"]',
    );
    const invertSwitch = document.querySelector<HTMLButtonElement>(
      '[data-setting="invert-hardware-buttons"]',
    );
    expect(volumeSwitch?.getAttribute('aria-checked')).toBe('false');
    expect(invertSwitch?.getAttribute('aria-checked')).toBe('true');

    volumeSwitch!.click();
    await settle();

    expect(volumeSwitch?.getAttribute('aria-checked')).toBe('true');
    const storedAfterVolume = parseAppearance(
      (await getPreferences(['appearance'])).get('appearance') ?? '',
    );
    expect(storedAfterVolume.volumeButtons).toBe(true);
    expect(storedAfterVolume.invertHardwareButtons).toBe(true);
    expect(storedAfterVolume.mode).toBe('sepia');
    expect(storedAfterVolume.fontSize).toBe(22);

    invertSwitch!.click();
    await settle();

    expect(invertSwitch?.getAttribute('aria-checked')).toBe('false');
    const storedAfterInvert = parseAppearance(
      (await getPreferences(['appearance'])).get('appearance') ?? '',
    );
    expect(storedAfterInvert.volumeButtons).toBe(true);
    expect(storedAfterInvert.invertHardwareButtons).toBe(false);
    expect(storedAfterInvert.mode).toBe('sepia');
    expect(storedAfterInvert.fontSize).toBe(22);
  });

  it('preserves app color mode when enabling volume buttons before first reader open', async () => {
    vi.spyOn(Capacitor, 'getPlatform').mockReturnValue('android');

    await mountAndOpenSettings();

    const volumeSwitch = document.querySelector<HTMLButtonElement>(
      '[data-setting="volume-buttons"]',
    );
    expect(volumeSwitch?.getAttribute('aria-checked')).toBe('false');

    volumeSwitch!.click();
    await settle();

    const stored = parseAppearance((await getPreferences(['appearance'])).get('appearance') ?? '');
    expect(stored.volumeButtons).toBe(true);
    expect(stored.invertHardwareButtons).toBe(false);
    expect(stored.mode).toBe('dark');
  });
});
