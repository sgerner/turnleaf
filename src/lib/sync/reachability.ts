import { Capacitor } from '@capacitor/core';
import { Network } from '@capacitor/network';

export type TransportKind = 'wifi' | 'cellular' | 'unknown' | 'none';
export type KavitaReachability = 'unknown' | 'reachable' | 'unreachable';
export type BannerCause =
  'offline' | 'network' | 'server' | 'authentication' | 'invalid-response' | 'refresh-error' | null;

export interface NetworkStatusLike {
  connected: boolean;
  connectionType?: string | null | undefined;
}

export interface ReachabilitySnapshot {
  transportAvailable: boolean;
  transportType: TransportKind;
  transportValidated: boolean;
  kavitaReachability: KavitaReachability;
  bannerCause: BannerCause;
  catalogUnreachable: boolean;
  recoveryGeneration: number;
}

export interface NetworkTransitionResult {
  transportAvailable: boolean;
  shouldAbortRefresh: boolean;
  shouldSyncProgress: boolean;
  shouldRefreshCatalog: boolean;
}

export type ReachabilityListener = (snapshot: ReachabilitySnapshot) => void;

export interface ReachabilityCoordinatorOptions {
  getStatus?: () => Promise<NetworkStatusLike | null>;
  isOnline?: () => boolean;
  verifyDisconnectStatus?: () => boolean;
}

export function isNavigatorOnline(): boolean {
  return typeof navigator === 'undefined' || navigator.onLine !== false;
}

export function normalizeTransportType(connectionType: string | null | undefined): TransportKind {
  if (!connectionType || connectionType === 'none') return 'none';
  if (connectionType === 'wifi' || connectionType === 'cellular') return connectionType;
  return 'unknown';
}

export function isTransportAvailable(
  status: NetworkStatusLike | null | undefined,
  navigatorOnline = isNavigatorOnline(),
): boolean {
  if (!navigatorOnline || !status) return false;
  const transport = normalizeTransportType(status.connectionType);
  return status.connected === true || transport !== 'none';
}

function isStickyBannerCause(cause: BannerCause): boolean {
  return cause === 'authentication' || cause === 'invalid-response';
}

function isNetworkOutageBanner(cause: BannerCause): boolean {
  return cause === 'offline' || cause === 'network' || cause === 'server';
}

export interface ReachabilityCoordinator {
  getSnapshot(): ReachabilitySnapshot;
  subscribe(listener: ReachabilityListener): () => void;
  resetSession(): void;
  checkTransport(): Promise<boolean>;
  handleNetworkStatusChange(
    eventStatus: NetworkStatusLike,
    hasQueuedSync?: () => boolean | Promise<boolean>,
  ): Promise<NetworkTransitionResult>;
  markKavitaReachable(): void;
  markKavitaUnreachable(): void;
  recordRefreshSuccess(): void;
  recordRefreshFailure(cause: Exclude<BannerCause, null | 'offline'>): void;
  recordAuthKeyReplaced(): void;
}

