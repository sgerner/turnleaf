export type NativeSystemBarMode = 'light' | 'dark';

export interface ReaderNativeFeatureActions {
  hideSystemBars: () => Promise<void>;
  showSystemBars: () => Promise<void>;
  setSystemBarsStyle: (mode: NativeSystemBarMode) => Promise<void>;
  setReaderChrome: (enabled: boolean) => Promise<void>;
  setPageButtons?: ((enabled: boolean) => Promise<void>) | undefined;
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
  setVolumeButtons: (enabled: boolean) => Promise<void>;
  restore: (mode?: NativeSystemBarMode) => Promise<void>;
  disable: (mode?: NativeSystemBarMode) => Promise<void>;
}

// Native controls belong to the app window, so an old reader's teardown must
// finish before a newly opened reader enables them, while delayed teardown from
// a superseded reader must not override a replacement reader's window settings.
let queue = Promise.resolve();
let nextReaderOrder = 0;
let nextClaimToken = 0;
let latestClaim: { id: symbol; readerOrder: number; token: number } | null = null;
let windowOwner: symbol | null = null;

export function enqueueNativeWindowAction(operation: () => Promise<void>): Promise<void> {
  const next = queue.then(operation, operation);
  queue = next.catch(() => undefined);
  return next;
}

export function hasActiveReaderWindow(): boolean {
  return windowOwner !== null;
}

export function createReaderNativeFeatures(
  actions: ReaderNativeFeatureActions,
): ReaderNativeFeatures {
  const id = Symbol('reader-native-features');
  const readerOrder = ++nextReaderOrder;
  let active = true;
  let lastClaimToken = 0;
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

  function isSuperseded(): boolean {
    if (latestClaim === null || latestClaim.id === id) return false;
    if (lastClaimToken > 0) {
      return lastClaimToken < latestClaim.token;
    }
    return readerOrder < latestClaim.readerOrder;
  }

  function canApplyClaim(token: number): boolean {
    return active && latestClaim?.token === token;
  }

  function canUpdateWindow(): boolean {
    return active && !isSuperseded() && windowOwner === id;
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
    const token = ++nextClaimToken;
    lastClaimToken = token;
    latestClaim = { id, readerOrder, token };

    return enqueue(async () => {
      if (!canApplyClaim(token)) return;
      windowOwner = id;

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
      await attempt(() => actions.setVolumeButtons(volumeButtons));
      if (!canApplyClaim(token)) return;
      await attempt(() => actions.setKeepAwake(keepAwake));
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
    if (isSuperseded()) {
      return enqueue(async () => undefined);
    }
    return enqueue(async () => {
      chromeEnabled = false;
      appliedPageButtons = false;
      if ((windowOwner !== null && windowOwner !== id) || (windowOwner !== id && isSuperseded())) {
        return;
      }
      windowOwner = null;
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
    if (!active) return queue;
    return restoreInternal(mode);
  }

  function disable(mode?: NativeSystemBarMode): Promise<void> {
    if (!active) return queue;
    active = false;
    return restoreInternal(mode);
  }

  return {
    enable,
    isSuperseded,
    setSystemBarsStyle,
    setKeepAwake,
    setPageButtons,
    setVolumeButtons,
    restore,
    disable,
  };
}
