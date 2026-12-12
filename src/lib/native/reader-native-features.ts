import {
  enqueueNativeWindowAction,
  hasActiveReaderWindow,
  nativeWindow,
  nativeWindowIdle,
} from './native-window';

// Kept here for existing callers; startup code imports them from './native-window' directly.
export { enqueueNativeWindowAction, hasActiveReaderWindow };

export type NativeSystemBarMode = 'light' | 'dark';
export type NativeOrientation = 'auto' | 'portrait' | 'landscape';

export interface ReaderNativeFeatureActions {
  hideSystemBars: () => Promise<void>;
  showSystemBars: () => Promise<void>;
  setSystemBarsStyle: (mode: NativeSystemBarMode) => Promise<void>;
  setReaderChrome: (enabled: boolean) => Promise<void>;
  setPageButtons?: ((enabled: boolean) => Promise<void>) | undefined;
  /** Shows the status bar over immersive reading (navigation bar stays hidden). */
  setStatusBarVisible?: ((visible: boolean) => Promise<void>) | undefined;
  /** Locks the window orientation while reading (released on teardown). */
  setOrientation?: ((orientation: NativeOrientation) => Promise<void>) | undefined;
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
}

export interface ReaderNativeFeatures {
  enable: (
    keepAwake: boolean,
    volumeButtons?: boolean,
    pageButtons?: boolean,
    mode?: NativeSystemBarMode,
  ) => Promise<void>;
  isSuperseded: () => boolean;
  setSystemBarsStyle: (mode: NativeSystemBarMode) => Promise<void>;
  setKeepAwake: (enabled: boolean) => Promise<void>;
  setPageButtons: (enabled: boolean) => Promise<void>;
  setStatusBarVisible: (visible: boolean) => Promise<void>;
  setOrientation: (orientation: NativeOrientation) => Promise<void>;
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  restore: (mode?: NativeSystemBarMode) => Promise<void>;
  disable: (mode?: NativeSystemBarMode) => Promise<void>;
}

