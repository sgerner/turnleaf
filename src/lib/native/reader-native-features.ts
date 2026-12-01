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

// Native controls belong to the app window, so applied state and teardown must
// carry across reader instances on a single serialized queue.
let queue = Promise.resolve();
let activeOwner: symbol | null = null;
let volumeButtonsState: AppliedToggleState = false;
let keepAwakeState: AppliedToggleState = false;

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
  let teardownFailed = false;
  let teardownInFlight: Promise<void> | null = null;

  function enqueue(operation: () => Promise<void>): Promise<void> {
    return enqueueNativeWindowAction(operation);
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
      await attempt(() => actions.setReaderChrome(true));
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
      activeOwner = owner;
      await applyKeepAwake(enabled);
    });
  }

  function setVolumeButtons(enabled: boolean): Promise<void> {
    return enqueue(async () => {
      if (!active || enabled === volumeButtonsState) return;
      activeOwner = owner;
      await applyVolumeButtons(enabled);
    });
  }

  function restore(): Promise<void> {
    return enqueue(async () => {
      const chromeOk = await attempt(() => actions.setReaderChrome(false));
      const volumeOk = await applyVolumeButtons(false);
      const awakeOk = await applyKeepAwake(false);
      teardownFailed = !(chromeOk && volumeOk && awakeOk);
      if (!teardownFailed && activeOwner === owner) {
        activeOwner = null;
      }
    });
  }

  function disable(): Promise<void> {
    const shouldRun = active || (teardownFailed && (activeOwner === null || activeOwner === owner));
    active = false;
    if (teardownInFlight) return teardownInFlight;
    if (!shouldRun) return queue;
    const pending = restore().finally(() => {
      teardownInFlight = null;
    });
    teardownInFlight = pending;
    return pending;
  }

  return { enable, setKeepAwake, setVolumeButtons, restore, disable };
}
