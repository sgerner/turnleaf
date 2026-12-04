declare module 'epubjs/src/themes' {
  import type { Contents, Rendition } from 'epubjs';

  export default class Themes {
    rendition: Rendition;
    _themes: Record<
      string,
      {
        rules?: Record<string, unknown>;
        url?: string;
        serialized?: string;
        injected?: boolean;
      }
    >;
    _overrides: Record<string, { value: string; priority: boolean }>;
    _current: string;
    _injected: string[];
    inject(contents: Contents): void;
    update(name: string): void;
    add(name: string, contents: Contents): void;
    override(name: string, value: string, priority?: boolean): void;
    removeOverride(name: string): void;
    overrides(contents: Contents): void;
    destroy(): void;
  }
}

declare module 'epubjs/src/resources' {
  export default class Resources {
    settings?:
      | {
          replacements?: string;
          archive?: { getText(url: string): Promise<string> | undefined };
          resolver?: (href: string) => string;
          request?: (url: string, type: string) => Promise<string>;
        }
      | undefined;
    manifest?: unknown;
    resources?: unknown;
    replacementUrls?: Array<string | undefined> | undefined;
    html?: unknown;
    assets?: unknown;
    css?: unknown;
    urls?: string[] | undefined;
    cssUrls?: string[] | undefined;
    createCssFile(href: string): Promise<string | undefined>;
    relativeTo(absolute: string, resolver?: (href: string) => string): string[];
    substitute(content: string, url?: string): string;
    destroy(): void;
  }
}

declare module 'epubjs/src/section' {
  export default class Section {
    idref?: string | undefined;
    linear?: boolean | undefined;
    properties?: string[] | undefined;
    index?: number | undefined;
    href?: string | undefined;
    url?: string | undefined;
    canonical?: string | undefined;
    cfiBase?: string | undefined;
    document?: Document | undefined;
    contents?: Element | undefined;
    output?: string | undefined;
    hooks?:
      | {
          serialize: {
            trigger(output: string, section: Section): Promise<unknown>;
            clear(): void;
          };
          content: {
            trigger(document: Document, section: Section): Promise<unknown>;
            clear(): void;
          };
        }
      | undefined;
    load(request?: unknown): Promise<Document>;
    render(request?: unknown): Promise<string>;
    unload(): void;
    destroy(): void;
  }
}

