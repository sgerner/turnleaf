// @vitest-environment node

import { describe, expect, it } from 'vitest';
import { CoverTransferError, EpubTransferError } from '../downloads/native-download';
import { didSettledTransportChange } from '../native/network';
import { KavitaError } from './client';
import {
  applyKavitaFailure,
  applyKavitaSuccess,
  applyNetworkStatusChange,
  canAttemptKavitaRequest,
  createReachabilityState,
  didReachabilityTransportChange,
  hasActiveTransport,
  isKavitaNetworkFailure,
  isOutageBannerCause,
  isStickyBannerCause,
  readMonotonicTimeMs,
} from './reachability';

describe('active transport detection and reachability transitions', () => {
  it('treats real Android Wi-Fi and cellular LAN/VPN payloads plus unknown Ethernet transports as online', () => {
    const wifiLanOrUnvalidatedVpn = createReachabilityState(
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    expect(wifiLanOrUnvalidatedVpn).toEqual({
      offline: false,
      connectionType: 'wifi',
      validated: false,
      kavitaUnreachable: false,
    });
    expect(canAttemptKavitaRequest(wifiLanOrUnvalidatedVpn, { manual: false })).toBe(true);
    expect(canAttemptKavitaRequest(wifiLanOrUnvalidatedVpn, { manual: true })).toBe(true);

    const wifiSplitTunnelVpn = createReachabilityState(
      { connected: true, connectionType: 'wifi' },
      { native: true },
    );
    expect(wifiSplitTunnelVpn).toEqual({
      offline: false,
      connectionType: 'wifi',
      validated: true,
      kavitaUnreachable: false,
    });
    expect(canAttemptKavitaRequest(wifiSplitTunnelVpn, { manual: false })).toBe(true);

    const cellularUnvalidatedVpn = createReachabilityState(
      { connected: false, connectionType: 'cellular' },
      { native: true },
    );
    expect(cellularUnvalidatedVpn).toEqual({
      offline: false,
      connectionType: 'cellular',
      validated: false,
      kavitaUnreachable: false,
    });
    expect(canAttemptKavitaRequest(cellularUnvalidatedVpn, { manual: false })).toBe(true);

    const cellularValidatedVpn = createReachabilityState(
      { connected: true, connectionType: 'cellular' },
      { native: true },
    );
    expect(cellularValidatedVpn).toEqual({
      offline: false,
      connectionType: 'cellular',
      validated: true,
      kavitaUnreachable: false,
    });
    expect(canAttemptKavitaRequest(cellularValidatedVpn, { manual: false })).toBe(true);

    const ethernetUnknown = createReachabilityState(
      { connected: false, connectionType: 'unknown' },
      { native: true },
    );
    expect(ethernetUnknown).toEqual({
      offline: false,
      connectionType: 'unknown',
      validated: false,
      kavitaUnreachable: false,
    });
    expect(canAttemptKavitaRequest(ethernetUnknown, { manual: false })).toBe(true);
  });

  it('marks the device offline when native reports connectionType none or status is unavailable', () => {
    const disconnected = createReachabilityState(
      { connected: false, connectionType: 'none' },
      { native: true },
    );
    expect(disconnected).toEqual({
      offline: true,
      connectionType: 'none',
      validated: false,
      kavitaUnreachable: false,
    });
    expect(canAttemptKavitaRequest(disconnected, { manual: false })).toBe(false);
    expect(canAttemptKavitaRequest(disconnected, { manual: true })).toBe(false);

    expect(hasActiveTransport(null, { native: true })).toBe(false);
    expect(
      hasActiveTransport(
        { connected: true, connectionType: 'wifi' },
        { native: true, browserOnline: false },
      ),
    ).toBe(false);
  });

  it('marks the browser offline only when navigator.onLine is false or connectionType is none', () => {
    expect(
      hasActiveTransport(
        { connected: true, connectionType: 'unknown' },
        { native: false, browserOnline: true },
      ),
    ).toBe(true);
    expect(
      hasActiveTransport(null, {
        native: false,
        browserOnline: true,
      }),
    ).toBe(true);
    expect(
      hasActiveTransport(
        { connected: true, connectionType: 'wifi' },
        { native: false, browserOnline: false },
      ),
    ).toBe(false);
    expect(
      hasActiveTransport(
        { connected: false, connectionType: 'none' },
        { native: false, browserOnline: true },
      ),
    ).toBe(false);
  });

  it('marks Kavita unreachable only on network errors and keeps manual requests enabled', () => {
    const active = createReachabilityState(
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );

    const authFailed = applyKavitaFailure(
      active,
      new KavitaError('Kavita rejected this auth key.', 'authentication', 401),
    );
    expect(authFailed.kavitaUnreachable).toBe(false);

    const serverFailed = applyKavitaFailure(
      active,
      new KavitaError('Kavita returned an error (500).', 'server', 500),
    );
    expect(serverFailed.kavitaUnreachable).toBe(false);

    const invalidPayload = applyKavitaFailure(
      active,
      new KavitaError('Kavita response could not be read.', 'invalid-response'),
    );
    expect(invalidPayload.kavitaUnreachable).toBe(false);

    const httpTransferError = applyKavitaFailure(active, new EpubTransferError(503, false));
    expect(httpTransferError.kavitaUnreachable).toBe(false);

    const networkFailed = applyKavitaFailure(
      active,
      new KavitaError('Kavita could not be reached.', 'network'),
    );
    expect(networkFailed.kavitaUnreachable).toBe(true);
    expect(canAttemptKavitaRequest(networkFailed, { manual: false })).toBe(false);
    expect(canAttemptKavitaRequest(networkFailed, { manual: true })).toBe(true);

    const recovered = applyKavitaSuccess(networkFailed);
    expect(recovered.kavitaUnreachable).toBe(false);
    expect(canAttemptKavitaRequest(recovered, { manual: false })).toBe(true);
  });

  it('detects network failures wrapped in EpubTransferError, FileTransfer codes, and AggregateError', () => {
    expect(isKavitaNetworkFailure(new EpubTransferError(undefined, true))).toBe(true);
    expect(isKavitaNetworkFailure(new EpubTransferError(undefined, true, true))).toBe(false);
    expect(isKavitaNetworkFailure(new EpubTransferError(undefined, false, false, true))).toBe(
      false,
    );
    expect(isKavitaNetworkFailure(new EpubTransferError(undefined, true, false, true))).toBe(false);
    expect(
      isKavitaNetworkFailure(new EpubTransferError(undefined, false, false, false, true)),
    ).toBe(false);
    expect(isKavitaNetworkFailure(new EpubTransferError(undefined, true, false, false, true))).toBe(
      false,
    );
    expect(isKavitaNetworkFailure(new CoverTransferError(undefined, true))).toBe(true);
    expect(isKavitaNetworkFailure(new CoverTransferError(undefined, true, true))).toBe(false);
    expect(isKavitaNetworkFailure(new CoverTransferError(undefined, false, false, true))).toBe(
      false,
    );
    expect(isKavitaNetworkFailure(new CoverTransferError(undefined, true, false, true))).toBe(
      false,
    );
    expect(
      isKavitaNetworkFailure(new CoverTransferError(undefined, false, false, false, true)),
    ).toBe(false);
    expect(
      isKavitaNetworkFailure(new CoverTransferError(undefined, true, false, false, true)),
    ).toBe(false);
    const online = createReachabilityState(
      { connected: true, connectionType: 'wifi' },
      { native: true },
    );
    expect(
      applyKavitaFailure(online, new EpubTransferError(undefined, false, false, false, true))
        .kavitaUnreachable,
    ).toBe(false);
    expect(
      applyKavitaFailure(online, new CoverTransferError(undefined, false, false, false, true))
        .kavitaUnreachable,
    ).toBe(false);
    expect(isKavitaNetworkFailure(new CoverTransferError(404, false))).toBe(false);
    expect(
      isKavitaNetworkFailure(new KavitaError('No network connection.', 'network', undefined, true)),
    ).toBe(false);
    expect(isKavitaNetworkFailure({ code: 'OS-PLUG-FLTR-0008' })).toBe(true);
    expect(
      isKavitaNetworkFailure(
        new AggregateError(
          [
            new KavitaError('Auth error', 'authentication', 401),
            new KavitaError('Network down', 'network'),
          ],
          'Sync failed',
        ),
      ),
    ).toBe(true);
    expect(
      isKavitaNetworkFailure(
        new AggregateError(
          [new KavitaError('No network connection.', 'network', undefined, true)],
          'Sync skipped',
        ),
      ),
    ).toBe(false);
    expect(
      isKavitaNetworkFailure(
        new AggregateError([new KavitaError('Auth error', 'authentication', 401)], 'Sync failed'),
      ),
    ).toBe(false);
  });

  it('preserves unreachable state on duplicate status events, clears it on transport change or reconnect, and disconnects cleanly', () => {
    const cellular = createReachabilityState(
      { connected: true, connectionType: 'cellular' },
      { native: true },
    );
    const healthyWifiHandoff = applyNetworkStatusChange(
      cellular,
      { connected: true, connectionType: 'wifi' },
      { native: true },
    );
    expect(healthyWifiHandoff).toEqual({
      state: {
        offline: false,
        connectionType: 'wifi',
        validated: true,
        kavitaUnreachable: false,
      },
      disconnected: false,
      shouldReconnect: false,
    });

    const unreachableOnCellular = applyKavitaFailure(
      cellular,
      new KavitaError('Kavita could not be reached.', 'network'),
    );
    expect(unreachableOnCellular.kavitaUnreachable).toBe(true);

    const duplicateCellular = applyNetworkStatusChange(
      unreachableOnCellular,
      { connected: true, connectionType: 'cellular' },
      { native: true },
    );
    expect(duplicateCellular.disconnected).toBe(false);
    expect(duplicateCellular.shouldReconnect).toBe(false);
    expect(duplicateCellular.state.kavitaUnreachable).toBe(true);

    const switchedToLanWifi = applyNetworkStatusChange(
      duplicateCellular.state,
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    expect(switchedToLanWifi.disconnected).toBe(false);
    expect(switchedToLanWifi.shouldReconnect).toBe(true);
    expect(switchedToLanWifi.state).toEqual({
      offline: false,
      connectionType: 'wifi',
      validated: false,
      kavitaUnreachable: false,
    });

    const unreachableOnPortalWifi = applyKavitaFailure(
      switchedToLanWifi.state,
      new KavitaError('Kavita could not be reached.', 'network'),
    );
    const portalValidated = applyNetworkStatusChange(
      unreachableOnPortalWifi,
      { connected: true, connectionType: 'wifi' },
      { native: true },
    );
    expect(portalValidated.shouldReconnect).toBe(true);
    expect(portalValidated.state.kavitaUnreachable).toBe(false);

    // Public validated Wi-Fi -> unvalidated home LAN Wi-Fi (or unvalidated Wi-Fi VPN):
    // validated flips true -> false, clearing kavitaUnreachable and requesting reconnect.
    const unreachableOnPublicWifi = applyKavitaFailure(
      portalValidated.state,
      new KavitaError('Kavita could not be reached.', 'network'),
    );
    const duplicatePublicWifi = applyNetworkStatusChange(
      unreachableOnPublicWifi,
      { connected: true, connectionType: 'wifi' },
      { native: true },
    );
    expect(duplicatePublicWifi.shouldReconnect).toBe(false);
    expect(duplicatePublicWifi.state.kavitaUnreachable).toBe(true);

    const roamedToLanWifi = applyNetworkStatusChange(
      duplicatePublicWifi.state,
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    expect(roamedToLanWifi).toEqual({
      state: {
        offline: false,
        connectionType: 'wifi',
        validated: false,
        kavitaUnreachable: false,
      },
      disconnected: false,
      shouldReconnect: true,
    });

    // Validated cellular -> unvalidated full-tunnel cellular VPN:
    // validated flips true -> false, clearing kavitaUnreachable and requesting reconnect.
    const cellularUnvalidatedVpn = applyNetworkStatusChange(
      unreachableOnCellular,
      { connected: false, connectionType: 'cellular' },
      { native: true },
    );
    expect(cellularUnvalidatedVpn).toEqual({
      state: {
        offline: false,
        connectionType: 'cellular',
        validated: false,
        kavitaUnreachable: false,
      },
      disconnected: false,
      shouldReconnect: true,
    });

    const unreachableOnUnvalidatedCellularVpn = applyKavitaFailure(
      cellularUnvalidatedVpn.state,
      new KavitaError('Kavita could not be reached.', 'network'),
    );
    const duplicateUnvalidatedCellular = applyNetworkStatusChange(
      unreachableOnUnvalidatedCellularVpn,
      { connected: false, connectionType: 'cellular' },
      { native: true },
    );
    expect(duplicateUnvalidatedCellular.shouldReconnect).toBe(false);
    expect(duplicateUnvalidatedCellular.state.kavitaUnreachable).toBe(true);

    const cellularVpnValidated = applyNetworkStatusChange(
      duplicateUnvalidatedCellular.state,
      { connected: true, connectionType: 'cellular' },
      { native: true },
    );
    expect(cellularVpnValidated.shouldReconnect).toBe(true);
    expect(cellularVpnValidated.state.kavitaUnreachable).toBe(false);

    const lostAllTransports = applyNetworkStatusChange(
      roamedToLanWifi.state,
      { connected: false, connectionType: 'none' },
      { native: true },
    );
    expect(lostAllTransports).toEqual({
      state: {
        offline: true,
        connectionType: 'none',
        validated: false,
        kavitaUnreachable: false,
      },
      disconnected: true,
      shouldReconnect: false,
    });

    const reconnectedToLanWifi = applyNetworkStatusChange(
      lostAllTransports.state,
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    expect(reconnectedToLanWifi).toEqual({
      state: {
        offline: false,
        connectionType: 'wifi',
        validated: false,
        kavitaUnreachable: false,
      },
      disconnected: false,
      shouldReconnect: true,
    });
  });

  it('detects active-to-active transport and validation changes in both directions and classifies banner causes', () => {
    const wifiUnvalidated = createReachabilityState(
      { connected: false, connectionType: 'wifi' },
      { native: true },
    );
    const wifiValidated = createReachabilityState(
      { connected: true, connectionType: 'wifi' },
      { native: true },
    );
    const cellularUnvalidated = createReachabilityState(
      { connected: false, connectionType: 'cellular' },
      { native: true },
    );
    const cellular = createReachabilityState(
      { connected: true, connectionType: 'cellular' },
      { native: true },
    );
    const disconnected = createReachabilityState(
      { connected: false, connectionType: 'none' },
      { native: true },
    );

    expect(didReachabilityTransportChange(wifiUnvalidated, wifiUnvalidated)).toBe(false);
    expect(didReachabilityTransportChange(wifiValidated, wifiValidated)).toBe(false);
    expect(didReachabilityTransportChange(wifiUnvalidated, wifiValidated)).toBe(true);
    expect(didReachabilityTransportChange(wifiValidated, wifiUnvalidated)).toBe(true);
    expect(didReachabilityTransportChange(cellularUnvalidated, cellular)).toBe(true);
    expect(didReachabilityTransportChange(cellular, cellularUnvalidated)).toBe(true);
    expect(didReachabilityTransportChange(wifiValidated, cellular)).toBe(true);
    expect(didReachabilityTransportChange(disconnected, wifiValidated)).toBe(false);
    expect(didReachabilityTransportChange(wifiValidated, disconnected)).toBe(false);

    expect(
      didSettledTransportChange(
        { connected: true, connectionType: 'wifi', active: true },
        { connected: false, connectionType: 'wifi', active: true },
      ),
    ).toBe(true);
    expect(
      didSettledTransportChange(
        { connected: false, connectionType: 'wifi', active: true },
        { connected: true, connectionType: 'wifi', active: true },
      ),
    ).toBe(true);
    expect(
      didSettledTransportChange(
        { connected: true, connectionType: 'cellular', active: true },
        { connected: false, connectionType: 'cellular', active: true },
      ),
    ).toBe(true);
    expect(
      didSettledTransportChange(
        { connected: true, connectionType: 'wifi', active: true },
        { connected: true, connectionType: 'wifi', active: true },
      ),
    ).toBe(false);

    expect(isStickyBannerCause('authentication')).toBe(true);
    expect(isStickyBannerCause('invalid-response')).toBe(true);
    expect(isStickyBannerCause('offline')).toBe(false);
    expect(Number.isFinite(readMonotonicTimeMs())).toBe(true);
    expect(readMonotonicTimeMs()).toBeGreaterThanOrEqual(0);
    expect(isStickyBannerCause('network')).toBe(false);
    expect(isStickyBannerCause('server')).toBe(false);
    expect(isStickyBannerCause('refresh-error')).toBe(false);
    expect(isStickyBannerCause(null)).toBe(false);

    expect(isOutageBannerCause('offline')).toBe(true);
    expect(isOutageBannerCause('network')).toBe(true);
    expect(isOutageBannerCause('server')).toBe(true);
    expect(isOutageBannerCause('authentication')).toBe(false);
    expect(isOutageBannerCause('invalid-response')).toBe(false);
    expect(isOutageBannerCause('refresh-error')).toBe(false);
    expect(isOutageBannerCause(null)).toBe(false);
  });
});
