import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RestoredListenerEvent } from '@capacitor/app';

const appMocks = vi.hoisted(() => {
  const listeners = new Set<(event: RestoredListenerEvent) => void>();
  return {
    listeners,
    addListener: vi.fn(
      async (
        eventName: string,
        listener: (event: RestoredListenerEvent) => void,
      ): Promise<{ remove: () => Promise<void> }> => {
        if (eventName === 'appRestoredResult') {
          listeners.add(listener);
          return {
            remove: vi.fn(async () => {
              listeners.delete(listener);
            }),
          };
        }
        return { remove: vi.fn(async () => {}) };
      },
    ),
  };
});

vi.mock('@capacitor/app', () => ({
  App: {
    addListener: appMocks.addListener,
  },
}));

import {
  parseRestoredTransferEvent,
  resetRestoredTransferCoordinator,
  startRestoredTransferListener,
  subscribeRestoredTransfer,
  type RestoredTransferEvent,
} from './restored-transfer';

describe('restored-transfer coordinator', () => {
  afterEach(() => {
    resetRestoredTransferCoordinator();
    appMocks.listeners.clear();
    appMocks.addListener.mockClear();
  });

  it('filters pluginId and methodName strictly', () => {
    expect(
      parseRestoredTransferEvent({
        pluginId: 'Camera',
        methodName: 'importJsonDocument',
        success: true,
        data: { imported: true, content: '{}' },
      }),
    ).toBeNull();

    expect(
      parseRestoredTransferEvent({
        pluginId: 'AppPrivateTransfer',
        methodName: 'downloadFile',
        success: true,
        data: { path: '/tmp/book.epub' },
      }),
    ).toBeNull();

    expect(
      parseRestoredTransferEvent({
        pluginId: 'AppPrivateTransfer',
        methodName: 'importJsonDocument',
        success: true,
        data: { imported: true, content: '{"version":3}', fileName: ' backup.json ' },
      }),
    ).toEqual({
      methodName: 'importJsonDocument',
      success: true,
      data: {
        imported: true,
        content: '{"version":3}',
        fileName: 'backup.json',
      },
    });

    expect(
      parseRestoredTransferEvent({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportText',
        success: false,
        error: { message: 'Could not export text file.' },
      }),
    ).toEqual({
      methodName: 'exportText',
      success: false,
      errorMessage: 'Could not export text file.',
    });
  });

  it('buffers early appRestoredResult events until subscribed and drains them once', async () => {
    const stop = startRestoredTransferListener();
    await vi.waitFor(() => {
      expect(appMocks.listeners.size).toBe(1);
    });

    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'importJsonDocument',
        success: true,
        data: { imported: true, content: '{"books":[]}', fileName: 'notes.json' },
      });
    }

    const receivedFirst: RestoredTransferEvent[] = [];
    const unsubscribeFirst = subscribeRestoredTransfer((event) => {
      receivedFirst.push(event);
    });
    expect(receivedFirst).toHaveLength(1);
    expect(receivedFirst[0]).toEqual({
      methodName: 'importJsonDocument',
      success: true,
      data: { imported: true, content: '{"books":[]}', fileName: 'notes.json' },
    });
    unsubscribeFirst();

    // Re-subscribing must not replay the already consumed event.
    const receivedSecond: RestoredTransferEvent[] = [];
    const unsubscribeSecond = subscribeRestoredTransfer((event) => {
      receivedSecond.push(event);
    });
    expect(receivedSecond).toHaveLength(0);

    // Live events while subscribed are delivered immediately.
    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: true,
        data: { exported: true, fileName: 'turnleaf-backup.json' },
      });
    }
    expect(receivedSecond).toEqual([
      {
        methodName: 'exportDocument',
        success: true,
        data: { exported: true, fileName: 'turnleaf-backup.json' },
      },
    ]);

    unsubscribeSecond();
    stop();
  });

  it('discards buffered events and removes the native listener when stopped', async () => {
    let resolveHandle!: (handle: { remove: () => Promise<void> }) => void;
    const removeSpy = vi.fn(async () => {});
    appMocks.addListener.mockImplementationOnce(
      (_eventName, listener) =>
        new Promise((resolve) => {
          appMocks.listeners.add(listener);
          resolveHandle = resolve;
        }),
    );

    const stop = startRestoredTransferListener();
    // Emit before stopping while no subscriber is attached.
    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportMarkdown',
        success: true,
        data: { exported: true, fileName: 'notes.md' },
      });
    }

    // Stop before addListener resolves; buffered events must be discarded and handle removed on resolve.
    stop();
    resolveHandle({ remove: removeSpy });
    await vi.waitFor(() => {
      expect(removeSpy).toHaveBeenCalledTimes(1);
    });

    const received: RestoredTransferEvent[] = [];
    const unsubscribe = subscribeRestoredTransfer((event) => {
      received.push(event);
    });
    expect(received).toHaveLength(0);
    await unsubscribe.drained;
    unsubscribe();
  });

  it('prevents stale replay across subscriber handoff from startup recovery to Library', async () => {
    const stop = startRestoredTransferListener();
    await vi.waitFor(() => {
      expect(appMocks.listeners.size).toBe(1);
    });

    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: false,
        error: { message: 'Could not stage export payload.' },
      });
    }

    const startupEvents: RestoredTransferEvent[] = [];
    const unsubscribeStartup = subscribeRestoredTransfer((event) => {
      startupEvents.push(event);
    });
    expect(startupEvents).toEqual([
      {
        methodName: 'exportDocument',
        success: false,
        errorMessage: 'Could not stage export payload.',
      },
    ]);
    unsubscribeStartup();

    const libraryEvents: RestoredTransferEvent[] = [];
    const unsubscribeLibrary = subscribeRestoredTransfer((event) => {
      libraryEvents.push(event);
    });
    expect(libraryEvents).toEqual([]);

    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: true,
        data: { exported: true, fileName: 'library-backup.json' },
      });
    }
    expect(libraryEvents).toEqual([
      {
        methodName: 'exportDocument',
        success: true,
        data: { exported: true, fileName: 'library-backup.json' },
      },
    ]);

    unsubscribeLibrary();
    stop();
  });

  it('awaits async subscribers via drained in order and stops if unsubscribed mid-drain', async () => {
    const stop = startRestoredTransferListener();
    await vi.waitFor(() => {
      expect(appMocks.listeners.size).toBe(1);
    });

    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'importJsonDocument',
        success: true,
        data: { imported: true, content: '{"books":[]}', fileName: 'first.json' },
      });
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: true,
        data: { exported: true, fileName: 'second.json' },
      });
    }

    let resolveFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      resolveFirst = resolve;
    });
    const order: string[] = [];
    let drainedSettled = false;

    const subscription = subscribeRestoredTransfer(async (event) => {
      order.push(`start:${event.methodName}`);
      if (event.methodName === 'importJsonDocument') {
        await firstGate;
      }
      order.push(`end:${event.methodName}`);
    });
    void subscription.drained.then(() => {
      drainedSettled = true;
    });

    await Promise.resolve();
    expect(order).toEqual(['start:importJsonDocument']);
    expect(drainedSettled).toBe(false);

    resolveFirst();
    await subscription.drained;
    expect(drainedSettled).toBe(true);
    expect(order).toEqual([
      'start:importJsonDocument',
      'end:importJsonDocument',
      'start:exportDocument',
      'end:exportDocument',
    ]);
    subscription();

    // Unsubscribing while the first buffered event is still pending skips remaining events.
    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'importJsonDocument',
        success: true,
        data: { imported: true, content: '{"books":[]}', fileName: 'one.json' },
      });
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportText',
        success: true,
        data: { exported: true, fileName: 'two.txt' },
      });
    }

    let resolveCancelGate!: () => void;
    const cancelGate = new Promise<void>((resolve) => {
      resolveCancelGate = resolve;
    });
    const receivedAfterCancel: string[] = [];
    const secondSub = subscribeRestoredTransfer(async (event) => {
      receivedAfterCancel.push(event.methodName);
      if (event.methodName === 'importJsonDocument') {
        await cancelGate;
      }
    });
    secondSub();
    resolveCancelGate();
    await secondSub.drained;
    expect(receivedAfterCancel).toEqual(['importJsonDocument']);

    stop();
  });

  it('always resolves drained and continues draining when a buffered subscriber throws or rejects', async () => {
    const stop = startRestoredTransferListener();
    await vi.waitFor(() => {
      expect(appMocks.listeners.size).toBe(1);
    });

    for (const listener of appMocks.listeners) {
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'importJsonDocument',
        success: true,
        data: { imported: true, content: '{"books":[]}', fileName: 'sync-throw.json' },
      });
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportDocument',
        success: true,
        data: { exported: true, fileName: 'async-reject.json' },
      });
      listener({
        pluginId: 'AppPrivateTransfer',
        methodName: 'exportText',
        success: true,
        data: { exported: true, fileName: 'after-errors.txt' },
      });
    }

    const visited: string[] = [];
    const subscription = subscribeRestoredTransfer((event) => {
      visited.push(event.methodName);
      if (event.methodName === 'importJsonDocument') {
        throw new Error('sync boom');
      }
      if (event.methodName === 'exportDocument') {
        return Promise.reject(new Error('async boom'));
      }
      return undefined;
    });

    await expect(subscription.drained).resolves.toBeUndefined();
    expect(visited).toEqual(['importJsonDocument', 'exportDocument', 'exportText']);

    subscription();
    stop();
  });
});
