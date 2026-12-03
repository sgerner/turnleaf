import { Capacitor } from '@capacitor/core';
import { Network, type ConnectionStatus, type ConnectionType } from '@capacitor/network';
import { EpubTransferError } from '../downloads/native-download';
import { KavitaError } from './redirects';

let transportDisconnectEpoch = 0;

export function getTransportDisconnectEpoch(): number {
  return transportDisconnectEpoch;
}

export function recordTransportDisconnect(): number {
  transportDisconnectEpoch += 1;
  return transportDisconnectEpoch;
}

export interface TransportCheckOptions {
  native?: boolean;
  browserOnline?: boolean;
}

const STARTUP_NATIVE_SETTLE_WINDOW_MS = 300;

export interface StartupNetworkHandoff {
  readInitialStatus(): Promise<ConnectionStatus | null>;
  consumeForLibrary(
    onEventBeforeSubscribe: (status: ConnectionStatus) => void,
  ): Promise<ConnectionStatus | null>;
  hasUnsettledNativeDisconnect?(): boolean;
  dispose(): void;
}

export interface ReachabilityState {
  offline: boolean;
  connectionType: ConnectionType;
  validated: boolean;
  kavitaUnreachable: boolean;
}

export interface ReachabilityTransition {
  state: ReachabilityState;
  disconnected: boolean;
  shouldReconnect: boolean;
}

export type BannerCause =
  'offline' | 'network' | 'server' | 'authentication' | 'invalid-response' | 'refresh-error' | null;

export function isStickyBannerCause(cause: BannerCause): boolean {
  return cause === 'authentication' || cause === 'invalid-response';
}

export function isOutageBannerCause(cause: BannerCause): boolean {
  return cause === 'offline' || cause === 'network' || cause === 'server';
}

export function readMonotonicTimeMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

export function didReachabilityTransportChange(
  previous: ReachabilityState,
  next: ReachabilityState,
): boolean {
  if (previous.offline || next.offline) {
    return false;
  }
  return previous.connectionType !== next.connectionType || previous.validated !== next.validated;
}

export function hasActiveTransport(
  status: ConnectionStatus | null | undefined,
  options: TransportCheckOptions = {},
): boolean {
  if (options.browserOnline === false) {
    return false;
  }
  const native = options.native ?? true;
  if (native) {
    if (status == null) {
      return false;
    }
    const connectionType = (status as Partial<ConnectionStatus>).connectionType;
    if (connectionType === undefined) {
      return Boolean(status.connected);
    }
    return connectionType !== 'none';
  }
  if (status == null) {
    return true;
  }
  const connectionType = (status as Partial<ConnectionStatus>).connectionType;
  if (connectionType === undefined) {
    return Boolean(status.connected);
  }
  return connectionType !== 'none';
}

export function createReachabilityState(
  status: ConnectionStatus | null | undefined,
  options: TransportCheckOptions = {},
): ReachabilityState {
  const active = hasActiveTransport(status, options);
  return {
    offline: !active,
    connectionType: active ? (status?.connectionType ?? 'unknown') : 'none',
    validated: active && status?.connected === true,
    kavitaUnreachable: false,
  };
}

export function applyNetworkStatusChange(
  previous: ReachabilityState,
  status: ConnectionStatus | null | undefined,
  options: TransportCheckOptions = {},
): ReachabilityTransition {
  const active = hasActiveTransport(status, options);
  if (!active) {
    recordTransportDisconnect();
    return {
      state: {
        offline: true,
        connectionType: 'none',
        validated: false,
        kavitaUnreachable: false,
      },
      disconnected: true,
      shouldReconnect: false,
    };
  }

  const nextType = status?.connectionType ?? 'unknown';
  const nextValidated = status?.connected === true;
  const transportChanged =
    previous.connectionType !== nextType || previous.validated !== nextValidated;
  const shouldReconnect = previous.offline || (previous.kavitaUnreachable && transportChanged);

  return {
    state: {
      offline: false,
      connectionType: nextType,
      validated: nextValidated,
      kavitaUnreachable: transportChanged ? false : previous.kavitaUnreachable,
    },
    disconnected: false,
    shouldReconnect,
  };
}

export function isKavitaNetworkFailure(error: unknown): boolean {
  if (error instanceof KavitaError) {
    return error.kind === 'network' && !error.transportDenied;
  }
  if (error instanceof Error && 'kind' in error && typeof error.kind === 'string') {
    const transportDenied = 'transportDenied' in error && Boolean(error.transportDenied);
    return error.kind === 'network' && !transportDenied;
  }
  if (error instanceof EpubTransferError) {
    return error.connectionFailed && !error.transportDenied;
  }
  if (
    error instanceof Error &&
    'connectionFailed' in error &&
    typeof error.connectionFailed === 'boolean'
  ) {
    const transportDenied = 'transportDenied' in error && Boolean(error.transportDenied);
    return error.connectionFailed && !transportDenied;
  }
  if (error instanceof AggregateError) {
    return error.errors.some((cause) => isKavitaNetworkFailure(cause));
  }
  return (error as { code?: unknown } | null)?.code === 'OS-PLUG-FLTR-0008';
}

