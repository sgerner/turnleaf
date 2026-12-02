// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => {
  const listeners = new Set<(status: { connected: boolean; connectionType: string }) => void>();
  return {
    platform: 'android' as 'android' | 'ios' | 'web',
    pluginAvailable: true,
    listeners,
    transportStatus:
      vi.fn<() => Promise<{ connected?: unknown; connectionType?: unknown } | null>>(),
    networkStatus: vi.fn<() => Promise<{ connected: boolean; connectionType: string }>>(),
    addListener: vi.fn(
      async (
        _event: string,
        listener: (status: { connected: boolean; connectionType: string }) => void,
      ) => {
        listeners.add(listener);
        return {
          remove: async () => {
            listeners.delete(listener);
          },
        };
      },
    ),
  };
});

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => runtime.platform !== 'web',
    getPlatform: () => runtime.platform,
    isPluginAvailable: (name: string) => name === 'NetworkTransport' && runtime.pluginAvailable,
    registerPlugin: () => ({
      getStatus: () => runtime.transportStatus(),
    }),
  },
}));

vi.mock('@capacitor/network', () => ({
  Network: {
    getStatus: () => runtime.networkStatus(),
    addListener: (
      event: string,
      listener: (status: { connected: boolean; connectionType: string }) => void,
    ) => runtime.addListener(event, listener),
  },
}));

import { createStartupNetworkHandoff } from '../kavita/reachability';
import { getVerifiedNativeNetworkStatus } from './network-transport';

describe('getVerifiedNativeNetworkStatus', () => {
  beforeEach(() => {
    runtime.platform = 'android';
    runtime.pluginAvailable = true;
    runtime.listeners.clear();
    runtime.transportStatus.mockReset();
    runtime.networkStatus.mockReset();
    runtime.addListener.mockClear();
    runtime.networkStatus.mockResolvedValue({ connected: true, connectionType: 'wifi' });
  });

  it('uses the Android NetworkTransport plugin when available and normalizes offline and unvalidated LAN Wi-Fi', async () => {
    runtime.transportStatus.mockResolvedValueOnce({
      connected: false,
      connectionType: 'none',
    });
    await expect(getVerifiedNativeNetworkStatus()).resolves.toEqual({
      connected: false,
      connectionType: 'none',
    });
    expect(runtime.networkStatus).not.toHaveBeenCalled();

    runtime.transportStatus.mockResolvedValueOnce({
      connected: false,
      connectionType: 'wifi',
    });
    await expect(getVerifiedNativeNetworkStatus()).resolves.toEqual({
      connected: false,
      connectionType: 'wifi',
    });
    expect(runtime.networkStatus).not.toHaveBeenCalled();

    // Never allow connected: true when connectionType is 'none'
    runtime.transportStatus.mockResolvedValueOnce({
      connected: true,
      connectionType: 'none',
    });
    await expect(getVerifiedNativeNetworkStatus()).resolves.toEqual({
      connected: false,
      connectionType: 'none',
    });
  });

  it('fails closed to null on unexpected Android plugin errors or malformed payloads', async () => {
    runtime.transportStatus.mockRejectedValueOnce(new Error('Binder failure'));
    await expect(getVerifiedNativeNetworkStatus()).resolves.toBeNull();
    expect(runtime.networkStatus).not.toHaveBeenCalled();

    runtime.transportStatus.mockResolvedValueOnce({
      connected: true,
      connectionType: 'bogus',
    });
    await expect(getVerifiedNativeNetworkStatus()).resolves.toBeNull();
    expect(runtime.networkStatus).not.toHaveBeenCalled();
  });

  it('falls back to @capacitor/network on iOS, web, or UNIMPLEMENTED plugin responses', async () => {
    runtime.platform = 'ios';
    runtime.networkStatus.mockResolvedValueOnce({ connected: true, connectionType: 'cellular' });
    await expect(getVerifiedNativeNetworkStatus()).resolves.toEqual({
      connected: true,
      connectionType: 'cellular',
    });
    expect(runtime.transportStatus).not.toHaveBeenCalled();

    runtime.platform = 'android';
    runtime.transportStatus.mockRejectedValueOnce(
      Object.assign(new Error('Unimplemented'), { code: 'UNIMPLEMENTED' }),
    );
    runtime.networkStatus.mockResolvedValueOnce({ connected: false, connectionType: 'wifi' });
    await expect(getVerifiedNativeNetworkStatus()).resolves.toEqual({
      connected: false,
      connectionType: 'wifi',
    });
    expect(runtime.networkStatus).toHaveBeenCalledTimes(2);
  });

  it('verifies Android startup network handoff initial reads and pre-consume status events via NetworkTransport', async () => {
    runtime.transportStatus
      .mockResolvedValueOnce({ connected: false, connectionType: 'none' })
      .mockResolvedValueOnce({ connected: false, connectionType: 'wifi' });

    const handoff = createStartupNetworkHandoff();
    await expect(handoff.readInitialStatus()).resolves.toEqual({
      connected: false,
      connectionType: 'none',
    });
    expect(runtime.networkStatus).not.toHaveBeenCalled();

    for (const listener of runtime.listeners) {
      listener({ connected: true, connectionType: 'wifi' });
    }
    const forwarded: Array<{ connected: boolean; connectionType: string }> = [];
    await expect(handoff.consumeForLibrary((status) => forwarded.push(status))).resolves.toEqual({
      connected: false,
      connectionType: 'wifi',
    });
    expect(forwarded).toEqual([]);
    expect(runtime.networkStatus).not.toHaveBeenCalled();
    expect(runtime.transportStatus).toHaveBeenCalledTimes(2);
    handoff.dispose();
  });
});
