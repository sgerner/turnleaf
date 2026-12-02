// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getPreferences } from '../database/database';
import { hi } from '../i18n/hi';
import { ja } from '../i18n/ja';
import { setLocalePreference } from '../i18n/index.svelte';
import Onboarding from './Onboarding.svelte';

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

describe('Onboarding live language switching and reactive localized errors', () => {
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(async () => {
    if (!Element.prototype.animate) {
      Element.prototype.animate = () =>
        ({
          cancel() {},
          finish() {},
          onfinish: null,
        }) as unknown as Animation;
    }
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    await setLocalePreference('en');
    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    await setLocalePreference('system');
    target.remove();
  });

  it('switches UI copy, html[lang], untouched default library name, and active connection error banner live when uiLocale changes', async () => {
    instance = mount(Onboarding, {
      target,
      props: {
        onConnected: vi.fn(),
      },
    });
    flushSync();

    const languageSelect = target.querySelector<HTMLSelectElement>('[data-language-select]');
    expect(languageSelect).not.toBeNull();
    expect(document.documentElement.lang).toBe('en');

    const inputs = [...target.querySelectorAll<HTMLInputElement>('input')];
    const urlInput = inputs[0]!;
    const libraryNameInput = inputs[2]!;
    expect(libraryNameInput.value).toBe('Books');

    urlInput.value = 'ftp://invalid.example.com';
    flushSync(() => {
      urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const form = target.querySelector('form')!;
    flushSync(() => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    });

    await vi.waitFor(() => {
      expect(target.querySelector('#connection-error')?.textContent?.trim()).toBe(
        'The server address must use HTTPS or HTTP.',
      );
    });

    languageSelect!.value = 'hi';
    flushSync(() => {
      languageSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe('hi');
      expect(libraryNameInput.value).toBe(hi['onboarding.defaultLibraryName']);
      expect(target.querySelector('#connection-error')?.textContent?.trim()).toBe(
        hi['errors.serverUrl.protocol'],
      );
    });
    await vi.waitFor(async () => {
      const prefs = await getPreferences(['uiLocale']);
      expect(prefs.get('uiLocale')).toBe('hi');
    });

    languageSelect!.value = 'ja';
    flushSync(() => {
      languageSelect!.dispatchEvent(new Event('change', { bubbles: true }));
    });

    await vi.waitFor(() => {
      expect(document.documentElement.lang).toBe('ja');
      expect(libraryNameInput.value).toBe(ja['onboarding.defaultLibraryName']);
      expect(target.querySelector('#connection-error')?.textContent?.trim()).toBe(
        ja['errors.serverUrl.protocol'],
      );
    });
  });
});
