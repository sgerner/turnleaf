import { Capacitor } from '@capacitor/core';
import { Network, type ConnectionStatus, type ConnectionType } from '@capacitor/network';

export interface NetworkTransportPlugin {
  getStatus(): Promise<ConnectionStatus>;
}

const VALID_CONNECTION_TYPES: ReadonlySet<ConnectionType> = new Set([
  'wifi',
  'cellular',
  'none',
  'unknown',
]);

let registeredTransportPlugin: NetworkTransportPlugin | null = null;

function resolveNetworkTransportPlugin(): NetworkTransportPlugin | null {
  if (registeredTransportPlugin !== null) {
    return registeredTransportPlugin;
  }
  if (typeof Capacitor.registerPlugin !== 'function') {
    return null;
  }
  registeredTransportPlugin = Capacitor.registerPlugin<NetworkTransportPlugin>('NetworkTransport');
  return registeredTransportPlugin;
}

function normalizeConnectionStatus(value: unknown): ConnectionStatus | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Partial<ConnectionStatus>;
  if (
    typeof candidate.connectionType !== 'string' ||
    !VALID_CONNECTION_TYPES.has(candidate.connectionType as ConnectionType)
  ) {
    return null;
  }
  const connectionType = candidate.connectionType as ConnectionType;
  return {
    connected: connectionType !== 'none' && candidate.connected === true,
    connectionType,
  };
}

function isUnimplementedPluginError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'UNIMPLEMENTED' || code === 'NOT_IMPLEMENTED';
}

export async function getVerifiedNativeNetworkStatus(): Promise<ConnectionStatus | null> {
  const useAndroidTransportPlugin =
    typeof Capacitor.getPlatform === 'function' &&
    Capacitor.getPlatform() === 'android' &&
    typeof Capacitor.isPluginAvailable === 'function' &&
    Capacitor.isPluginAvailable('NetworkTransport');

  if (useAndroidTransportPlugin) {
    const transportPlugin = resolveNetworkTransportPlugin();
    if (transportPlugin !== null) {
      try {
        const verified = await transportPlugin.getStatus();
        return normalizeConnectionStatus(verified);
      } catch (error) {
        if (!isUnimplementedPluginError(error)) {
          return null;
        }
      }
    }
  }

  try {
    return await Network.getStatus();
  } catch {
    return null;
  }
}
