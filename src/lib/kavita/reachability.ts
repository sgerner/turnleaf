import { Capacitor } from '@capacitor/core';
import { Network, type ConnectionStatus, type ConnectionType } from '@capacitor/network';
import { EpubTransferError } from '../downloads/native-download';
import { KavitaError } from './client';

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

export function didReachabilityTransportChange(
  previous: ReachabilityState,
  next: ReachabilityState,
): boolean {
  if (previous.offline || next.offline) {
    return false;
  }
  return previous.connectionType !== next.connectionType || (!previous.validated && next.validated);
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
    previous.connectionType !== nextType || (!previous.validated && nextValidated);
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

const NON_NETWORK_GENERIC_TRANSFER_PATTERNS = [
  /file transfer was cancelled/i,
  /exceeds maximum allowed size/i,
  /application context is unavailable/i,
  /could not resolve app-private storage/i,
  /could not resolve target file/i,
  /could not create target directory/i,
  /cannot create directory/i,
  /document picker failed/i,
  /could not open selected document/i,
  /could not write markdown document/i,
  /\bkavita (?:redirected|returned (?:a|an invalid) redirect)\b/i,
];

function isPluginTransferNetworkFailure(error: unknown): boolean {
  const failure = error as {
    code?: unknown;
    message?: unknown;
    status?: unknown;
    httpStatus?: unknown;
    data?: { code?: unknown; message?: unknown; httpStatus?: unknown };
  } | null;
  const code =
    typeof failure?.code === 'string'
      ? failure.code
      : typeof failure?.data?.code === 'string'
        ? failure.data.code
        : undefined;
  const rawStatus = failure?.data?.httpStatus ?? failure?.httpStatus ?? failure?.status;
  if (
    typeof rawStatus === 'number' &&
    Number.isInteger(rawStatus) &&
    rawStatus >= 100 &&
    rawStatus <= 599
  ) {
    return false;
  }
  if (code === 'OS-PLUG-FLTR-0008') return true;
  if (code !== 'OS-PLUG-FLTR-0011') return false;
  const messages = [failure?.message, failure?.data?.message].filter(
    (value): value is string => typeof value === 'string' && value.length > 0,
  );
  return !messages.some((message) =>
    NON_NETWORK_GENERIC_TRANSFER_PATTERNS.some((pattern) => pattern.test(message)),
  );
}

export function isKavitaNetworkFailure(error: unknown): boolean {
  if (error instanceof KavitaError) {
    return error.kind === 'network' && !error.transportDenied;
  }
  if (error instanceof EpubTransferError) {
    return error.connectionFailed && !error.transportDenied;
  }
  if (error instanceof AggregateError) {
    return error.errors.some((cause) => isKavitaNetworkFailure(cause));
  }
  return isPluginTransferNetworkFailure(error);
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
      latestAppliedSeq = seq;
      currentStatus = nextStatus;
      pendingConfirm = null;
      return;
    }
    let work: Promise<void>;
    try {
      work = Promise.resolve(Network.getStatus()).then(
        (liveStatus) => {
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
