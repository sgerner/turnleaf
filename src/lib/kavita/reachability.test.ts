import { describe, expect, it } from 'vitest';
import { EpubTransferError } from '../downloads/native-download';
import { KavitaError } from './client';
import {
  applyKavitaFailure,
  applyKavitaSuccess,
  applyNetworkStatusChange,
  canAttemptKavitaRequest,
  createReachabilityState,
  hasActiveTransport,
  isKavitaNetworkFailure,
} from './reachability';

describe('Kavita transport and reachability state', () => {
  it('treats unvalidated native Wi-Fi, cellular, ethernet, and VPN interfaces as active transport', () => {
    expect(hasActiveTransport({ connected: false, connectionType: 'wifi' }, { native: true })).toBe(
      true,
    );
    expect(
      hasActiveTransport({ connected: false, connectionType: 'cellular' }, { native: true }),
    ).toBe(true);
    expect(
      hasActiveTransport({ connected: false, connectionType: 'unknown' }, { native: true }),
    ).toBe(true);
    expect(hasActiveTransport({ connected: false, connectionType: 'none' }, { native: true })).toBe(
      false,
    );
    expect(hasActiveTransport(null, { native: true })).toBe(false);
    expect(
      hasActiveTransport(
        { connected: true, connectionType: 'wifi' },
        { native: true, browserOnline: false },
      ),
    ).toBe(false);
  });

  it('tracks Kavita network failures separately from transport denial', () => {
    const onlineWifi = createReachabilityState(
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    expect(onlineWifi).toEqual({
      offline: false,
      connectionType: 'wifi',
      validated: false,
      kavitaUnreachable: false,
    });

    const deniedHttp = new KavitaError(
      'Kavita could not be reached while offline.',
      'network',
      undefined,
      true,
    );
    const deniedTransfer = new EpubTransferError(undefined, true, true);
    expect(isKavitaNetworkFailure(deniedHttp)).toBe(false);
    expect(isKavitaNetworkFailure(deniedTransfer)).toBe(false);
    expect(applyKavitaFailure(onlineWifi, deniedHttp)).toBe(onlineWifi);

    const networkError = new KavitaError('Kavita did not respond in time.', 'network');
    const unreachable = applyKavitaFailure(onlineWifi, networkError);
    expect(unreachable.kavitaUnreachable).toBe(true);
    expect(canAttemptKavitaRequest(unreachable, { manual: false })).toBe(false);
    expect(canAttemptKavitaRequest(unreachable, { manual: true })).toBe(true);
    expect(applyKavitaSuccess(unreachable).kavitaUnreachable).toBe(false);
  });

  it('triggers reconnect work on offline-to-LAN Wi-Fi and cellular-to-LAN Wi-Fi handovers', () => {
    const offlineState = createReachabilityState(
      { connected: false, connectionType: 'none' },
      { native: true },
    );
    const fromOffline = applyNetworkStatusChange(
      offlineState,
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    expect(fromOffline).toEqual({
      state: {
        offline: false,
        connectionType: 'wifi',
        validated: false,
        kavitaUnreachable: false,
      },
      disconnected: false,
      shouldReconnect: true,
    });

    const unreachableCellular = applyKavitaFailure(
      createReachabilityState({ connected: true, connectionType: 'cellular' }, { native: true }),
      new KavitaError('Unreachable', 'network'),
    );
    const unchangedCellular = applyNetworkStatusChange(
      unreachableCellular,
      { connected: true, connectionType: 'cellular' },
      { native: true },
    );
    expect(unchangedCellular.shouldReconnect).toBe(false);
    expect(unchangedCellular.state.kavitaUnreachable).toBe(true);

    const handedOverToLanWifi = applyNetworkStatusChange(
      unreachableCellular,
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    expect(handedOverToLanWifi).toEqual({
      state: {
        offline: false,
        connectionType: 'wifi',
        validated: false,
        kavitaUnreachable: false,
      },
      disconnected: false,
      shouldReconnect: true,
    });

    const unreachableUnvalidatedWifi = applyKavitaFailure(
      handedOverToLanWifi.state,
      new KavitaError('Unreachable', 'network'),
    );
    const validatedWifi = applyNetworkStatusChange(
      unreachableUnvalidatedWifi,
      { connected: true, connectionType: 'wifi' },
      { native: true },
    );
    expect(validatedWifi.shouldReconnect).toBe(true);
    expect(validatedWifi.state.kavitaUnreachable).toBe(false);
    expect(validatedWifi.state.validated).toBe(true);
  });
});