export function createReachabilityCoordinator(
  options: ReachabilityCoordinatorOptions = {},
): ReachabilityCoordinator {
  const getStatus = options.getStatus ?? (() => Network.getStatus().catch(() => null));
  const isOnline = options.isOnline ?? isNavigatorOnline;
  const verifyDisconnectStatus =
    options.verifyDisconnectStatus ??
    (options.getStatus ? () => true : () => Capacitor.isNativePlatform());
  const listeners = new Set<ReachabilityListener>();

  let state: ReachabilitySnapshot = {
    transportAvailable: true,
    transportType: 'unknown',
    transportValidated: true,
    kavitaReachability: 'unknown',
    bannerCause: null,
    catalogUnreachable: false,
    recoveryGeneration: 0,
  };

  let eventChain: Promise<void> = Promise.resolve();
  let sessionRevision = 0;

  function snapshot(): ReachabilitySnapshot {
    return { ...state };
  }

  function notify(): void {
    const current = snapshot();
    for (const listener of listeners) {
      listener(current);
    }
  }

  function applyStatus(status: NetworkStatusLike | null, online: boolean): boolean {
    const available = isTransportAvailable(status, online);
    const nextType: TransportKind = available
      ? status && normalizeTransportType(status.connectionType) !== 'none'
        ? normalizeTransportType(status.connectionType)
        : 'unknown'
      : 'none';
    const nextValidated = available && status?.connected === true;

    let changed =
      state.transportAvailable !== available ||
      state.transportType !== nextType ||
      state.transportValidated !== nextValidated;

    state.transportAvailable = available;
    state.transportType = nextType;
    state.transportValidated = nextValidated;

    if (!available) {
      if (!state.catalogUnreachable) {
        state.catalogUnreachable = true;
        changed = true;
      }
      if (!isStickyBannerCause(state.bannerCause) && state.bannerCause !== 'offline') {
        state.bannerCause = 'offline';
        changed = true;
      }
    } else if (state.bannerCause === 'offline') {
      state.bannerCause = null;
      changed = true;
    }

    return changed;
  }

  async function evaluateActiveTransition(
    liveStatus: NetworkStatusLike,
    online: boolean,
    wasOffline: boolean,
    hasQueuedSync?: () => boolean | Promise<boolean>,
  ): Promise<NetworkTransitionResult> {
    const wasUnreachable = state.kavitaReachability === 'unreachable';
    let changed = applyStatus(liveStatus, online);

    if (wasOffline || wasUnreachable) {
      state.recoveryGeneration += 1;
      changed = true;
    }

    if (changed) notify();

    if (wasOffline) {
      return {
        transportAvailable: true,
        shouldAbortRefresh: false,
        shouldSyncProgress: true,
        shouldRefreshCatalog: true,
      };
    }

    const shouldRefreshCatalog = state.catalogUnreachable;
    let shouldSyncProgress = wasUnreachable;
    if (!shouldSyncProgress && hasQueuedSync) {
      shouldSyncProgress = await Promise.resolve(hasQueuedSync()).catch(() => false);
    }

    return {
      transportAvailable: true,
      shouldAbortRefresh: false,
      shouldSyncProgress,
      shouldRefreshCatalog,
    };
  }

  return {
    getSnapshot: snapshot,

    subscribe(listener) {
      listeners.add(listener);
      listener(snapshot());
      return () => {
        listeners.delete(listener);
      };
    },

    resetSession() {
      sessionRevision += 1;
      eventChain = Promise.resolve();
      state = {
        transportAvailable: true,
        transportType: 'unknown',
        transportValidated: true,
        kavitaReachability: 'unknown',
        bannerCause: null,
        catalogUnreachable: false,
        recoveryGeneration: 0,
      };
      notify();
    },

    async checkTransport() {
      const revision = sessionRevision;
      const status = await getStatus().catch(() => null);
      const online = isOnline();
      if (revision !== sessionRevision) return isTransportAvailable(status, online);

      const wasOffline = !state.transportAvailable;
      let changed = applyStatus(status, online);
      if (wasOffline && state.transportAvailable) {
        state.recoveryGeneration += 1;
        changed = true;
      }
      if (changed) notify();
      return state.transportAvailable;
    },

    handleNetworkStatusChange(eventStatus, hasQueuedSync) {
      const revision = sessionRevision;
      const onlineAtEvent = isOnline();
      const eventLooksActive = isTransportAvailable(eventStatus, onlineAtEvent);
      // Start live OS status verification immediately for native disconnect callbacks so trailing
      // Android ConnectivityCallback.onLost events verify active cellular/Wi-Fi transports
      // before marking disconnected or aborting catalog refreshes.
      const shouldVerifyDisconnect = !eventLooksActive && verifyDisconnectStatus();
      const verifiedDisconnectStatus = shouldVerifyDisconnect
        ? getStatus().catch(() => null)
        : null;

      const runTransition = async (): Promise<NetworkTransitionResult> => {
        if (revision !== sessionRevision) {
          return {
            transportAvailable: state.transportAvailable,
            shouldAbortRefresh: false,
            shouldSyncProgress: false,
            shouldRefreshCatalog: false,
          };
        }

        const wasOffline = !state.transportAvailable;

        if (!eventLooksActive) {
          if (!shouldVerifyDisconnect) {
            const changed = applyStatus(eventStatus, onlineAtEvent);
            if (changed) notify();
            return {
              transportAvailable: false,
              shouldAbortRefresh: true,
              shouldSyncProgress: false,
              shouldRefreshCatalog: false,
            };
          }
          const liveStatus = await verifiedDisconnectStatus;
          const liveOnline = isOnline();
          if (revision !== sessionRevision) {
            return {
              transportAvailable: state.transportAvailable,
              shouldAbortRefresh: false,
              shouldSyncProgress: false,
              shouldRefreshCatalog: false,
            };
          }

          if (isTransportAvailable(liveStatus, liveOnline) && liveStatus) {
            return evaluateActiveTransition(liveStatus, liveOnline, wasOffline, hasQueuedSync);
          }

          const changed = applyStatus(liveStatus, liveOnline);
          if (changed) notify();
          return {
            transportAvailable: false,
            shouldAbortRefresh: true,
            shouldSyncProgress: false,
            shouldRefreshCatalog: false,
          };
        }

        return evaluateActiveTransition(eventStatus, onlineAtEvent, wasOffline, hasQueuedSync);
      };

      const next = eventChain.then(runTransition, runTransition);
      eventChain = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },

    markKavitaReachable() {
      const wasOffline = !state.transportAvailable;
      const wasUnreachable = state.kavitaReachability === 'unreachable';
      const clearingOutageBanner = isNetworkOutageBanner(state.bannerCause);

      let changed = false;
      if (!state.transportAvailable) {
        state.transportAvailable = true;
        if (state.transportType === 'none') state.transportType = 'unknown';
        changed = true;
      }
      if (state.kavitaReachability !== 'reachable') {
        state.kavitaReachability = 'reachable';
        changed = true;
      }
      if (clearingOutageBanner) {
        state.bannerCause = null;
        changed = true;
      }
      if (wasOffline || wasUnreachable || clearingOutageBanner) {
        state.recoveryGeneration += 1;
        changed = true;
      }
      if (changed) notify();
    },

    markKavitaUnreachable() {
      if (state.kavitaReachability !== 'unreachable') {
        state.kavitaReachability = 'unreachable';
        notify();
      }
    },

    recordRefreshSuccess() {
      const wasOffline = !state.transportAvailable;
      const wasUnreachable = state.kavitaReachability === 'unreachable';
      const hadBanner = state.bannerCause !== null;

      let changed = false;
      if (!state.transportAvailable) {
        state.transportAvailable = true;
        if (state.transportType === 'none') state.transportType = 'unknown';
        changed = true;
      }
      if (state.kavitaReachability !== 'reachable') {
        state.kavitaReachability = 'reachable';
        changed = true;
      }
      if (state.catalogUnreachable) {
        state.catalogUnreachable = false;
        changed = true;
      }
      if (state.bannerCause !== null) {
        state.bannerCause = null;
        changed = true;
      }
      if (wasOffline || wasUnreachable || hadBanner) {
        state.recoveryGeneration += 1;
        changed = true;
      }
      if (changed) notify();
    },

    recordRefreshFailure(cause) {
      let changed = state.bannerCause !== cause;
      state.bannerCause = cause;

      if (cause === 'network' || cause === 'server') {
        if (state.kavitaReachability !== 'unreachable') {
          state.kavitaReachability = 'unreachable';
          changed = true;
        }
        if (!state.catalogUnreachable) {
          state.catalogUnreachable = true;
          changed = true;
        }
      } else if (cause === 'refresh-error') {
        if (!state.catalogUnreachable) {
          state.catalogUnreachable = true;
          changed = true;
        }
      } else {
        // Authentication (401/403) and invalid-response errors prove Kavita responded,
        // while keeping the banner visible until key replacement or catalog refresh succeeds.
        if (state.kavitaReachability !== 'reachable') {
          state.kavitaReachability = 'reachable';
          changed = true;
        }
      }

      if (changed) notify();
    },

    recordAuthKeyReplaced() {
      if (!state.transportAvailable) {
        state.transportAvailable = true;
        if (state.transportType === 'none') state.transportType = 'unknown';
      }
      state.kavitaReachability = 'reachable';
      state.bannerCause = null;
      state.recoveryGeneration += 1;
      notify();
    },
  };
}

export const reachability = createReachabilityCoordinator();

export function markKavitaReachable(): void {
  reachability.markKavitaReachable();
}

export function markKavitaUnreachable(): void {
  reachability.markKavitaUnreachable();
}
