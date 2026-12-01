import { describe, expect, it, vi } from 'vitest';
import {
  createReaderNativeFeatures,
  type ReaderNativeFeatureActions,
} from './reader-native-features';

function actions(overrides: Partial<ReaderNativeFeatureActions> = {}): ReaderNativeFeatureActions {
  return {
    setReaderChrome: vi.fn(async () => undefined),
    setVolumeButtons: vi.fn(async () => undefined),
    setKeepAwake: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('reader native features', () => {
  it('leaves volume buttons and keep-awake off without sending disabled startup IPCs', async () => {
    const nativeActions = actions();
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(false);
    await features.setVolumeButtons(false);
    await features.setKeepAwake(false);

    expect(nativeActions.setReaderChrome).toHaveBeenCalledTimes(1);
    expect(nativeActions.setReaderChrome).toHaveBeenCalledWith(true);
    expect(nativeActions.setVolumeButtons).not.toHaveBeenCalled();
    expect(nativeActions.setKeepAwake).not.toHaveBeenCalled();

    await features.disable();

    expect(vi.mocked(nativeActions.setVolumeButtons).mock.calls).toEqual([[false]]);
    expect(vi.mocked(nativeActions.setKeepAwake).mock.calls).toEqual([[false]]);
  });

  it('restores native UI after a failed open without blocking a retry', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(true, true);
    await features.restore();
    await features.enable(false, true);
    await features.disable();

    expect(calls).toEqual([
      'chrome:true',
      'volume:true',
      'awake:true',
      'chrome:false',
      'volume:false',
      'awake:false',
      'chrome:true',
      'volume:true',
      'chrome:false',
      'volume:false',
      'awake:false',
    ]);
  });

  it('applies the saved volume setting on open and updates it while reading', async () => {
    const nativeActions = actions();
    const features = createReaderNativeFeatures(nativeActions);
    await features.enable(false, false);
    await features.setVolumeButtons(true);
    await features.setVolumeButtons(true);
    await features.setVolumeButtons(false);
    await features.disable();
    await features.setVolumeButtons(true);
    expect(vi.mocked(nativeActions.setVolumeButtons).mock.calls).toEqual([
      [true],
      [false],
      [false],
    ]);
  });

  it('finishes an old reader teardown before enabling a newly opened reader', async () => {
    let releaseOldRequest!: () => void;
    const calls: string[] = [];
    const oldReader = createReaderNativeFeatures(
      actions({
        setKeepAwake: async (enabled) => {
          calls.push(`old:${enabled}`);
          if (enabled) {
            await new Promise<void>((resolve) => (releaseOldRequest = resolve));
          }
        },
      }),
    );
    const newReader = createReaderNativeFeatures(
      actions({
        setKeepAwake: async (enabled) => {
          calls.push(`new:${enabled}`);
        },
      }),
    );
    const oldSetup = oldReader.enable(true);
    await vi.waitFor(() => expect(calls).toEqual(['old:true']));
    const oldTeardown = oldReader.disable();
    const newSetup = newReader.enable(true);
    releaseOldRequest();
    await Promise.all([oldSetup, oldTeardown, newSetup]);

    expect(calls).toEqual(['old:true', 'old:false', 'new:true']);
    await newReader.disable();
  });

  it('queues teardown after an in-flight enable and skips stale setup', async () => {
    let releaseEnableChrome!: () => void;
    const setReaderChrome = vi.fn((enabled: boolean) =>
      enabled
        ? new Promise<void>((resolve) => {
            releaseEnableChrome = resolve;
          })
        : Promise.resolve(),
    );
    const nativeActions = actions({ setReaderChrome });
    const features = createReaderNativeFeatures(nativeActions);

    const enabling = features.enable(true, true);
    await Promise.resolve();
    const disabling = features.disable();
    releaseEnableChrome();

    await Promise.all([enabling, disabling]);

    expect(setReaderChrome.mock.calls.map(([enabled]) => enabled)).toEqual([true, false]);
    expect(nativeActions.setVolumeButtons).toHaveBeenCalledWith(false);
    expect(nativeActions.setKeepAwake).toHaveBeenCalledWith(false);
    expect(nativeActions.setVolumeButtons).not.toHaveBeenCalledWith(true);
    expect(nativeActions.setKeepAwake).not.toHaveBeenCalledWith(true);
  });

  it('ignores preference changes after teardown', async () => {
    const nativeActions = actions();
    const features = createReaderNativeFeatures(nativeActions);

    await features.disable();
    await features.setKeepAwake(true);

    expect(nativeActions.setKeepAwake).toHaveBeenCalledWith(false);
    expect(nativeActions.setKeepAwake).not.toHaveBeenCalledWith(true);
  });

  it('applies teardown after a pending keep-awake request resolves', async () => {
    let releaseKeepAwake!: () => void;
    const setKeepAwake = vi.fn((enabled: boolean) =>
      enabled
        ? new Promise<void>((resolve) => {
            releaseKeepAwake = resolve;
          })
        : Promise.resolve(),
    );
    const nativeActions = actions({ setKeepAwake });
    const features = createReaderNativeFeatures(nativeActions);

    const enabling = features.enable(true);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(setKeepAwake).toHaveBeenCalledWith(true);

    const disabling = features.disable();
    releaseKeepAwake();
    await Promise.all([enabling, disabling]);

    expect(setKeepAwake.mock.calls.map(([enabled]) => enabled)).toEqual([true, false]);
  });

  it('retries failed native feature calls until they succeed instead of caching unapplied states', async () => {
    let failVolumeOnce = true;
    let failKeepAwakeEnableOnce = true;
    let failKeepAwakeDisableOnce = true;
    const calls: string[] = [];

    const nativeActions = actions({
      setReaderChrome: async (enabled) => {
        calls.push(`chrome:${enabled}`);
      },
      setVolumeButtons: async (enabled) => {
        calls.push(`volume:${enabled}`);
        if (enabled && failVolumeOnce) {
          failVolumeOnce = false;
          throw new Error('transient volume bridge error');
        }
      },
      setKeepAwake: async (enabled) => {
        calls.push(`awake:${enabled}`);
        if (enabled && failKeepAwakeEnableOnce) {
          failKeepAwakeEnableOnce = false;
          throw new Error('transient keep-awake enable error');
        }
        if (!enabled && failKeepAwakeDisableOnce) {
          failKeepAwakeDisableOnce = false;
          throw new Error('transient keep-awake disable error');
        }
      },
    });

    const features = createReaderNativeFeatures(nativeActions);

    // Initial enable fails both volumeButtons(true) and keepAwake(true); state must remain false.
    await features.enable(true, true);
    // Retrying via setVolumeButtons(true) and enable(true, true) must re-invoke both actions.
    await features.setVolumeButtons(true);
    await features.enable(true, true);

    // Disabling keep-awake fails once, so keepAwakeEnabled stays true and retries on next false call.
    await features.setKeepAwake(false);
    await features.setKeepAwake(false);

    expect(calls).toEqual([
      'chrome:true',
      'volume:true',
      'awake:true',
      'volume:true',
      'chrome:true',
      'awake:true',
      'awake:false',
      'awake:false',
    ]);
  });

  it('honors false in enable() when keep-awake or volume buttons were previously enabled', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(true, true);
    await features.enable(false, false);

    // Also verify reactive toggle -> enable(false, false) turns active states off.
    await features.setKeepAwake(true);
    await features.setVolumeButtons(true);
    await features.enable(false, false);

    expect(calls).toEqual([
      'chrome:true',
      'volume:true',
      'awake:true',
      'chrome:true',
      'volume:false',
      'awake:false',
      'awake:true',
      'volume:true',
      'chrome:true',
      'volume:false',
      'awake:false',
    ]);
  });

  it('retries failed restore() calls until volume buttons and keep-awake actually turn off', async () => {
    let failRestoreVolumeOnce = true;
    let failRestoreAwakeOnce = true;
    const calls: string[] = [];

    const features = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
        setVolumeButtons: async (enabled) => {
          calls.push(`volume:${enabled}`);
          if (!enabled && failRestoreVolumeOnce) {
            failRestoreVolumeOnce = false;
            throw new Error('restore volume error');
          }
        },
        setKeepAwake: async (enabled) => {
          calls.push(`awake:${enabled}`);
          if (!enabled && failRestoreAwakeOnce) {
            failRestoreAwakeOnce = false;
            throw new Error('restore awake error');
          }
        },
      }),
    );

    await features.enable(true, true);
    await features.restore();
    // Because restore() failed to turn off volume/awake, enable(false, false) must still turn them off.
    await features.enable(false, false);

    expect(calls).toEqual([
      'chrome:true',
      'volume:true',
      'awake:true',
      'chrome:false',
      'volume:false',
      'awake:false',
      'chrome:true',
      'volume:false',
      'awake:false',
    ]);
  });
});
