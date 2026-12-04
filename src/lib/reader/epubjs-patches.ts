import type { Contents, Rendition } from 'epubjs';
import InternalContents from 'epubjs/src/contents';
import DefaultViewManager from 'epubjs/src/managers/default/index';
import Stage from 'epubjs/src/managers/helpers/stage';
import IframeView from 'epubjs/src/managers/views/iframe';
import InternalRendition from 'epubjs/src/rendition';
import Themes from 'epubjs/src/themes';
import { EVENTS } from 'epubjs/src/utils/constants';
import { borders, isNumber, revokeBlobUrl, windowBounds } from 'epubjs/src/utils/core';
import Queue from 'epubjs/src/utils/queue';

interface DeferredSettlement {
  resolve?: (...args: unknown[]) => void;
  reject?: (reason?: unknown) => void;
}

interface QueuedTaskEntry {
  task?: (...args: unknown[]) => unknown;
  args?: ArrayLike<unknown>;
  deferred?: DeferredSettlement;
  promise?: Promise<unknown>;
}

interface SettleableQueue {
  _q?: QueuedTaskEntry[];
  _activeDeferred?: DeferredSettlement | undefined;
  defered?: DeferredSettlement;
  running?: unknown;
  paused?: boolean;
  context?: unknown;
  enqueue?: (...args: unknown[]) => Promise<unknown>;
  dequeue?: () => Promise<unknown>;
  run?: () => Promise<unknown>;
  flush?: () => Promise<unknown>;
  clear?: () => void;
  stop?: () => void;
}

interface PatchedManager extends DefaultViewManager {
  _onUnload?: ((event: Event) => void) | undefined;
}

interface PatchedContents extends InternalContents {
  _onVisibilityChange?: (() => void) | undefined;
  _injectedThemeName?: string | undefined;
}

interface PatchedRendition extends InternalRendition {
  starting?: {
    resolve?: (value?: unknown) => void;
    reject?: (reason?: unknown) => void;
  };
  _destroyed?: boolean | undefined;
  _locationEpoch?: number | undefined;
  _reportedLocationEpoch?: number | undefined;
  _navigationCount?: number | undefined;
  _reportLocationPending?: boolean | undefined;
  _reportLocationPromise?: Promise<unknown> | undefined;
  _reportLocationFramePromise?: Promise<void> | undefined;
  _settleReportLocationFrame?: (() => void) | undefined;
  _reportLocationHasNavigation?: boolean | undefined;
  _emittingResizeRelocation?: boolean | undefined;
  _nextDisplayIsResizeRestore?: boolean | undefined;
  _nextReportLocationSource?: 'navigation' | 'resize' | undefined;
  _resizeDisplayEpoch?: number | undefined;
  _lastStepMoved?: boolean | undefined;
  _abortedInFlightDisplayOnResize?: boolean | undefined;
}

const renditionResizeTargetCfis = new WeakMap<object, string>();

let patchesInstalled = false;

