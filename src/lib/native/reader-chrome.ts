import { registerPlugin } from '@capacitor/core';
import type { ReaderTogglePlugin } from './reader-toggle-plugin';

export interface ReaderChromePlugin extends ReaderTogglePlugin {
  setPageButtons(options: { enabled: boolean }): Promise<void>;
}

export const ReaderChrome = registerPlugin<ReaderChromePlugin>('ReaderChrome');
