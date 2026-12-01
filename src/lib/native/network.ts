import type { PluginListenerHandle } from '@capacitor/core';
import { Network, type ConnectionStatus, type ConnectionType } from '@capacitor/network';

export interface NativeNetworkSnapshot {
  connected: boolean;
  connectionType: ConnectionType;
  active: boolean;
}

export type NativeNetworkListener = (snapshot: NativeNetworkSnapshot) => void;

const DISCONNECTED_SNAPSHOT: NativeNetworkSnapshot = {
  connected: false,
  connectionType: 'none',
  active: false,
};

let cachedSnapshot: NativeNetworkSnapshot | null = null;
let pendingSeed: Promise<NativeNetworkSnapshot> | null = null;
let listenerPromise: Promise<boolean> | null = null;
let listenerHandle: PluginListenerHandle | null = null;
let listenerSubscribed = false;
let settleRecheckTimer: ReturnType<typeof setTimeout> | null = null;
let pendingDisconnectProbe: Promise<NativeNetworkSnapshot | null> | null = null;
let pendingDisconnectProbeId = 0;
let trackerEpoch = 0;
let statusGeneration = 0;
let disconnectGeneration = 0;
let probeSequence = 0;
let latestAppliedProbeId = 0;
const transitionSubscribers = new Set<NativeNetworkListener>();

function isWebViewOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

function clearSettleRecheckTimer(): void {
  if (settleRecheckTimer !== null) {
    clearTimeout(settleRecheckTimer);
    settleRecheckTimer = null;
  }
}

export function normalizeNativeNetworkStatus(
  status: Partial<ConnectionStatus> | null | undefined,
): NativeNetworkSnapshot {
  if (!status) {
    return DISCONNECTED_SNAPSHOT;
  }
  const connected = status.connected === true;
  if (
    status.connectionType === 'wifi' ||
    status.connectionType === 'cellular' ||
    status.connectionType === 'unknown'
  ) {
    return {
      connected,
      connectionType: status.connectionType,
      active: true,
    };
  }
  if (status.connectionType === 'none') {
    return DISCONNECTED_SNAPSHOT;
  }
  return {
    connected,
    connectionType: connected ? 'unknown' : 'none',
    active: connected,
  };
}

function commitSnapshot(
  snapshot: NativeNetworkSnapshot,
  options: { notifySubscribers?: boolean } = {},
): void {
  const wasDisconnected = cachedSnapshot?.active === false;
  statusGeneration += 1;
  pendingSeed = null;
  if (!snapshot.active && !wasDisconnected) {
    disconnectGeneration += 1;
  }
  if (listenerSubscribed || typeof Network.addListener === 'function') {
    cachedSnapshot = snapshot;
    if (!listenerSubscribed) {
      void ensureListener();
    }
  } else {
    cachedSnapshot = null;
  }
  if (options.notifySubscribers !== false && transitionSubscribers.size > 0) {
    for (const subscriber of [...transitionSubscribers]) {
      subscriber(snapshot);
    }
  }
}

function scheduleSettleRecheck(epoch: number, delayMs = 300): void {
  clearSettleRecheckTimer();
  settleRecheckTimer = setTimeout(() => {
    settleRecheckTimer = null;
    if (epoch !== trackerEpoch || transitionSubscribers.size === 0) return;
    void probeNativeNetworkStatus();
  }, delayMs);
}

