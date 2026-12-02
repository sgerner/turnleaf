// @vitest-environment jsdom

import { flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../database/database';
import { SUPPORTED_LOCALES } from '../i18n/index.svelte';
import Onboarding from './Onboarding.svelte';

const savedServer: ServerConfig = {
  id: 'primary',
  displayName: 'Books',
  baseUrl: 'https://books.example.com',
  credentialRef: 'server_primary_api_key',
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

let mounted: Record<string, unknown> | null = null;

function renderOnboarding(
  props: {
    savedServer?: ServerConfig | null;
  } = {},
): Document {
  if (mounted) {
    void unmount(mounted);
    mounted = null;
  }
  document.body.innerHTML = '';
  const target = document.createElement('div');
  document.body.append(target);
  mounted = mount(Onboarding, {
    target,
    intro: false,
    props: {
      ...props,
      onConnected: vi.fn(),
    },
  });
  flushSync();
  return document;
}

function findLabeledInput(doc: Document, labelPrefix: string): HTMLInputElement | null {
  for (const label of doc.querySelectorAll('label')) {
    const text = (label.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text.startsWith(labelPrefix)) {
      continue;
    }
    const htmlFor = label.getAttribute('for');
    if (htmlFor) {
      const target = doc.getElementById(htmlFor);
      return target instanceof HTMLInputElement ? target : null;
    }
    return label.querySelector('input');
  }
  return null;
}

describe('Onboarding autocomplete attributes', () => {
  beforeEach(() => {
    if (typeof Element.prototype.animate !== 'function') {
      Element.prototype.animate = () =>
        ({
          finished: Promise.resolve(),
          cancel: () => {},
          onfinish: null,
        }) as unknown as Animation;
    }
  });

  afterEach(async () => {
    if (mounted) {
      await unmount(mounted);
      mounted = null;
    }
    document.body.innerHTML = '';
  });

  it('sets autocomplete attributes and defaults library name to Books during initial setup', () => {
    const doc = renderOnboarding();

    const languageLabel = doc.querySelector('label[for="onboarding-language"]');
    expect(languageLabel?.textContent?.trim()).toBe('Language');
    const languageSelect = doc.getElementById('onboarding-language');
    expect(languageSelect?.getAttribute('aria-describedby')).toBe(
      'onboarding-language-description',
    );
    const options = [...(languageSelect?.querySelectorAll('option') ?? [])];
    expect(options).toHaveLength(1 + SUPPORTED_LOCALES.length);
    expect(options[0]?.hasAttribute('lang')).toBe(false);
    for (const [index, locale] of SUPPORTED_LOCALES.entries()) {
      expect(options[index + 1]?.getAttribute('lang')).toBe(locale.code);
    }

    const serverAddressInput = findLabeledInput(doc, 'Kavita server address');
    expect(serverAddressInput).not.toBeNull();
    expect(serverAddressInput?.getAttribute('autocomplete')).toBe('url');

    const authKeyInput = doc.getElementById('kavita-auth-key');
    expect(authKeyInput).toBeInstanceOf(HTMLInputElement);
    expect(authKeyInput?.getAttribute('autocomplete')).toBe('off');

    const libraryNameInput = findLabeledInput(doc, 'Library name Optional');
    expect(libraryNameInput).not.toBeNull();
    expect(libraryNameInput?.getAttribute('class')).toBe('input min-h-11');
    expect(libraryNameInput?.getAttribute('autocomplete')).toBe('off');
    expect(libraryNameInput?.value).toBe('Books');
    expect(doc.querySelector('[autocomplete="organization"]')).toBeNull();
  });

  it('hides the library name input during reconnect while preserving autocomplete attributes', () => {
    const doc = renderOnboarding({
      savedServer,
    });
    expect(findLabeledInput(doc, 'Library name')).toBeNull();
    expect(doc.getElementById('kavita-auth-key')?.getAttribute('autocomplete')).toBe('off');

    const changeAddressButton = Array.from(doc.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    );
    expect(changeAddressButton).toBeDefined();
    changeAddressButton?.click();
    flushSync();

    expect(findLabeledInput(doc, 'Library name')).toBeNull();
    expect(findLabeledInput(doc, 'New Kavita server address')?.getAttribute('autocomplete')).toBe(
      'url',
    );
    expect(doc.getElementById('kavita-auth-key')?.getAttribute('autocomplete')).toBe('off');
  });

  it('cancels a reconnect address edit with Escape and restores focus to its toggle', async () => {
    const doc = renderOnboarding({ savedServer });
    const changeAddressButton = Array.from(doc.querySelectorAll('button')).find(
      (btn) => btn.textContent?.trim() === 'Change server address',
    );
    expect(changeAddressButton).toBeDefined();
    changeAddressButton?.click();
    flushSync();

    expect(findLabeledInput(doc, 'New Kavita server address')).not.toBeNull();
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(event);
    flushSync();
    await tick();

    expect(event.defaultPrevented).toBe(true);
    expect(findLabeledInput(doc, 'New Kavita server address')).toBeNull();
    expect(changeAddressButton?.textContent?.trim()).toBe('Change server address');
    expect(doc.activeElement).toBe(changeAddressButton);
  });
});
