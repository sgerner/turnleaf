// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';

const runtime = vi.hoisted(() => ({
  platform: 'android' as 'android' | 'ios' | 'web',
  pluginAvailable: true,
  transportStatus: vi.fn<() => Promise<{ connected?: unknown; connectionType?: unknown } | null>>(),
  networkStatus: vi.fn<() => Promise<{ connected: boolean; connectionType: string }>>(),
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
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
  },
}));

import { getVerifiedNativeNetworkStatus } from './network-transport';

describe('getVerifiedNativeNetworkStatus', () => {
  beforeEach(() => {
    runtime.platform = 'android';
    runtime.pluginAvailable = true;
    runtime.transportStatus.mockReset();
    runtime.networkStatus.mockReset();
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
});
