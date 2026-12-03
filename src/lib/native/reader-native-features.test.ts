import { describe, expect, it, vi } from 'vitest';
import {
  createReaderNativeFeatures,
  enqueueNativeWindowAction,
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
    await features.disable();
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
    await features.disable();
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
    await features.disable();
  });

  it('tracks failed teardown across instances and explicitly applies false when reopening with both options disabled', async () => {
    let failOldTeardownVolume = true;
    let failOldTeardownAwake = true;
    let failReopenAwakeDisableOnce = true;
    const calls: string[] = [];

    const oldReader = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`old:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => {
          calls.push(`old:volume:${enabled}`);
          if (!enabled && failOldTeardownVolume) {
            failOldTeardownVolume = false;
            throw new Error('old teardown volume error');
          }
        },
        setKeepAwake: async (enabled) => {
          calls.push(`old:awake:${enabled}`);
          if (!enabled && failOldTeardownAwake) {
            failOldTeardownAwake = false;
            throw new Error('old teardown awake error');
          }
        },
      }),
    );

    await oldReader.enable(true, true);
    await oldReader.disable();

    const reopenedReader = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`reopen:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`reopen:volume:${enabled}`),
        setKeepAwake: async (enabled) => {
          calls.push(`reopen:awake:${enabled}`);
          if (!enabled && failReopenAwakeDisableOnce) {
            failReopenAwakeDisableOnce = false;
            throw new Error('reopen awake disable error');
          }
        },
      }),
    );

    // Reopening with both options disabled must NOT assume off after failed teardown.
    await reopenedReader.enable(false, false);
    // Because reopen's first awake:false failed, keepAwake remains unknown and retries on setKeepAwake(false).
    await reopenedReader.setKeepAwake(false);
    // Volume already succeeded with false during enable(false, false), so setVolumeButtons(false) is now a no-op.
    await reopenedReader.setVolumeButtons(false);
    await reopenedReader.disable();

    // Once cleanly disabled, a subsequent reader with both options disabled skips redundant false startup IPCs.
    const cleanReader = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`clean:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`clean:volume:${enabled}`),
        setKeepAwake: async (enabled) => void calls.push(`clean:awake:${enabled}`),
      }),
    );
    await cleanReader.enable(false, false);
    await cleanReader.disable();

    expect(calls).toEqual([
      'old:chrome:true',
      'old:volume:true',
      'old:awake:true',
      'old:chrome:false',
      'old:volume:false',
      'old:awake:false',
      'reopen:chrome:true',
      'reopen:volume:false',
      'reopen:awake:false',
      'reopen:awake:false',
      'reopen:chrome:false',
      'reopen:volume:false',
      'reopen:awake:false',
      'clean:chrome:true',
      'clean:chrome:false',
      'clean:volume:false',
      'clean:awake:false',
    ]);
  });

  it('allows retrying a failed disable() teardown while preventing stale instances from clobbering a newer reader', async () => {
    let failDisableOnce = true;
    const calls: string[] = [];

    const firstReader = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`first:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`first:volume:${enabled}`),
        setKeepAwake: async (enabled) => {
          calls.push(`first:awake:${enabled}`);
          if (!enabled && failDisableOnce) {
            failDisableOnce = false;
            throw new Error('first disable awake error');
          }
        },
      }),
    );

    await firstReader.enable(true, false);
    await firstReader.disable();
    // Retrying disable() when no newer reader has opened retries only the still-unknown capability.
    await firstReader.disable();
    // Subsequent disable() after clean teardown is a no-op.
    await firstReader.disable();

    let failSecondDisableOnce = true;
    const secondReader = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`second:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`second:volume:${enabled}`),
        setKeepAwake: async (enabled) => {
          calls.push(`second:awake:${enabled}`);
          if (!enabled && failSecondDisableOnce) {
            failSecondDisableOnce = false;
            throw new Error('second disable awake error');
          }
        },
      }),
    );
    const thirdReader = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`third:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`third:volume:${enabled}`),
        setKeepAwake: async (enabled) => void calls.push(`third:awake:${enabled}`),
      }),
    );

    await secondReader.enable(true, false);
    await secondReader.disable();
    // Third reader opens with keepAwake=false (cleaning up unknown keepAwake) while stale secondReader
    // concurrently attempts disable() and restore() before and after thirdReader resolves.
    const thirdEnabling = thirdReader.enable(false, false);
    const concurrentStaleDisable = secondReader.disable();
    const concurrentStaleRestore = secondReader.restore();
    await Promise.all([thirdEnabling, concurrentStaleDisable, concurrentStaleRestore]);

    // Stale secondReader.disable()/restore() must not tear down thirdReader's active chrome,
    // nor emit spurious teardown calls after thirdReader cleanly disables.
    await secondReader.disable();
    await thirdReader.disable();
    await secondReader.disable();
    await secondReader.restore();

    expect(calls).toEqual([
      'first:chrome:true',
      'first:awake:true',
      'first:chrome:false',
      'first:volume:false',
      'first:awake:false',
      'first:awake:false',
      'second:chrome:true',
      'second:awake:true',
      'second:chrome:false',
      'second:volume:false',
      'second:awake:false',
      'third:chrome:true',
      'third:awake:false',
      'third:chrome:false',
      'third:volume:false',
      'third:awake:false',
    ]);
  });

  it('retries only the failed toggle on partial teardown failure and retries cross-instance teardown when a new reader aborts before enable', async () => {
    let failVolumeDisableOnce = true;
    const calls: string[] = [];

    const readerA = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`a:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => {
          calls.push(`a:volume:${enabled}`);
          if (!enabled && failVolumeDisableOnce) {
            failVolumeDisableOnce = false;
            throw new Error('volume disable error');
          }
        },
        setKeepAwake: async (enabled) => void calls.push(`a:awake:${enabled}`),
      }),
    );

    await readerA.enable(true, true);
    // Volume disable fails while chrome:false and awake:false succeed.
    await readerA.disable();

    const readerB = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`b:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`b:volume:${enabled}`),
        setKeepAwake: async (enabled) => void calls.push(`b:awake:${enabled}`),
      }),
    );

    // Reopening with both disabled explicitly applies volume:false while skipping already-false keepAwake.
    await readerB.enable(false, false);

    let failAllDisableOnce = true;
    const readerC = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => {
          calls.push(`c:chrome:${enabled}`);
          if (!enabled && failAllDisableOnce) throw new Error('chrome disable error');
        },
        setVolumeButtons: async (enabled) => {
          calls.push(`c:volume:${enabled}`);
          if (!enabled && failAllDisableOnce) throw new Error('volume disable error');
        },
        setKeepAwake: async (enabled) => {
          calls.push(`c:awake:${enabled}`);
          if (!enabled && failAllDisableOnce) {
            failAllDisableOnce = false;
            throw new Error('awake disable error');
          }
        },
      }),
    );

    await readerB.disable();
    await readerC.enable(true, true);
    // readerC fails all three teardown calls and is discarded; readerD aborts before enable() and retries teardown.
    await readerC.disable();

    let failReaderDAwakeOnce = true;
    const readerD = createReaderNativeFeatures(
      actions({
        setReaderChrome: async (enabled) => void calls.push(`d:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`d:volume:${enabled}`),
        setKeepAwake: async (enabled) => {
          calls.push(`d:awake:${enabled}`);
          if (!enabled && failReaderDAwakeOnce) {
            failReaderDAwakeOnce = false;
            throw new Error('d awake disable error');
          }
        },
      }),
    );

    await readerD.disable();
    // Second disable() on readerD retries only the still-unknown awake:false state.
    await readerD.disable();

    expect(calls).toEqual([
      'a:chrome:true',
      'a:volume:true',
      'a:awake:true',
      'a:chrome:false',
      'a:volume:false',
      'a:awake:false',
      'b:chrome:true',
      'b:volume:false',
      'b:chrome:false',
      'b:volume:false',
      'b:awake:false',
      'c:chrome:true',
      'c:volume:true',
      'c:awake:true',
      'c:chrome:false',
      'c:volume:false',
      'c:awake:false',
      'd:chrome:false',
      'd:volume:false',
      'd:awake:false',
      'd:awake:false',
    ]);
  });

  it('coordinates setPageButtons across enable, focus/dialog updates, restore, and teardown', async () => {
    const setPageButtons = vi.fn<(enabled: boolean) => Promise<void>>(async () => undefined);
    const nativeActions = actions({ setPageButtons });
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(false, false, true);
    await features.setPageButtons(false);
    await features.setPageButtons(true);
    await features.restore();
    await features.enable(false, false, false);
    await features.disable();
    await features.setPageButtons(true);

    expect(setPageButtons.mock.calls.map(([enabled]) => enabled)).toEqual([
      true,
      false,
      true,
      false,
      false,
      false,
    ]);
  });

  it('dispatches setPageButtons(false) immediately during in-flight window actions and never clobbers dialog disable during enable()', async () => {
    let releaseWindowAction!: () => void;
    const inFlightWindowAction = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseWindowAction = resolve;
        }),
    );
    let releaseKeepAwake!: () => void;
    const setKeepAwake = vi.fn((enabled: boolean) =>
      enabled
        ? new Promise<void>((resolve) => {
            releaseKeepAwake = resolve;
          })
        : Promise.resolve(),
    );
    const setPageButtons = vi.fn<(enabled: boolean) => Promise<void>>(async () => undefined);
    const features = createReaderNativeFeatures(actions({ setKeepAwake, setPageButtons }));

    // 1. Dialog opens while enable(true, false, true) is queued behind an in-flight window action:
    // enable() must apply false rather than clobbering with stale true.
    const priorWindowAction = enqueueNativeWindowAction(inFlightWindowAction);
    const enabling = features.enable(true, false, true);
    const disabledDuringEnable = features.setPageButtons(false);
    await vi.waitFor(() => expect(inFlightWindowAction).toHaveBeenCalledOnce());
    releaseWindowAction();
    await priorWindowAction;
    await vi.waitFor(() => {
      expect(setPageButtons).toHaveBeenCalledExactlyOnceWith(false);
      expect(setKeepAwake).toHaveBeenCalledWith(true);
    });

    // Re-enable page buttons while setKeepAwake(true) is still in flight, then immediately
    // disable again before setKeepAwake(true) resolves: setPageButtons(true) must not fire.
    const pendingReenable = features.setPageButtons(true);
    const pendingRedisable = features.setPageButtons(false);
    releaseKeepAwake();
    await Promise.all([enabling, disabledDuringEnable, pendingReenable, pendingRedisable]);
    expect(setPageButtons.mock.calls.map(([enabled]) => enabled)).toEqual([false]);

    // 2. Once enabled, setPageButtons(true) enables interception, and setPageButtons(false)
    // dispatches synchronously even while another window action (setKeepAwake(true)) is blocked.
    await features.setPageButtons(true);
    expect(setPageButtons.mock.calls.map(([enabled]) => enabled)).toEqual([false, true]);

    await features.setKeepAwake(false);
    const blockedKeepAwake = features.setKeepAwake(true);
    await vi.waitFor(() => expect(setKeepAwake).toHaveBeenCalledTimes(3));
    const immediateDialogDisable = features.setPageButtons(false);
    expect(setPageButtons).toHaveBeenLastCalledWith(false);

    releaseKeepAwake();
    await Promise.all([blockedKeepAwake, immediateDialogDisable]);
    expect(setPageButtons.mock.calls.map(([enabled]) => enabled)).toEqual([false, true, false]);

    await features.disable();
  });

  it('reconciles setPageButtons(false) before setReaderChrome(true) and immediately during delayed chrome layout', async () => {
    const events: string[] = [];
    let releaseInitialPageButtons!: () => void;
    let releaseChrome!: () => void;
    let firstPageButtonsCall = true;
    const features = createReaderNativeFeatures(
      actions({
        setPageButtons: async (enabled) => {
          events.push(`pageButtons:${enabled}`);
          if (firstPageButtonsCall && enabled) {
            firstPageButtonsCall = false;
            await new Promise<void>((resolve) => {
              releaseInitialPageButtons = resolve;
            });
          }
        },
        setReaderChrome: async (enabled) => {
          events.push(`chrome:${enabled}`);
          if (enabled) {
            await new Promise<void>((resolve) => {
              releaseChrome = resolve;
            });
          }
        },
      }),
    );

    const enabling = features.enable(false, false, true);
    await vi.waitFor(() => expect(events).toEqual(['pageButtons:true']));

    // Dialog opens while initial setPageButtons(true) is still in flight:
    // setPageButtons(false) must run before setReaderChrome(true) begins.
    const disableBeforeChrome = features.setPageButtons(false);
    releaseInitialPageButtons();
    await vi.waitFor(() =>
      expect(events).toEqual(['pageButtons:true', 'pageButtons:false', 'chrome:true']),
    );

    releaseChrome();
    await Promise.all([enabling, disableBeforeChrome]);
    await features.disable();
  });
});
