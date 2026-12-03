import type { PluginListenerHandle } from '@capacitor/core';
import { Network, type ConnectionStatus, type ConnectionType } from '@capacitor/network';

export const NATIVE_NETWORK_SETTLE_DELAY_MS = 300;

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
let pendingSettleProbe: Promise<NativeNetworkSnapshot | null> | null = null;
let pendingDisconnectProbe: Promise<NativeNetworkSnapshot | null> | null = null;
let pendingDisconnectProbeId = 0;
let trackerEpoch = 0;
let statusGeneration = 0;
let disconnectGeneration = 0;
let settledTransportGeneration = 0;
let osTransportSettled = false;
let awaitingWebViewOnline = false;
let settleSequence = 0;
let activeSettlingId: number | null = null;
let probeSequence = 0;
let latestAppliedProbeId = 0;
let forwardedEventInTurn: ConnectionStatus | null = null;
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

function isSettling(): boolean {
  return activeSettlingId !== null || settleRecheckTimer !== null || pendingSettleProbe !== null;
}

export function isNativeTransportSettling(): boolean {
  return isSettling();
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

export function didSettledTransportChange(
  previous: NativeNetworkSnapshot | null,
  next: NativeNetworkSnapshot,
): boolean {
  if (previous === null || !previous.active) {
    return true;
  }
  return previous.connectionType !== next.connectionType || previous.connected !== next.connected;
}

function commitSnapshot(
  snapshot: NativeNetworkSnapshot,
  options: { notifySubscribers?: boolean; settled?: boolean } = {},
): void {
  const previous = cachedSnapshot;
  const wasDisconnected = previous?.active === false;
  statusGeneration += 1;
  pendingSeed = null;

  if (!snapshot.active) {
    osTransportSettled = false;
    awaitingWebViewOnline = false;
    if (!wasDisconnected) {
      disconnectGeneration += 1;
    }
  } else if (options.settled) {
    const advanceGeneration =
      !osTransportSettled ||
      settledTransportGeneration === 0 ||
      didSettledTransportChange(previous, snapshot);
    osTransportSettled = true;
    awaitingWebViewOnline = isWebViewOffline();
    if (advanceGeneration) {
      settledTransportGeneration += 1;
    }
  }

  if (listenerSubscribed || typeof Network.addListener === 'function') {
    cachedSnapshot = snapshot;
    if (!listenerSubscribed) {
      void ensureListener();
    }
  } else {
    cachedSnapshot = null;
    if (!snapshot.active) {
      osTransportSettled = false;
    }
  }

  if (options.notifySubscribers !== false && transitionSubscribers.size > 0) {
    for (const subscriber of [...transitionSubscribers]) {
      subscriber(snapshot);
    }
  }
}

function scheduleSettleRecheck(
  epoch: number,
  options: { restart?: boolean; delayMs?: number } = {},
): void {
  const restart = options.restart ?? false;
  const delayMs = options.delayMs ?? NATIVE_NETWORK_SETTLE_DELAY_MS;
  osTransportSettled = false;
  if (!restart && isSettling()) {
    return;
  }
  clearSettleRecheckTimer();
  const settleId = ++settleSequence;
  activeSettlingId = settleId;
  settleRecheckTimer = setTimeout(() => {
    settleRecheckTimer = null;
    if (epoch !== trackerEpoch || settleId !== settleSequence) return;
    void runNativeSettleProbe(settleId);
  }, delayMs);
}

function runNativeSettleProbe(settleId: number): Promise<NativeNetworkSnapshot | null> {
  const tracked: Promise<NativeNetworkSnapshot | null> = executeNativeNetworkProbe({
    settleId,
    onBeforeCommit: () => {
      if (activeSettlingId === settleId) {
        activeSettlingId = null;
      }
      if (pendingSettleProbe === tracked) {
        pendingSettleProbe = null;
      }
    },
  }).finally(() => {
    if (activeSettlingId === settleId && settleRecheckTimer === null) {
      activeSettlingId = null;
    }
    if (pendingSettleProbe === tracked) {
      pendingSettleProbe = null;
    }
  });
  pendingSettleProbe = tracked;
  return tracked;
}

function handleRawNetworkStatusEvent(epoch: number, rawStatus: ConnectionStatus): void {
  if (epoch !== trackerEpoch) return;
  const normalized = normalizeNativeNetworkStatus(rawStatus);
  if (rawStatus?.connectionType === 'none') {
    latestAppliedProbeId = ++probeSequence;
    commitSnapshot(DISCONNECTED_SNAPSHOT);
    if (epoch === trackerEpoch) {
      scheduleSettleRecheck(epoch, { restart: true });
    }
    return;
  }
  if (!normalized.active) {
    scheduleSettleRecheck(epoch, { restart: true });
    void probeNativeNetworkStatus({ suspectDisconnect: true });
    return;
  }
  if (isSettling()) {
    scheduleSettleRecheck(epoch, { restart: true });
    return;
  }
  void probeNativeNetworkStatus();
}

export function forwardNativeNetworkStatusEvent(rawStatus: ConnectionStatus): void {
  forwardedEventInTurn = rawStatus;
  queueMicrotask(() => {
    if (forwardedEventInTurn === rawStatus) {
      forwardedEventInTurn = null;
    }
  });
  handleRawNetworkStatusEvent(trackerEpoch, rawStatus);
}

export function seedDisconnectedNativeNetworkStatus(options: { settle?: boolean } = {}): void {
  if (cachedSnapshot !== null || pendingSeed !== null || isSettling()) {
    if (options.settle) {
      scheduleSettleRecheck(trackerEpoch, { restart: false });
    }
    return;
  }
  if (typeof Network.addListener !== 'function') {
    return;
  }
  statusGeneration += 1;
  osTransportSettled = false;
  awaitingWebViewOnline = false;
  disconnectGeneration = Math.max(1, disconnectGeneration);
  cachedSnapshot = DISCONNECTED_SNAPSHOT;
  if (options.settle) {
    scheduleSettleRecheck(trackerEpoch, { restart: false });
  }
}

async function registerNetworkListener(epoch: number): Promise<boolean> {
  try {
    const handle = await Network.addListener('networkStatusChange', (rawStatus) => {
      if (forwardedEventInTurn === rawStatus) {
        forwardedEventInTurn = null;
        return;
      }
      handleRawNetworkStatusEvent(epoch, rawStatus);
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
  startSettleSeq: number,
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
      settleSequence !== startSettleSeq ||
      isSettling() ||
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
      if (snapshot.active) {
        osTransportSettled = true;
        awaitingWebViewOnline = isWebViewOffline();
        settledTransportGeneration += 1;
      } else {
        osTransportSettled = false;
        awaitingWebViewOnline = false;
        disconnectGeneration += 1;
      }
    } else {
      cachedSnapshot = null;
      osTransportSettled = false;
      if (!snapshot.active) {
        disconnectGeneration += 1;
      } else if (!isWebViewOffline()) {
        settledTransportGeneration += 1;
      }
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
    settleSequence,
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

function executeNativeNetworkProbe(options: {
  suspectDisconnect?: boolean;
  scheduleSettleRecheck?: boolean;
  settleId?: number;
  onBeforeCommit?: () => void;
}): Promise<NativeNetworkSnapshot | null> {
  const epoch = trackerEpoch;
  const startDisconnectGen = disconnectGeneration;
  const isSettleCompletion = options.settleId !== undefined;

  if (isWebViewOffline()) {
    notifyNativeWebViewOffline();
  }

  const canProbeImmediately =
    isSettleCompletion || Boolean(options.suspectDisconnect) || !isSettling();

  if (!canProbeImmediately) {
    void ensureListener();
    scheduleSettleRecheck(epoch, { restart: false });
    return Promise.resolve(null);
  }

  if (options.scheduleSettleRecheck) {
    scheduleSettleRecheck(epoch, { restart: true });
  }
  const expectedSettleSeq = options.settleId ?? settleSequence;
  const probeId = ++probeSequence;

  const runProbe = (async (): Promise<NativeNetworkSnapshot | null> => {
    try {
      const [subscribed, rawStatus] = await Promise.all([ensureListener(), Network.getStatus()]);
      if (epoch !== trackerEpoch) {
        return null;
      }
      if (!rawStatus || typeof rawStatus.connected !== 'boolean') {
        if (options.suspectDisconnect) {
          if (probeId > latestAppliedProbeId) {
            latestAppliedProbeId = probeId;
            commitSnapshot(DISCONNECTED_SNAPSHOT);
          }
          scheduleSettleRecheck(epoch, { restart: false });
          return DISCONNECTED_SNAPSHOT;
        }
        if (isSettleCompletion && options.settleId === settleSequence) {
          options.onBeforeCommit?.();
          latestAppliedProbeId = Math.max(latestAppliedProbeId, probeId);
          commitSnapshot(DISCONNECTED_SNAPSHOT);
          return DISCONNECTED_SNAPSHOT;
        }
        return null;
      }

      const snapshot = normalizeNativeNetworkStatus(rawStatus);
      if (!snapshot.active) {
        if (
          disconnectGeneration === startDisconnectGen ||
          options.suspectDisconnect ||
          (isSettleCompletion && options.settleId === settleSequence)
        ) {
          if (probeId > latestAppliedProbeId) {
            options.onBeforeCommit?.();
            latestAppliedProbeId = probeId;
            if (subscribed) {
              commitSnapshot(DISCONNECTED_SNAPSHOT);
            } else {
              osTransportSettled = false;
              if (cachedSnapshot?.active !== false) {
                disconnectGeneration += 1;
              }
              cachedSnapshot = null;
              for (const subscriber of [...transitionSubscribers]) {
                subscriber(DISCONNECTED_SNAPSHOT);
              }
            }
          }
          if (!isSettleCompletion) {
            scheduleSettleRecheck(epoch, { restart: false });
          }
          return DISCONNECTED_SNAPSHOT;
        }
        return null;
      }

      // Active/online probe result: never authorize or commit while a delayed settle check is
      // pending or if transport entered a disconnect/handoff generation mid-probe.
      if (disconnectGeneration !== startDisconnectGen || settleSequence !== expectedSettleSeq) {
        return null;
      }
      if (!isSettleCompletion && isSettling()) {
        return null;
      }
      if (!isSettleCompletion && options.suspectDisconnect) {
        scheduleSettleRecheck(epoch, { restart: false });
        return null;
      }

      if (probeId > latestAppliedProbeId) {
        options.onBeforeCommit?.();
        latestAppliedProbeId = probeId;
        if (subscribed) {
          commitSnapshot(snapshot, { settled: true });
        } else {
          osTransportSettled = false;
          settledTransportGeneration += 1;
          cachedSnapshot = null;
          for (const subscriber of [...transitionSubscribers]) {
            subscriber(snapshot);
          }
        }
      } else if (isSettleCompletion && subscribed && cachedSnapshot?.active) {
        options.onBeforeCommit?.();
        commitSnapshot(cachedSnapshot, { settled: true });
      }
      return cachedSnapshot ?? snapshot;
    } catch {
      if (epoch !== trackerEpoch) {
        return null;
      }
      if (
        options.suspectDisconnect &&
        (disconnectGeneration === startDisconnectGen || cachedSnapshot?.active === false)
      ) {
        if (probeId > latestAppliedProbeId) {
          latestAppliedProbeId = probeId;
          commitSnapshot(DISCONNECTED_SNAPSHOT);
        }
        scheduleSettleRecheck(epoch, { restart: false });
        return DISCONNECTED_SNAPSHOT;
      }
      if (isSettleCompletion && options.settleId === settleSequence) {
        options.onBeforeCommit?.();
        latestAppliedProbeId = Math.max(latestAppliedProbeId, probeId);
        commitSnapshot(DISCONNECTED_SNAPSHOT);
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

export function probeNativeNetworkStatus(
  options: {
    suspectDisconnect?: boolean;
    scheduleSettleRecheck?: boolean;
  } = {},
): Promise<NativeNetworkSnapshot | null> {
  return executeNativeNetworkProbe(options);
}

export function notifyNativeWebViewOffline(): void {
  if (!isWebViewOffline()) return;
  if (!listenerSubscribed && cachedSnapshot === null && disconnectGeneration === 0) {
    return;
  }
  if (osTransportSettled && !awaitingWebViewOnline) {
    latestAppliedProbeId = ++probeSequence;
    commitSnapshot(DISCONNECTED_SNAPSHOT);
    scheduleSettleRecheck(trackerEpoch, { restart: true });
    return;
  }
  if (cachedSnapshot?.active && awaitingWebViewOnline) {
    return;
  }
  osTransportSettled = false;
}

export function requestNativeNetworkSettle(): void {
  if (isWebViewOffline()) {
    notifyNativeWebViewOffline();
    return;
  }
  if (osTransportSettled && !isSettling() && cachedSnapshot?.active) {
    if (awaitingWebViewOnline) {
      awaitingWebViewOnline = false;
    }
    return;
  }
  void ensureListener();
  scheduleSettleRecheck(trackerEpoch, { restart: false });
}

export function isNativeNetworkTrackingActive(): boolean {
  return listenerSubscribed;
}

export function getSettledNativeTransportGeneration(): number | null {
  if (isWebViewOffline()) {
    notifyNativeWebViewOffline();
    return null;
  }
  if (!osTransportSettled || isSettling() || cachedSnapshot === null || !cachedSnapshot.active) {
    return null;
  }
  if (awaitingWebViewOnline) {
    awaitingWebViewOnline = false;
  }
  return settledTransportGeneration;
}

export async function subscribeNativeNetworkTransitions(
  listener: NativeNetworkListener,
  signal?: AbortSignal,
): Promise<{ remove: () => Promise<void> }> {
  const epoch = trackerEpoch;
  let removed = false;
  const cleanup = () => {
    if (removed) return;
    removed = true;
    transitionSubscribers.delete(listener);
    if (epoch === trackerEpoch && transitionSubscribers.size === 0) {
      resetNativeNetworkTracker();
    }
  };
  if (signal?.aborted) {
    return { remove: async () => {} };
  }
  transitionSubscribers.add(listener);
  signal?.addEventListener('abort', cleanup, { once: true });
  const subscribed = await ensureListener();
  if (removed || signal?.aborted) {
    cleanup();
    return { remove: async () => {} };
  }
  if (!subscribed && cachedSnapshot === DISCONNECTED_SNAPSHOT && !isSettling()) {
    cachedSnapshot = null;
  }
  return {
    remove: async () => {
      signal?.removeEventListener('abort', cleanup);
      cleanup();
    },
  };
}

export async function isNativeNetworkConnected(): Promise<boolean> {
  if (isWebViewOffline()) {
    notifyNativeWebViewOffline();
    return false;
  }
  if (pendingDisconnectProbe !== null && pendingDisconnectProbeId > latestAppliedProbeId) {
    await pendingDisconnectProbe;
    if (isWebViewOffline()) {
      notifyNativeWebViewOffline();
      return false;
    }
  }
  if (isSettling()) {
    return false;
  }
  if (cachedSnapshot !== null && listenerSubscribed) {
    return getSettledNativeTransportGeneration() !== null;
  }
  if (disconnectGeneration > 0 && !osTransportSettled && listenerSubscribed) {
    return false;
  }
  if (cachedSnapshot !== null && listenerPromise !== null) {
    const snapshotGeneration = statusGeneration;
    const snapshotValue = cachedSnapshot;
    const subscribed = await listenerPromise;
    if (isWebViewOffline()) {
      notifyNativeWebViewOffline();
      return false;
    }
    if (!subscribed) {
      if (statusGeneration === snapshotGeneration) {
        cachedSnapshot = null;
        osTransportSettled = false;
      }
      const seeded = await seedConnectivity();
      return !isWebViewOffline() && seeded.active;
    }
    if (isSettling() || !osTransportSettled) {
      return false;
    }
    return (cachedSnapshot ?? snapshotValue).active;
  }
  const seeded = await seedConnectivity();
  if (isWebViewOffline()) {
    notifyNativeWebViewOffline();
    return false;
  }
  if (listenerSubscribed) {
    return getSettledNativeTransportGeneration() !== null;
  }
  return seeded.active;
}

export function updateNativeNetworkConnected(
  connected: boolean,
  connectionType?: ConnectionType,
): void {
  clearSettleRecheckTimer();
  activeSettlingId = null;
  settleSequence += 1;
  latestAppliedProbeId = ++probeSequence;
  const snapshot = normalizeNativeNetworkStatus({
    connected,
    ...(connectionType !== undefined ? { connectionType } : {}),
  });
  commitSnapshot(snapshot, { notifySubscribers: false, settled: snapshot.active });
}

export function resetNativeNetworkTracker(): void {
  clearSettleRecheckTimer();
  activeSettlingId = null;
  trackerEpoch += 1;
  statusGeneration = 0;
  disconnectGeneration = 0;
  settledTransportGeneration = 0;
  osTransportSettled = false;
  awaitingWebViewOnline = false;
  settleSequence += 1;
  latestAppliedProbeId = ++probeSequence;
  cachedSnapshot = null;
  pendingSeed = null;
  pendingSettleProbe = null;
  pendingDisconnectProbe = null;
  pendingDisconnectProbeId = 0;
  forwardedEventInTurn = null;
  listenerPromise = null;
  listenerSubscribed = false;
  transitionSubscribers.clear();
  const handle = listenerHandle;
  listenerHandle = null;
  if (handle) {
    void handle.remove().catch(() => undefined);
  }
}
