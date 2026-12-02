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

    await features.enable(true, true, 'light');
    await features.restore('dark');
    await features.enable(false, true, 'dark');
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

  it('syncs system bar style updates while reading and ignores updates after teardown', async () => {
    const nativeActions = actions();
    const features = createReaderNativeFeatures(nativeActions);

    await features.enable(false, false, 'light');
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

    const enabling = features.enable(true, false, 'dark');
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

    await expect(features.enable(true, true, 'dark')).resolves.toBeUndefined();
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
      setVolumeButtons: async (enabled) => void calls.push(`volume:${enabled}`),
      setKeepAwake: async (enabled) => void calls.push(`awake:${enabled}`),
    });

    const oldReader = createReaderNativeFeatures(sharedActions);
    await oldReader.enable(true, true, 'dark');

    const newReader = createReaderNativeFeatures(sharedActions);
    await newReader.enable(true, false, 'light');
    calls.length = 0;

    await oldReader.restore('dark');
    await oldReader.disable('dark');
    expect(calls).toEqual([]);

    await newReader.setSystemBarsStyle('dark');
    await newReader.disable('light');
    expect(calls).toEqual([
      'style:dark',
      'style:light',
      'show',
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

    const oldSetup = oldReader.enable(true, true, 'dark');
    await vi.waitFor(() => expect(calls).toEqual(['old:style:dark', 'old:hide']));

    const newSetup = newReader.enable(false, false, 'light');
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

    await replacementReader.enable(true, false, 'light');
    calls.length = 0;

    await delayedOldReader.enable(false, true, 'dark');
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

    await features.enable(false, true, 'light');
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
    await firstReader.enable(true, false, 'dark');
    calls.length = 0;

    const firstRestore = firstReader.restore('dark');
    await vi.waitFor(() => expect(releaseRestore).toBeTypeOf('function'));

    const firstDisable = firstReader.disable('dark');
    const secondReader = createReaderNativeFeatures(sharedActions);
    const secondEnable = secondReader.enable(false, true, 'light');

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
});
