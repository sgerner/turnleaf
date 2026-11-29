export interface ReaderNativeFeatureActions {
  setReaderChrome: (enabled: boolean) => Promise<void>;
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
}

export interface ReaderNativeFeatures {
  enable: (keepAwake: boolean, volumeButtons?: boolean) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  restore: () => Promise<void>;
  disable: () => Promise<void>;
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
  let volumeButtonsEnabled = false;
  let keepAwakeEnabled = false;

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

  function enable(keepAwake: boolean, volumeButtons = false): Promise<void> {
    return enqueue(async () => {
      if (!active) return;

      await attempt(() => actions.setReaderChrome(true));
      if (!active) return;
      if (volumeButtons && !volumeButtonsEnabled) {
        volumeButtonsEnabled = true;
        await attempt(() => actions.setVolumeButtons(true));
      }
      if (!active) return;
      if (keepAwake && !keepAwakeEnabled) {
        keepAwakeEnabled = true;
        await attempt(() => actions.setKeepAwake(true));
      }
    });
  }

  function setKeepAwake(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active || enabled === keepAwakeEnabled) return;
      keepAwakeEnabled = enabled;
      await attempt(() => actions.setKeepAwake(enabled));
    });
  }

  function setVolumeButtons(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active || enabled === volumeButtonsEnabled) return;
      volumeButtonsEnabled = enabled;
      await attempt(() => actions.setVolumeButtons(enabled));
    });
  }

  function restore(): Promise<void> {
    return enqueue(async () => {
      volumeButtonsEnabled = false;
      keepAwakeEnabled = false;
      await attempt(() => actions.setReaderChrome(false));
      await attempt(() => actions.setVolumeButtons(false));
      await attempt(() => actions.setKeepAwake(false));
    });
  }

  function disable(): Promise<void> {
    if (!active) return queue;
    active = false;
    return restore();
  }

  return { enable, setKeepAwake, setVolumeButtons, restore, disable };
}
