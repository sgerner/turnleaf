import type { SystemBarsStyle } from '@capacitor/core';

export interface ReaderNativeFeatureActions {
  hideStatusBar: () => Promise<void>;
  showStatusBar: () => Promise<void>;
  setReaderChrome: (enabled: boolean) => Promise<void>;
  setPageButtons?: ((enabled: boolean) => Promise<void>) | undefined;
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
  setBarStyle?: (style: SystemBarsStyle) => Promise<void>;
  restoreBarStyle?: () => Promise<void>;
}

export interface ReaderNativeFeatures {
  enable: (keepAwake: boolean, volumeButtons?: boolean, pageButtons?: boolean) => Promise<void>;
  setBarStyle: (style: SystemBarsStyle) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
  setPageButtons: (enabled: boolean) => Promise<void>;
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
  let chromeEnabled = false;
  let desiredPageButtons = true;
  let appliedPageButtons: boolean | null = null;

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

  async function restoreChrome(): Promise<void> {
    chromeEnabled = false;
    appliedPageButtons = false;
    await attempt(actions.showStatusBar);
    if (actions.setPageButtons) await attempt(() => actions.setPageButtons!(false));
    await attempt(() => actions.setReaderChrome(false));
    await attempt(() => actions.setVolumeButtons(false));
    await attempt(() => actions.setKeepAwake(false));
  }

  function enable(keepAwake: boolean, volumeButtons = false, pageButtons = true): Promise<void> {
    desiredPageButtons = pageButtons;
    return enqueue(async () => {
      if (!active) return;

      await attempt(actions.hideStatusBar);
      if (!active) return;
      if (actions.setPageButtons) {
        do {
          const target = desiredPageButtons;
          appliedPageButtons = target;
          await attempt(() => actions.setPageButtons!(target));
          if (!active) return;
        } while (appliedPageButtons !== desiredPageButtons);
      }
      chromeEnabled = true;
      await attempt(() => actions.setReaderChrome(true));
      if (!active) return;
      while (actions.setPageButtons && appliedPageButtons !== desiredPageButtons) {
        const target = desiredPageButtons;
        appliedPageButtons = target;
        await attempt(() => actions.setPageButtons!(target));
        if (!active) return;
      }
      await attempt(() => actions.setVolumeButtons(volumeButtons));
      if (!active) return;
      await attempt(() => actions.setKeepAwake(keepAwake));
    });
  }

  function setBarStyle(style: SystemBarsStyle): Promise<void> {
    return enqueue(async () => {
      if (!active || !actions.setBarStyle) return;
      await attempt(() => actions.setBarStyle!(style));
    });
  }

  function setKeepAwake(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active) return;
      await attempt(() => actions.setKeepAwake(enabled));
    });
  }

  function setPageButtons(enabled: boolean): Promise<void> {
    desiredPageButtons = enabled;
    const immediateDisable =
      !enabled && active && chromeEnabled && appliedPageButtons !== false && actions.setPageButtons
        ? ((appliedPageButtons = false), attempt(() => actions.setPageButtons!(false)))
        : null;
    return enqueue(async () => {
      if (immediateDisable) await immediateDisable;
      if (!active || !chromeEnabled || !actions.setPageButtons) return;
      if (appliedPageButtons !== desiredPageButtons) {
        const target = desiredPageButtons;
        appliedPageButtons = target;
        await attempt(() => actions.setPageButtons!(target));
      }
    });
  }

  function setVolumeButtons(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active) return;
      await attempt(() => actions.setVolumeButtons(enabled));
    });
  }

  function restore(): Promise<void> {
    chromeEnabled = false;
    appliedPageButtons = false;
    return enqueue(restoreChrome);
  }

  function disable(): Promise<void> {
    if (!active) return queue;
    active = false;
    return enqueue(async () => {
      if (actions.restoreBarStyle) {
        await attempt(actions.restoreBarStyle);
      }
      await restoreChrome();
    });
  }

  return { enable, setBarStyle, setKeepAwake, setPageButtons, setVolumeButtons, restore, disable };
}
