// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type * as CapacitorCoreModule from '@capacitor/core';
import { CapacitorHttp } from '@capacitor/core';
import { Network } from '@capacitor/network';
import type * as DatabaseModule from '../database/database';

const capacitorRuntime = vi.hoisted(() => ({ native: true }));
const saveApiKeyMock = vi.hoisted(() => vi.fn(async () => {}));
const removeApiKeyMock = vi.hoisted(() => vi.fn(async () => {}));

vi.mock('@capacitor/core', async (importOriginal) => {
  const actual = await importOriginal<typeof CapacitorCoreModule>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => capacitorRuntime.native,
      getPlatform: () => (capacitorRuntime.native ? 'android' : 'web'),
      convertFileSrc: (value: string) => value,
    },
    CapacitorHttp: {
      get: vi.fn(),
      request: vi.fn(),
    },
  };
});

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: vi.fn(async () => ({
      connected: false,
      connectionType: 'wifi',
    })),
  },
}));

vi.mock('../database/database', async (importOriginal) => {
  const actual = await importOriginal<typeof DatabaseModule>();
  const wrapped: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(actual)) {
    if (typeof value === 'function') {
      wrapped[key] = (...args: unknown[]) => {
        const previous = capacitorRuntime.native;
        capacitorRuntime.native = false;
        try {
          return (value as (...fnArgs: unknown[]) => unknown)(...args);
        } finally {
          capacitorRuntime.native = previous;
        }
      };
    } else {
      wrapped[key] = value;
    }
  }
  return wrapped;
});

vi.mock('../native/credentials', () => ({
  saveApiKey: saveApiKeyMock,
  removeApiKey: removeApiKeyMock,
}));

import { getServer, resetLocalDatabase } from '../database/database';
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

describe('Onboarding native unvalidated Wi-Fi connection setup', () => {
  let target: HTMLDivElement | null = null;
  let instance: Record<string, unknown> | null = null;

  beforeEach(async () => {
    capacitorRuntime.native = true;
    Object.defineProperty(navigator, 'onLine', { configurable: true, value: true });
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    saveApiKeyMock.mockClear();
    removeApiKeyMock.mockClear();
    vi.mocked(CapacitorHttp.request).mockReset();
    vi.mocked(Network.getStatus).mockReset();
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: false,
      connectionType: 'wifi',
    });
    Element.prototype.animate = (() => {
      const anim = {
        playState: 'running',
        onfinish: null as ((event: AnimationPlaybackEvent) => void) | null,
        cancel() {
          anim.playState = 'idle';
        },
        finish() {
          anim.playState = 'finished';
        },
        finished: Promise.resolve(),
      };
      queueMicrotask(() => {
        if (anim.playState !== 'idle') {
          anim.playState = 'finished';
          anim.onfinish?.(new Event('finish') as AnimationPlaybackEvent);
        }
      });
      return anim as unknown as Animation;
    }) as typeof Element.prototype.animate;

    await resetLocalDatabase();
    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    target?.remove();
    target = null;
    vi.restoreAllMocks();
  });

  it('completes setup when Network.getStatus reports connected: false on active local Wi-Fi', async () => {
    vi.mocked(CapacitorHttp.request).mockImplementation(async (options) => {
      if (options.url.endsWith('/api/Library/libraries')) {
        return {
          status: 200,
          headers: {},
          data: JSON.stringify([{ id: 1, name: 'Local Books', type: 2 }]),
          url: options.url,
        };
      }
      return {
        status: 200,
        headers: {},
        data: JSON.stringify({ version: '0.8.8' }),
        url: options.url,
      };
    });

    const onConnected = vi.fn();
    instance = mount(Onboarding, {
      target: target!,
      props: { onConnected },
    });
    flushSync();

    const urlInput = target!.querySelector<HTMLInputElement>('input[type="url"]');
    expect(urlInput).not.toBeNull();
    urlInput!.value = 'http://192.168.1.50:5000';
    urlInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const allowHttpCheckbox = target!.querySelector<HTMLInputElement>('input[type="checkbox"]');
    expect(allowHttpCheckbox).not.toBeNull();
    allowHttpCheckbox!.checked = true;
    allowHttpCheckbox!.dispatchEvent(new Event('change', { bubbles: true }));
    flushSync();

    const keyInput = target!.querySelector<HTMLInputElement>('#kavita-auth-key');
    expect(keyInput).not.toBeNull();
    keyInput!.value = 'local-wifi-api-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = target!.querySelector<HTMLFormElement>('form');
    expect(form).not.toBeNull();
    form!.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(onConnected).toHaveBeenCalledTimes(1);
    });

    expect(saveApiKeyMock).toHaveBeenCalledWith('server_primary_api_key', 'local-wifi-api-key');
    expect(onConnected).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'primary',
        baseUrl: 'http://192.168.1.50:5000',
        kavitaVersion: '0.8.8',
      }),
      'local-wifi-api-key',
      [],
      null,
      false,
      {
        credentialRefs: [],
        rotatedNamespaces: [],
      },
    );
    expect(await getServer()).toMatchObject({
      id: 'primary',
      baseUrl: 'http://192.168.1.50:5000',
    });
  });

  it('blocks setup without native HTTP calls when all device radios are off', async () => {
    vi.mocked(Network.getStatus).mockResolvedValue({
      connected: false,
      connectionType: 'none',
    });

    const onConnected = vi.fn();
    instance = mount(Onboarding, {
      target: target!,
      props: { onConnected },
    });
    flushSync();

    const urlInput = target!.querySelector<HTMLInputElement>('input[type="url"]');
    urlInput!.value = 'https://books.example.com';
    urlInput!.dispatchEvent(new Event('input', { bubbles: true }));
    const keyInput = target!.querySelector<HTMLInputElement>('#kavita-auth-key');
    keyInput!.value = 'some-key';
    keyInput!.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    target!
      .querySelector<HTMLFormElement>('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(target!.querySelector('#connection-error')?.textContent).toContain(
        'No network connection',
      );
    });

    expect(CapacitorHttp.request).not.toHaveBeenCalled();
    expect(onConnected).not.toHaveBeenCalled();
  });
});
