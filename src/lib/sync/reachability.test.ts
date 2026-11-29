import { describe, expect, it, vi } from 'vitest';
import {
  createReachabilityCoordinator,
  isTransportAvailable,
  normalizeTransportType,
  type NetworkStatusLike,
  type ReachabilitySnapshot,
} from './reachability';

describe('reachability coordinator', () => {
  it('normalizes transport kinds and allows active unvalidated transports when navigator is online', () => {
    expect(normalizeTransportType('wifi')).toBe('wifi');
    expect(normalizeTransportType('cellular')).toBe('cellular');
    expect(normalizeTransportType('ethernet')).toBe('unknown');
    expect(normalizeTransportType('none')).toBe('none');
    expect(normalizeTransportType(null)).toBe('none');

    // Android Network.java reports connected: false without NET_CAPABILITY_VALIDATED on local Wi-Fi
    expect(isTransportAvailable({ connected: false, connectionType: 'wifi' }, true)).toBe(true);
    expect(isTransportAvailable({ connected: false, connectionType: 'cellular' }, true)).toBe(true);
    expect(isTransportAvailable({ connected: false, connectionType: 'unknown' }, true)).toBe(true);

    // Radios off or WebView offline must reject transport
    expect(isTransportAvailable({ connected: false, connectionType: 'none' }, true)).toBe(false);
    expect(isTransportAvailable({ connected: true, connectionType: 'wifi' }, false)).toBe(false);
    expect(isTransportAvailable(null, true)).toBe(false);
  });

  it('tracks unvalidated Wi-Fi separately from Kavita server reachability', async () => {
    let currentStatus: NetworkStatusLike = { connected: false, connectionType: 'wifi' };
    const coordinator = createReachabilityCoordinator({
      getStatus: async () => currentStatus,
      isOnline: () => true,
    });

    expect(await coordinator.checkTransport()).toBe(true);
    expect(coordinator.getSnapshot()).toMatchObject({
      transportAvailable: true,
      transportType: 'wifi',
      transportValidated: false,
      kavitaReachability: 'unknown',
      bannerCause: null,
      catalogUnreachable: false,
    });

    coordinator.recordRefreshFailure('network');
    expect(coordinator.getSnapshot()).toMatchObject({
      transportAvailable: true,
      transportType: 'wifi',
      kavitaReachability: 'unreachable',
      bannerCause: 'network',
      catalogUnreachable: true,
    });

    coordinator.markKavitaReachable();
    expect(coordinator.getSnapshot()).toMatchObject({
      transportAvailable: true,
      kavitaReachability: 'reachable',
      bannerCause: null,
      catalogUnreachable: true,
      recoveryGeneration: 1,
    });

    currentStatus = { connected: false, connectionType: 'none' };
    expect(await coordinator.checkTransport()).toBe(false);
    expect(coordinator.getSnapshot()).toMatchObject({
      transportAvailable: false,
      transportType: 'none',
      bannerCause: 'offline',
      catalogUnreachable: true,
    });
  });

  it('verifies live OS status via Network.getStatus before treating Android onLost callbacks as disconnected', async () => {
    const getStatus = vi.fn<() => Promise<NetworkStatusLike>>(async () => ({
      connected: true,
      connectionType: 'cellular',
    }));
    const coordinator = createReachabilityCoordinator({
      getStatus,
      isOnline: () => true,
    });
    const snapshots: ReachabilitySnapshot[] = [];
    coordinator.subscribe((snap) => snapshots.push(snap));

    // Simulate a previous Wi-Fi server failure with queued sync, followed by trailing onLost on Wi-Fi
    coordinator.markKavitaUnreachable();
    const transition = await coordinator.handleNetworkStatusChange(
      { connected: false, connectionType: 'none' },
      () => true,
    );

    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(transition).toEqual({
      transportAvailable: true,
      shouldAbortRefresh: false,
      shouldSyncProgress: true,
      shouldRefreshCatalog: false,
    });
    expect(coordinator.getSnapshot()).toMatchObject({
      transportAvailable: true,
      transportType: 'cellular',
      transportValidated: true,
      bannerCause: null,
    });
    expect(snapshots.some((snap) => snap.transportAvailable === false)).toBe(false);
  });

  it('aborts refreshes and sets offline banner only when live Network.getStatus confirms radio disconnect', async () => {
    const getStatus = vi.fn<() => Promise<NetworkStatusLike>>(async () => ({
      connected: false,
      connectionType: 'none',
    }));
    const coordinator = createReachabilityCoordinator({
      getStatus,
      isOnline: () => true,
    });

    const result = await coordinator.handleNetworkStatusChange({
      connected: false,
      connectionType: 'none',
    });

    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      transportAvailable: false,
      shouldAbortRefresh: true,
      shouldSyncProgress: false,
      shouldRefreshCatalog: false,
    });
    expect(coordinator.getSnapshot()).toMatchObject({
      transportAvailable: false,
      transportType: 'none',
      bannerCause: 'offline',
      catalogUnreachable: true,
    });
  });

  it('avoids extra catalog refreshes on healthy online handoffs while recovering queued sync and unreachable catalog state', async () => {
    const coordinator = createReachabilityCoordinator({
      getStatus: async () => ({ connected: true, connectionType: 'wifi' }),
      isOnline: () => true,
    });
    await coordinator.checkTransport();
    coordinator.recordRefreshSuccess();

    // Healthy Wi-Fi -> cellular switch with no unreachable state and no queued sync
    const healthyHandoff = await coordinator.handleNetworkStatusChange(
      { connected: true, connectionType: 'cellular' },
      () => false,
    );
    expect(healthyHandoff).toEqual({
      transportAvailable: true,
      shouldAbortRefresh: false,
      shouldSyncProgress: false,
      shouldRefreshCatalog: false,
    });

    // Queued sync after saveProgress server error flushes on cellular switch without extra catalog refresh
    coordinator.markKavitaUnreachable();
    const syncRecoveryHandoff = await coordinator.handleNetworkStatusChange(
      { connected: true, connectionType: 'wifi' },
      () => true,
    );
    expect(syncRecoveryHandoff).toEqual({
      transportAvailable: true,
      shouldAbortRefresh: false,
      shouldSyncProgress: true,
      shouldRefreshCatalog: false,
    });

    // Unreachable catalog state triggers both sync and catalog refresh on active transport switch
    coordinator.recordRefreshFailure('network');
    const catalogRecoveryHandoff = await coordinator.handleNetworkStatusChange(
      { connected: false, connectionType: 'wifi' },
      () => false,
    );
    expect(catalogRecoveryHandoff).toEqual({
      transportAvailable: true,
      shouldAbortRefresh: false,
      shouldSyncProgress: true,
      shouldRefreshCatalog: true,
    });
  });

  it('keeps authentication and invalid-response banners visible until key replacement or catalog refresh succeeds', async () => {
    const coordinator = createReachabilityCoordinator({
      getStatus: async () => ({ connected: false, connectionType: 'wifi' }),
      isOnline: () => true,
    });

    coordinator.recordRefreshFailure('authentication');
    expect(coordinator.getSnapshot()).toMatchObject({
      kavitaReachability: 'reachable',
      bannerCause: 'authentication',
    });

    // Successful progress probe or download must not clear an authentication warning
    coordinator.markKavitaReachable();
    expect(coordinator.getSnapshot().bannerCause).toBe('authentication');

    // Key replacement clears authentication banner and bumps recovery generation
    const beforeKeyReplace = coordinator.getSnapshot().recoveryGeneration;
    coordinator.recordAuthKeyReplaced();
    expect(coordinator.getSnapshot()).toMatchObject({
      kavitaReachability: 'reachable',
      bannerCause: null,
      recoveryGeneration: beforeKeyReplace + 1,
    });

    // Invalid-response banner stays sticky across markKavitaReachable until recordRefreshSuccess
    coordinator.recordRefreshFailure('invalid-response');
    coordinator.markKavitaReachable();
    expect(coordinator.getSnapshot().bannerCause).toBe('invalid-response');

    coordinator.recordRefreshSuccess();
    expect(coordinator.getSnapshot().bannerCause).toBeNull();
  });
});
