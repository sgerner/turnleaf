import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import type {
  DownloadFileOptions,
  DownloadFileResult,
  ProgressStatus,
} from '@capacitor/file-transfer';

export interface TurnleafTransferPlugin {
  downloadFile(options: DownloadFileOptions): Promise<DownloadFileResult>;
  addListener(
    eventName: 'progress',
    listenerFunc: (progress: ProgressStatus) => void,
  ): Promise<PluginListenerHandle>;
}

let plugin: TurnleafTransferPlugin | undefined;

function getPlugin(): TurnleafTransferPlugin {
  plugin ??= registerPlugin<TurnleafTransferPlugin>('TurnleafTransfer');
  return plugin;
}

export const TurnleafTransfer: TurnleafTransferPlugin = {
  downloadFile(options) {
    return getPlugin().downloadFile(options);
  },
  addListener(eventName, listenerFunc) {
    return getPlugin().addListener(eventName, listenerFunc);
  },
};