export function createReaderNativeFeatures(
  actions: ReaderNativeFeatureActions,
): ReaderNativeFeatures {
  const id = Symbol('reader-native-features');
  const readerOrder = ++nativeWindow.nextReaderOrder;
  let active = true;
  let lastClaimToken = 0;
  let chromeEnabled = false;
  let desiredPageButtons = true;
  let appliedPageButtons: boolean | null = null;
  let desiredStatusBar = false;
  let appliedStatusBar = false;
  let desiredOrientation: NativeOrientation = 'auto';
  let appliedOrientation: NativeOrientation = 'auto';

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

  function isSuperseded(): boolean {
    if (nativeWindow.latestClaim === null || nativeWindow.latestClaim.id === id) return false;
    if (lastClaimToken > 0) {
      return lastClaimToken < nativeWindow.latestClaim.token;
    }
    return readerOrder < nativeWindow.latestClaim.readerOrder;
  }

  function canApplyClaim(token: number): boolean {
    return active && nativeWindow.latestClaim?.token === token;
  }

  function canUpdateWindow(): boolean {
    return active && !isSuperseded() && nativeWindow.windowOwner === id;
  }

  function enable(
    keepAwake: boolean,
    volumeButtons = false,
    pageButtons = true,
    mode: NativeSystemBarMode = 'light',
  ): Promise<void> {
    desiredPageButtons = pageButtons;
    if (!active || isSuperseded()) {
      return enqueue(async () => undefined);
    }
    const token = ++nativeWindow.nextClaimToken;
    lastClaimToken = token;
    nativeWindow.latestClaim = { id, readerOrder, token };

    return enqueue(async () => {
      if (!canApplyClaim(token)) return;
      nativeWindow.windowOwner = id;

      await attempt(() => actions.setSystemBarsStyle(mode));
      if (!canApplyClaim(token)) return;
      await attempt(actions.hideSystemBars);
      if (!canApplyClaim(token)) return;
      if (actions.setPageButtons) {
        do {
          const target = desiredPageButtons;
          appliedPageButtons = target;
          await attempt(() => actions.setPageButtons!(target));
          if (!canApplyClaim(token)) return;
        } while (appliedPageButtons !== desiredPageButtons);
      }
      chromeEnabled = true;
      await attempt(() => actions.setReaderChrome(true));
      if (!canApplyClaim(token)) {
        chromeEnabled = false;
        return;
      }
      while (actions.setPageButtons && appliedPageButtons !== desiredPageButtons) {
        const target = desiredPageButtons;
        appliedPageButtons = target;
        await attempt(() => actions.setPageButtons!(target));
        if (!canApplyClaim(token)) return;
      }
      await applyStatusBar(() => canApplyClaim(token));
      if (!canApplyClaim(token)) return;
      await applyOrientation(() => canApplyClaim(token));
      if (!canApplyClaim(token)) return;
      await attempt(() => actions.setVolumeButtons(volumeButtons));
      if (!canApplyClaim(token)) return;
      await attempt(() => actions.setKeepAwake(keepAwake));
    });
  }

  async function applyStatusBar(canContinue: () => boolean): Promise<void> {
    if (!actions.setStatusBarVisible) return;
    while (chromeEnabled && canContinue() && appliedStatusBar !== desiredStatusBar) {
      const target = desiredStatusBar;
      appliedStatusBar = target;
      await attempt(() => actions.setStatusBarVisible!(target));
    }
  }

  async function applyOrientation(canContinue: () => boolean): Promise<void> {
    if (!actions.setOrientation) return;
    while (chromeEnabled && canContinue() && appliedOrientation !== desiredOrientation) {
      const target = desiredOrientation;
      appliedOrientation = target;
      await attempt(() => actions.setOrientation!(target));
    }
  }

  function setOrientation(orientation: NativeOrientation): Promise<void> {
    desiredOrientation = orientation;
    return enqueue(async () => {
      if (!canUpdateWindow()) return;
      await applyOrientation(canUpdateWindow);
    });
  }

  function setStatusBarVisible(visible: boolean): Promise<void> {
    desiredStatusBar = visible;
    return enqueue(async () => {
      if (!canUpdateWindow()) return;
      await applyStatusBar(canUpdateWindow);
    });
  }

  function setSystemBarsStyle(mode: NativeSystemBarMode): Promise<void> {
    return enqueue(async () => {
      if (!canUpdateWindow()) return;
      await attempt(() => actions.setSystemBarsStyle(mode));
    });
  }

  function setKeepAwake(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!canUpdateWindow()) return;
      await attempt(() => actions.setKeepAwake(enabled));
    });
  }

  function setPageButtons(enabled: boolean): Promise<void> {
    desiredPageButtons = enabled;
    const immediateDisable =
      !enabled &&
      canUpdateWindow() &&
      chromeEnabled &&
      appliedPageButtons !== false &&
      actions.setPageButtons
        ? ((appliedPageButtons = false), attempt(() => actions.setPageButtons!(false)))
        : null;
    return enqueue(async () => {
      if (immediateDisable) await immediateDisable;
      if (!canUpdateWindow() || !chromeEnabled || !actions.setPageButtons) return;
      if (appliedPageButtons !== desiredPageButtons) {
        const target = desiredPageButtons;
        appliedPageButtons = target;
        await attempt(() => actions.setPageButtons!(target));
      }
    });
  }

  function setVolumeButtons(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!canUpdateWindow()) return;
      await attempt(() => actions.setVolumeButtons(enabled));
    });
  }

  function restoreInternal(mode?: NativeSystemBarMode): Promise<void> {
    chromeEnabled = false;
    appliedPageButtons = false;
    // Disabling native reader chrome also drops the status-bar reveal.
    appliedStatusBar = false;
    appliedOrientation = 'auto';
    if (isSuperseded()) {
      return enqueue(async () => undefined);
    }
    return enqueue(async () => {
      chromeEnabled = false;
      appliedPageButtons = false;
      if (
        (nativeWindow.windowOwner !== null && nativeWindow.windowOwner !== id) ||
        (nativeWindow.windowOwner !== id && isSuperseded())
      ) {
        return;
      }
      nativeWindow.windowOwner = null;
      if (mode !== undefined && lastClaimToken > 0) {
        await attempt(() => actions.setSystemBarsStyle(mode));
      }
      await attempt(actions.showSystemBars);
      if (actions.setPageButtons) {
        await attempt(() => actions.setPageButtons!(false));
      }
      await attempt(() => actions.setReaderChrome(false));
      await attempt(() => actions.setVolumeButtons(false));
      await attempt(() => actions.setKeepAwake(false));
    });
  }

  function restore(mode?: NativeSystemBarMode): Promise<void> {
    if (!active) return nativeWindowIdle();
    return restoreInternal(mode);
  }

  function disable(mode?: NativeSystemBarMode): Promise<void> {
    if (!active) return nativeWindowIdle();
    active = false;
    return restoreInternal(mode);
  }

  return {
    enable,
    isSuperseded,
    setSystemBarsStyle,
    setKeepAwake,
    setPageButtons,
    setStatusBarVisible,
    setOrientation,
    setVolumeButtons,
    restore,
    disable,
  };
}
