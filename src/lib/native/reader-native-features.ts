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

type AppliedToggleState = boolean | 'unknown';

// Native controls belong to the app window, so applied/unknown state and
// pending teardown must carry across reader instances on a single serialized queue.
let queue = Promise.resolve();
let activeOwner: symbol | null = null;
let readerChromeState: AppliedToggleState = false;
let volumeButtonsState: AppliedToggleState = false;
let keepAwakeState: AppliedToggleState = false;

function hasPendingTeardown(): boolean {
  return readerChromeState !== false || volumeButtonsState !== false || keepAwakeState !== false;
}

export function enqueueNativeWindowAction(operation: () => Promise<void>): Promise<void> {
  const next = queue.then(operation, operation);
  queue = next.catch(() => undefined);
  return next;
}

async function attempt(operation: () => Promise<void>): Promise<boolean> {
  try {
    await operation();
    return true;
  } catch {
    // Native reader helpers are optional and must not prevent reading.
    return false;
  }
}

export function createReaderNativeFeatures(
  actions: ReaderNativeFeatureActions,
): ReaderNativeFeatures {
  const owner = Symbol('reader-native-features');
  let active = true;
  let teardownInFlight: Promise<void> | null = null;

  function enqueue(operation: () => Promise<void>): Promise<void> {
    return enqueueNativeWindowAction(operation);
  }

  async function applyReaderChrome(enabled: boolean): Promise<boolean> {
    const applied = await attempt(() => actions.setReaderChrome(enabled));
    readerChromeState = applied ? enabled : 'unknown';
    return applied;
  }

  async function applyVolumeButtons(enabled: boolean): Promise<boolean> {
    const applied = await attempt(() => actions.setVolumeButtons(enabled));
    volumeButtonsState = applied ? enabled : 'unknown';
    return applied;
  }

  async function applyKeepAwake(enabled: boolean): Promise<boolean> {
    const applied = await attempt(() => actions.setKeepAwake(enabled));
    keepAwakeState = applied ? enabled : 'unknown';
    return applied;
  }

  function enable(keepAwake: boolean, volumeButtons = false): Promise<void> {
    return enqueue(async () => {
      if (!active) return;

      activeOwner = owner;
      await applyReaderChrome(true);
      if (!active) return;
      if (volumeButtons !== volumeButtonsState) {
        await applyVolumeButtons(volumeButtons);
      }
      if (!active) return;
      if (keepAwake !== keepAwakeState) {
        await applyKeepAwake(keepAwake);
      }
    });
  }

  function setKeepAwake(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active || enabled === keepAwakeState) return;
      if (enabled) {
        activeOwner = owner;
      }
      await applyKeepAwake(enabled);
    });
  }

  function setVolumeButtons(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active || enabled === volumeButtonsState) return;
      if (enabled) {
        activeOwner = owner;
      }
      await applyVolumeButtons(enabled);
    });
  }

  function runTeardown(forceAll: boolean): Promise<void> {
    return enqueue(async () => {
      if (activeOwner !== null && activeOwner !== owner) {
        return;
      }
      if (!forceAll && !hasPendingTeardown()) {
        return;
      }
      if (activeOwner === owner) {
        activeOwner = null;
      }
      if (forceAll || readerChromeState !== false) {
        await applyReaderChrome(false);
      }
      if (forceAll || volumeButtonsState !== false) {
        await applyVolumeButtons(false);
      }
      if (forceAll || keepAwakeState !== false) {
        await applyKeepAwake(false);
      }
    });
  }

  function restore(): Promise<void> {
    return runTeardown(active);
  }

  function disable(): Promise<void> {
    const wasActive = active;
    active = false;
    if (teardownInFlight) return teardownInFlight;
    if (!wasActive && ((activeOwner !== null && activeOwner !== owner) || !hasPendingTeardown())) {
      return queue;
    }
    const pending = runTeardown(wasActive).finally(() => {
      teardownInFlight = null;
    });
    teardownInFlight = pending;
    return pending;
  }

  return { enable, setKeepAwake, setVolumeButtons, restore, disable };
}
