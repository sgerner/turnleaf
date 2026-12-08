import { App, type RestoredListenerEvent } from '@capacitor/app';
import type { PluginListenerHandle } from '@capacitor/core';
import type { PrivateTransferExportResult, PrivateTransferImportResult } from './private-transfer';

export const APP_PRIVATE_TRANSFER_PLUGIN_ID = 'AppPrivateTransfer';

export type RestoredTransferExportMethod = 'exportDocument' | 'exportMarkdown' | 'exportText';
export type RestoredTransferMethod = 'importJsonDocument' | RestoredTransferExportMethod;

export type RestoredTransferEvent =
  | {
      methodName: 'importJsonDocument';
      success: true;
      data: PrivateTransferImportResult;
    }
  | {
      methodName: 'importJsonDocument';
      success: false;
      errorMessage: string;
    }
  | {
      methodName: RestoredTransferExportMethod;
      success: true;
      data: PrivateTransferExportResult;
    }
  | {
      methodName: RestoredTransferExportMethod;
      success: false;
      errorMessage: string;
    };

export type RestoredTransferSubscriber = (event: RestoredTransferEvent) => void;

const SUPPORTED_EXPORT_METHODS = new Set<string>([
  'exportDocument',
  'exportMarkdown',
  'exportText',
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

export function parseRestoredTransferEvent(
  event: RestoredListenerEvent,
): RestoredTransferEvent | null {
  if (event.pluginId !== APP_PRIVATE_TRANSFER_PLUGIN_ID) {
    return null;
  }

  const errorMessage = typeof event.error?.message === 'string' ? event.error.message : '';

  if (event.methodName === 'importJsonDocument') {
    if (!event.success) {
      return {
        methodName: 'importJsonDocument',
        success: false,
        errorMessage,
      };
    }
    const rawData = isRecord(event.data) ? event.data : {};
    const imported = Boolean(rawData.imported);
    const content = typeof rawData.content === 'string' ? rawData.content : undefined;
    const fileName =
      typeof rawData.fileName === 'string' && rawData.fileName.trim()
        ? rawData.fileName.trim()
        : undefined;
    return {
      methodName: 'importJsonDocument',
      success: true,
      data: {
        imported,
        ...(content !== undefined ? { content } : {}),
        ...(fileName !== undefined ? { fileName } : {}),
      },
    };
  }

  if (SUPPORTED_EXPORT_METHODS.has(event.methodName)) {
    const methodName = event.methodName as RestoredTransferExportMethod;
    if (!event.success) {
      return {
        methodName,
        success: false,
        errorMessage,
      };
    }
    const rawData = isRecord(event.data) ? event.data : {};
    const exported = Boolean(rawData.exported);
    const fileName =
      typeof rawData.fileName === 'string' && rawData.fileName.trim()
        ? rawData.fileName.trim()
        : undefined;
    return {
      methodName,
      success: true,
      data: {
        exported,
        ...(fileName !== undefined ? { fileName } : {}),
      },
    };
  }

  return null;
}

const bufferedEvents: RestoredTransferEvent[] = [];
let activeSubscriber: RestoredTransferSubscriber | null = null;
let listenerHandle: PluginListenerHandle | null = null;
let listenerEpoch = 0;

function handleRestoredListenerEvent(rawEvent: RestoredListenerEvent): void {
  const parsed = parseRestoredTransferEvent(rawEvent);
  if (!parsed) return;
  if (activeSubscriber) {
    activeSubscriber(parsed);
    return;
  }
  bufferedEvents.push(parsed);
}

export function startRestoredTransferListener(): () => void {
  const currentEpoch = ++listenerEpoch;
  void listenerHandle?.remove();
  listenerHandle = null;
  bufferedEvents.length = 0;

  let disposed = false;
  void App.addListener('appRestoredResult', (event) => {
    if (disposed || currentEpoch !== listenerEpoch) return;
    handleRestoredListenerEvent(event);
  })
    .then((handle) => {
      if (disposed || currentEpoch !== listenerEpoch) {
        void handle.remove();
        return;
      }
      listenerHandle = handle;
    })
    .catch(() => {});

  return () => {
    if (disposed) return;
    disposed = true;
    if (currentEpoch === listenerEpoch) {
      listenerEpoch += 1;
      void listenerHandle?.remove();
      listenerHandle = null;
      bufferedEvents.length = 0;
    }
  };
}

export function subscribeRestoredTransfer(subscriber: RestoredTransferSubscriber): () => void {
  activeSubscriber = subscriber;
  if (bufferedEvents.length > 0) {
    const pending = bufferedEvents.splice(0, bufferedEvents.length);
    for (const event of pending) {
      if (activeSubscriber !== subscriber) break;
      subscriber(event);
    }
  }
  return () => {
    if (activeSubscriber === subscriber) {
      activeSubscriber = null;
    }
  };
}

export function resetRestoredTransferCoordinator(): void {
  listenerEpoch += 1;
  void listenerHandle?.remove();
  listenerHandle = null;
  activeSubscriber = null;
  bufferedEvents.length = 0;
}
