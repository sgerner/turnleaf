// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import type * as I18nModule from '../i18n/index.svelte';
import type * as ThemesModule from '../themes/themes';

const mocks = vi.hoisted(() => ({
  loadTheme: vi.fn<(theme: string) => Promise<boolean>>(async () => true),
  setLocalePreference: vi.fn<(next: I18nModule.LocalePreference) => Promise<boolean>>(
    async () => true,
  ),
  actualSetLocalePreference: null as
    ((next: I18nModule.LocalePreference) => Promise<boolean>) | null,
  setPreference: vi.fn<(key: string, value: string) => Promise<void>>(async () => undefined),
  getPreferences: vi.fn(async () => new Map<string, string>()),
  getBooks: vi.fn(async () => []),
  getSyncStatus: vi.fn(async () => ({
    pendingCount: 0,
    failedCount: 0,
    lastError: null as string | null,
    lastUpdatedAt: null as string | null,
  })),
  saveApiKey: vi.fn(async () => undefined),
  networkConnected: false,
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: mocks.saveApiKey,
  removeApiKey: vi.fn(async () => undefined),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => false,
    getPlatform: () => 'web',
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: mocks.networkConnected,
      connectionType: mocks.networkConnected ? 'wifi' : 'none',
    })),
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
  },
}));

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: vi.fn(async () => ({ remove: async () => undefined })),
    exitApp: vi.fn(async () => undefined),
  },
}));

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: mocks.loadTheme,
  };
});

vi.mock('../i18n/index.svelte', async (importOriginal) => {
  const actual = await importOriginal<typeof I18nModule>();
  mocks.actualSetLocalePreference = actual.setLocalePreference;
  return {
    ...actual,
    setLocalePreference: mocks.setLocalePreference,
  };
});

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    getPreferences: mocks.getPreferences,
    getBooks: mocks.getBooks,
    getSyncStatus: mocks.getSyncStatus,
    setPreference: mocks.setPreference,
  };
});

import Library from './Library.svelte';
import {
  clearBootLocaleCache,
  LOCALE_PREFERENCE_KEY,
  setLocalePreference,
  SUPPORTED_LOCALES,
} from '../i18n/index.svelte';
import { BOOT_THEME_STORAGE_KEY, skeletonThemes } from '../themes/themes';

