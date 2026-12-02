import { type ConnectionStatus, Network } from '@capacitor/network';

export interface TransportCheckOptions {
  native?: boolean;
  browserOnline?: boolean;
}

export function isBrowserOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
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

let nativeOfflineGeneration = 0;
let nativeOfflineLatched = false;
let transportProbeSequence = 0;
let latestActiveProbeSeq = 0;
let hostDisconnectSourceCount = 0;

export function getNativeOfflineGeneration(): number {
  return nativeOfflineGeneration;
}

export function recordNativeOffline(): number {
  nativeOfflineGeneration += 1;
  nativeOfflineLatched = true;
  return nativeOfflineGeneration;
}

export function registerNativeDisconnectSource(): () => void {
  hostDisconnectSourceCount += 1;
  let registered = true;
  return () => {
    if (!registered) return;
    registered = false;
    hostDisconnectSourceCount = Math.max(0, hostDisconnectSourceCount - 1);
  };
}

export interface NativeDisconnectMonitor {
  readonly disconnected: boolean;
  stop: () => void;
}

export function monitorNativeDisconnect(): NativeDisconnectMonitor {
  const generationAtStart = nativeOfflineGeneration;
  let disconnected = false;
  let stopped = false;

  const onNetworkChange = (nextStatus: ConnectionStatus): void => {
    if (stopped) return;
    if (
      !hasActiveTransport(nextStatus, { native: true, browserOnline: true }) ||
      !isBrowserOnline()
    ) {
      disconnected = true;
      recordNativeOffline();
    }
  };

  const onWindowOffline = (): void => {
    if (stopped) return;
    disconnected = true;
    recordNativeOffline();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('offline', onWindowOffline);
  }
  const listenerPromise =
    hostDisconnectSourceCount === 0 && typeof Network.addListener === 'function'
      ? Network.addListener('networkStatusChange', onNetworkChange)?.catch(() => null)
      : null;

  return {
    get disconnected(): boolean {
      return disconnected || nativeOfflineGeneration !== generationAtStart;
    },
    stop(): void {
      if (stopped) return;
      stopped = true;
      if (typeof window !== 'undefined') {
        window.removeEventListener('offline', onWindowOffline);
      }
      void listenerPromise?.then((handle) => handle?.remove()?.catch(() => {}));
    },
  };
}

export interface NativeTransportProbeResult {
  status: ConnectionStatus | null;
  active: boolean;
  stale: boolean;
  canDispatch: () => boolean;
}

export async function probeNativeTransport(): Promise<NativeTransportProbeResult> {
  const probeSeq = ++transportProbeSequence;
  const browserOnlineAtStart = isBrowserOnline();
  if (!browserOnlineAtStart) {
    nativeOfflineLatched = true;
  }
  const generationAtStart = nativeOfflineGeneration;
  const monitor = monitorNativeDisconnect();

  let status: ConnectionStatus | null;
  try {
    status = await Network.getStatus().catch(() => null);
  } finally {
    monitor.stop();
  }

  const nativeOsActive = hasActiveTransport(status, { native: true, browserOnline: true });
  const browserOnlineNow = isBrowserOnline();

  if (!nativeOsActive) {
    if (probeSeq < latestActiveProbeSeq) {
      return {
        status,
        active: false,
        stale: true,
        canDispatch: () => false,
      };
    }
    recordNativeOffline();
    return {
      status,
      active: false,
      stale: false,
      canDispatch: () => false,
    };
  }

  if (!browserOnlineNow && browserOnlineAtStart) {
    if (probeSeq >= latestActiveProbeSeq) {
      recordNativeOffline();
    }
    return {
      status,
      active: false,
      stale: true,
      canDispatch: () => false,
    };
  }

  if (monitor.disconnected || nativeOfflineGeneration !== generationAtStart) {
    return {
      status,
      active: false,
      stale: true,
      canDispatch: () => false,
    };
  }

  if (!browserOnlineNow) {
    if (probeSeq < latestActiveProbeSeq) {
      return {
        status,
        active: false,
        stale: true,
        canDispatch: () => false,
      };
    }
    nativeOfflineLatched = true;
    return {
      status,
      active: false,
      stale: false,
      canDispatch: () => false,
    };
  }

  latestActiveProbeSeq = Math.max(latestActiveProbeSeq, probeSeq);
  nativeOfflineLatched = false;
  const confirmedGeneration = nativeOfflineGeneration;
  return {
    status,
    active: true,
    stale: false,
    canDispatch: () =>
      !nativeOfflineLatched && nativeOfflineGeneration === confirmedGeneration && isBrowserOnline(),
  };
}
