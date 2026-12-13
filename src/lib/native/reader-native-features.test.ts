import { describe, expect, it, vi } from 'vitest';
import {
  createReaderNativeFeatures,
  type ReaderNativeFeatureActions,
} from './reader-native-features';

function actions(overrides: Partial<ReaderNativeFeatureActions> = {}): ReaderNativeFeatureActions {
  return {
    hideSystemBars: vi.fn(async () => undefined),
    showSystemBars: vi.fn(async () => undefined),
    setSystemBarsStyle: vi.fn(async () => undefined),
    setReaderChrome: vi.fn(async () => undefined),
    setVolumeButtons: vi.fn(async () => undefined),
    setKeepAwake: vi.fn(async () => undefined),
    ...overrides,
  };
}

describe('reader native features', () => {
  it('leaves volume buttons off unless enabled by preference', async () => {
    const nativeActions = actions();
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(false);
    await features.disable();

    expect(vi.mocked(nativeActions.setVolumeButtons).mock.calls).toEqual([[false], [false]]);
  });

  it('restores native UI and shell icon style after a failed open without blocking a retry', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      hideSystemBars: async () => void calls.push('hide'),
      showSystemBars: async () => void calls.push('show'),
      setSystemBarsStyle: async (mode) => void calls.push(`style:${mode}`),
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(true, true, true, 'light');
    await features.restore('dark');
    await features.enable(false, true, true, 'dark');
    await features.disable('light');

    expect(calls).toEqual([
      'style:light',
      'hide',
      'chrome:true',
      'volume:true',
      'awake:true',
      'style:dark',
      'show',
      'chrome:false',
      'volume:false',
      'awake:false',
      'style:dark',
      'hide',
      'chrome:true',
      'volume:true',
      'awake:false',
      'style:light',
      'show',
      'chrome:false',
      'volume:false',
      'awake:false',
    ]);
  });

  it('applies the orientation lock after reader chrome enables and resets it on teardown', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setOrientation: async (orientation) => void calls.push(`orientation:${orientation}`),
    });
    const features = createReaderNativeFeatures(nativeActions);

    void features.setOrientation('landscape');
    await features.enable(false);
    await features.setOrientation('landscape');
    await features.setOrientation('portrait');
    await features.restore();
    await features.enable(false);
    await features.disable();
    await features.setOrientation('auto');

    expect(calls).toEqual([
      'chrome:true',
      'orientation:landscape',
      'orientation:portrait',
      'chrome:false',
      'chrome:true',
      'orientation:portrait',
      'chrome:false',
    ]);
  });

  it('reveals the status bar only while reader chrome is enabled and drops it on teardown', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setStatusBarVisible: async (visible) => void calls.push(`status:${visible}`),
    });
    const features = createReaderNativeFeatures(nativeActions);

    // Controls opened before native chrome finished enabling apply right after it.
    void features.setStatusBarVisible(true);
    await features.enable(false);
    await features.setStatusBarVisible(true);
    await features.setStatusBarVisible(false);
    await features.setStatusBarVisible(true);
    await features.disable();
    await features.setStatusBarVisible(false);

    expect(calls).toEqual([
      'chrome:true',
      'status:true',
      'status:false',
      'status:true',
      'chrome:false',
    ]);
  });

  it('syncs system bar style updates while reading and ignores updates after teardown', async () => {
    const nativeActions = actions();
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(false, false, true, 'light');
    await features.setSystemBarsStyle('dark');
    await features.disable('light');
    await features.setSystemBarsStyle('dark');

    expect(vi.mocked(nativeActions.setSystemBarsStyle).mock.calls).toEqual([
      ['light'],
      ['dark'],
      ['light'],
    ]);
  });

  it('applies the saved volume setting on open and updates it while reading', async () => {
    const nativeActions = actions();
    const features = createReaderNativeFeatures(nativeActions);
    await features.enable(false, false);
    await features.setVolumeButtons(true);
    await features.disable();
    await features.setVolumeButtons(true);
    expect(vi.mocked(nativeActions.setVolumeButtons).mock.calls).toEqual([
      [false],
      [true],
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
    let releaseHide!: () => void;
    const hideSystemBars = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseHide = resolve;
        }),
    );
    const nativeActions = actions({ hideSystemBars });
    const features = createReaderNativeFeatures(nativeActions);

    const enabling = features.enable(true, false, true, 'dark');
    await vi.waitFor(() => expect(hideSystemBars).toHaveBeenCalledOnce());
    const disabling = features.disable('light');
    releaseHide();

    await Promise.all([enabling, disabling]);

    expect(nativeActions.hideSystemBars).toHaveBeenCalledOnce();
    expect(nativeActions.showSystemBars).toHaveBeenCalledOnce();
    expect(vi.mocked(nativeActions.setSystemBarsStyle).mock.calls).toEqual([['dark'], ['light']]);
    expect(nativeActions.setReaderChrome).toHaveBeenCalledWith(false);
    expect(nativeActions.setVolumeButtons).toHaveBeenCalledWith(false);
    expect(nativeActions.setKeepAwake).toHaveBeenCalledWith(false);
    expect(nativeActions.setReaderChrome).not.toHaveBeenCalledWith(true);
    expect(nativeActions.setVolumeButtons).not.toHaveBeenCalledWith(true);
    expect(nativeActions.setKeepAwake).not.toHaveBeenCalledWith(true);
  });

  it('ignores errors on web previews without rejecting queued operations', async () => {
    const nativeActions = actions({
      setSystemBarsStyle: vi.fn(async () => {
        throw new Error('unimplemented on web');
      }),
      hideSystemBars: vi.fn(async () => {
        throw new Error('unimplemented on web');
      }),
      showSystemBars: vi.fn(async () => {
        throw new Error('unimplemented on web');
      }),
      setReaderChrome: vi.fn(async () => {
        throw new Error('unimplemented on web');
      }),
    });
    const features = createReaderNativeFeatures(nativeActions);

    await expect(features.enable(true, true, true, 'dark')).resolves.toBeUndefined();
    await expect(features.setSystemBarsStyle('light')).resolves.toBeUndefined();
    await expect(features.disable('dark')).resolves.toBeUndefined();
    expect(nativeActions.setKeepAwake).toHaveBeenCalledWith(true);
    expect(nativeActions.setKeepAwake).toHaveBeenCalledWith(false);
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

  it('prevents delayed teardown from an old reader from overriding a replacement reader', async () => {
    const calls: string[] = [];
    const sharedActions = actions({
      hideSystemBars: async () => void calls.push('hide'),
      showSystemBars: async () => void calls.push('show'),
      setSystemBarsStyle: async (mode) => void calls.push(`style:${mode}`),
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setPageButtons: async (enabled) => void calls.push(`pageButtons:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });

    const oldReader = createReaderNativeFeatures(sharedActions);
    await oldReader.enable(true, true, true, 'dark');

    const newReader = createReaderNativeFeatures(sharedActions);
    await newReader.enable(true, false, true, 'light');
    calls.length = 0;

    await oldReader.setPageButtons(false);
    await oldReader.restore('dark');
    await oldReader.disable('dark');
    expect(calls).toEqual([]);

    await newReader.setSystemBarsStyle('dark');
    await newReader.disable('light');
    expect(calls).toEqual([
      'style:dark',
      'style:light',
      'show',
      'pageButtons:false',
      'chrome:false',
      'volume:false',
      'awake:false',
    ]);
  });

  it('stops an in-flight old reader setup and ignores its delayed teardown when superseded', async () => {
    let releaseOldHide!: () => void;
    const calls: string[] = [];
    const oldReader = createReaderNativeFeatures(
      actions({
        setSystemBarsStyle: async (mode) => void calls.push(`old:style:${mode}`),
        hideSystemBars: () =>
          new Promise<void>((resolve) => {
            calls.push('old:hide');
            releaseOldHide = resolve;
          }),
        showSystemBars: async () => void calls.push('old:show'),
        setReaderChrome: async (enabled) => void calls.push(`old:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`old:volume:${enabled}`),
        setKeepAwake: async (enabled) => void calls.push(`old:awake:${enabled}`),
      }),
    );
    const newReader = createReaderNativeFeatures(
      actions({
        setSystemBarsStyle: async (mode) => void calls.push(`new:style:${mode}`),
        hideSystemBars: async () => void calls.push('new:hide'),
        showSystemBars: async () => void calls.push('new:show'),
        setReaderChrome: async (enabled) => void calls.push(`new:chrome:${enabled}`),
        setVolumeButtons: async (enabled) => void calls.push(`new:volume:${enabled}`),
        setKeepAwake: async (enabled) => void calls.push(`new:awake:${enabled}`),
      }),
    );

    const oldSetup = oldReader.enable(true, true, true, 'dark');
    await vi.waitFor(() => expect(calls).toEqual(['old:style:dark', 'old:hide']));

    const newSetup = newReader.enable(false, false, true, 'light');
    const staleUpdate = oldReader.setKeepAwake(true);
    releaseOldHide();
    await Promise.all([oldSetup, newSetup, staleUpdate]);

    await oldReader.disable('dark');

    expect(calls).toEqual([
      'old:style:dark',
      'old:hide',
      'new:style:light',
      'new:hide',
      'new:chrome:true',
      'new:volume:false',
      'new:awake:false',
    ]);

    await newReader.disable('dark');
  });

  it('ignores delayed initial setup and teardown from an older reader after a newer reader enables', async () => {
    const calls: string[] = [];
    const sharedActions = actions({
      hideSystemBars: async () => void calls.push('hide'),
      showSystemBars: async () => void calls.push('show'),
      setSystemBarsStyle: async (mode) => void calls.push(`style:${mode}`),
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });

    const delayedOldReader = createReaderNativeFeatures(sharedActions);
    const replacementReader = createReaderNativeFeatures(sharedActions);

    await replacementReader.enable(true, false, true, 'light');
    calls.length = 0;

    await delayedOldReader.enable(false, true, true, 'dark');
    await delayedOldReader.setSystemBarsStyle('dark');
    await delayedOldReader.setVolumeButtons(true);
    await delayedOldReader.disable('dark');

    expect(calls).toEqual([]);

    await replacementReader.disable('dark');
  });

  it('ignores window updates before enable, after failed-open restore, and after disable', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      hideSystemBars: async () => void calls.push('hide'),
      showSystemBars: async () => void calls.push('show'),
      setSystemBarsStyle: async (mode) => void calls.push(`style:${mode}`),
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });
    const features = createReaderNativeFeatures(nativeActions);

    await features.setVolumeButtons(true);
    await features.setKeepAwake(true);
    await features.setSystemBarsStyle('dark');
    expect(calls).toEqual([]);

    await features.enable(false, true, true, 'light');
    await features.restore('dark');
    calls.length = 0;

    await features.setVolumeButtons(true);
    await features.setKeepAwake(true);
    await features.setSystemBarsStyle('light');
    expect(calls).toEqual([]);

    await features.disable('dark');
    calls.length = 0;

    await features.restore('light');
    expect(calls).toEqual([]);
  });

  it('does not overwrite shell SystemBars style when an un-enabled reader tears down', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      showSystemBars: async () => void calls.push('show'),
      setSystemBarsStyle: async (mode) => void calls.push(`style:${mode}`),
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });
    const features = createReaderNativeFeatures(nativeActions);

    await features.disable('dark');

    expect(calls).toEqual(['show', 'chrome:false', 'volume:false', 'awake:false']);
  });

  it('skips queued post-restore disable when superseded before the queued callback runs', async () => {
    let releaseRestore!: () => void;
    const calls: string[] = [];
    const sharedActions = actions({
      hideSystemBars: async () => void calls.push('hide'),
      showSystemBars: () =>
        new Promise<void>((resolve) => {
          calls.push('show');
          if (!releaseRestore) {
            releaseRestore = resolve;
          } else {
            resolve();
          }
        }),
      setSystemBarsStyle: async (mode) => void calls.push(`style:${mode}`),
      setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });

    const firstReader = createReaderNativeFeatures(sharedActions);
    await firstReader.enable(true, false, true, 'dark');
    calls.length = 0;

    const firstRestore = firstReader.restore('dark');
    await vi.waitFor(() => expect(releaseRestore).toBeTypeOf('function'));

    const firstDisable = firstReader.disable('dark');
    const secondReader = createReaderNativeFeatures(sharedActions);
    const secondEnable = secondReader.enable(false, true, true, 'light');

    releaseRestore();
    await Promise.all([firstRestore, firstDisable, secondEnable]);

    expect(calls).toEqual([
      'style:dark',
      'show',
      'chrome:false',
      'volume:false',
      'awake:false',
      'style:light',
      'hide',
      'chrome:true',
      'volume:true',
      'awake:false',
    ]);

    await secondReader.disable('dark');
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
    let releaseHide!: () => void;
    const hideSystemBars = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseHide = resolve;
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
    const features = createReaderNativeFeatures(
      actions({ hideSystemBars, setKeepAwake, setPageButtons }),
    );

    // 1. Dialog opens while enable(true, false, true) is awaiting hideSystemBars:
    // enable() must apply false rather than clobbering with stale true.
    const enabling = features.enable(true, false, true);
    const disabledDuringEnable = features.setPageButtons(false);
    await vi.waitFor(() => expect(hideSystemBars).toHaveBeenCalledOnce());
    releaseHide();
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

    const blockedKeepAwake = features.setKeepAwake(true);
    await vi.waitFor(() => expect(setKeepAwake).toHaveBeenCalledTimes(2));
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
