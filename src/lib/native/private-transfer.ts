import * as CapacitorCore from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type { ProgressStatus } from '@capacitor/file-transfer';

export interface PrivateTransferDownloadOptions {
  url: string;
  path: string;
  headers?: Record<string, string>;
  progress?: boolean;
  connectTimeout?: number;
  readTimeout?: number;
  disableRedirects?: boolean;
  serverOrigin?: string;
  transferId?: string;
  maxDownloadBytes?: number;
}

export interface PrivateTransferExportResult {
  exported: boolean;
  fileName?: string;
}

export interface PrivateTransferImportResult {
  imported: boolean;
  content?: string;
  fileName?: string;
}

export interface PrivateTransferDocumentExportOptions {
  fileName: string;
  content: string;
  mimeType?: 'application/json' | 'text/markdown';
}

export interface AppPrivateTransferPlugin {
  downloadFile(options: PrivateTransferDownloadOptions): Promise<{ path?: string }>;
  cancelTransfer(options: { transferId: string }): Promise<void>;
  exportMarkdown(options: {
    fileName: string;
    content: string;
  }): Promise<PrivateTransferExportResult>;
  exportDocument(
    options: PrivateTransferDocumentExportOptions,
  ): Promise<PrivateTransferExportResult>;
  exportText(options: { fileName: string; content: string }): Promise<PrivateTransferExportResult>;
  importJsonDocument?(): Promise<PrivateTransferImportResult>;
  addListener(
    eventName: 'progress',
    listenerFunc: (progress: ProgressStatus) => void,
  ): Promise<PluginListenerHandle>;
}

let registeredPlugin: AppPrivateTransferPlugin | undefined;

function resolvePlugin(): AppPrivateTransferPlugin {
  registeredPlugin ??= CapacitorCore.registerPlugin<AppPrivateTransferPlugin>('AppPrivateTransfer');
  return registeredPlugin;
}

export const AppPrivateTransfer: AppPrivateTransferPlugin = {
  downloadFile: (options) => resolvePlugin().downloadFile(options),
  cancelTransfer: (options) => resolvePlugin().cancelTransfer(options),
  exportMarkdown: (options) => resolvePlugin().exportMarkdown(options),
  exportDocument: (options) => {
    const plugin = resolvePlugin() as Partial<AppPrivateTransferPlugin> &
      Pick<AppPrivateTransferPlugin, 'exportMarkdown'>;
    return typeof plugin.exportDocument === 'function'
      ? plugin.exportDocument(options)
      : plugin.exportMarkdown(options);
  },
  exportText: (options) => resolvePlugin().exportText(options),
  importJsonDocument: () => {
    const plugin = resolvePlugin();
    if (typeof plugin.importJsonDocument !== 'function') {
      return Promise.reject(new Error('Native JSON document import is unavailable.'));
    }
    return plugin.importJsonDocument();
  },
  addListener: (eventName, listenerFunc) => resolvePlugin().addListener(eventName, listenerFunc),
};