const server = {
  id: 'server-1',
  displayName: 'Kavita Test',
  baseUrl: 'https://books.example.com',
  credentialRef: 'cred-1',
  kavitaVersion: '0.8.0',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

let target: HTMLDivElement;
let instance: Record<string, unknown> | null = null;

beforeEach(() => {
  if (!Element.prototype.animate) {
    Element.prototype.animate = () =>
      ({
        cancel() {},
        finish() {},
        onfinish: null,
      }) as unknown as Animation;
  }
  mocks.loadTheme.mockReset();
  mocks.loadTheme.mockResolvedValue(true);
  mocks.setLocalePreference.mockReset();
  mocks.setLocalePreference.mockImplementation((next) =>
    mocks.actualSetLocalePreference ? mocks.actualSetLocalePreference(next) : Promise.resolve(true),
  );
  mocks.setPreference.mockReset();
  mocks.setPreference.mockResolvedValue(undefined);
  mocks.getPreferences.mockReset();
  mocks.getPreferences.mockResolvedValue(new Map());
  mocks.getBooks.mockReset();
  mocks.getBooks.mockResolvedValue([]);
  mocks.getSyncStatus.mockReset();
  mocks.getSyncStatus.mockResolvedValue({
    pendingCount: 0,
    failedCount: 0,
    lastError: null,
    lastUpdatedAt: null,
  });
  mocks.saveApiKey.mockReset();
  mocks.saveApiKey.mockResolvedValue(undefined);
  mocks.networkConnected = false;
  window.localStorage.clear();
  vi.restoreAllMocks();
  target = document.createElement('div');
  document.body.innerHTML = '';
  document.body.append(target);
});

afterEach(async () => {
  if (instance) {
    unmount(instance);
    instance = null;
  }
  await mocks.actualSetLocalePreference?.('system');
  clearBootLocaleCache();
});

describe('Library Settings appearance and palette switching', () => {
  it('initializes pendingTheme from the active theme and renders all 23 static swatches without bulk preloading', async () => {
    let resolvePrefs!: (value: Map<string, string>) => void;
    mocks.getPreferences.mockImplementationOnce(
      () =>
        new Promise<Map<string, string>>((resolve) => {
          resolvePrefs = resolve;
        }),
    );

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'eink',
        mode: 'light',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    flushSync();

    const settingsButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    )!;
    expect(settingsButton).toBeTruthy();
    settingsButton.click();
    flushSync();

    expect(mocks.loadTheme).not.toHaveBeenCalled();

    const paletteGroup = target.querySelector('[role="group"][aria-label="Theme palette"]');
    expect(paletteGroup).toBeTruthy();
    const swatchButtons = paletteGroup!.querySelectorAll<HTMLButtonElement>('button');
    expect(swatchButtons).toHaveLength(skeletonThemes.length);

    for (const button of swatchButtons) {
      const colorBars = button.querySelectorAll<HTMLSpanElement>(':scope > span > span');
      expect(colorBars).toHaveLength(3);
      for (const bar of colorBars) {
        expect(bar.getAttribute('style')).toContain('background-color:');
        expect(bar.getAttribute('style')).not.toContain('var(--color-');
      }
    }

    const einkButton = paletteGroup!.querySelector<HTMLButtonElement>(
      'button[aria-label="Use eink theme"]',
    );
    const vintageButton = paletteGroup!.querySelector<HTMLButtonElement>(
      'button[aria-label="Use vintage theme"]',
    );
    expect(einkButton?.getAttribute('aria-pressed')).toBe('true');
    expect(vintageButton?.getAttribute('aria-pressed')).toBe('false');

    resolvePrefs(new Map());
    await Promise.resolve();
  });

  it('orders concurrent updateTheme taps so newer selections win over late completions', async () => {
    let finishSlowCerberus!: (value: boolean) => void;
    mocks.loadTheme.mockImplementation((next) => {
      if (next === 'cerberus') {
        return new Promise<boolean>((resolve) => {
          finishSlowCerberus = resolve;
        });
      }
      return Promise.resolve(true);
    });

    const onThemeChange = vi.fn();
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange,
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    flushSync();

    const settingsButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    )!;
    settingsButton.click();
    flushSync();

    const cerberusBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Use cerberus theme"]',
    )!;
    const einkBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Use eink theme"]')!;

    cerberusBtn.click();
    einkBtn.click();

    await vi.waitFor(() => {
      expect(onThemeChange).toHaveBeenCalledExactlyOnceWith('eink');
      expect(mocks.setPreference).toHaveBeenCalledExactlyOnceWith('uiTheme', 'eink');
    });
    flushSync();
    expect(einkBtn.getAttribute('aria-pressed')).toBe('true');

    finishSlowCerberus(true);
    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    expect(onThemeChange).toHaveBeenCalledExactlyOnceWith('eink');
    expect(mocks.setPreference).toHaveBeenCalledExactlyOnceWith('uiTheme', 'eink');
    expect(einkBtn.getAttribute('aria-pressed')).toBe('true');
    expect(cerberusBtn.getAttribute('aria-pressed')).toBe('false');
  });

  it('renders theme load errors inside Appearance, keeps #replacement-api-key valid, and clears on next valid tap', async () => {
    mocks.loadTheme.mockImplementation(async (next) => {
      if (next === 'crimson') throw new Error('chunk network error');
      return true;
    });

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    flushSync();

    const settingsButton = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Open settings"]',
    )!;
    settingsButton.click();
    flushSync();

    const appearanceSection = target.querySelector(
      'section[aria-labelledby="library-settings-appearance-title"]',
    )!;
    const replacementKeyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    const crimsonBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Use crimson theme"]',
    )!;
    const einkBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Use eink theme"]')!;

    crimsonBtn.click();
    await vi.waitFor(() => {
      const alert = appearanceSection.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain('The theme could not load. Try again.');
    });

    expect(replacementKeyInput.getAttribute('aria-invalid')).toBeNull();
    expect(target.querySelector('#settings-key-error')?.textContent?.trim()).toBe('');

    einkBtn.click();
    await vi.waitFor(() => {
      expect(appearanceSection.querySelector('[role="alert"]')).toBeNull();
      expect(einkBtn.getAttribute('aria-pressed')).toBe('true');
    });
    expect(replacementKeyInput.getAttribute('aria-invalid')).toBeNull();
  });

  it('ignores late failures from superseded theme imports', async () => {
    let rejectSlowCrimson!: (error: Error) => void;
    mocks.loadTheme.mockImplementation((next) => {
      if (next === 'crimson') {
        return new Promise<boolean>((_, reject) => {
          rejectSlowCrimson = reject;
        });
      }
      return Promise.resolve(true);
    });

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    flushSync();

    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    flushSync();

    const appearanceSection = target.querySelector(
      'section[aria-labelledby="library-settings-appearance-title"]',
    )!;
    const crimsonBtn = target.querySelector<HTMLButtonElement>(
      'button[aria-label="Use crimson theme"]',
    )!;
    const einkBtn = target.querySelector<HTMLButtonElement>('button[aria-label="Use eink theme"]')!;

    crimsonBtn.click();
    einkBtn.click();

    await vi.waitFor(() => {
      expect(einkBtn.getAttribute('aria-pressed')).toBe('true');
    });

    rejectSlowCrimson(new Error('late network error'));
    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    expect(appearanceSection.querySelector('[role="alert"]')).toBeNull();
    expect(einkBtn.getAttribute('aria-pressed')).toBe('true');
  });

  it('switches UI language to zh-Hans from Settings and persists uiLocale', async () => {
    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    flushSync();

    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    flushSync();

    const languageSelect = target.querySelector<HTMLSelectElement>('#library-settings-language')!;
    expect(languageSelect).not.toBeNull();
    expect(target.querySelector('#library-settings-title')?.textContent).toBe('Settings');

    languageSelect.value = 'zh-Hans';
    languageSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(target.querySelector('#library-settings-title')?.textContent).toBe('设置');
      expect(document.documentElement.lang).toBe('zh-Hans');
      expect(mocks.setPreference).toHaveBeenCalledWith(LOCALE_PREFERENCE_KEY, 'zh-Hans');
    });
    expect(JSON.parse(window.localStorage.getItem(BOOT_THEME_STORAGE_KEY) ?? '{}')).toMatchObject({
      theme: 'fennec',
      mode: 'dark',
      uiLocale: 'zh-Hans',
    });

    const label = target.querySelector<HTMLLabelElement>('label[for="library-settings-language"]')!;
    expect(label.textContent?.trim()).toBe('语言');
    const descId = languageSelect.getAttribute('aria-describedby')!;
    expect(descId).toBe('library-settings-language-description');
    expect(target.querySelector(`#${descId}`)?.textContent?.trim()).toBe(
      '选择界面显示语言。尚未翻译的条目将自动回退为英文。',
    );
    const options = [...languageSelect.querySelectorAll('option')];
    expect(options[0]?.hasAttribute('lang')).toBe(false);
    for (const [index, locale] of SUPPORTED_LOCALES.entries()) {
      expect(options[index + 1]?.getAttribute('lang')).toBe(locale.code);
    }
  });

  it('keeps the loaded locale, resets #library-settings-language, and skips setPreference when a language switch fails or loses a race', async () => {
    let finishSlowDe!: (applied: boolean) => void;
    mocks.setLocalePreference.mockImplementation((next) => {
      if (next === 'fr') return Promise.resolve(false);
      if (next === 'de') {
        return new Promise<boolean>((resolve) => {
          finishSlowDe = resolve;
        });
      }
      return mocks.actualSetLocalePreference
        ? mocks.actualSetLocalePreference(next)
        : Promise.resolve(true);
    });

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    flushSync();

    target.querySelector<HTMLButtonElement>('button[aria-label="Open settings"]')!.click();
    flushSync();

    const languageSelect = target.querySelector<HTMLSelectElement>('#library-settings-language')!;
    expect(languageSelect.value).toBe('system');

    languageSelect.value = 'fr';
    languageSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(languageSelect.value).toBe('system');
    });
    expect(target.querySelector('#library-settings-title')?.textContent).toBe('Settings');
    expect(mocks.setPreference).not.toHaveBeenCalled();

    languageSelect.value = 'de';
    languageSelect.dispatchEvent(new Event('change', { bubbles: true }));
    languageSelect.value = 'zh-Hans';
    languageSelect.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(target.querySelector('#library-settings-title')?.textContent).toBe('设置');
      expect(mocks.setPreference).toHaveBeenCalledExactlyOnceWith(LOCALE_PREFERENCE_KEY, 'zh-Hans');
    });

    finishSlowDe(false);
    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    expect(languageSelect.value).toBe('zh-Hans');
    expect(target.querySelector('#library-settings-title')?.textContent).toBe('设置');
    expect(mocks.setPreference).toHaveBeenCalledExactlyOnceWith(LOCALE_PREFERENCE_KEY, 'zh-Hans');
  });

  it('localizes catalog refresh, sync, and API key errors in non-English views and wraps unmapped English errors in span[lang="en"]', async () => {
    await setLocalePreference('fr');
    mocks.networkConnected = true;
    mocks.getSyncStatus.mockResolvedValue({
      pendingCount: 1,
      failedCount: 1,
      lastError: 'Custom sync transport fault',
      lastUpdatedAt: '2026-09-01T00:00:00.000Z',
    });

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/api/Series/v2') {
        return new Response('Bad gateway', { status: 502 });
      }
      if (url.pathname === '/api/Library/libraries') {
        return new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      if (url.pathname === '/api/Server/server-info-slim') {
        return new Response(JSON.stringify({ kavitaVersion: '0.8.8' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response('{}', { status: 200 });
    });

    instance = mount(Library, {
      target,
      props: {
        server,
        apiKey: 'test-key',
        theme: 'fennec',
        mode: 'dark',
        onThemeChange: vi.fn(),
        onModeChange: vi.fn(),
        onApiKeyChange: vi.fn(),
        onServerDeleted: vi.fn(),
        onServerChange: vi.fn(),
      },
    });
    flushSync();

    await vi.waitFor(() => {
      expect(target.textContent).toContain('Kavita a renvoyé une erreur (502).');
    });

    const syncBanner = [...target.querySelectorAll('[role="status"]')].find((el) =>
      el.textContent?.includes('Dernière erreur'),
    )!;
    expect(syncBanner).toBeTruthy();
    expect(syncBanner.querySelector('span[lang="en"]')?.textContent).toBe(
      'Custom sync transport fault',
    );

    target.querySelector<HTMLButtonElement>('button[aria-label="Ouvrir les paramètres"]')!.click();
    flushSync();

    mocks.saveApiKey.mockRejectedValueOnce(new Error('Secure enclave unavailable'));
    const keyInput = target.querySelector<HTMLInputElement>('#replacement-api-key')!;
    keyInput.value = 'next-secret';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput
      .closest('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      const settingsErr = target.querySelector('#settings-key-error')!;
      expect(settingsErr.querySelector('span[lang="en"]')?.textContent).toBe(
        'Secure enclave unavailable',
      );
    });
  });
});
