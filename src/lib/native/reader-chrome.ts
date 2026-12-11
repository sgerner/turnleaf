import { registerPlugin } from '@capacitor/core';
import type { ReaderTogglePlugin } from './reader-toggle-plugin';

export interface ReaderChromePlugin extends ReaderTogglePlugin {
  setEnabled(options: { enabled: boolean; pageButtons?: boolean }): Promise<void>;
  setPageButtons(options: { enabled: boolean }): Promise<void>;
  /** Android only: show the status bar over immersive reading while controls are open. */
  setStatusBar(options: { visible: boolean }): Promise<void>;
}

export const ReaderChrome = registerPlugin<ReaderChromePlugin>('ReaderChrome');
