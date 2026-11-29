// @vitest-environment jsdom

import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerConfig } from '../database/database';
import { getServerShelves } from '../database/shelves';
import Onboarding from './Onboarding.svelte';

vi.mock('../native/credentials', () => ({
  saveApiKey: vi.fn(async () => undefined),
  removeApiKey: vi.fn(async () => undefined),
}));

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

describe('Onboarding one-step sign-in and book library persistence', () => {
  let target: HTMLDivElement;
  let instance: Record<string, unknown> | null = null;

  beforeEach(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: new MemoryStorage(),
    });
    if (!Element.prototype.animate) {
      Element.prototype.animate = vi.fn(() => {
        let cancelled = false;
        const animation = {
          currentTime: 0,
          effect: null,
          playState: 'finished' as AnimationPlayState,
          onfinish: null as ((this: Animation, ev: AnimationPlaybackEvent) => unknown) | null,
          cancel: () => {
            cancelled = true;
            animation.playState = 'idle';
          },
          finish: () => undefined,
        };
        queueMicrotask(() => {
          if (!cancelled) {
            animation.onfinish?.call(
              animation as unknown as Animation,
              new Event('finish') as AnimationPlaybackEvent,
            );
          }
        });
        return animation as unknown as Animation;
      });
    }
    target = document.createElement('div');
    document.body.appendChild(target);
  });

  afterEach(async () => {
    if (instance) {
      await unmount(instance);
      instance = null;
    }
    target.remove();
    vi.restoreAllMocks();
  });

  it('completes one-step sign-in and persists accessible book libraries immediately', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response(
            JSON.stringify([
              { id: 1, name: 'Manga', type: 0 },
              { id: 2, name: 'Sci-Fi & Fantasy', type: 2 },
              { id: 4, name: 'Light Novels', type: 4 },
            ]),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          ),
      ),
    );

    let connectedServer: ServerConfig | null = null;
    instance = mount(Onboarding, {
      target,
      props: {
        onConnected: (server) => {
          connectedServer = server;
        },
      },
    });
    flushSync();

    const urlInput = target.querySelector('input[type="url"]') as HTMLInputElement;
    const keyInput = target.querySelector('#kavita-auth-key') as HTMLInputElement;
    urlInput.value = 'https://books.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'reader-key-123';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = target.querySelector('form')!;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await vi.waitFor(() => {
      expect(connectedServer).not.toBeNull();
    });

    const shelves = await getServerShelves(connectedServer!.id);
    expect(shelves.libraries).toEqual([
      { id: 2, name: 'Sci-Fi & Fantasy', type: 2 },
      { id: 4, name: 'Light Novels', type: 4 },
    ]);
  });
});
