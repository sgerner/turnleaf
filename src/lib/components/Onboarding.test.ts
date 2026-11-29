import { createRequire } from 'node:module';
import type { BackButtonListener } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import { render } from 'svelte/server';
import { describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../database/database';
import {
  handleOnboardingEscapeKeydown,
  hasSavedOnboardingApiKey,
  registerOnboardingBackListener,
  resolveOnboardingApiKey,
  type EscapeKeyEventLike,
} from './onboarding';
import Onboarding from './Onboarding.svelte';

const require = createRequire(import.meta.url);
const { JSDOM } = require('jsdom') as {
  JSDOM: new (html: string) => {
    window: {
      document: Document;
      HTMLInputElement: typeof HTMLInputElement;
    };
  };
};

const savedServer: ServerConfig = {
  id: 'primary',
  displayName: 'Books',
  baseUrl: 'https://books.example.com',
  credentialRef: 'server_primary_api_key',
  kavitaVersion: '0.8.8',
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

function renderOnboarding(
  props: {
    savedServer?: ServerConfig | null;
    savedApiKey?: string | null;
    editAddress?: boolean;
    onCancel?: () => void;
  } = {},
): { body: string; document: Document; InputElement: typeof HTMLInputElement } {
  const { body } = render(Onboarding, {
    props: {
      ...props,
      onConnected: vi.fn(),
    },
  });
  const { window } = new JSDOM(body);
  return { body, document: window.document, InputElement: window.HTMLInputElement };
}

function findLabeledInput(
  doc: Document,
  InputElement: typeof HTMLInputElement,
  labelPrefix: string,
): HTMLInputElement | null {
  for (const label of doc.querySelectorAll('label')) {
    const text = (label.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text.startsWith(labelPrefix)) {
      continue;
    }
    const htmlFor = label.getAttribute('for');
    if (htmlFor) {
      const target = doc.getElementById(htmlFor);
      return target instanceof InputElement ? target : null;
    }
    return label.querySelector('input');
  }
  return null;
}

describe('Onboarding autocomplete attributes', () => {
  it('sets autocomplete attributes and defaults library name to Books during initial setup', () => {
    const { document: doc, InputElement } = renderOnboarding();

    const serverAddressInput = findLabeledInput(doc, InputElement, 'Kavita server address');
    expect(serverAddressInput).not.toBeNull();
    expect(serverAddressInput?.getAttribute('autocomplete')).toBe('url');

    const authKeyInput = doc.getElementById('kavita-auth-key');
    expect(authKeyInput).toBeInstanceOf(InputElement);
    expect(authKeyInput?.getAttribute('autocomplete')).toBe('off');

    const libraryNameInput = findLabeledInput(doc, InputElement, 'Library name Optional');
    expect(libraryNameInput).not.toBeNull();
    expect(libraryNameInput?.getAttribute('class')).toBe('input');
    expect(libraryNameInput?.getAttribute('autocomplete')).toBe('off');
    expect(libraryNameInput?.value).toBe('Books');
    expect(doc.querySelector('[autocomplete="organization"]')).toBeNull();
  });

  it('hides the library name input during reconnect while preserving autocomplete attributes', () => {
    const { document: reconnectDoc, InputElement: ReconnectInput } = renderOnboarding({
      savedServer,
    });
    expect(findLabeledInput(reconnectDoc, ReconnectInput, 'Library name')).toBeNull();
    expect(reconnectDoc.getElementById('kavita-auth-key')?.getAttribute('autocomplete')).toBe(
      'off',
    );

    const { document: editAddressDoc, InputElement: EditInput } = renderOnboarding({
      savedServer,
      editAddress: true,
    });
    expect(findLabeledInput(editAddressDoc, EditInput, 'Library name')).toBeNull();
    expect(
      findLabeledInput(editAddressDoc, EditInput, 'New Kavita server address')?.getAttribute(
        'autocomplete',
      ),
    ).toBe('url');
    expect(editAddressDoc.getElementById('kavita-auth-key')?.getAttribute('autocomplete')).toBe(
      'off',
    );
  });
});

describe('Onboarding saved key reuse and cancel controls', () => {
  it('marks replacement keys optional without exposing savedApiKey in SSR HTML and sets Escape shortcut on Cancel', () => {
    const onCancel = vi.fn();
    const {
      body,
      document: doc,
      InputElement,
    } = renderOnboarding({
      savedServer,
      savedApiKey: 'super-secret-kavita-key',
      editAddress: true,
      onCancel,
    });

    expect(body).not.toContain('super-secret-kavita-key');

    const authKeyInput = findLabeledInput(doc, InputElement, 'New auth key Optional');
    expect(authKeyInput).not.toBeNull();
    expect(authKeyInput?.id).toBe('kavita-auth-key');
    expect(authKeyInput?.value).toBe('');
    expect(authKeyInput?.getAttribute('value')).toBe('');
    expect(authKeyInput?.hasAttribute('required')).toBe(false);

    expect(doc.body.textContent).toContain(
      'Update the server address below to reopen your saved library. Leave the auth key blank to keep your saved key.',
    );
    expect(doc.body.textContent).toContain(
      'Leave blank to keep your saved auth key, or enter a new key to replace it.',
    );

    const cancelButton = Array.from(doc.querySelectorAll('button')).find(
      (button) => button.textContent?.trim() === 'Cancel',
    );
    expect(cancelButton).toBeDefined();
    expect(cancelButton?.getAttribute('aria-keyshortcuts')).toBe('Escape');
  });

  it('keeps #kavita-auth-key required when savedApiKey is absent or blank', () => {
    const { document: recoveryDoc, InputElement: RecoveryInput } = renderOnboarding({
      savedServer,
      savedApiKey: null,
      editAddress: false,
    });
    const recoveryKeyInput = findLabeledInput(recoveryDoc, RecoveryInput, 'Auth key');
    expect(recoveryKeyInput?.hasAttribute('required')).toBe(true);
    expect(
      Array.from(recoveryDoc.querySelectorAll('button')).find(
        (button) => button.textContent?.trim() === 'Cancel',
      ),
    ).toBeUndefined();

    const { document: blankSavedDoc, InputElement: BlankSavedInput } = renderOnboarding({
      savedServer,
      savedApiKey: '   ',
      editAddress: true,
    });
    const blankSavedKeyInput = findLabeledInput(blankSavedDoc, BlankSavedInput, 'Auth key');
    expect(blankSavedKeyInput?.hasAttribute('required')).toBe(true);
  });

  it('resolves saved vs replacement auth keys with trimming', () => {
    expect(hasSavedOnboardingApiKey('saved-key')).toBe(true);
    expect(hasSavedOnboardingApiKey('  saved-key  ')).toBe(true);
    expect(hasSavedOnboardingApiKey('')).toBe(false);
    expect(hasSavedOnboardingApiKey('   ')).toBe(false);
    expect(hasSavedOnboardingApiKey(null)).toBe(false);
    expect(hasSavedOnboardingApiKey(undefined)).toBe(false);

    expect(resolveOnboardingApiKey('', '  saved-key  ')).toBe('saved-key');
    expect(resolveOnboardingApiKey('   ', 'saved-key')).toBe('saved-key');
    expect(resolveOnboardingApiKey('  replacement-key  ', 'saved-key')).toBe('replacement-key');
    expect(resolveOnboardingApiKey('', null)).toBe('');
    expect(resolveOnboardingApiKey('   ', '   ')).toBe('');
  });

  it('handles Escape cancellation only when onCancel is present, not busy, and unmodified', () => {
    const createKeyEvent = (overrides: Partial<EscapeKeyEventLike> = {}): EscapeKeyEventLike => ({
      key: 'Escape',
      defaultPrevented: false,
      ctrlKey: false,
      metaKey: false,
      altKey: false,
      shiftKey: false,
      preventDefault: vi.fn(),
      ...overrides,
    });

    const onCancel = vi.fn();
    const idleEscape = createKeyEvent();
    expect(handleOnboardingEscapeKeydown(idleEscape, { busy: false, onCancel })).toBe(true);
    expect(idleEscape.preventDefault).toHaveBeenCalledTimes(1);
    expect(onCancel).toHaveBeenCalledTimes(1);

    const busyEscape = createKeyEvent();
    expect(handleOnboardingEscapeKeydown(busyEscape, { busy: true, onCancel })).toBe(false);
    expect(busyEscape.preventDefault).not.toHaveBeenCalled();
    expect(onCancel).toHaveBeenCalledTimes(1);

    const missingCancelEscape = createKeyEvent();
    expect(handleOnboardingEscapeKeydown(missingCancelEscape, { busy: false })).toBe(false);
    expect(missingCancelEscape.preventDefault).not.toHaveBeenCalled();

    const preventedEscape = createKeyEvent({ defaultPrevented: true });
    expect(handleOnboardingEscapeKeydown(preventedEscape, { busy: false, onCancel })).toBe(false);

    for (const modifier of ['ctrlKey', 'metaKey', 'altKey', 'shiftKey'] as const) {
      const modifiedEscape = createKeyEvent({ [modifier]: true });
      expect(handleOnboardingEscapeKeydown(modifiedEscape, { busy: false, onCancel })).toBe(false);
    }

    const enterEvent = createKeyEvent({ key: 'Enter' });
    expect(handleOnboardingEscapeKeydown(enterEvent, { busy: false, onCancel })).toBe(false);
  });

  it('registers Capacitor backButton listener, guards busy state, and removes handles on unmount', async () => {
    const noopAddListener = vi.fn();
    const noopCleanup = registerOnboardingBackListener(
      { addListener: noopAddListener },
      { isBusy: () => false, getOnCancel: () => undefined },
    );
    expect(noopAddListener).not.toHaveBeenCalled();
    noopCleanup();

    let registeredListener: BackButtonListener | null = null;
    const removeHandle = vi.fn().mockResolvedValue(undefined);
    const addListener = vi.fn(async (_event: 'backButton', listener: BackButtonListener) => {
      registeredListener = listener;
      return { remove: removeHandle };
    });

    let busy = false;
    const onCancel = vi.fn();
    const cleanup = registerOnboardingBackListener(
      { addListener },
      { isBusy: () => busy, getOnCancel: () => onCancel },
    );

    await Promise.resolve();
    expect(addListener).toHaveBeenCalledTimes(1);
    expect(registeredListener).not.toBeNull();

    registeredListener!({ canGoBack: false });
    expect(onCancel).toHaveBeenCalledTimes(1);

    busy = true;
    registeredListener!({ canGoBack: false });
    expect(onCancel).toHaveBeenCalledTimes(1);

    busy = false;
    cleanup();
    expect(removeHandle).toHaveBeenCalledTimes(1);

    registeredListener!({ canGoBack: false });
    expect(onCancel).toHaveBeenCalledTimes(1);
  });

  it('removes late-resolving backButton handles immediately if Onboarding unmounts first', async () => {
    let resolveHandle!: (handle: PluginListenerHandle) => void;
    const lateRemove = vi.fn().mockResolvedValue(undefined);
    const addListener = vi.fn(
      () =>
        new Promise<PluginListenerHandle>((resolve) => {
          resolveHandle = resolve;
        }),
    );

    const onCancel = vi.fn();
    const cleanup = registerOnboardingBackListener(
      { addListener },
      { isBusy: () => false, getOnCancel: () => onCancel },
    );

    cleanup();
    expect(lateRemove).not.toHaveBeenCalled();

    resolveHandle({ remove: lateRemove });
    await Promise.resolve();
    expect(lateRemove).toHaveBeenCalledTimes(1);
  });
});