declare module 'epubjs/src/rendition' {
  export default class InternalRendition {
    settings: Record<string, unknown>;
    book?: unknown;
    manager?: unknown;
    themes?: unknown;
    annotations?: unknown;
    epubcfi?: { isCfiString(str: unknown): boolean };
    q?: {
      enqueue(task: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<unknown>;
      stop(): void;
      clear(): void;
    };
    location?:
      | {
          start?: { index: number; href: string; cfi: string };
          end?: { index: number; href: string; cfi: string };
        }
      | undefined;
    displaying?: unknown;
    hooks?: Record<string, { clear?: () => void } | undefined>;
    emit(event: string, ...args: unknown[]): void;
    display(target?: string | number): Promise<unknown>;
    next(): Promise<unknown>;
    prev(): Promise<unknown>;
    afterDisplayed(view: unknown): void;
    reportLocation(): Promise<unknown>;
    onResized(size: { width: number; height: number }, epubcfi?: string): void;
    destroy(): void;
  }
}

declare module 'epubjs/src/contents' {
  export default class InternalContents {
    document: Document;
    documentElement: HTMLElement;
    content: HTMLElement;
    window: Window;
    sectionIndex?: number;
    cfiBase?: string;
    active?: boolean;
    expanding?: ReturnType<typeof setTimeout> | undefined;
    selectionEndTimeout?: ReturnType<typeof setTimeout> | undefined;
    observer?: ResizeObserver | MutationObserver | undefined;
    _resizeCheck?: ((event?: Event) => void) | undefined;
    _triggerEvent?: ((event: Event) => void) | undefined;
    _onSelectionChange?: ((event: Event) => void) | undefined;
    resizeListeners(): void;
    visibilityListeners(): void;
    removeListeners(): void;
    removeEventListeners(): void;
    removeSelectionListeners(): void;
    textWidth(): number;
    textHeight(): number;
    destroy(): void;
  }
}

declare module 'epubjs/src/managers/default/index' {
  export default class DefaultViewManager {
    name: string;
    optsSettings: Record<string, unknown>;
    settings: Record<string, unknown>;
    viewSettings: Record<string, unknown>;
    stage: {
      size(width?: number, height?: number): { width: number; height: number };
      destroy(): void;
      container: HTMLElement;
    };
    container: HTMLElement;
    views: {
      _views: Array<unknown>;
      length: number;
      displayed(): Array<unknown>;
      find(section: { index?: number; href?: string }): unknown;
      forEach(fn: (view: unknown) => void): void;
      clear(): void;
    };
    layout: {
      name: string;
      width: number;
      height: number;
      columnWidth: number;
      pageWidth: number;
      delta: number;
      gap: number;
      divisor: number;
      props: Record<string, unknown>;
      settings: Record<string, unknown>;
      format(contents: unknown, section?: unknown, axis?: unknown): unknown;
    };
    isPaginated?: boolean;
    rendered: boolean;
    orientationTimeout?: ReturnType<typeof setTimeout> | undefined;
    resizeTimeout?: ReturnType<typeof setTimeout> | undefined;
    afterScrolled?: ReturnType<typeof setTimeout> | undefined;
    _stageSize?: { width: number; height: number } | undefined;
    _bounds?: {
      width: number;
      height: number;
      left: number;
      right: number;
      top: number;
      bottom: number;
    };
    winBounds?: { width: number; height: number };
    _onScroll?: ((event: Event) => void) | undefined;
    location?: Array<{ index: number; href: string; mapping?: { start?: string; end?: string } }>;
    q?: { clear(): void; stop(): void };
    bounds(): {
      width: number;
      height: number;
      left: number;
      right: number;
      top: number;
      bottom: number;
    };
    updateLayout(): void;
    currentLocation(): Array<{
      index: number;
      href: string;
      mapping?: { start?: string; end?: string };
    }>;
    moveTo(offset: { left: number; top: number }, width?: number): void;
    clear(): void;
    resize(width?: number, height?: number, epubcfi?: string): void;
    addEventListeners(): void;
    removeEventListeners(): void;
    destroy(): void;
    emit(event: string, ...args: unknown[]): void;
  }
}

declare module 'epubjs/src/managers/views/iframe' {
  import type { Contents } from 'epubjs';

