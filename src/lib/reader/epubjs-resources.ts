import Resources from 'epubjs/src/resources';
import Section from 'epubjs/src/section';
import { createBase64Url, createBlobUrl, revokeBlobUrl } from 'epubjs/src/utils/core';
import EpubPath from 'epubjs/src/utils/path';

interface PatchedResources extends Resources {
  _resolvedAssetPaths?: string[] | undefined;
  _lookupCache?: Map<string, Map<string, string>> | undefined;
  _lookupSignature?: string | undefined;
  replaceCss?: (
    archive?: { getText(url: string): Promise<string> | undefined },
    resolver?: (href: string) => string,
  ) => Promise<unknown>;
}

interface PatchedSection extends Section {
  _renderingPromise?: Promise<string> | undefined;
}

const SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+.-]*:/;
const STYLE_TAG_RE = /(<(?:[\w-]+:)?style\b[^>]*>)([\s\S]*?)(<\/(?:[\w-]+:)?style\s*>)/gi;
const STYLE_ATTR_RE = /(\s+style\s*=\s*)(["'])([\s\S]*?)\2/gi;
const SRCSET_ATTR_RE = /(\s+(?:srcset|imagesrcset)\s*=\s*)(["'])([^"']*)\2/gi;
const URL_ATTR_RE = /(\s+(?:[\w-]+:)?(?:src|href|poster|data|background)\s*=\s*)(["'])([^"']*)\2/gi;
const CSS_URL_TOKEN_RE =
  /@import\s+(?:url\(\s*)?(["'])([^"']+)\1(\s*\))?|url\(\s*(?:(["'])([^"']*)\4|([^)"'\s]+))\s*\)/gi;

let resourcePatchesInstalled = false;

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
  const urls = resources.urls ?? [];
  return `${urls.length}:${replacements.length}:${urls.join('\0')}\n${replacements.map((item) => item ?? '').join('\0')}`;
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
    resources._resolvedAssetPaths = undefined;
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

function extractCssImportTargets(cssText: string, cssAbsolutePath: string): string[] {
  const targets: string[] = [];
  const basePath = new EpubPath(cssAbsolutePath);
  CSS_URL_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CSS_URL_TOKEN_RE.exec(cssText)) !== null) {
    const importHref = match[2];
    if (!importHref) continue;
    const rawPath = importHref.trim().split('#', 1)[0]?.split('?', 1)[0] ?? '';
    if (!rawPath || isAbsoluteResourceHref(rawPath)) continue;
    targets.push(basePath.resolve(rawPath));
  }
  return targets;
}

export function installEpubjsResourcePatches(): void {
  if (resourcePatchesInstalled) return;
  resourcePatchesInstalled = true;

  const originalReplaceCss = (Resources.prototype as PatchedResources).replaceCss;
  if (typeof originalReplaceCss === 'function') {
    (Resources.prototype as PatchedResources).replaceCss = function patchedReplaceCss(
      this: PatchedResources,
      archive?: { getText(url: string): Promise<string> | undefined },
      resolver?: (href: string) => string,
    ): Promise<unknown> {
      const cssUrls = this.cssUrls ?? [];
      const urls = this.urls ?? [];
      const activeArchive = archive ?? this.settings?.archive;
      const activeResolver = resolver ?? this.settings?.resolver;
      if (cssUrls.length === 0 || !this.settings) {
        return originalReplaceCss.call(this, archive, resolver);
      }

      const loadCssSource = (href: string): Promise<string | undefined> => {
        if (!href || isAbsoluteResourceHref(href)) return Promise.resolve(undefined);
        const absolute = activeResolver ? activeResolver(href) : href;
        const textResponse = activeArchive
          ? activeArchive.getText(absolute)
          : this.settings?.request?.(absolute, 'text');
        if (!textResponse) return Promise.resolve(undefined);
        return textResponse.then(
          (text) => text,
          () => undefined,
        );
      };

      return Promise.all(
        cssUrls.map(async (href) => {
          const absolute = activeResolver ? activeResolver(href) : href;
          const text = await loadCssSource(href);
          return { href, absolute, text };
        }),
      ).then((entries) => {
        const byAbsolute = new Map(entries.map((entry) => [entry.absolute, entry]));
        const ordered: typeof entries = [];
        const visited = new Set<string>();
        const visit = (entry: (typeof entries)[number]): void => {
          if (visited.has(entry.absolute)) return;
          visited.add(entry.absolute);
          if (typeof entry.text === 'string') {
            for (const depAbsolute of extractCssImportTargets(entry.text, entry.absolute)) {
              const dep = byAbsolute.get(depAbsolute);
              if (dep) visit(dep);
            }
          }
          ordered.push(entry);
        };
        for (const entry of entries) {
          visit(entry);
        }

        for (const entry of ordered) {
          if (typeof entry.text !== 'string') continue;
          const lookup = getResourceLookup(this, entry.absolute);
          const rewritten = substituteCssUrls(entry.text, lookup);
          const replacementUrl =
            this.settings?.replacements === 'base64'
              ? createBase64Url(rewritten, 'text/css')
              : createBlobUrl(rewritten, 'text/css');
          const indexInUrls = urls.indexOf(entry.href);
          if (indexInUrls > -1 && this.replacementUrls) {
            const previousUrl = this.replacementUrls[indexInUrls];
            if (
              typeof previousUrl === 'string' &&
              previousUrl.startsWith('blob:') &&
              previousUrl !== replacementUrl
            ) {
              revokeBlobUrl(previousUrl);
            }
            this.replacementUrls[indexInUrls] = replacementUrl;
          }
        }

        this._lookupCache?.clear();
        this._lookupSignature = undefined;
        return ordered.map((entry) => {
          const indexInUrls = urls.indexOf(entry.href);
          return indexInUrls > -1 ? this.replacementUrls?.[indexInUrls] : undefined;
        });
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
}

installEpubjsResourcePatches();
