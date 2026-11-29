import type { PluginListenerHandle } from '@capacitor/core';
import { Network } from '@capacitor/network';

let cachedConnected: boolean | null = null;
let pendingSeed: Promise<boolean> | null = null;
let listenerPromise: Promise<boolean> | null = null;
let listenerHandle: PluginListenerHandle | null = null;
let listenerSubscribed = false;
let trackerEpoch = 0;
let statusGeneration = 0;

function isWebViewOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

async function registerNetworkListener(epoch: number): Promise<boolean> {
  try {
    const handle = await Network.addListener('networkStatusChange', ({ connected }) => {
      updateNativeNetworkConnected(connected);
    });
    if (!handle || typeof handle.remove !== 'function') {
      return false;
    }
    if (epoch !== trackerEpoch) {
      void handle.remove().catch(() => undefined);
      return false;
    }
    if (listenerHandle && listenerHandle !== handle) {
      void handle.remove().catch(() => undefined);
      return true;
    }
    listenerHandle = handle;
    listenerSubscribed = true;
    return true;
  } catch {
    return false;
  }
}

function ensureListener(): Promise<boolean> {
  if (listenerSubscribed) return Promise.resolve(true);
  if (typeof Network.addListener !== 'function') return Promise.resolve(false);
  if (listenerPromise) return listenerPromise;

  const registration: Promise<boolean> = registerNetworkListener(trackerEpoch).finally(() => {
    if (listenerPromise === registration) {
      listenerPromise = null;
    }
  });
  listenerPromise = registration;
  return registration;
}

async function readInitialConnectivity(
  epoch: number,
  seedGeneration: number,
  listenerReady: Promise<boolean>,
): Promise<boolean> {
  try {
    const [subscribed, status] = await Promise.all([listenerReady, Network.getStatus()]);
    if (epoch !== trackerEpoch) {
      if (isWebViewOffline()) return false;
      return status?.connected === true;
    }
    if (statusGeneration !== seedGeneration) {
      if (isWebViewOffline()) return false;
      return cachedConnected ?? false;
    }
    if (!status || typeof status.connected !== 'boolean') {
      return false;
    }
    if (subscribed) {
      cachedConnected = status.connected;
    }
    if (isWebViewOffline()) return false;
    return status.connected;
  } catch {
    if (epoch === trackerEpoch && statusGeneration !== seedGeneration) {
      if (isWebViewOffline()) return false;
      return cachedConnected ?? false;
    }
    return false;
  }
}

function seedConnectivity(): Promise<boolean> {
  if (pendingSeed) return pendingSeed;

  const currentSeed: Promise<boolean> = readInitialConnectivity(
    trackerEpoch,
    statusGeneration,
    ensureListener(),
  ).finally(() => {
    if (pendingSeed === currentSeed) {
      pendingSeed = null;
    }
  });
  pendingSeed = currentSeed;
  return currentSeed;
}

export function isNativeNetworkConnected(): Promise<boolean> {
  if (isWebViewOffline()) return Promise.resolve(false);
  if (cachedConnected !== null && listenerSubscribed) {
    return Promise.resolve(cachedConnected);
  }
  if (cachedConnected !== null && listenerPromise !== null) {
    const snapshotGeneration = statusGeneration;
    const snapshotValue = cachedConnected;
    return listenerPromise.then((subscribed) => {
      if (isWebViewOffline()) return false;
      if (!subscribed) {
        if (statusGeneration === snapshotGeneration) {
          cachedConnected = null;
        }
        return seedConnectivity();
      }
      return cachedConnected ?? snapshotValue;
    });
  }
  return seedConnectivity();
}

export function updateNativeNetworkConnected(connected: boolean): void {
  statusGeneration += 1;
  pendingSeed = null;
  if (listenerSubscribed || typeof Network.addListener === 'function') {
    cachedConnected = connected;
    if (!listenerSubscribed) {
      void ensureListener();
    }
  } else {
    cachedConnected = null;
  }
}

export function resetNativeNetworkTracker(): void {
  trackerEpoch += 1;
  statusGeneration += 1;
  cachedConnected = null;
  pendingSeed = null;
  listenerPromise = null;
  listenerSubscribed = false;
  const handle = listenerHandle;
  listenerHandle = null;
  if (handle) {
    void handle.remove().catch(() => undefined);
  }
}