  export default class IframeView {
    settings: {
      width: number;
      height: number;
      axis?: string;
      forceRight?: boolean;
      forceEvenPages?: boolean;
      ignoreClass?: string;
    };
    section: {
      index?: number;
      href?: string;
      cfiBase?: string;
    };
    element: HTMLElement;
    iframe?: HTMLIFrameElement | undefined;
    contents?: Contents | undefined;
    layout: {
      name: string;
      width: number;
      height: number;
      columnWidth: number;
      pageWidth: number;
      delta: number;
      divisor: number;
      format(contents: unknown, section?: unknown, axis?: unknown): unknown;
    };
    displayed: boolean;
    stopExpanding?: boolean;
    _expanding?: boolean;
    _needsReframe?: boolean;
    lockedWidth?: number | undefined;
    lockedHeight?: number | undefined;
    _width?: number | null;
    _height?: number | null;
    _textWidth?: number | null;
    _textHeight?: number | null;
    _contentWidth?: number | undefined;
    _contentHeight?: number | undefined;
    blobUrl?: string | undefined;
    pane?: { element: Element; render(): void } | undefined;
    highlights: Record<string, unknown>;
    underlines: Record<string, unknown>;
    marks: Record<string, unknown>;
    axis?: string;
    expand(force?: boolean): void;
    setLayout(layout: IframeView['layout']): void;
    locationOf(target: string): { left: number; top: number };
    width(): number;
    height(): number;
    removeListeners(): void;
    unhighlight(cfiRange: string): void;
    ununderline(cfiRange: string): void;
    unmark(cfiRange: string): void;
    destroy(): void;
  }
}

declare module 'epubjs/src/managers/helpers/stage' {
  export default class Stage {
    settings: Record<string, unknown>;
    id: string;
    container: HTMLElement;
    wrapper?: HTMLElement;
    element?: HTMLElement;
    resizeFunc?: (((event?: Event) => void) & { cancel?: () => void }) | undefined;
    orientationChangeFunc?: ((event?: Event) => void) | undefined;
    sheet?: CSSStyleSheet | undefined;
    size(width?: number, height?: number): { width: number; height: number };
    destroy(): void;
  }
}

declare module 'epubjs/src/utils/path' {
  export default class EpubPath {
    path: string;
    directory: string;
    filename: string;
    extension: string;
    constructor(pathString: string);
    relative(what: string): string;
    resolve(what: string): string;
  }
}

declare module 'epubjs/src/utils/core' {
  export function borders(el: Element): { width: number; height: number };
  export function createBase64Url(content: string, mime: string): string;
  export function createBlobUrl(content: string, mime: string): string;
  export function revokeBlobUrl(url: string): void;
  export function windowBounds(): { width: number; height: number };
  export function isNumber(n: unknown): n is number;
}

declare module 'epubjs/src/utils/hook' {
  export default class Hook {
    context: unknown;
    hooks: Array<(...args: unknown[]) => unknown>;
    constructor(context?: unknown);
    register(fn: (...args: unknown[]) => unknown): void;
    deregister(fn: (...args: unknown[]) => unknown): void;
    trigger(...args: unknown[]): Promise<unknown>;
    list(): Array<(...args: unknown[]) => unknown>;
    clear(): void;
  }
}

declare module 'epubjs/src/utils/queue' {
  export default class Queue {
    _q: Array<{
      task?: (...args: unknown[]) => unknown;
      args?: ArrayLike<unknown>;
      deferred?: {
        resolve?: (...args: unknown[]) => void;
        reject?: (reason?: unknown) => void;
      };
      promise?: Promise<unknown>;
    }>;
    context: unknown;
    running: unknown;
    paused: boolean;
    defered?: {
      resolve?: (value?: unknown) => void;
      reject?: (reason?: unknown) => void;
      promise?: Promise<unknown>;
    };
    constructor(context?: unknown);
    enqueue(task: (...args: unknown[]) => unknown, ...args: unknown[]): Promise<unknown>;
    dequeue(): Promise<unknown>;
    run(): Promise<unknown>;
    flush(): Promise<unknown> | undefined;
    clear(): void;
    length(): number;
    pause(): void;
    stop(): void;
  }
}

declare module 'epubjs/src/utils/constants' {
  export const EVENTS: {
    MANAGERS: {
      RESIZED: string;
      RESIZE: string;
      ORIENTATION_CHANGE: string;
      ADDED: string;
      SCROLLED: string;
      REMOVED: string;
    };
    RENDITION: {
      STARTED: string;
      ATTACHED: string;
      DISPLAYED: string;
      DISPLAY_ERROR: string;
      RENDERED: string;
      REMOVED: string;
      RESIZED: string;
      ORIENTATION_CHANGE: string;
      LOCATION_CHANGED: string;
      RELOCATED: string;
      MARK_CLICKED: string;
      SELECTED: string;
      LAYOUT: string;
    };
    VIEWS: Record<string, string>;
    LAYOUT: Record<string, string>;
    CONTENTS: Record<string, string>;
  };
}