function safeDecodeURI(value: string): string {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

function cfiMatchesSection(cfi: string, cfiBase: string | undefined): boolean {
  if (!cfi || !cfiBase || !cfi.startsWith('epubcfi(')) return false;
  const inner = cfi.slice('epubcfi('.length);
  return inner.startsWith(`${cfiBase}!`) || inner.startsWith(`${cfiBase})`);
}

export function targetMatchesSection(
  target: string,
  section: { href?: string; cfiBase?: string } | undefined,
): boolean {
  if (!target || !section) return false;
  if (target.startsWith('epubcfi(')) {
    return cfiMatchesSection(target, section.cfiBase);
  }
  if (target.includes('#')) {
    const [hrefPart] = target.split('#');
    if (!hrefPart) return true;
    return (
      hrefPart === section.href ||
      safeDecodeURI(hrefPart) === section.href ||
      (section.href ? safeDecodeURI(section.href) === hrefPart : false)
    );
  }
  return false;
}

function getViewsArray(rendition: Rendition | InternalRendition | null | undefined): IframeView[] {
  const manager = (rendition as { manager?: { views?: { _views?: unknown[] } } } | null | undefined)
    ?.manager;
  const views = manager?.views?._views;
  return Array.isArray(views) ? (views as IframeView[]) : [];
}

export function expandRenditionViewForContents(
  rendition: Rendition | InternalRendition | null | undefined,
  contents: Contents | null | undefined,
  targetCfi?: string | null,
): void {
  if (!rendition || !contents) return;
  const views = getViewsArray(rendition);
  const matchingView = views.find((view) => view?.contents === contents);
  if (!matchingView || !matchingView.iframe || matchingView.stopExpanding) return;

  const axis = matchingView.settings?.axis ?? matchingView.axis;
  const previousSize = axis === 'vertical' ? matchingView.height() : matchingView.width();
  matchingView.expand();
  const nextSize = axis === 'vertical' ? matchingView.height() : matchingView.width();

  if (
    targetCfi &&
    matchingView.displayed &&
    nextSize !== previousSize &&
    targetMatchesSection(targetCfi, matchingView.section)
  ) {
    const manager = (rendition as { manager?: DefaultViewManager }).manager;
    if (manager && typeof manager.moveTo === 'function') {
      try {
        const offset = matchingView.locationOf(targetCfi);
        manager.moveTo(offset, matchingView.width());
      } catch {
        // Ignore stale CFI lookups if the target node is unavailable.
      }
    }
  }
}

function updateLockedDimensions(view: IframeView, width: number, height: number): void {
  const elBorders = view.element ? borders(view.element) : { width: 0, height: 0 };
  const iframeBorders = view.iframe ? borders(view.iframe) : { width: 0, height: 0 };
  const axis = view.settings.axis ?? view.axis;

  if (view.layout?.name === 'pre-paginated') {
    if (isNumber(width)) view.lockedWidth = width - elBorders.width - iframeBorders.width;
    if (isNumber(height)) view.lockedHeight = height - elBorders.height - iframeBorders.height;
  } else if (axis === 'horizontal') {
    if (isNumber(height)) view.lockedHeight = height - elBorders.height - iframeBorders.height;
    if (isNumber(width)) view.lockedWidth = width - elBorders.width - iframeBorders.width;
  } else if (isNumber(width)) {
    view.lockedWidth = width - elBorders.width - iframeBorders.width;
    view.lockedHeight = undefined;
  }
}

export function setRenditionResizeTargetCfi(
  rendition: Rendition | InternalRendition | null | undefined,
  targetCfi: string | null | undefined,
): void {
  if (!rendition || typeof rendition !== 'object') return;
  if (targetCfi) {
    renditionResizeTargetCfis.set(rendition, targetCfi);
  } else {
    renditionResizeTargetCfis.delete(rendition);
  }
}

function getRenditionResizeTargetCfi(
  rendition: Rendition | InternalRendition | null | undefined,
): string | undefined {
  if (!rendition || typeof rendition !== 'object') return undefined;
  return renditionResizeTargetCfis.get(rendition);
}

export function hasDisplayedRenditionViews(
  rendition: Rendition | InternalRendition | null | undefined,
): boolean {
  const manager = (rendition as unknown as PatchedRendition | null | undefined)?.manager as
    DefaultViewManager | undefined;
  if (!manager || typeof manager.views?.displayed !== 'function') return false;
  return manager.views.displayed().length > 0;
}

export function isRenditionNavigationInFlight(
  rendition: Rendition | InternalRendition | null | undefined,
): boolean {
  const internal = rendition as unknown as PatchedRendition | null | undefined;
  if (!internal) return false;
  return Boolean(internal.displaying) || (internal._navigationCount ?? 0) > 0;
}

export function isRenditionResizeRelocation(
  rendition: Rendition | InternalRendition | null | undefined,
): boolean {
  const internal = rendition as unknown as PatchedRendition | null | undefined;
  return Boolean(internal?._emittingResizeRelocation);
}

export function isRenditionResizeReportPending(
  rendition: Rendition | InternalRendition | null | undefined,
): boolean {
  const internal = rendition as unknown as PatchedRendition | null | undefined;
  if (!internal) return false;
  if (internal._nextReportLocationSource) {
    return internal._nextReportLocationSource === 'resize';
  }
  return (
    internal._resizeDisplayEpoch !== undefined &&
    internal._resizeDisplayEpoch === internal._locationEpoch
  );
}

export function didRenditionDirectionalStepMove(
  rendition: Rendition | InternalRendition | null | undefined,
): boolean | null {
  const internal = rendition as unknown as PatchedRendition | null | undefined;
  if (!internal || typeof internal._lastStepMoved !== 'boolean') {
    return null;
  }
  return internal._lastStepMoved;
}

export function markNextRenditionDisplayAsResizeRestore(
  rendition: Rendition | InternalRendition | null | undefined,
): void {
  const internal = rendition as unknown as PatchedRendition | null | undefined;
  if (!internal || typeof internal !== 'object') return;
  internal._nextDisplayIsResizeRestore = true;
}

function settleQueueItems(q: SettleableQueue): void {
  const active = q._activeDeferred;
  q._activeDeferred = undefined;
  const pending = Array.isArray(q._q) ? q._q.splice(0) : [];
  active?.resolve?.(undefined);
  for (const item of pending) {
    item?.deferred?.resolve?.(undefined);
  }
  q.defered?.resolve?.(undefined);
}

function settleAndStopQueue(queue: unknown): void {
  const q = queue as SettleableQueue | null | undefined;
  if (!q || typeof q !== 'object') return;
  q.paused = true;
  q.running = false;
  q.enqueue = () => Promise.resolve(undefined);
  q.dequeue = () => Promise.resolve(undefined);
  q.run = () => Promise.resolve(undefined);
  q.flush = () => Promise.resolve(undefined);
  settleQueueItems(q);
  if ('context' in q) {
    q.context = undefined;
  }
}

export function cleanupEpubjsRendition(
  rendition: Rendition | null | undefined,
  book: unknown,
): void {
  const internalBook = book as {
    opening?: DeferredSettlement;
    loading?: Record<string, DeferredSettlement | undefined>;
    locations?: {
      q?: unknown;
      processingTimeout?: ReturnType<typeof setTimeout> | undefined;
    };
    spine?: {
      hooks?: Record<string, { clear?: () => void } | undefined>;
    };
  } | null;

  if (rendition) {
    renditionResizeTargetCfis.delete(rendition);
    const internal = rendition as unknown as PatchedRendition;
    internal._destroyed = true;
    internal._reportedLocationEpoch = 0;
    internal._navigationCount = 0;
    internal._reportLocationPending = false;
    internal._reportLocationPromise = undefined;
    internal._reportLocationHasNavigation = false;
    internal._emittingResizeRelocation = false;
    internal._nextDisplayIsResizeRestore = false;
    internal._nextReportLocationSource = undefined;
    internal._resizeDisplayEpoch = undefined;
    internal._lastStepMoved = undefined;
    internal._abortedInFlightDisplayOnResize = false;
    internal._settleReportLocationFrame?.();
    internal._settleReportLocationFrame = undefined;
    internal._reportLocationFramePromise = undefined;

    settleAndStopQueue(internal.q);
    internal.starting?.resolve?.(undefined);
    (internal.displaying as DeferredSettlement | undefined)?.resolve?.(undefined);

    const manager = internal.manager as PatchedManager | undefined;
    if (manager) {
      settleAndStopQueue(manager.q);
      if (typeof window !== 'undefined') {
        if (manager._onUnload) {
          window.removeEventListener('unload', manager._onUnload);
          manager._onUnload = undefined;
        }
        const stage = manager.stage as unknown as Stage | undefined;
        if (stage) {
          stage.resizeFunc?.cancel?.();
          if (stage.resizeFunc) {
            window.removeEventListener('resize', stage.resizeFunc, false);
            window.removeEventListener('resize', stage.resizeFunc);
            stage.resizeFunc = undefined;
          }
          if (stage.orientationChangeFunc) {
            window.removeEventListener('orientationchange', stage.orientationChangeFunc, false);
            window.removeEventListener('orientationchange', stage.orientationChangeFunc);
            stage.orientationChangeFunc = undefined;
          }
        }
      }
    }

    const themes = internal.themes as { destroy?: () => void } | undefined;
    rendition.destroy();
    themes?.destroy?.();

    if (internal.hooks && typeof internal.hooks === 'object') {
      for (const key of Object.keys(internal.hooks)) {
        internal.hooks[key]?.clear?.();
      }
    }
  }

  internalBook?.opening?.resolve?.(undefined);
  if (internalBook?.loading && typeof internalBook.loading === 'object') {
    for (const key of Object.keys(internalBook.loading)) {
      internalBook.loading[key]?.resolve?.(undefined);
    }
  }
  if (internalBook?.locations) {
    if (internalBook.locations.processingTimeout !== undefined) {
      clearTimeout(internalBook.locations.processingTimeout);
      internalBook.locations.processingTimeout = undefined;
    }
    if (internalBook.locations.q) {
      settleAndStopQueue(internalBook.locations.q);
    }
  }
  if (internalBook?.spine?.hooks && typeof internalBook.spine.hooks === 'object') {
    for (const key of Object.keys(internalBook.spine.hooks)) {
      internalBook.spine.hooks[key]?.clear?.();
    }
  }
}

export function installEpubjsPatches(): void {
  if (patchesInstalled) return;
  patchesInstalled = true;

  Queue.prototype.clear = function patchedQueueClear(this: SettleableQueue): void {
    settleQueueItems(this);
  };

  Queue.prototype.stop = function patchedQueueStop(this: SettleableQueue): void {
    this.running = false;
    this.paused = true;
    settleQueueItems(this);
  };

  Queue.prototype.dequeue = function patchedQueueDequeue(this: SettleableQueue): Promise<unknown> {
    if (Array.isArray(this._q) && this._q.length > 0 && !this.paused) {
      const inwait = this._q.shift();
      if (!inwait) {
        return Promise.resolve(undefined);
      }
      if (inwait.task) {
        this._activeDeferred = inwait.deferred;
        const clearActive = (): void => {
          if (this._activeDeferred === inwait.deferred) {
            this._activeDeferred = undefined;
          }
        };
        let result: unknown;
        try {
          result = inwait.task.apply(this.context, Array.from(inwait.args ?? []));
        } catch (error) {
          clearActive();
          inwait.deferred?.reject?.(error);
          return Promise.resolve(undefined);
        }
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          const taskSettled = (result as Promise<unknown>).then(
            (...args: unknown[]) => {
              clearActive();
              inwait.deferred?.resolve?.(...args);
            },
            (reason: unknown) => {
              clearActive();
              inwait.deferred?.reject?.(reason);
            },
          );
          if (inwait.promise) {
            return Promise.race([
              taskSettled,
              inwait.promise.then(
                () => undefined,
                () => undefined,
              ),
            ]);
          }
          return taskSettled;
        }
        clearActive();
        inwait.deferred?.resolve?.(result);
        return inwait.promise ?? Promise.resolve(result);
      }
      if (inwait.promise) {
        return inwait.promise;
      }
    }
    return Promise.resolve(undefined);
  };

  const originalThemesInject = Themes.prototype.inject;
  Themes.prototype.inject = function patchedThemesInject(this: Themes, contents: Contents): void {
    const patchedContents = contents as unknown as PatchedContents;
    const currentTheme = this._current || 'default';
    const existingThemeNode = contents?.document?.getElementById(
      `epubjs-inserted-css-${currentTheme}`,
    );
    if (patchedContents._injectedThemeName !== currentTheme || !existingThemeNode) {
      originalThemesInject.call(this, contents);
      patchedContents._injectedThemeName = currentTheme;
    }
    expandRenditionViewForContents(this.rendition, contents);
  };

  const originalThemesUpdate = Themes.prototype.update;
  Themes.prototype.update = function patchedThemesUpdate(this: Themes, name: string): void {
    originalThemesUpdate.call(this, name);
    const contentsList =
      typeof this.rendition?.getContents === 'function'
        ? (this.rendition.getContents() as unknown as Contents | Contents[])
        : [];
    for (const contents of Array.isArray(contentsList) ? contentsList : [contentsList]) {
      if (contents) {
        (contents as unknown as PatchedContents)._injectedThemeName = this._current || name;
        expandRenditionViewForContents(this.rendition, contents);
      }
    }
  };

  const originalThemesOverride = Themes.prototype.override;
  Themes.prototype.override = function patchedThemesOverride(
    this: Themes,
    name: string,
    value: string,
    priority?: boolean,
  ): void {
    originalThemesOverride.call(this, name, value, priority);
    const contentsList =
      typeof this.rendition?.getContents === 'function'
        ? (this.rendition.getContents() as unknown as Contents | Contents[])
        : [];
    for (const contents of Array.isArray(contentsList) ? contentsList : [contentsList]) {
      if (contents) {
        expandRenditionViewForContents(this.rendition, contents);
      }
    }
  };

  const originalThemesRemoveOverride = Themes.prototype.removeOverride;
  Themes.prototype.removeOverride = function patchedThemesRemoveOverride(
    this: Themes,
    name: string,
  ): void {
    originalThemesRemoveOverride.call(this, name);
    const contentsList =
      typeof this.rendition?.getContents === 'function'
        ? (this.rendition.getContents() as unknown as Contents | Contents[])
        : [];
    for (const contents of Array.isArray(contentsList) ? contentsList : [contentsList]) {
      if (contents) {
        expandRenditionViewForContents(this.rendition, contents);
      }
    }
  };

  const originalAfterDisplayed = InternalRendition.prototype.afterDisplayed;
  InternalRendition.prototype.afterDisplayed = function patchedAfterDisplayed(
    this: PatchedRendition,
    view: unknown,
  ): void {
    const iframeView = view as IframeView | null | undefined;
    const themes = this.themes as Themes | undefined;
    if (iframeView?.contents && themes && typeof themes.inject === 'function') {
      if (
        themes._overrides &&
        Object.keys(themes._overrides).length > 0 &&
        typeof themes.overrides === 'function'
      ) {
        themes.overrides(iframeView.contents);
      }
      themes.inject(iframeView.contents);
    }
    originalAfterDisplayed.call(this, view);
  };

  IframeView.prototype.setLayout = function patchedIframeViewSetLayout(
    this: IframeView,
    layout: IframeView['layout'],
  ): void {
    this.layout = layout;
    if (isNumber(layout.width) && layout.width > 0) {
      this.settings.width = layout.width;
    }
    if (isNumber(layout.height) && layout.height > 0) {
      this.settings.height = layout.height;
    }
    updateLockedDimensions(this, this.settings.width, this.settings.height);

    if (!this.contents) return;

    const axis = this.settings.axis ?? this.axis;
    if (this.iframe) {
      if (axis === 'vertical' && this.layout?.name !== 'pre-paginated') {
        if (isNumber(this.lockedWidth) && this.lockedWidth > 0) {
          this.iframe.style.width = `${this.lockedWidth}px`;
          this.element.style.width = `${this.lockedWidth}px`;
        }
      } else if (isNumber(this.lockedHeight) && this.lockedHeight > 0) {
        this.iframe.style.height = `${this.lockedHeight}px`;
        this.element.style.height = `${this.lockedHeight}px`;
      }
    }
    this.layout.format(this.contents, this.section, axis);
    this._needsReframe = true;
    this.expand();
  };

  DefaultViewManager.prototype.resize = function patchedManagerResize(
    this: PatchedManager,
    width?: number,
    height?: number,
    epubcfi?: string,
  ): void {
    const stageSize = this.stage.size(width, height);

    this.winBounds = windowBounds();
    if (this.orientationTimeout && this.winBounds.width === this.winBounds.height) {
      this._stageSize = undefined;
      return;
    }

    if (
      this._stageSize &&
      this._stageSize.width === stageSize.width &&
      this._stageSize.height === stageSize.height
    ) {
      return;
    }

    const rendition = (this as unknown as { renditionQueue?: { context?: PatchedRendition } })
      .renditionQueue?.context;
    const isBusy = Boolean(rendition?.displaying) || (rendition?._navigationCount ?? 0) > 0;
    const hasFreshLocation =
      !rendition || (rendition._reportedLocationEpoch ?? 0) === (rendition._locationEpoch ?? 0);
    let targetCfi = epubcfi ?? getRenditionResizeTargetCfi(rendition);
    const displayedBefore = (this.views?.displayed?.() ?? []) as IframeView[];
    if (!targetCfi && !isBusy && displayedBefore.length > 0) {
      if (hasFreshLocation) {
        const cachedStart = this.location?.[0]?.mapping?.start;
        if (
          cachedStart &&
          displayedBefore.some((view) => cfiMatchesSection(cachedStart, view.section?.cfiBase))
        ) {
          targetCfi = cachedStart;
        }
      }
      if (!targetCfi) {
        try {
          targetCfi = this.currentLocation()?.[0]?.mapping?.start;
        } catch {
          targetCfi = undefined;
        }
      }
    }

    this._stageSize = stageSize;
    this._bounds = this.bounds();
    const shouldClearInFlightViews =
      (displayedBefore.length === 0 || Boolean(rendition?.displaying)) &&
      (this.views?.length ?? 0) > 0;
    if (shouldClearInFlightViews) {
      const pendingViews = Array.isArray(this.views._views)
        ? [...(this.views._views as IframeView[])]
        : [];
      this.clear();
      for (const pendingView of pendingViews) {
        pendingView?.destroy?.();
      }
    }
    this.viewSettings.width = this._stageSize.width;
    this.viewSettings.height = this._stageSize.height;

    this.updateLayout();

    const displayedAfter = (this.views?.displayed?.() ?? []) as IframeView[];
    if (targetCfi && displayedAfter.length > 0 && this.layout?.name !== 'pre-paginated') {
      const targetView =
        displayedAfter.find((view) => cfiMatchesSection(targetCfi, view.section?.cfiBase)) ??
        (displayedAfter.length === 1 && !targetCfi.startsWith('epubcfi(')
          ? displayedAfter[0]
          : undefined);
      if (targetView) {
        try {
          const offset = targetView.locationOf(targetCfi);
          this.moveTo(offset, targetView.width());
        } catch {
          // Ignore invalid or detached CFI targets during teardown.
        }
      }
    }

    const markAbortedInFlight = Boolean(shouldClearInFlightViews && isBusy && rendition);
    if (markAbortedInFlight && rendition) {
      rendition._abortedInFlightDisplayOnResize = true;
    }
    try {
      this.emit(
        EVENTS.MANAGERS.RESIZED,
        {
          width: this._stageSize.width,
          height: this._stageSize.height,
        },
        targetCfi,
      );
    } finally {
      if (markAbortedInFlight && rendition) {
        rendition._abortedInFlightDisplayOnResize = false;
      }
    }
  };

  const requestReportLocation = (
    rendition: PatchedRendition,
    source: 'navigation' | 'resize',
  ): Promise<unknown> => {
    if (rendition._destroyed || !rendition.q) {
      return Promise.resolve();
    }
    if (source === 'navigation') {
      rendition._reportLocationHasNavigation = true;
    }
    if (rendition._reportLocationPending && rendition._reportLocationPromise) {
      return rendition._reportLocationPromise;
    }

    const epoch = rendition._locationEpoch ?? 0;
    rendition._reportLocationPending = true;
    let settleFrame!: () => void;
    const framePromise = new Promise<void>((resolve) => {
      settleFrame = resolve;
    });
    rendition._reportLocationFramePromise = framePromise;
    rendition._settleReportLocationFrame = settleFrame;

    let frameScheduled = false;
    const clearPending = (): void => {
      if (rendition._reportLocationPromise === promise) {
        rendition._reportLocationPending = false;
        rendition._reportLocationPromise = undefined;
      }
    };
    const clearFrame = (): void => {
      settleFrame();
      if (rendition._reportLocationFramePromise === framePromise) {
        rendition._reportLocationFramePromise = undefined;
        rendition._settleReportLocationFrame = undefined;
      }
    };

    const promise = rendition.q.enqueue(() => {
      if (
        rendition._destroyed ||
        !rendition.manager ||
        !rendition.book ||
        (rendition._locationEpoch ?? 0) !== epoch ||
        Boolean(rendition.displaying) ||
        (rendition._navigationCount ?? 0) > 0
      ) {
        rendition._reportLocationHasNavigation = false;
        clearPending();
        clearFrame();
        return;
      }
      const scheduleFrame =
        typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
          ? window.requestAnimationFrame.bind(window)
          : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
      frameScheduled = true;
      scheduleFrame(() => {
        const fromNavigation = Boolean(rendition._reportLocationHasNavigation);
        rendition._reportLocationHasNavigation = false;
        clearPending();
        const manager = rendition.manager as DefaultViewManager | undefined;
        if (
          rendition._destroyed ||
          !manager ||
          !rendition.book ||
          !manager.rendered ||
          (rendition._locationEpoch ?? 0) !== epoch ||
          Boolean(rendition.displaying) ||
          (rendition._navigationCount ?? 0) > 0
        ) {
          clearFrame();
          return;
        }
        const emitLocated = (raw: unknown): void => {
          try {
            if (
              rendition._destroyed ||
              !rendition.book ||
              !raw ||
              (rendition._locationEpoch ?? 0) !== epoch ||
              Boolean(rendition.displaying) ||
              (rendition._navigationCount ?? 0) > 0
            ) {
              return;
            }
            const located = (
              rendition as unknown as {
                located: (loc: unknown) => {
                  start?: { index: number; href: string; cfi: string; percentage?: number };
                  end?: { index: number; href: string; cfi: string; percentage?: number };
                };
              }
            ).located(raw);
            if (!located?.start || !located.end) return;
            rendition.location = located;
            rendition._reportedLocationEpoch = epoch;
            rendition._emittingResizeRelocation = !fromNavigation;
            try {
              rendition.emit(EVENTS.RENDITION.LOCATION_CHANGED, {
                index: located.start.index,
                href: located.start.href,
                start: located.start.cfi,
                end: located.end.cfi,
                percentage: located.start.percentage,
              });
              rendition.emit(EVENTS.RENDITION.RELOCATED, rendition.location);
            } finally {
              rendition._emittingResizeRelocation = false;
            }
          } finally {
            clearFrame();
          }
        };

        const location = manager.currentLocation() as unknown;
        if (location && typeof (location as { then?: unknown }).then === 'function') {
          void (location as Promise<unknown>).then(
            (result) => emitLocated(result),
            () => clearFrame(),
          );
        } else if (location) {
          emitLocated(location);
        } else {
          clearFrame();
        }
      });
    });
    const cleanupUnscheduled = (): void => {
      if (!frameScheduled) {
        rendition._reportLocationHasNavigation = false;
        clearPending();
        clearFrame();
      }
    };
    void promise.then(cleanupUnscheduled, cleanupUnscheduled);

    rendition._reportLocationPromise = promise;
    return promise;
  };

  InternalRendition.prototype.onResized = function patchedRenditionOnResized(
    this: PatchedRendition,
    size: { width: number; height: number },
    epubcfi?: string,
  ): void {
    if (this._destroyed) return;
    this.emit(
      EVENTS.RENDITION.RESIZED,
      {
        width: size.width,
        height: size.height,
      },
      epubcfi,
    );

    const queuedLength = Array.isArray((this.q as SettleableQueue | undefined)?._q)
      ? ((this.q as SettleableQueue)._q?.length ?? 0)
      : 0;
    if ((this._navigationCount ?? 0) > 0 || queuedLength > 0) return;

    const manager = this.manager as DefaultViewManager | undefined;
    const displayedViews = (manager?.views?.displayed?.() ?? []) as IframeView[];

    if (Boolean(this.displaying) || Boolean(this._abortedInFlightDisplayOnResize)) {
      if (displayedViews.length === 0 && this.location?.start?.cfi) {
        const restoreCfi = epubcfi || getRenditionResizeTargetCfi(this) || this.location.start.cfi;
        this._nextDisplayIsResizeRestore = true;
        void this.display(restoreCfi);
      }
      return;
    }

    const hasFreshLocation = (this._reportedLocationEpoch ?? 0) === (this._locationEpoch ?? 0);
    const fallbackLocationCfi = hasFreshLocation ? this.location?.start?.cfi : undefined;
    const targetCfi = epubcfi || getRenditionResizeTargetCfi(this) || fallbackLocationCfi;

    if (displayedViews.length > 0) {
      const matchesMountedSection =
        !targetCfi ||
        !targetCfi.startsWith('epubcfi(') ||
        displayedViews.some((view) => cfiMatchesSection(targetCfi, view.section?.cfiBase));

      if (!matchesMountedSection && targetCfi) {
        this._nextDisplayIsResizeRestore = true;
        void this.display(targetCfi);
        return;
      }

      this._nextReportLocationSource = 'resize';
      void this.reportLocation();
      return;
    }

    if (targetCfi) {
      this._nextDisplayIsResizeRestore = true;
      void this.display(targetCfi);
    }
  };

  const resetPendingReportLocation = (rendition: PatchedRendition): void => {
    rendition._reportLocationPending = false;
    rendition._reportLocationPromise = undefined;
    rendition._reportLocationHasNavigation = false;
    rendition._settleReportLocationFrame?.();
    rendition._settleReportLocationFrame = undefined;
    rendition._reportLocationFramePromise = undefined;
  };

  const originalRenditionDisplay = InternalRendition.prototype.display;
  InternalRendition.prototype.display = function patchedRenditionDisplay(
    this: PatchedRendition,
    target?: string | number,
  ): Promise<unknown> {
    const isResizeRestore = Boolean(this._nextDisplayIsResizeRestore);
    this._nextDisplayIsResizeRestore = false;
    this._nextReportLocationSource = undefined;
    const nextEpoch = (this._locationEpoch ?? 0) + 1;
    this._locationEpoch = nextEpoch;
    this._resizeDisplayEpoch = isResizeRestore ? nextEpoch : undefined;
    resetPendingReportLocation(this);
    return originalRenditionDisplay.call(this, target);
  };

  const runDirectionalStep = (
    rendition: PatchedRendition,
    direction: 'next' | 'prev',
  ): Promise<unknown> => {
    if (rendition._destroyed || !rendition.q) {
      return Promise.resolve();
    }
    rendition._nextDisplayIsResizeRestore = false;
    rendition._nextReportLocationSource = undefined;
    rendition._resizeDisplayEpoch = undefined;
    rendition._locationEpoch = (rendition._locationEpoch ?? 0) + 1;
    resetPendingReportLocation(rendition);
    rendition._navigationCount = (rendition._navigationCount ?? 0) + 1;
    rendition._lastStepMoved = false;
    let moved = false;
    return rendition.q
      .enqueue(() => {
        const manager = rendition.manager as
          | (DefaultViewManager & {
              next?: () => unknown;
              prev?: () => unknown;
            })
          | undefined;
        const container = manager?.container;
        const scrollLeftBefore = container?.scrollLeft ?? 0;
        const scrollTopBefore = container?.scrollTop ?? 0;
        const firstHrefBefore = (manager?.views?.displayed?.()?.[0] as IframeView | undefined)
          ?.section?.href;
        const step = direction === 'next' ? manager?.next : manager?.prev;
        const result = typeof step === 'function' ? step.call(manager) : undefined;
        const recordMovement = (): void => {
          const firstHrefAfter = (manager?.views?.displayed?.()?.[0] as IframeView | undefined)
            ?.section?.href;
          moved =
            result !== undefined ||
            (container?.scrollLeft ?? 0) !== scrollLeftBefore ||
            (container?.scrollTop ?? 0) !== scrollTopBefore ||
            firstHrefAfter !== firstHrefBefore;
          rendition._lastStepMoved = moved;
        };
        if (result && typeof (result as { then?: unknown }).then === 'function') {
          return (result as Promise<unknown>).then((resolved) => {
            recordMovement();
            return resolved;
          });
        }
        recordMovement();
        return result;
      })
      .then(
        () => {
          rendition._navigationCount = Math.max(0, (rendition._navigationCount ?? 1) - 1);
          rendition._nextReportLocationSource = moved ? 'navigation' : 'resize';
          return rendition.reportLocation();
        },
        (error: unknown) => {
          rendition._navigationCount = Math.max(0, (rendition._navigationCount ?? 1) - 1);
          throw error;
        },
      );
  };

  InternalRendition.prototype.next = function patchedRenditionNext(
    this: PatchedRendition,
  ): Promise<unknown> {
    return runDirectionalStep(this, 'next');
  };

  InternalRendition.prototype.prev = function patchedRenditionPrev(
    this: PatchedRendition,
  ): Promise<unknown> {
    return runDirectionalStep(this, 'prev');
  };

  InternalRendition.prototype.reportLocation = function patchedReportLocation(
    this: PatchedRendition,
  ): Promise<unknown> {
    const explicitSource = this._nextReportLocationSource;
    this._nextReportLocationSource = undefined;
    const source =
      explicitSource ??
      (this._resizeDisplayEpoch !== undefined && this._resizeDisplayEpoch === this._locationEpoch
        ? 'resize'
        : 'navigation');
    return requestReportLocation(this, source);
  };

  DefaultViewManager.prototype.addEventListeners = function patchedManagerAddListeners(
    this: PatchedManager,
  ): void {
    if (typeof window !== 'undefined') {
      if (this._onUnload) {
        window.removeEventListener('unload', this._onUnload);
      }
      this._onUnload = () => {
        this.destroy();
      };
      window.addEventListener('unload', this._onUnload);
    }
    const scroller: EventTarget = this.settings.fullsize ? window : this.container;
    if (this._onScroll) {
      scroller.removeEventListener('scroll', this._onScroll);
    }
    this._onScroll = (this as unknown as { onScroll: (event: Event) => void }).onScroll.bind(this);
    scroller.addEventListener('scroll', this._onScroll);
  };

  DefaultViewManager.prototype.removeEventListeners = function patchedManagerRemoveListeners(
    this: PatchedManager,
  ): void {
    if (typeof window !== 'undefined' && this._onUnload) {
      window.removeEventListener('unload', this._onUnload);
      this._onUnload = undefined;
    }
    const scroller: EventTarget | undefined = this.settings?.fullsize ? window : this.container;
    if (scroller && this._onScroll) {
      scroller.removeEventListener('scroll', this._onScroll);
    }
    this._onScroll = undefined;
  };

  const originalStageSize = Stage.prototype.size;
  Stage.prototype.size = function patchedStageSize(
    this: Stage,
    width?: number,
    height?: number,
  ): { width: number; height: number } {
    if (isNumber(width) && width > 0) {
      this.settings.width = width;
    }
    if (isNumber(height) && height > 0) {
      this.settings.height = height;
    }
    const resolvedWidth =
      width === undefined && isNumber(this.settings.width) && this.settings.width > 0
        ? this.settings.width
        : width;
    const resolvedHeight =
      height === undefined && isNumber(this.settings.height) && this.settings.height > 0
        ? this.settings.height
        : height;
    return originalStageSize.call(this, resolvedWidth, resolvedHeight);
  };

  Stage.prototype.destroy = function patchedStageDestroy(this: Stage): void {
    if (this.element) {
      if (this.container && this.element.contains(this.container)) {
        this.element.removeChild(this.container);
      }
      if (this.wrapper && this.element.contains(this.wrapper)) {
        this.element.removeChild(this.wrapper);
      }
    }
    this.resizeFunc?.cancel?.();
    if (typeof window !== 'undefined') {
      if (this.resizeFunc) {
        window.removeEventListener('resize', this.resizeFunc, false);
        window.removeEventListener('resize', this.resizeFunc);
      }
      if (this.orientationChangeFunc) {
        window.removeEventListener('orientationchange', this.orientationChangeFunc, false);
        window.removeEventListener('orientationchange', this.orientationChangeFunc);
      }
    }
    this.resizeFunc = undefined;
    this.orientationChangeFunc = undefined;
    const styleNode = this.sheet?.ownerNode;
    if (styleNode?.parentNode) {
      styleNode.parentNode.removeChild(styleNode);
    }
    this.sheet = undefined;
  };

  InternalContents.prototype.visibilityListeners = function patchedVisibilityListeners(
    this: PatchedContents,
  ): void {
    if (typeof document === 'undefined') return;
    if (this._onVisibilityChange) {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
    }
    this._onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && this.active === false) {
        this.active = true;
        this.resizeListeners();
      } else {
        this.active = false;
        if (this.expanding) clearTimeout(this.expanding);
      }
    };
    document.addEventListener('visibilitychange', this._onVisibilityChange);
  };

  const originalContentsRemoveListeners = InternalContents.prototype.removeListeners;
  InternalContents.prototype.removeListeners = function patchedContentsRemoveListeners(
    this: PatchedContents,
  ): void {
    if (typeof document !== 'undefined' && this._onVisibilityChange) {
      document.removeEventListener('visibilitychange', this._onVisibilityChange);
      this._onVisibilityChange = undefined;
    }
    if (this.selectionEndTimeout) {
      clearTimeout(this.selectionEndTimeout);
      this.selectionEndTimeout = undefined;
    }
    originalContentsRemoveListeners.call(this);
  };

  const originalIframeViewDestroy = IframeView.prototype.destroy;
  IframeView.prototype.destroy = function patchedIframeViewDestroy(this: IframeView): void {
    const hadIframe = this.iframe;
    const hadContents = this.contents;
    const wasDisplayed = this.displayed;
    originalIframeViewDestroy.call(this);
    if (!wasDisplayed) {
      this.stopExpanding = true;
      this.removeListeners();
      (hadContents as unknown as { destroy?: () => void } | undefined)?.destroy?.();
      if (hadIframe) {
        hadIframe.onload = null;
        if (hadIframe.parentNode) {
          hadIframe.parentNode.removeChild(hadIframe);
        }
      }
      if (this.pane) {
        this.pane.element.remove();
        this.pane = undefined;
      }
      if (this.blobUrl) {
        revokeBlobUrl(this.blobUrl);
        this.blobUrl = undefined;
      }
      this.iframe = undefined;
      this.contents = undefined;
    }
  };
}

installEpubjsPatches();
