import type { ConnectionStatus, ConnectionType } from '@capacitor/network';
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
