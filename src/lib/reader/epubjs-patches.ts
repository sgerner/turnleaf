import type { Contents, Rendition } from 'epubjs';
import InternalContents from 'epubjs/src/contents';
import DefaultViewManager from 'epubjs/src/managers/default/index';
import Stage from 'epubjs/src/managers/helpers/stage';
import IframeView from 'epubjs/src/managers/views/iframe';
import InternalRendition from 'epubjs/src/rendition';
import Resources from 'epubjs/src/resources';
import Section from 'epubjs/src/section';
import Themes from 'epubjs/src/themes';
import { EVENTS } from 'epubjs/src/utils/constants';
import {
  borders,
  createBase64Url,
  createBlobUrl,
  isNumber,
  revokeBlobUrl,
  windowBounds,
} from 'epubjs/src/utils/core';
import EpubPath from 'epubjs/src/utils/path';

interface PatchedResources extends Resources {
  _resolvedAssetPaths?: string[] | undefined;
  _lookupCache?: Map<string, Map<string, string>> | undefined;
  _lookupSignature?: string | undefined;
  replaceCss?: (archive?: unknown, resolver?: (href: string) => string) => Promise<unknown>;
}

interface PatchedSection extends Section {
  _renderingPromise?: Promise<string> | undefined;
}

interface PatchedManager extends DefaultViewManager {
  _onUnload?: ((event: Event) => void) | undefined;
}

interface PatchedContents extends InternalContents {
  _onVisibilityChange?: (() => void) | undefined;
  _injectedThemeName?: string | undefined;
}

interface PatchedRendition extends InternalRendition {
  _destroyed?: boolean | undefined;
  _locationEpoch?: number | undefined;
  _reportedLocationEpoch?: number | undefined;
  _navigationCount?: number | undefined;
  _reportLocationPending?: boolean | undefined;
  _reportLocationPromise?: Promise<unknown> | undefined;
}

const renditionResizeTargetCfis = new WeakMap<object, string>();