async function registerNetworkListener(epoch: number): Promise<boolean> {
  try {
    const handle = await Network.addListener('networkStatusChange', (rawStatus) => {
      if (epoch !== trackerEpoch) return;
      if (transitionSubscribers.size === 0) {
        clearSettleRecheckTimer();
        latestAppliedProbeId = ++probeSequence;
        commitSnapshot(normalizeNativeNetworkStatus(rawStatus), { notifySubscribers: false });
        return;
      }
      const normalized = normalizeNativeNetworkStatus(rawStatus);
      if (rawStatus?.connectionType === 'none') {
        clearSettleRecheckTimer();
        latestAppliedProbeId = ++probeSequence;
        commitSnapshot(DISCONNECTED_SNAPSHOT);
        if (epoch === trackerEpoch && transitionSubscribers.size > 0) {
          scheduleSettleRecheck(epoch);
        }
        return;
      }
      void probeNativeNetworkStatus({
        suspectDisconnect: !normalized.active,
        scheduleSettleRecheck: !normalized.active,
      });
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
  startDisconnectGen: number,
  probeId: number,
  listenerReady: Promise<boolean>,
): Promise<NativeNetworkSnapshot> {
  try {
    const [subscribed, rawStatus] = await Promise.all([listenerReady, Network.getStatus()]);
    if (epoch !== trackerEpoch) {
      return normalizeNativeNetworkStatus(rawStatus);
    }
    if (
      disconnectGeneration !== startDisconnectGen ||
      statusGeneration !== seedGeneration ||
      probeId <= latestAppliedProbeId
    ) {
      return cachedSnapshot ?? DISCONNECTED_SNAPSHOT;
    }
    if (!rawStatus || typeof rawStatus.connected !== 'boolean') {
      return DISCONNECTED_SNAPSHOT;
    }
    const snapshot = normalizeNativeNetworkStatus(rawStatus);
    latestAppliedProbeId = probeId;
    if (subscribed) {
      cachedSnapshot = snapshot;
    }
    return snapshot;
  } catch {
    if (
      epoch === trackerEpoch &&
      (statusGeneration !== seedGeneration || probeId <= latestAppliedProbeId)
    ) {
      return cachedSnapshot ?? DISCONNECTED_SNAPSHOT;
    }
    return DISCONNECTED_SNAPSHOT;
  }
}

function seedConnectivity(): Promise<NativeNetworkSnapshot> {
  if (pendingSeed) return pendingSeed;

  const probeId = ++probeSequence;
  const currentSeed: Promise<NativeNetworkSnapshot> = readInitialConnectivity(
    trackerEpoch,
    statusGeneration,
    disconnectGeneration,
    probeId,
    ensureListener(),
  ).finally(() => {
    if (pendingSeed === currentSeed) {
      pendingSeed = null;
    }
  });
  pendingSeed = currentSeed;
  return currentSeed;
}

export function seedNativeNetworkStatus(): Promise<NativeNetworkSnapshot> {
  if (cachedSnapshot !== null && listenerSubscribed) {
    return Promise.resolve(cachedSnapshot);
  }
  return seedConnectivity();
}

export function probeNativeNetworkStatus(
  options: {
    suspectDisconnect?: boolean;
    scheduleSettleRecheck?: boolean;
  } = {},
): Promise<NativeNetworkSnapshot | null> {
  const epoch = trackerEpoch;
  const startDisconnectGen = disconnectGeneration;
  const probeId = ++probeSequence;
  clearSettleRecheckTimer();

  const runProbe = (async (): Promise<NativeNetworkSnapshot | null> => {
    try {
      const [subscribed, rawStatus] = await Promise.all([ensureListener(), Network.getStatus()]);
      if (epoch !== trackerEpoch || disconnectGeneration !== startDisconnectGen) {
        return null;
      }
      if (!rawStatus || typeof rawStatus.connected !== 'boolean') {
        if (options.suspectDisconnect && probeId > latestAppliedProbeId) {
          latestAppliedProbeId = probeId;
          commitSnapshot(DISCONNECTED_SNAPSHOT);
          return DISCONNECTED_SNAPSHOT;
        }
        return null;
      }
      const snapshot = normalizeNativeNetworkStatus(rawStatus);
      if (probeId > latestAppliedProbeId) {
        latestAppliedProbeId = probeId;
        if (subscribed) {
          commitSnapshot(snapshot);
        } else {
          if (!snapshot.active && cachedSnapshot?.active !== false) {
            disconnectGeneration += 1;
          }
          cachedSnapshot = null;
          for (const subscriber of [...transitionSubscribers]) {
            subscriber(snapshot);
          }
        }
      }
      if (
        options.scheduleSettleRecheck &&
        epoch === trackerEpoch &&
        transitionSubscribers.size > 0
      ) {
        scheduleSettleRecheck(epoch);
      }
      return cachedSnapshot ?? snapshot;
    } catch {
      if (
        options.suspectDisconnect &&
        epoch === trackerEpoch &&
        disconnectGeneration === startDisconnectGen &&
        probeId > latestAppliedProbeId
      ) {
        latestAppliedProbeId = probeId;
        commitSnapshot(DISCONNECTED_SNAPSHOT);
        return DISCONNECTED_SNAPSHOT;
      }
      return null;
    }
  })();

  if (options.suspectDisconnect) {
    pendingDisconnectProbeId = probeId;
    const tracked = runProbe.finally(() => {
      if (pendingDisconnectProbe === tracked) {
        pendingDisconnectProbe = null;
      }
    });
    pendingDisconnectProbe = tracked;
    return tracked;
  }

  return runProbe;
}

export async function subscribeNativeNetworkTransitions(
  listener: NativeNetworkListener,
): Promise<{ remove: () => Promise<void> }> {
  const epoch = trackerEpoch;
  transitionSubscribers.add(listener);
  await ensureListener();
  return {
    remove: async () => {
      transitionSubscribers.delete(listener);
      if (epoch === trackerEpoch && transitionSubscribers.size === 0) {
        resetNativeNetworkTracker();
      }
    },
  };
}

export async function isNativeNetworkConnected(): Promise<boolean> {
  if (isWebViewOffline()) return false;
  if (pendingDisconnectProbe !== null && pendingDisconnectProbeId > latestAppliedProbeId) {
    await pendingDisconnectProbe;
    if (isWebViewOffline()) return false;
  }
  if (cachedSnapshot !== null && listenerSubscribed) {
    return cachedSnapshot.active;
  }
  if (cachedSnapshot !== null && listenerPromise !== null) {
    const snapshotGeneration = statusGeneration;
    const snapshotValue = cachedSnapshot;
    const subscribed = await listenerPromise;
    if (isWebViewOffline()) return false;
    if (!subscribed) {
      if (statusGeneration === snapshotGeneration) {
        cachedSnapshot = null;
      }
      const seeded = await seedConnectivity();
      return !isWebViewOffline() && seeded.active;
    }
    return (cachedSnapshot ?? snapshotValue).active;
  }
  const seeded = await seedConnectivity();
  return !isWebViewOffline() && seeded.active;
}

export function updateNativeNetworkConnected(
  connected: boolean,
  connectionType?: ConnectionType,
): void {
  clearSettleRecheckTimer();
  latestAppliedProbeId = ++probeSequence;
  commitSnapshot(
    normalizeNativeNetworkStatus({
      connected,
      ...(connectionType !== undefined ? { connectionType } : {}),
    }),
    { notifySubscribers: false },
  );
}

export function resetNativeNetworkTracker(): void {
  clearSettleRecheckTimer();
  trackerEpoch += 1;
  statusGeneration += 1;
  disconnectGeneration += 1;
  latestAppliedProbeId = ++probeSequence;
  cachedSnapshot = null;
  pendingSeed = null;
  pendingDisconnectProbe = null;
  pendingDisconnectProbeId = 0;
  listenerPromise = null;
  listenerSubscribed = false;
  transitionSubscribers.clear();
  const handle = listenerHandle;
  listenerHandle = null;
  if (handle) {
    void handle.remove().catch(() => undefined);
  }
}
