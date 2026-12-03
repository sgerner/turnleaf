import { describe, expect, it, vi } from 'vitest';
import {
  createReaderNativeFeatures,
  enqueueNativeWindowAction,
  type ReaderNativeFeatureActions,
} from './reader-native-features';

function actions(overrides: Partial<ReaderNativeFeatureActions> = {}): ReaderNativeFeatureActions {
  return {
    hideStatusBar: vi.fn(async () => undefined),
    showStatusBar: vi.fn(async () => undefined),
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

  it('restores native UI after a failed open without blocking a retry', async () => {
    const calls: string[] = [];
    const nativeActions = actions({
      hideStatusBar: async () => void calls.push('hide'),
      showStatusBar: async () => void calls.push('show'),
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
      'hide',
      'chrome:true',
      'volume:true',
      'awake:true',
      'show',
      'chrome:false',
      'volume:false',
      'awake:false',
      'hide',
      'chrome:true',
      'volume:true',
      'awake:false',
      'show',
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
    const hideStatusBar = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          releaseHide = resolve;
        }),
    );
    const nativeActions = actions({ hideStatusBar });
    const features = createReaderNativeFeatures(nativeActions);

    const enabling = features.enable(true);
    await Promise.resolve();
    const disabling = features.disable();
    releaseHide();

    await Promise.all([enabling, disabling]);

    expect(nativeActions.hideStatusBar).toHaveBeenCalledOnce();
    expect(nativeActions.showStatusBar).toHaveBeenCalledOnce();
    expect(nativeActions.setReaderChrome).toHaveBeenCalledWith(false);
    expect(nativeActions.setVolumeButtons).toHaveBeenCalledWith(false);
    expect(nativeActions.setKeepAwake).toHaveBeenCalledWith(false);
    expect(nativeActions.setReaderChrome).not.toHaveBeenCalledWith(true);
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
    const hideStatusBar = vi.fn(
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
      actions({ hideStatusBar, setKeepAwake, setPageButtons }),
    );

    // 1. Dialog opens while enable(true, false, true) is awaiting hideStatusBar:
    // enable() must apply false rather than clobbering with stale true.
    const enabling = features.enable(true, false, true);
    const disabledDuringEnable = features.setPageButtons(false);
    await vi.waitFor(() => expect(hideStatusBar).toHaveBeenCalledOnce());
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

  it('serializes reader bar style updates and restores shell bar style on teardown', async () => {
    const calls: string[] = [];
    const oldReader = createReaderNativeFeatures(
      actions({
        setBarStyle: async (style) => void calls.push(`old:${style}`),
        restoreBarStyle: async () => void calls.push('restore:shell'),
        showStatusBar: async () => void calls.push('show'),
      }),
    );
    const newReader = createReaderNativeFeatures(
      actions({
        setBarStyle: async (style) => void calls.push(`new:${style}`),
      }),
    );

    await oldReader.setBarStyle('DARK' as Parameters<typeof oldReader.setBarStyle>[0]);
    const closing = oldReader.disable();
    const staleStyle = oldReader.setBarStyle(
      'LIGHT' as Parameters<typeof oldReader.setBarStyle>[0],
    );
    const reopening = newReader.setBarStyle('LIGHT' as Parameters<typeof newReader.setBarStyle>[0]);
    await Promise.all([closing, staleStyle, reopening]);

    expect(calls).toEqual(['old:DARK', 'restore:shell', 'show', 'new:LIGHT']);
    await newReader.disable();
  });

  it('continues serialized style, chrome, and teardown operations after native call failures', async () => {
    const calls: string[] = [];
    const failingShellAction = enqueueNativeWindowAction(async () => {
      calls.push('shell:fail');
      throw new Error('bridge unavailable');
    });
    await expect(failingShellAction).rejects.toThrow('bridge unavailable');

    const features = createReaderNativeFeatures(
      actions({
        hideStatusBar: async () => {
          calls.push('hide:fail');
          throw new Error('hide failed');
        },
        setReaderChrome: async (enabled) => void calls.push(`chrome:${enabled}`),
        setBarStyle: async (style) => {
          calls.push(`style:${style}`);
          if (style === 'DARK') throw new Error('style failed');
        },
        restoreBarStyle: async () => {
          calls.push('restore:fail');
          throw new Error('restore failed');
        },
        showStatusBar: async () => void calls.push('show'),
      }),
    );

    await features.enable(false);
    await features.setBarStyle('DARK' as Parameters<typeof features.setBarStyle>[0]);
    await features.setBarStyle('LIGHT' as Parameters<typeof features.setBarStyle>[0]);
    await features.disable();
    await enqueueNativeWindowAction(async () => {
      calls.push('shell:after');
    });

    expect(calls).toEqual([
      'shell:fail',
      'hide:fail',
      'chrome:true',
      'style:DARK',
      'style:LIGHT',
      'restore:fail',
      'show',
      'chrome:false',
      'shell:after',
    ]);
  });
});