const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const STYLE_TAG_RE = /(<(?:[\w-]+:)?style\b[^>]*>)([\s\S]*?)(<\/(?:[\w-]+:)?style\s*>)/gi;
const STYLE_ATTR_RE = /(\s+style\s*=\s*)(["'])([\s\S]*?)\2/gi;
const SRCSET_ATTR_RE = /(\s+(?:srcset|imagesrcset)\s*=\s*)(["'])([^"']*)\2/gi;
const URL_ATTR_RE = /(\s+(?:[\w-]+:)?(?:src|href|poster|data|background)\s*=\s*)(["'])([^"']*)\2/gi;
const CSS_URL_TOKEN_RE =
  /@import\s+(?:url\(\s*)?(["'])([^"']+)\1(\s*\))?|url\(\s*(?:(["'])([^"']*)\4|([^)"'\s]+))\s*\)/gi;

let patchesInstalled = false;

function normalizeLookupKey(raw: string): string {
  let value = raw.trim();
  while (value.startsWith('./')) {
    value = value.slice(2);
  }
  return value;
}

function safeDecodeURI(value: string): string {
  try {
    return decodeURI(value);
  } catch {
    return value;
  }
}

function decodeHtmlEntities(value: string): string {
  if (!value.includes('&')) return value;
  return value
    .replace(/&quot;/gi, '"')
    .replace(/&#34;/g, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&');
}

function encodeHtmlEntitiesForAttr(value: string, quote: string): string {
  const ampEncoded = value.replace(/&(?!#?\w+;)/g, '&amp;');
  if (quote === '"') return ampEncoded.replace(/"/g, '&quot;');
  return ampEncoded.replace(/'/g, '&#39;');
}

export function buildRelativeUrlMap(
  urls: readonly string[],
  replacements: ReadonlyArray<string | undefined>,
): Map<string, string> {
  const map = new Map<string, string>();
  const count = Math.min(urls.length, replacements.length);
  for (let index = 0; index < count; index += 1) {
    const rawUrl = urls[index];
    const replacement = replacements[index];
    if (!rawUrl || !replacement) continue;
    const key = normalizeLookupKey(rawUrl);
    if (!key) continue;
    map.set(key, replacement);
    const decoded = safeDecodeURI(key);
    if (decoded !== key && !map.has(decoded)) {
      map.set(decoded, replacement);
    }
    try {
      const encoded = encodeURI(decoded);
      if (encoded !== key && !map.has(encoded)) {
        map.set(encoded, replacement);
      }
    } catch {
      // Ignore malformed URI sequences in manifest hrefs.
    }
  }
  return map;
}

function resolveReplacementUrl(rawRef: string, map: ReadonlyMap<string, string>): string | null {
  const trimmed = rawRef.trim();
  if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//') || SCHEME_RE.test(trimmed)) {
    return null;
  }

  let pathPart = trimmed;
  let hashPart = '';
  const hashIndex = pathPart.indexOf('#');
  if (hashIndex >= 0) {
    hashPart = pathPart.slice(hashIndex);
    pathPart = pathPart.slice(0, hashIndex);
  }
  let queryPart = '';
  const queryIndex = pathPart.indexOf('?');
  if (queryIndex >= 0) {
    queryPart = pathPart.slice(queryIndex);
    pathPart = pathPart.slice(0, queryIndex);
  }

  const key = normalizeLookupKey(pathPart);
  if (!key) return null;

  const replacement = map.get(key) ?? map.get(safeDecodeURI(key)) ?? null;
  if (!replacement) return null;

  if (replacement.startsWith('blob:') || replacement.startsWith('data:')) {
    return hashPart && !queryPart ? `${replacement}${hashPart}` : replacement;
  }
  return `${replacement}${queryPart}${hashPart}`;
}

export function substituteCssUrls(cssText: string, map: ReadonlyMap<string, string>): string {
  if (!cssText || map.size === 0) return cssText;
  return cssText.replace(
    CSS_URL_TOKEN_RE,
    (
      fullMatch,
      importQuote: string | undefined,
      importUrl: string | undefined,
      importClosingParen: string | undefined,
      urlQuote: string | undefined,
      quotedUrl: string | undefined,
      unquotedUrl: string | undefined,
    ) => {
      if (importUrl !== undefined && importQuote !== undefined) {
        const replaced = resolveReplacementUrl(importUrl, map);
        if (!replaced) return fullMatch;
        if (importClosingParen !== undefined) {
          return `@import url(${importQuote}${replaced}${importQuote}${importClosingParen}`;
        }
        return `@import ${importQuote}${replaced}${importQuote}`;
      }

      const candidate = quotedUrl ?? unquotedUrl;
      if (candidate === undefined) return fullMatch;
      const replaced = resolveReplacementUrl(candidate, map);
      if (!replaced) return fullMatch;
      const quote = urlQuote ?? '';
      return `url(${quote}${replaced}${quote})`;
    },
  );
}

export function substituteMarkupUrls(content: string, map: ReadonlyMap<string, string>): string {
  if (!content || map.size === 0) return content;
  if (!/<[a-zA-Z!?]/.test(content)) {
    return substituteCssUrls(content, map);
  }

  let updated = content.replace(
    STYLE_TAG_RE,
    (_full, openTag: string, cssBody: string, closeTag: string) =>
      `${openTag}${substituteCssUrls(cssBody, map)}${closeTag}`,
  );

  updated = updated.replace(
    STYLE_ATTR_RE,
    (fullMatch, prefix: string, quote: string, styleValue: string) => {
      if (!/url\s*\(|@import/i.test(styleValue)) return fullMatch;
      const decoded = decodeHtmlEntities(styleValue);
      const rewritten = substituteCssUrls(decoded, map);
      if (rewritten === decoded) return fullMatch;
      return `${prefix}${quote}${encodeHtmlEntitiesForAttr(rewritten, quote)}${quote}`;
    },
  );

  updated = updated.replace(
    SRCSET_ATTR_RE,
    (fullMatch, prefix: string, quote: string, srcsetValue: string) => {
      let changed = false;
      const parts = srcsetValue.split(',').map((entry) => {
        const trimmed = entry.trim();
        if (!trimmed) return entry;
        const tokens = trimmed.split(/\s+/);
        const rawUrl = tokens[0];
        if (!rawUrl) return entry;
        const replaced = resolveReplacementUrl(decodeHtmlEntities(rawUrl), map);
        if (!replaced) return entry;
        changed = true;
        const descriptor = tokens.slice(1).join(' ');
        return descriptor
          ? `${encodeHtmlEntitiesForAttr(replaced, quote)} ${descriptor}`
          : encodeHtmlEntitiesForAttr(replaced, quote);
      });
      return changed ? `${prefix}${quote}${parts.join(', ')}${quote}` : fullMatch;
    },
  );

  updated = updated.replace(
    URL_ATTR_RE,
    (fullMatch, prefix: string, quote: string, attrValue: string) => {
      const replaced = resolveReplacementUrl(decodeHtmlEntities(attrValue), map);
      if (!replaced) return fullMatch;
      return `${prefix}${quote}${encodeHtmlEntitiesForAttr(replaced, quote)}${quote}`;
    },
  );

  return updated;
}

export function substituteResourceUrls(
  content: string,
  urls: readonly string[],
  replacements: ReadonlyArray<string | undefined>,
): string {
  const map = buildRelativeUrlMap(urls, replacements);
  return substituteMarkupUrls(content, map);
}

function computeReplacementSignature(resources: PatchedResources): string {
  const replacements = resources.replacementUrls ?? [];
  const cssUrls = resources.cssUrls ?? [];
  const urls = resources.urls ?? [];
  if (cssUrls.length === 0) {
    return `${replacements.length}:${replacements[0] ?? ''}:${replacements[replacements.length - 1] ?? ''}`;
  }
  const cssTokens = cssUrls.map((href) => {
    const idx = urls.indexOf(href);
    return idx >= 0 ? (replacements[idx] ?? '') : '';
  });
  return `${replacements.length}:${cssTokens.join('|')}`;
}

function getResourceLookup(resources: PatchedResources, baseUrl: string): Map<string, string> {
  const urls = resources.urls ?? [];
  const replacements = resources.replacementUrls ?? [];
  if (urls.length === 0 || replacements.length === 0) {
    return new Map();
  }

  const signature = computeReplacementSignature(resources);
  if (resources._lookupSignature !== signature || !resources._lookupCache) {
    resources._lookupCache = new Map();
    resources._lookupSignature = signature;
  }

  const resolver = resources.settings?.resolver;
  if (!resources._resolvedAssetPaths && resolver) {
    resources._resolvedAssetPaths = urls.map((href) => resolver(href));
  }

  const cacheKey = baseUrl ? new EpubPath(baseUrl).directory : '';
  const cached = resources._lookupCache.get(cacheKey);
  if (cached) return cached;

  const resolvedAssets = resources._resolvedAssetPaths;
  let relativeUrls: string[];
  if (baseUrl && resolvedAssets && resolvedAssets.length === urls.length) {
    const basePath = new EpubPath(baseUrl);
    relativeUrls = resolvedAssets.map((resolved) => basePath.relative(resolved));
  } else if (baseUrl && resolver) {
    const basePath = new EpubPath(baseUrl);
    relativeUrls = urls.map((href) => basePath.relative(resolver(href)));
  } else {
    relativeUrls = [...urls];
  }

  const map = buildRelativeUrlMap(relativeUrls, replacements);
  resources._lookupCache.set(cacheKey, map);
  return map;
}

function isAbsoluteResourceHref(href: string): boolean {
  return href.startsWith('/') || SCHEME_RE.test(href);
}

function cfiMatchesSection(cfi: string, cfiBase: string | undefined): boolean {
  if (!cfi || !cfiBase || !cfi.startsWith('epubcfi(')) return false;
  const inner = cfi.slice('epubcfi('.length);
  return inner.startsWith(`${cfiBase}!`) || inner.startsWith(`${cfiBase})`);
}

function targetMatchesSection(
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

  const previousWidth = matchingView.width();
  matchingView.expand();

  if (
    targetCfi &&
    matchingView.displayed &&
    matchingView.width() !== previousWidth &&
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

export function cleanupEpubjsRendition(
  rendition: Rendition | null | undefined,
  book: unknown,
): void {
  if (!rendition) return;
  renditionResizeTargetCfis.delete(rendition);
  const internal = rendition as unknown as PatchedRendition;
  internal._destroyed = true;
  internal._reportedLocationEpoch = 0;
  internal._navigationCount = 0;
  internal._reportLocationPending = false;
  internal._reportLocationPromise = undefined;

  const stopQueue = (queue: unknown): void => {
    const q = queue as {
      stop?: () => void;
      clear?: () => void;
      context?: unknown;
    } | null;
    q?.stop?.();
    q?.clear?.();
    if (q && 'context' in q) q.context = undefined;
  };

  stopQueue(internal.q);

  const manager = internal.manager as PatchedManager | undefined;
  if (manager) {
    stopQueue(manager.q);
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

  const spineHooks = (
    book as {
      spine?: {
        hooks?: Record<string, { clear?: () => void } | undefined>;
      };
    } | null
  )?.spine?.hooks;
  if (spineHooks && typeof spineHooks === 'object') {
    for (const key of Object.keys(spineHooks)) {
      spineHooks[key]?.clear?.();
    }
  }
}

export function installEpubjsPatches(): void {
  if (patchesInstalled) return;
  patchesInstalled = true;

  // Requirement 5: Run Themes.inject + view.expand synchronously before DefaultViewManager.moveTo
  // scrolls to initialCfi or chapter targets.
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

  // Requirement 6: Exact relative URL lookup with per-directory cached maps
  // and cached Section.output until unload.
  const originalReplaceCss = (Resources.prototype as PatchedResources).replaceCss;
  if (typeof originalReplaceCss === 'function') {
    (Resources.prototype as PatchedResources).replaceCss = function patchedReplaceCss(
      this: PatchedResources,
      archive?: unknown,
      resolver?: (href: string) => string,
    ): Promise<unknown> {
      return originalReplaceCss.call(this, archive, resolver).then((result) => {
        this._lookupCache?.clear();
        this._lookupSignature = undefined;
        return result;
      });
    };
  }

  Resources.prototype.createCssFile = function patchedCreateCssFile(
    this: PatchedResources,
    href: string,
  ): Promise<string | undefined> {
    if (!href || isAbsoluteResourceHref(href) || !this.settings) {
      return Promise.resolve(undefined);
    }
    const resolver = this.settings.resolver;
    const absolute = resolver ? resolver(href) : href;
    const textResponse = this.settings.archive
      ? this.settings.archive.getText(absolute)
      : this.settings.request?.(absolute, 'text');
    if (!textResponse) {
      return Promise.resolve(undefined);
    }

    return textResponse.then(
      (text) => {
        const lookup = getResourceLookup(this, absolute);
        const rewritten = substituteCssUrls(text, lookup);
        return this.settings?.replacements === 'base64'
          ? createBase64Url(rewritten, 'text/css')
          : createBlobUrl(rewritten, 'text/css');
      },
      () => undefined,
    );
  };

  Resources.prototype.substitute = function patchedResourcesSubstitute(
    this: PatchedResources,
    content: string,
    url?: string,
  ): string {
    if (!content || !this.urls?.length || !this.replacementUrls?.length) {
      return content;
    }
    const lookup = getResourceLookup(this, url ?? '');
    return substituteMarkupUrls(content, lookup);
  };

  const originalResourcesDestroy = Resources.prototype.destroy;
  Resources.prototype.destroy = function patchedResourcesDestroy(this: PatchedResources): void {
    this._lookupCache?.clear();
    this._lookupCache = undefined;
    this._resolvedAssetPaths = undefined;
    this._lookupSignature = undefined;
    originalResourcesDestroy.call(this);
  };

  const originalSectionRender = Section.prototype.render;
  Section.prototype.render = function patchedSectionRender(
    this: PatchedSection,
    request?: unknown,
  ): Promise<string> {
    if (typeof this.output === 'string') {
      return Promise.resolve(this.output);
    }
    if (this._renderingPromise) {
      return this._renderingPromise;
    }
    const pending = originalSectionRender.call(this, request).finally(() => {
      if (this._renderingPromise === pending) {
        this._renderingPromise = undefined;
      }
    });
    this._renderingPromise = pending;
    return pending;
  };

  const originalSectionUnload = Section.prototype.unload;
  Section.prototype.unload = function patchedSectionUnload(this: PatchedSection): void {
    this._renderingPromise = undefined;
    originalSectionUnload.call(this);
  };

  // Requirement 4: In-place column reflow in IframeView, DefaultViewManager, and Rendition
  // without calling DefaultViewManager.clear().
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

    if (this.iframe && isNumber(this.lockedHeight) && this.lockedHeight > 0) {
      this.iframe.style.height = `${this.lockedHeight}px`;
      this.element.style.height = `${this.lockedHeight}px`;
    }
    this.layout.format(this.contents, this.section, this.settings.axis ?? this.axis);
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

    this.emit(
      EVENTS.MANAGERS.RESIZED,
      {
        width: this._stageSize.width,
        height: this._stageSize.height,
      },
      targetCfi,
    );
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

    const isBusy = Boolean(this.displaying) || (this._navigationCount ?? 0) > 0;
    if (isBusy) return;

    const hasFreshLocation = (this._reportedLocationEpoch ?? 0) === (this._locationEpoch ?? 0);
    const fallbackLocationCfi = hasFreshLocation ? this.location?.start?.cfi : undefined;
    const targetCfi = epubcfi || getRenditionResizeTargetCfi(this) || fallbackLocationCfi;
    const manager = this.manager as DefaultViewManager | undefined;
    const displayedViews = (manager?.views?.displayed?.() ?? []) as IframeView[];

    if (displayedViews.length > 0) {
      const matchesMountedSection =
        !targetCfi ||
        !targetCfi.startsWith('epubcfi(') ||
        displayedViews.some((view) => cfiMatchesSection(targetCfi, view.section?.cfiBase));

      if (!matchesMountedSection && targetCfi) {
        void this.display(targetCfi);
        return;
      }

      void this.reportLocation();
      return;
    }

    if (targetCfi) {
      void this.display(targetCfi);
    }
  };

  const originalRenditionDisplay = InternalRendition.prototype.display;
  InternalRendition.prototype.display = function patchedRenditionDisplay(
    this: PatchedRendition,
    target?: string | number,
  ): Promise<unknown> {
    this._locationEpoch = (this._locationEpoch ?? 0) + 1;
    this._reportLocationPending = false;
    this._reportLocationPromise = undefined;
    return originalRenditionDisplay.call(this, target);
  };

  const runDirectionalStep = (
    rendition: PatchedRendition,
    direction: 'next' | 'prev',
  ): Promise<unknown> => {
    if (rendition._destroyed || !rendition.q) {
      return Promise.resolve();
    }
    rendition._locationEpoch = (rendition._locationEpoch ?? 0) + 1;
    rendition._reportLocationPending = false;
    rendition._reportLocationPromise = undefined;
    rendition._navigationCount = (rendition._navigationCount ?? 0) + 1;
    return rendition.q
      .enqueue(() => {
        const manager = rendition.manager as
          | (DefaultViewManager & {
              next?: () => unknown;
              prev?: () => unknown;
            })
          | undefined;
        const step = direction === 'next' ? manager?.next : manager?.prev;
        return typeof step === 'function' ? step.call(manager) : undefined;
      })
      .finally(() => {
        rendition._navigationCount = Math.max(0, (rendition._navigationCount ?? 1) - 1);
      })
      .then(() => rendition.reportLocation());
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
    if (this._destroyed || !this.q) {
      return Promise.resolve();
    }
    if (this._reportLocationPending && this._reportLocationPromise) {
      return this._reportLocationPromise;
    }

    const epoch = this._locationEpoch ?? 0;
    this._reportLocationPending = true;
    let frameScheduled = false;
    const clearPending = (): void => {
      if (this._reportLocationPromise === promise) {
        this._reportLocationPending = false;
        this._reportLocationPromise = undefined;
      }
    };
    const promise = this.q
      .enqueue(() => {
        if (
          this._destroyed ||
          !this.manager ||
          !this.book ||
          (this._locationEpoch ?? 0) !== epoch ||
          Boolean(this.displaying) ||
          (this._navigationCount ?? 0) > 0
        ) {
          clearPending();
          return;
        }
        const scheduleFrame =
          typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function'
            ? window.requestAnimationFrame.bind(window)
            : (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0);
        frameScheduled = true;
        scheduleFrame(() => {
          clearPending();
          const manager = this.manager as DefaultViewManager | undefined;
          if (
            this._destroyed ||
            !manager ||
            !this.book ||
            !manager.rendered ||
            (this._locationEpoch ?? 0) !== epoch ||
            Boolean(this.displaying) ||
            (this._navigationCount ?? 0) > 0
          ) {
            return;
          }
          const emitLocated = (raw: unknown): void => {
            if (
              this._destroyed ||
              !this.book ||
              !raw ||
              (this._locationEpoch ?? 0) !== epoch ||
              Boolean(this.displaying) ||
              (this._navigationCount ?? 0) > 0
            ) {
              return;
            }
            const located = (
              this as unknown as {
                located: (loc: unknown) => {
                  start?: { index: number; href: string; cfi: string; percentage?: number };
                  end?: { index: number; href: string; cfi: string; percentage?: number };
                };
              }
            ).located(raw);
            if (!located?.start || !located.end) return;
            this.location = located;
            this._reportedLocationEpoch = epoch;
            this.emit(EVENTS.RENDITION.LOCATION_CHANGED, {
              index: located.start.index,
              href: located.start.href,
              start: located.start.cfi,
              end: located.end.cfi,
              percentage: located.start.percentage,
            });
            this.emit(EVENTS.RENDITION.RELOCATED, this.location);
          };

          const location = manager.currentLocation() as unknown;
          if (location && typeof (location as { then?: unknown }).then === 'function') {
            void (location as Promise<unknown>).then((result) => emitLocated(result));
          } else if (location) {
            emitLocated(location);
          }
        });
      })
      .finally(() => {
        if (!frameScheduled) {
          clearPending();
        }
      });

    this._reportLocationPromise = promise;
    return promise;
  };

  // Requirement 7: Remove unload, orientationchange, and visibilitychange listeners cleanly.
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
