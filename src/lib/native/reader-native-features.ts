export type NativeSystemBarMode = 'light' | 'dark';

export interface ReaderNativeFeatureActions {
  hideSystemBars: () => Promise<void>;
  showSystemBars: () => Promise<void>;
  setSystemBarsStyle: (mode: NativeSystemBarMode) => Promise<void>;
  setReaderChrome: (enabled: boolean) => Promise<void>;
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
}

export interface ReaderNativeFeatures {
  enable: (
    keepAwake: boolean,
    volumeButtons?: boolean,
    mode?: NativeSystemBarMode,
  ) => Promise<void>;
  setSystemBarsStyle: (mode: NativeSystemBarMode) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  restore: (mode?: NativeSystemBarMode) => Promise<void>;
  disable: (mode?: NativeSystemBarMode) => Promise<void>;
}

// Native controls belong to the app window, so an old reader's teardown must
// finish before a newly opened reader enables them.
let queue = Promise.resolve();

export function enqueueNativeWindowAction(operation: () => Promise<void>): Promise<void> {
  const next = queue.then(operation, operation);
  queue = next.catch(() => undefined);
  return next;
}

export function createReaderNativeFeatures(
  actions: ReaderNativeFeatureActions,
): ReaderNativeFeatures {
  let active = true;

  function enqueue(operation: () => Promise<void>): Promise<void> {
    return enqueueNativeWindowAction(operation);
  }

  async function attempt(operation: () => Promise<void>): Promise<void> {
    try {
      await operation();
    } catch {
      // Native reader helpers are optional and must not prevent reading.
    }
  }

  function enable(
    keepAwake: boolean,
    volumeButtons = false,
    mode: NativeSystemBarMode = 'light',
  ): Promise<void> {
    return enqueue(async () => {
      if (!active) return;

      await attempt(() => actions.setSystemBarsStyle(mode));
      if (!active) return;
      await attempt(actions.hideSystemBars);
      if (!active) return;
      await attempt(() => actions.setReaderChrome(true));
      if (!active) return;
      await attempt(() => actions.setVolumeButtons(volumeButtons));
      if (!active) return;
      await attempt(() => actions.setKeepAwake(keepAwake));
    });
  }

  function setSystemBarsStyle(mode: NativeSystemBarMode): Promise<void> {
    return enqueue(async () => {
      if (!active) return;
      await attempt(() => actions.setSystemBarsStyle(mode));
    });
  }

  function setKeepAwake(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active) return;
      await attempt(() => actions.setKeepAwake(enabled));
    });
  }

  function setVolumeButtons(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active) return;
      await attempt(() => actions.setVolumeButtons(enabled));
    });
  }

  function restore(mode?: NativeSystemBarMode): Promise<void> {
    return enqueue(async () => {
      if (mode !== undefined) {
        await attempt(() => actions.setSystemBarsStyle(mode));
      }
      await attempt(actions.showSystemBars);
      await attempt(() => actions.setReaderChrome(false));
      await attempt(() => actions.setVolumeButtons(false));
      await attempt(() => actions.setKeepAwake(false));
    });
  }

  function disable(mode?: NativeSystemBarMode): Promise<void> {
    if (!active) return queue;
    active = false;
    return restore(mode);
  }

  return { enable, setSystemBarsStyle, setKeepAwake, setVolumeButtons, restore, disable };
}
