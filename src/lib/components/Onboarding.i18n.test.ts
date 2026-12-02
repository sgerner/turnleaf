// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as DatabaseModule from '../database/database';
import type { ServerConfig } from '../database/database';
import { clearDiagnostics, exportDiagnostics } from '../diagnostics/log';
import { es } from '../i18n/es';
import { SUPPORTED_LOCALES, setLocalePreference } from '../i18n/index.svelte';
import { BOOT_THEME_STORAGE_KEY } from '../themes/themes';

const mocks = vi.hoisted(() => ({
  saveApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
  saveServer: vi.fn(async () => undefined),
  setPreference: vi.fn(async () => undefined),
}));

vi.mock('../native/credentials', () => ({
  saveApiKey: mocks.saveApiKey,
  removeApiKey: mocks.removeApiKey,
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  return {
    ...actual,
    saveServer: mocks.saveServer,
    setPreference: mocks.setPreference,
  };
});

import Onboarding from './Onboarding.svelte';

describe('Onboarding language selector and localized errors', () => {
  let mounted: Record<string, unknown> | null = null;
  let target: HTMLDivElement | null = null;

  afterEach(async () => {
    if (mounted) {
      unmount(mounted);
      mounted = null;
    }
    target?.remove();
    target = null;
    await setLocalePreference('system');
    window.localStorage.clear();
    mocks.saveApiKey.mockReset();
    mocks.saveApiKey.mockResolvedValue(undefined);
    mocks.removeApiKey.mockReset();
    mocks.removeApiKey.mockResolvedValue(undefined);
    mocks.saveServer.mockReset();
    mocks.saveServer.mockResolvedValue(undefined);
    mocks.setPreference.mockReset();
    mocks.setPreference.mockResolvedValue(undefined);
    vi.restoreAllMocks();
    await clearDiagnostics();
  });

  function mountOnboarding(
    props: { savedServer?: ServerConfig | null; editAddress?: boolean } = {},
  ) {
    if (!Element.prototype.animate) {
      Element.prototype.animate = () =>
        ({
          cancel() {},
          finish() {},
          onfinish: null,
        }) as unknown as Animation;
    }
    target = document.createElement('div');
    document.body.append(target);
    mounted = mount(Onboarding, {
      target,
      props: {
        ...props,
        onConnected: vi.fn(),
      },
    });
    flushSync();
    return target;
  }

  it('renders LanguageSelect with concise label, aria-describedby helper text, and BCP 47 lang on all 8 locale options', () => {
    const container = mountOnboarding();
    const select = container.querySelector<HTMLSelectElement>('#onboarding-language')!;
    expect(select).not.toBeNull();

    const label = container.querySelector<HTMLLabelElement>('label[for="onboarding-language"]')!;
    expect(label).not.toBeNull();
    expect(label.textContent?.trim()).toBe('Language');

    const descId = select.getAttribute('aria-describedby')!;
    expect(descId).toBe('onboarding-language-description');
    expect(container.querySelector(`#${descId}`)?.textContent?.trim()).toBe(
      'Choose the interface language. Missing translations fall back to English.',
    );

    const options = [...select.querySelectorAll('option')];
    expect(options).toHaveLength(1 + SUPPORTED_LOCALES.length);
    expect(options[0]?.value).toBe('system');
    expect(options[0]?.hasAttribute('lang')).toBe(false);

    for (const [index, locale] of SUPPORTED_LOCALES.entries()) {
      const optionEl = options[index + 1]!;
      expect(optionEl.value).toBe(locale.code);
      expect(optionEl.getAttribute('lang')).toBe(locale.code);
      expect(optionEl.textContent?.trim()).toBe(locale.nativeName);
    }
  });

  it('refreshes untouched default library name when switching languages while preserving user-edited names', async () => {
    const container = mountOnboarding();
    const select = container.querySelector<HTMLSelectElement>('#onboarding-language')!;
    const inputs = [...container.querySelectorAll<HTMLInputElement>('input')];
    const libraryNameInput = inputs.at(-1)!;
    expect(libraryNameInput.value).toBe('Books');

    select.value = 'es';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(libraryNameInput.value).toBe('Libros');
    });
    expect(JSON.parse(window.localStorage.getItem(BOOT_THEME_STORAGE_KEY) ?? '{}')).toMatchObject({
      uiLocale: 'es',
    });

    libraryNameInput.value = 'Mi Estantería';
    libraryNameInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    select.value = 'ja';
    select.dispatchEvent(new Event('change', { bubbles: true }));

    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe('ja');
    });
    expect(libraryNameInput.value).toBe('Mi Estantería');
  });

  it('renders localized URL and Kavita errors and wraps unmapped raw English Error messages in span[lang="en"]', async () => {
    const container = mountOnboarding();
    const select = container.querySelector<HTMLSelectElement>('#onboarding-language')!;
    select.value = 'es';
    select.dispatchEvent(new Event('change', { bubbles: true }));
    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe('es');
    });

    const form = container.querySelector('form')!;
    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = container.querySelector<HTMLInputElement>('#kavita-auth-key')!;

    urlInput.value = 'ftp://books.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'secret-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    await Promise.resolve();
    flushSync();

    const alert = container.querySelector('#connection-error')!;
    expect(alert.textContent?.trim()).toBe(es['error.serverUrl.invalidProtocol']);
    expect(alert.querySelector('[lang="en"]')).toBeNull();

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify([{ id: 1, name: 'Books', type: 2 }]), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('0.8.8', { status: 200 }));
    mocks.saveApiKey.mockRejectedValueOnce(new Error('Keychain hardware locked'));

    urlInput.value = 'https://books.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      const englishSpan = alert.querySelector('span[lang="en"]');
      expect(englishSpan?.textContent).toBe('Keychain hardware locked');
    });
    const diagnosticsReport = exportDiagnostics({ appVersion: '0.4.0', platform: 'web' });
    expect(diagnosticsReport).toContain('invalid-server-url');
    expect(diagnosticsReport).toContain('credential-save-failed');
  });
});