export function applyKavitaFailure(state: ReachabilityState, error: unknown): ReachabilityState {
  if (state.offline || !isKavitaNetworkFailure(error)) {
    return state;
  }
  if (state.kavitaUnreachable) {
    return state;
  }
  return {
    ...state,
    kavitaUnreachable: true,
  };
}

export function applyKavitaSuccess(state: ReachabilityState): ReachabilityState {
  if (!state.kavitaUnreachable) {
    return state;
  }
  return {
    ...state,
    kavitaUnreachable: false,
  };
}

export function canAttemptKavitaRequest(
  state: ReachabilityState,
  options: { manual?: boolean } = {},
): boolean {
  if (state.offline) {
    return false;
  }
  if (!options.manual && state.kavitaUnreachable) {
    return false;
  }
  return true;
}

export function createStartupNetworkHandoff(): StartupNetworkHandoff {
  let disposed = false;
  let removed = false;
  let sequence = 0;
  let latestAppliedSeq = 0;
  let currentStatus: ConnectionStatus | null = null;
  let forwarder: ((status: ConnectionStatus) => void) | null = null;
  let pendingConfirm: Promise<void> | null = null;
  let lastNativeDisconnectAtMs: number | null = null;

  function removeHandle(handle: { remove: () => Promise<void> } | null): void {
    if (!handle || removed) return;
    removed = true;
    void handle.remove().catch(() => {});
  }

  function handleStatusEvent(nextStatus: ConnectionStatus): void {
    if (disposed) return;
    if (forwarder) {
      forwarder(nextStatus);
      return;
    }
    const seq = ++sequence;
    if (
      Capacitor.isNativePlatform() &&
      (nextStatus.connectionType === 'none' ||
        !hasActiveTransport(nextStatus, { native: true, browserOnline: true }))
    ) {
      lastNativeDisconnectAtMs = Date.now();
    }
    if (!Capacitor.isNativePlatform() || nextStatus.connectionType === 'none') {
      if (!hasActiveTransport(nextStatus, { native: Capacitor.isNativePlatform() })) {
        recordTransportDisconnect();
      }
      latestAppliedSeq = seq;
      currentStatus = nextStatus;
      pendingConfirm = null;
      return;
    }
    let work: Promise<void>;
    try {
      work = Promise.resolve(Network.getStatus()).then(
        (liveStatus) => {
          if (!hasActiveTransport(liveStatus, { native: Capacitor.isNativePlatform() })) {
            recordTransportDisconnect();
          }
          if (disposed || forwarder || seq <= latestAppliedSeq) return;
          latestAppliedSeq = seq;
          currentStatus = liveStatus;
        },
        () => {
          if (disposed || forwarder || seq <= latestAppliedSeq) return;
          latestAppliedSeq = seq;
          currentStatus = null;
        },
      );
    } catch {
      if (seq > latestAppliedSeq) {
        latestAppliedSeq = seq;
        currentStatus = null;
      }
      pendingConfirm = null;
      return;
    }
    const tracked = work.finally(() => {
      if (pendingConfirm === tracked) {
        pendingConfirm = null;
      }
    });
    pendingConfirm = tracked;
  }

  let listenerPromise: Promise<{ remove: () => Promise<void> } | null>;
  try {
    listenerPromise = Promise.resolve(
      Network.addListener('networkStatusChange', handleStatusEvent),
    ).catch(() => null);
  } catch {
    listenerPromise = Promise.resolve(null);
  }
  void listenerPromise.then((handle) => {
    if (disposed) {
      removeHandle(handle);
    }
  });

  const initialSeq = ++sequence;
  let initialRead: Promise<void>;
  try {
    initialRead = Promise.resolve(Network.getStatus()).then(
      (status) => {
        if (forwarder || initialSeq <= latestAppliedSeq) return;
        latestAppliedSeq = initialSeq;
        currentStatus = status;
      },
      () => {
        if (forwarder || initialSeq <= latestAppliedSeq) return;
        latestAppliedSeq = initialSeq;
        currentStatus = null;
      },
    );
  } catch {
    if (initialSeq > latestAppliedSeq) {
      latestAppliedSeq = initialSeq;
      currentStatus = null;
    }
    initialRead = Promise.resolve();
  }

  async function settle(): Promise<ConnectionStatus | null> {
    await initialRead;
    while (!disposed && !forwarder && pendingConfirm) {
      await pendingConfirm;
    }
    return currentStatus;
  }

  return {
    readInitialStatus(): Promise<ConnectionStatus | null> {
      return settle();
    },
    async consumeForLibrary(
      onEventBeforeSubscribe: (status: ConnectionStatus) => void,
    ): Promise<ConnectionStatus | null> {
      const status = await settle();
      if (!disposed) {
        forwarder = onEventBeforeSubscribe;
      }
      return status;
    },
    hasUnsettledNativeDisconnect(): boolean {
      return (
        lastNativeDisconnectAtMs !== null &&
        Date.now() - lastNativeDisconnectAtMs < STARTUP_NATIVE_SETTLE_WINDOW_MS
      );
    },
    dispose(): void {
      if (disposed) return;
      disposed = true;
      forwarder = null;
      pendingConfirm = null;
      void listenerPromise.then((handle) => removeHandle(handle));
    },
  };
}
