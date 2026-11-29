// @vitest-environment jsdom

import type { Contents as EpubContents } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';
import { parseKavitaXPath, resolveContentXPath, toKavitaXPath } from './kavita-xpath';

const PAGE_WIDTH = 300;

const { testState, mockBook, mockRendition } = vi.hoisted(() => {
  const state = {
    sections: [] as Array<{ href: string; index: number; contents: EpubContents }>,
    activeSectionIndex: 0,
    displayedPage: 1,
  };
  const rendition = {
    hooks: { content: { register: vi.fn() } },
    on: vi.fn(),
    off: vi.fn(),
    started: Promise.resolve(),
    themes: { register: vi.fn(), select: vi.fn() } as {
      register: (...args: unknown[]) => void;
      select: (name: string) => void;
    },
    annotations: { highlight: vi.fn(), remove: vi.fn() },
    location: undefined as { start: { cfi: string } } | undefined,
    getContents: vi.fn(() => {
      const active = state.sections[state.activeSectionIndex];
      return active ? [active.contents] : [];
    }),
    display: vi.fn(async (target?: string) => {
      if (!target) {
        state.activeSectionIndex = 0;
        state.displayedPage = 1;
        return;
      }
      if (target.startsWith('epubcfi(')) {
        const active = state.sections[state.activeSectionIndex];
        if (!active) throw new Error('No active section');
        const offset = await active.contents.locationOf(target);
        state.displayedPage = Math.floor(offset.left / PAGE_WIDTH) + 1;
        return;
      }
      const found = state.sections.find((section) => section.href === target);
      if (!found) throw new Error(`Unknown section: ${target}`);
      state.activeSectionIndex = found.index;
      state.displayedPage = 1;
    }),
    resize: vi.fn(),
    destroy: vi.fn(),
  };
  const book = {
    renderTo: vi.fn(() => rendition),
    destroy: vi.fn(),
    spine: {
      each: vi.fn((visit: (section: { href: string; index: number }) => void) => {
        for (const section of state.sections) {
          visit({ href: section.href, index: section.index });
        }
      }),
    },
    navigation: { toc: [] },
  };
  return { testState: state, mockBook: book, mockRendition: rendition };
});

vi.mock('epubjs', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    default: vi.fn(() => mockBook),
  };
});

import { Book, Contents, Rendition } from 'epubjs';
import { ReaderSession } from './session';

function createSectionContents(
  xhtml: string,
  index: number,
  pagePositions: Record<string, number> = {},
): EpubContents {
  const doc = new DOMParser().parseFromString(xhtml, 'application/xhtml+xml');
  Object.defineProperty(doc, 'defaultView', { value: window, configurable: true });
  for (const [selector, page] of Object.entries(pagePositions)) {
    const element = doc.querySelector(selector);
    if (!element) throw new Error(`Missing selector in test fixture: ${selector}`);
    vi.spyOn(element, 'getBoundingClientRect').mockReturnValue(
      new DOMRect((page - 1) * PAGE_WIDTH, 0, PAGE_WIDTH, 400),
    );
  }
  const rafSpy = vi.spyOn(window, 'requestAnimationFrame').mockReturnValue(0);
  try {
    return new Contents(doc, doc.body, `/6/${(index + 1) * 2}[section-${index + 1}]`, index);
  } finally {
    rafSpy.mockRestore();
  }
}
describe('Kavita EPUB locations', () => {
  it('adds the one-based Kavita spine fragment to an EPUB content path', () => {
    expect(toKavitaXPath('/html/body/section[1]/p[4]', 2)).toBe(
      '//body/DocFragment[3]/body/section[1]/p[4]',
    );
  });

  it('removes indexed HTML and body roots produced by EPUB documents', () => {
    expect(toKavitaXPath('/html[1]/body[1]/div[2]/p[3]', 0)).toBe(
      '//body/DocFragment[1]/body/div[2]/p[3]',
    );
  });

  it('maps a Kavita location back to a zero-based EPUB spine and content path', () => {
    expect(parseKavitaXPath('//body/DocFragment[3]/body/section[1]/p[4]')).toEqual({
      spineIndex: 2,
      contentXPath: '/html/body/section[1]/p[4]',
    });
  });

  it('accepts Kavita chapter-body locations with a trailing slash', () => {
    expect(parseKavitaXPath('//body/DocFragment[2]/body/')).toEqual({
      spineIndex: 1,
      contentXPath: '/html/body',
    });
  });

  it('rejects unscoped and invalid locations instead of opening the wrong chapter', () => {
    expect(parseKavitaXPath('/html/body/p[1]')).toBeNull();
    expect(parseKavitaXPath('//body/DocFragment[0]/body/p[1]')).toBeNull();
  });

  it('resolves Kavita paths through XHTML-style element names', () => {
    const document = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body><section><p>one</p><p>two</p></section></body></html>',
      'application/xhtml+xml',
    );
    expect(resolveContentXPath(document, '/html/body/section[1]/p[2]')?.textContent).toBe('two');
    expect(resolveContentXPath(document, '/html/body')?.localName).toBe('body');
  });

  it('counts XPath indices among siblings of the requested tag', () => {
    const document = new DOMParser().parseFromString(
      '<html><body><p>first</p><h2>heading</h2><p>second</p></body></html>',
      'text/html',
    );
    expect(resolveContentXPath(document, '/html/body/p[2]')?.textContent).toBe('second');
    expect(resolveContentXPath(document, '/html/body/h2[1]')?.textContent).toBe('heading');
  });
});

describe('ReaderSession XPath restoration', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;
  let createdContents: EpubContents[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    testState.activeSectionIndex = 0;
    testState.displayedPage = 1;
    Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      const container =
        this.startContainer.nodeType === Node.ELEMENT_NODE
          ? (this.startContainer as Element)
          : this.startContainer.parentElement;
      return container?.getBoundingClientRect() ?? new DOMRect(0, 0, 0, 0);
    };

    const chapterOne = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <section id="main">
          <p id="opening">Page one opening</p>
          <p id="plain-p">Second page paragraph</p>
          <p id="styled-p"><em id="nested-em"><span>Third page emphasis</span></em></p>
          <blockquote id="quote-block">
            <p id="quote-p">Fourth page quote</p>
          </blockquote>
          <figure id="media-figure">
            <img src="map.png" alt="World map" />
          </figure>
          <hr id="scene-break" />
        </section>
        <section id="nested-section">
          <h2 id="section-heading">Seventh page section</h2>
        </section>
        <section id="ornament-section">
          <img src="ornament.png" alt="" />
        </section>
      </body></html>`,
      0,
      {
        '#opening': 1,
        '#plain-p': 2,
        '#nested-em span': 3,
        '#quote-p': 4,
        '#media-figure': 5,
        '#scene-break': 6,
        '#section-heading': 7,
        '#ornament-section': 8,
      },
    );

    const chapterTwo = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <figure id="hero-image"><img src="hero.png" alt="" /></figure>
        <p id="after-hero">Page two chapter body text</p>
      </body></html>`,
      1,
      {
        '#hero-image': 1,
        '#after-hero': 2,
      },
    );

    const chapterThree = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter three</p></body></html>`,
      2,
    );

    const chapterFour = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>Chapter four fallback</p></body></html>`,
      3,
    );

    createdContents = [chapterOne, chapterTwo, chapterThree, chapterFour];
    testState.sections = [
      { href: 'chapter-one.xhtml', index: 0, contents: chapterOne },
      { href: 'chapter-two.xhtml', index: 1, contents: chapterTwo },
      { href: 'chapter-three.xhtml', index: 2, contents: chapterThree },
      { href: 'chapter-four.xhtml', index: 3, contents: chapterFour },
    ];
  });

  afterEach(() => {
    for (const contents of createdContents) {
      contents.destroy();
    }
    createdContents = [];
    testState.sections = [];
    if (originalRangeRect) {
      Range.prototype.getBoundingClientRect = originalRangeRect;
    } else {
      Reflect.deleteProperty(Range.prototype, 'getBoundingClientRect');
    }
  });

  it.each([
    {
      label: '<p>',
      xpath: '//body/DocFragment[1]/body/section[1]/p[2]',
      expectedPage: 2,
      expectedTextStep: true,
    },
    {
      label: '<p> wrapping <em>',
      xpath: '//body/DocFragment[1]/body/section[1]/p[3]',
      expectedPage: 3,
      expectedTextStep: true,
    },
    {
      label: '<em>',
      xpath: '//body/DocFragment[1]/body/section[1]/p[3]/em[1]',
      expectedPage: 3,
      expectedTextStep: true,
    },
    {
      label: '<blockquote>',
      xpath: '//body/DocFragment[1]/body/section[1]/blockquote[1]',
      expectedPage: 4,
      expectedTextStep: true,
    },
    {
      label: '<figure>',
      xpath: '//body/DocFragment[1]/body/section[1]/figure[1]',
      expectedPage: 5,
      expectedTextStep: false,
    },
    {
      label: '<hr>',
      xpath: '//body/DocFragment[1]/body/section[1]/hr[1]',
      expectedPage: 6,
      expectedTextStep: false,
    },
    {
      label: '<section> with nested text',
      xpath: '//body/DocFragment[1]/body/section[2]',
      expectedPage: 7,
      expectedTextStep: true,
    },
    {
      label: '<section> without text',
      xpath: '//body/DocFragment[1]/body/section[3]',
      expectedPage: 8,
      expectedTextStep: false,
    },
  ])(
    'restores multi-page chapters via displayServerLocation and Contents.locationOf for $label',
    async ({ xpath, expectedPage, expectedTextStep }) => {
      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      mockRendition.display.mockClear();

      const restored = await session.displayServerLocation(xpath);
      expect(restored).toBe(true);
      expect(mockRendition.display).toHaveBeenCalledTimes(2);
      expect(mockRendition.display).toHaveBeenNthCalledWith(1, 'chapter-one.xhtml');

      const cfi = mockRendition.display.mock.calls[1]?.[0] as string;
      expect(cfi).toMatch(/^epubcfi\(/);
      if (expectedTextStep) {
        expect(cfi).toMatch(/\/1:\d+\)$/);
      } else {
        expect(cfi).not.toContain('/1:0');
      }

      const chapterOneContents = testState.sections[0]!.contents;
      expect(chapterOneContents.range(cfi)).not.toBeNull();
      expect(await chapterOneContents.locationOf(cfi)).toEqual({
        left: (expectedPage - 1) * PAGE_WIDTH,
        top: 0,
      });
      expect(testState.displayedPage).toBe(expectedPage);

      session.destroy();
    },
  );

  it('restores multi-page XPath targets during open without falling back to serverPercentage', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/figure[1]',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(testState.activeSectionIndex).toBe(0);
    expect(testState.displayedPage).toBe(5);
    expect(mockRendition.display).not.toHaveBeenCalledWith('chapter-four.xhtml');
    session.destroy();
  });

  it('keeps /html/body chapter-root targets on page one without secondary CFI navigation', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[2]/body',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-two.xhtml');
    expect(testState.activeSectionIndex).toBe(1);
    expect(testState.displayedPage).toBe(1);

    mockRendition.display.mockClear();
    await expect(session.displayServerLocation('//body/DocFragment[2]/body/')).resolves.toBe(true);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-two.xhtml');
    expect(testState.displayedPage).toBe(1);

    session.destroy();
  });

  it('returns false for missing XPath nodes and falls back to serverPercentage during open', async () => {
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/p[99]',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(mockRendition.display).toHaveBeenLastCalledWith('chapter-four.xhtml');
    expect(testState.activeSectionIndex).toBe(3);

    mockRendition.display.mockClear();
    await expect(
      session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[99]'),
    ).resolves.toBe(false);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-one.xhtml');

    session.destroy();
  });

  it('returns false when contents.range(cfi) resolves to null and falls back to serverPercentage', async () => {
    const chapterOneContents = testState.sections[0]!.contents;
    const rangeSpy = vi
      .spyOn(chapterOneContents, 'range')
      .mockReturnValue(null as unknown as Range);

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/p[2]',
      0.85,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(rangeSpy).toHaveBeenCalledOnce();
    expect(mockRendition.display.mock.calls).toEqual([
      ['chapter-one.xhtml'],
      ['chapter-four.xhtml'],
    ]);
    expect(testState.activeSectionIndex).toBe(3);

    mockRendition.display.mockClear();
    await expect(
      session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[2]'),
    ).resolves.toBe(false);
    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-one.xhtml');

    session.destroy();
  });
});

describe('ReaderSession publisher formatting cascade', () => {
  it('preserves .scene-break and .epigraph styles when publisherStyles is true and overrides cleanly on toggle', async () => {
    const frame = document.createElement('iframe');
    document.body.appendChild(frame);
    const originalThemes = mockRendition.themes;
    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head><style>
        .scene-break { text-align: center; margin: 1.5em 0; }
        .epigraph { text-align: right; margin: 1.5em 2em; }
        .epigraph p { margin-bottom: 0.25em; }
      </style></head><body>
        <p id="body-copy">Ordinary paragraph</p>
        <p id="scene-break" class="scene-break">* * *</p>
        <blockquote class="epigraph"><p id="epigraph-line">Epigraph quote</p></blockquote>
      </body></html>`);
      chapterDoc.close();

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;
      mockRendition.location = { start: { cfi: 'epubcfi(/6/2!/4/2:0)' } };
      mockRendition.display.mockClear();

      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        null,
        null,
        defaultAppearance,
        vi.fn(),
        vi.fn(),
      );
      mockRendition.display.mockClear();

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

      expect(styleOf('body-copy').textAlign).toBe('start');
      expect(styleOf('body-copy').marginBottom).toBe('10.8px');
      expect(styleOf('scene-break').textAlign).toBe('center');
      expect(styleOf('scene-break').marginBottom).toBe('27px');
      expect(styleOf('epigraph-line').textAlign).toBe('right');
      expect(styleOf('epigraph-line').marginBottom).toBe('4.5px');

      session.applyAppearance({
        ...defaultAppearance,
        alignment: 'justify',
        publisherStyles: false,
      });

      expect(styleOf('body-copy').textAlign).toBe('justify');
      expect(styleOf('scene-break').textAlign).toBe('justify');
      expect(styleOf('scene-break').marginBottom).toBe('10.8px');
      expect(styleOf('epigraph-line').textAlign).toBe('justify');
      expect(styleOf('epigraph-line').marginBottom).toBe('10.8px');
      expect(mockRendition.display).toHaveBeenCalledWith('epubcfi(/6/2!/4/2:0)');

      mockRendition.display.mockClear();
      session.applyAppearance({
        ...defaultAppearance,
        alignment: 'justify',
        publisherStyles: true,
      });

      expect(chapterDoc.querySelectorAll('#epubjs-inserted-css-turnleaf')).toHaveLength(1);
      expect(styleOf('body-copy').textAlign).toBe('justify');
      expect(styleOf('scene-break').textAlign).toBe('center');
      expect(styleOf('scene-break').marginBottom).toBe('27px');
      expect(styleOf('epigraph-line').textAlign).toBe('right');
      expect(styleOf('epigraph-line').marginBottom).toBe('4.5px');
      expect(mockRendition.display).toHaveBeenCalledWith('epubcfi(/6/2!/4/2:0)');

      session.destroy();
    } finally {
      mockRendition.themes = originalThemes;
      mockRendition.location = undefined;
      testState.sections = [];
      frame.remove();
    }
  });

  it('strips author !important color flags, preserves #epubjs-inserted-css-turnleaf, and enforces >= 4.5:1 dark contrast across all 23 themes', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { cssColorToHex, skeletonThemes } = await import('../themes/themes');
    const { sanitizeEpubDocument } = await import('./session');

    const parseHex = (hex: string): [number, number, number] => {
      const value = Number.parseInt(hex.slice(1), 16);
      return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
    };
    const toLinear = (byte: number): number => {
      const s = byte / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = parseHex(hex);
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };
    const contrastRatio = (fgHex: string, bgHex: string): number => {
      const l1 = luminance(fgHex);
      const l2 = luminance(bgHex);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const parseRgba = (css: string): { hex: string; alpha: number } => {
      const normalized = css.trim().toLowerCase();
      if (!normalized || normalized === 'transparent') return { hex: '#000000', alpha: 0 };
      const rgbaMatch = normalized.match(
        /^rgba\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9.]+)\s*\)$/,
      );
      if (rgbaMatch) {
        const hex = cssColorToHex(`rgb(${rgbaMatch[1]}, ${rgbaMatch[2]}, ${rgbaMatch[3]})`)!;
        return { hex, alpha: Number(rgbaMatch[4]) };
      }
      return { hex: cssColorToHex(normalized) ?? '#000000', alpha: 1 };
    };
    const compositeHex = (fgHex: string, alpha: number, bgHex: string): string => {
      const [fr, fg, fb] = parseHex(fgHex);
      const [br, bg, bb] = parseHex(bgHex);
      const byte = (v: number) =>
        Math.max(0, Math.min(255, Math.round(v)))
          .toString(16)
          .padStart(2, '0');
      return `#${byte(fr * alpha + br * (1 - alpha))}${byte(fg * alpha + bg * (1 - alpha))}${byte(fb * alpha + bb * (1 - alpha))}`;
    };

    const viewport = document.createElement('div');
    const frame = document.createElement('iframe');
    viewport.appendChild(frame);
    document.body.appendChild(viewport);
    const originalThemes = mockRendition.themes;
    const prevDatasetTheme = document.documentElement.dataset.theme;
    const rootStyle = document.documentElement.style;

    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head><style id="author-style">
        h2 { color: #111111 !important; }
        .callout { background-color: #f4f4f4 !important; color: #222222 !important; border-color: rgb(12, 34, 56) !important; }
        td, th { background: #efefef !important; color: #1a1a1a !important; }
        a, a span { color: #002244 !important; text-decoration: none; }
      </style></head><body>
        <h2 id="chapter-heading">Chapter Heading</h2>
        <div id="callout-box" class="callout"><p id="callout-copy">Callout body</p></div>
        <p><span id="inline-styled" style="color: #101010 !important; background: #fafafa !important; font-weight: 700 !important;">Inline span</span></p>
        <blockquote id="quote-callout" style="background-color: #f4f4f4 !important;"><p id="quote-copy">Quote text</p></blockquote>
        <aside id="aside-callout"><p>Aside note</p></aside>
        <pre id="code-callout">const x = 1;</pre>
        <table><thead><tr><th id="table-head">Heading</th></tr></thead><tbody><tr><td id="table-cell">Cell</td></tr></tbody></table>
        <p><a id="chapter-link" href="#fn1"><span id="link-span" style="color: #001122 !important;">Footnote 1</span></a></p>
        <svg id="diagram" viewBox="0 0 10 10"><rect id="diagram-rect" width="10" height="10" style="color: rgb(200, 10, 20) !important; background-color: rgb(10, 200, 30) !important;" fill="#ff0000" /></svg>
        <img id="chapter-img" src="diagram.png" alt="Diagram" style="background-color: rgb(240, 240, 240);" />
      </body></html>`);
      chapterDoc.close();

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realThemes = new Rendition(new Book(), {})
        .themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const applyThemeCssVars = (theme: string) => {
        const cssPath =
          theme === 'eink'
            ? join(process.cwd(), 'src/lib/themes/eink.css')
            : join(process.cwd(), 'node_modules/@skeletonlabs/skeleton/src/themes', `${theme}.css`);
        const css = readFileSync(cssPath, 'utf8');
        document.documentElement.dataset.theme = theme;
        for (const token of [
          '--color-surface-50',
          '--color-surface-950',
          '--color-primary-300',
          '--color-primary-700',
          '--color-primary-200',
          '--color-primary-800',
        ]) {
          const match = css.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
          rootStyle.setProperty(token, match?.[1]?.trim() ?? '');
        }
      };

      applyThemeCssVars('fennec');
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

      // Sanitize after theme injection (matching epub.js hook order) to verify #epubjs-inserted-css-turnleaf survives intact.
      await sanitizeEpubDocument(chapterDoc);

      const authorCss = chapterDoc.getElementById('author-style')!.textContent ?? '';
      expect(authorCss).not.toMatch(
        /(?:^|[;{]\s*)(?:color|background(?:-color)?)\s*:[^;{}]*!important/i,
      );
      expect(authorCss).toContain('border-color: rgb(12, 34, 56) !important');
      expect(chapterDoc.getElementById('inline-styled')!.getAttribute('style')).toContain(
        'font-weight: 700 !important',
      );
      expect(chapterDoc.getElementById('inline-styled')!.getAttribute('style')).not.toMatch(
        /(?:color|background)\s*:[^;]*!important/i,
      );

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

      // Light mode with publisherStyles: true preserves author colors on headings/callouts/spans while clamping links.
      expect(cssColorToHex(styleOf('callout-box').backgroundColor)).toBe('#f4f4f4');
      expect(cssColorToHex(styleOf('chapter-heading').color)).toBe('#111111');
      const lightBgHex = cssColorToHex(rootStyle.getPropertyValue('--color-surface-50'))!;
      expect(
        contrastRatio(cssColorToHex(styleOf('chapter-link').color)!, lightBgHex),
      ).toBeGreaterThanOrEqual(4.5);
      expect(
        contrastRatio(cssColorToHex(styleOf('link-span').color)!, lightBgHex),
      ).toBeGreaterThanOrEqual(4.5);

      // Light mode with publisherStyles: false resets descendant colors and clears author callout backgrounds.
      session.applyAppearance({ ...defaultAppearance, mode: 'light', publisherStyles: false });
      expect(parseRgba(styleOf('callout-box').backgroundColor).alpha).toBe(0);
      expect(parseRgba(styleOf('inline-styled').backgroundColor).alpha).toBe(0);
      expect(
        contrastRatio(cssColorToHex(styleOf('callout-copy').color)!, lightBgHex),
      ).toBeGreaterThanOrEqual(4.5);

      // Dark mode across all 23 themes guarantees >= 4.5:1 contrast for text, callouts, and links.
      for (const theme of skeletonThemes) {
        applyThemeCssVars(theme);
        session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: true });

        const viewportBgHex = cssColorToHex(
          viewport.style.backgroundColor || viewport.style.background,
        )!;
        expect(viewportBgHex).toMatch(/^#[0-9a-f]{6}$/);
        expect(
          parseRgba(
            frame.contentWindow!.getComputedStyle(chapterDoc.documentElement).backgroundColor,
          ).alpha,
        ).toBe(0);
        expect(
          parseRgba(frame.contentWindow!.getComputedStyle(chapterDoc.body).backgroundColor).alpha,
        ).toBe(0);

        for (const id of ['chapter-heading', 'callout-copy', 'inline-styled', 'table-cell']) {
          const elBg = parseRgba(styleOf(id).backgroundColor);
          expect(elBg.alpha, `${theme} ${id} background should be transparent`).toBe(0);
          const fgHex = cssColorToHex(styleOf(id).color)!;
          expect(
            contrastRatio(fgHex, viewportBgHex),
            `${theme} ${id} contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }
        expect(parseRgba(styleOf('callout-box').backgroundColor).alpha).toBe(0);

        for (const calloutId of ['quote-callout', 'aside-callout', 'code-callout', 'table-head']) {
          const tint = parseRgba(styleOf(calloutId).backgroundColor);
          expect(tint.alpha, `${theme} ${calloutId} tint alpha`).toBeGreaterThan(0);
          expect(tint.alpha, `${theme} ${calloutId} tint stays translucent`).toBeLessThan(0.25);
          const compositedCalloutBg = compositeHex(tint.hex, tint.alpha, viewportBgHex);
          const fgHex = cssColorToHex(styleOf(calloutId).color)!;
          expect(
            contrastRatio(fgHex, compositedCalloutBg),
            `${theme} ${calloutId} text contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }

        const linkHex = cssColorToHex(styleOf('chapter-link').color)!;
        const linkSpanHex = cssColorToHex(styleOf('link-span').color)!;
        expect(linkSpanHex).toBe(linkHex);
        expect(contrastRatio(linkHex, viewportBgHex), `${theme} dark link`).toBeGreaterThanOrEqual(
          4.5,
        );
        if (theme === 'eink') {
          expect(
            styleOf('chapter-link').textDecorationLine || styleOf('chapter-link').textDecoration,
          ).toContain('underline');
        }

        // Media and SVG descendants remain untouched by color resets.
        expect(cssColorToHex(styleOf('diagram-rect').color)).toBe('#c80a14');
        expect(cssColorToHex(styleOf('diagram-rect').backgroundColor)).toBe('#0ac81e');
        expect(cssColorToHex(styleOf('chapter-img').backgroundColor)).toBe('#f0f0f0');
      }

      // Dark mode with publisherStyles: false clears translucent tints on blockquote, aside, pre, and th.
      session.applyAppearance({ ...defaultAppearance, mode: 'dark', publisherStyles: false });
      for (const calloutId of ['quote-callout', 'aside-callout', 'code-callout', 'table-head']) {
        expect(parseRgba(styleOf(calloutId).backgroundColor).alpha).toBe(0);
      }

      session.destroy();
    } finally {
      mockRendition.themes = originalThemes;
      testState.sections = [];
      for (const token of [
        '--color-surface-50',
        '--color-surface-950',
        '--color-primary-300',
        '--color-primary-700',
        '--color-primary-200',
        '--color-primary-800',
      ]) {
        rootStyle.removeProperty(token);
      }
      if (prevDatasetTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = prevDatasetTheme;
      }
      viewport.remove();
    }
  });

  it('mounts marks-pane SVG highlights as mode-aware underlays with >= 4.5:1 contrast across all 23 themes', async () => {
    const { readFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { cssColorToHex, skeletonThemes } = await import('../themes/themes');

    const parseHex = (hex: string): [number, number, number] => {
      const value = Number.parseInt(hex.slice(1), 16);
      return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
    };
    const toLinear = (byte: number): number => {
      const s = byte / 255;
      return s <= 0.04045 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    };
    const luminance = (hex: string): number => {
      const [r, g, b] = parseHex(hex);
      return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
    };
    const contrastRatio = (fgHex: string, bgHex: string): number => {
      const l1 = luminance(fgHex);
      const l2 = luminance(bgHex);
      return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
    };
    const compositeHex = (fgHex: string, alpha: number, bgHex: string): string => {
      const [fr, fg, fb] = parseHex(fgHex);
      const [br, bg, bb] = parseHex(bgHex);
      const byte = (v: number) =>
        Math.max(0, Math.min(255, Math.round(v)))
          .toString(16)
          .padStart(2, '0');
      return `#${byte(fr * alpha + br * (1 - alpha))}${byte(fg * alpha + bg * (1 - alpha))}${byte(fb * alpha + bb * (1 - alpha))}`;
    };

    const viewport = document.createElement('div');
    const epubContainer = document.createElement('div');
    epubContainer.className = 'epub-container';
    const realRendition = new Rendition(new Book(), {});
    const IframeViewClass = (
      realRendition as unknown as {
        requireView: (name: string) => new (section: { index: number }) => {
          element: HTMLElement;
          iframe: HTMLIFrameElement;
          contents: Contents;
          index: number;
        };
      }
    ).requireView('iframe');
    const view = new IframeViewClass({ index: 0 });
    const epubView = view.element;
    const frame = document.createElement('iframe');
    view.iframe = frame;
    epubView.appendChild(frame);
    epubContainer.appendChild(epubView);
    viewport.appendChild(epubContainer);
    document.body.appendChild(viewport);
    vi.spyOn(epubView, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));
    vi.spyOn(frame, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 300, 400));

    const originalThemes = mockRendition.themes;
    const originalAnnotations = mockRendition.annotations;
    const prevDatasetTheme = document.documentElement.dataset.theme;
    const rootStyle = document.documentElement.style;

    try {
      const chapterDoc = frame.contentDocument!;
      chapterDoc.open();
      chapterDoc.write(`<!doctype html><html><head></head><body>
        <p id="hl-para">Highlighted reading passage with <a id="hl-link" href="#note">inline link</a>.</p>
      </body></html>`);
      chapterDoc.close();

      const hlPara = chapterDoc.getElementById('hl-para')!;
      const hlRange = chapterDoc.createRange();
      hlRange.selectNodeContents(hlPara);
      const highlightBox = new DOMRect(16, 24, 240, 22);
      hlRange.getClientRects = () => [highlightBox] as unknown as DOMRectList;
      hlRange.getBoundingClientRect = () => highlightBox;

      const contents = Object.assign(Object.create(Contents.prototype) as Contents, {
        document: chapterDoc,
        content: chapterDoc.body,
        range: () => hlRange,
        locationOf: vi.fn(async () => ({ left: 0, top: 0 })),
      });
      view.contents = contents;
      testState.activeSectionIndex = 0;
      testState.sections = [{ href: 'chapter-one.xhtml', index: 0, contents }];

      const realAnnotations =
        realRendition.annotations as unknown as typeof mockRendition.annotations & {
          rendition: unknown;
        };
      realAnnotations.rendition = { views: () => [view] };
      mockRendition.annotations = realAnnotations;

      const realThemes = realRendition.themes as unknown as typeof mockRendition.themes & {
        rendition: unknown;
      };
      realThemes.rendition = mockRendition;
      mockRendition.themes = realThemes;

      const applyThemeCssVars = (theme: string) => {
        const cssPath =
          theme === 'eink'
            ? join(process.cwd(), 'src/lib/themes/eink.css')
            : join(process.cwd(), 'node_modules/@skeletonlabs/skeleton/src/themes', `${theme}.css`);
        const css = readFileSync(cssPath, 'utf8');
        document.documentElement.dataset.theme = theme;
        for (const token of [
          '--color-surface-50',
          '--color-surface-950',
          '--color-primary-300',
          '--color-primary-700',
          '--color-primary-200',
          '--color-primary-800',
        ]) {
          const match = css.match(new RegExp(`${token}\\s*:\\s*([^;]+);`));
          rootStyle.setProperty(token, match?.[1]?.trim() ?? '');
        }
      };

      applyThemeCssVars('fennec');
      const session = new ReaderSession('book.epub');
      await session.open(viewport, null, null, null, defaultAppearance, vi.fn(), vi.fn());

      // Spine pos 0 -> /6/2!... matches view.index === 0 in epubjs Annotations.
      const cfi = 'epubcfi(/6/2[section-1]!/4/2/1:0,/1:0,/1:28)';
      session.updateHighlights([{ cfi }]);

      const svgEl = epubView.querySelector('svg')!;
      expect(svgEl).not.toBeNull();
      expect(svgEl.style.zIndex).toBe('0');
      expect(frame.style.position).toBe('relative');
      expect(frame.style.zIndex).toBe('1');
      expect(frame.style.backgroundColor).toBe('transparent');

      // Verify marks-pane mouse proxying still reaches the underlying SVG highlight group.
      const initialGroup = epubView.querySelector('g.turnleaf-highlight')!;
      vi.spyOn(initialGroup, 'getBoundingClientRect').mockReturnValue(highlightBox);
      vi.spyOn(initialGroup.firstElementChild!, 'getBoundingClientRect').mockReturnValue(
        highlightBox,
      );
      let proxiedClicks = 0;
      initialGroup.addEventListener('click', () => {
        proxiedClicks += 1;
      });
      chapterDoc.dispatchEvent(
        new MouseEvent('click', { clientX: 40, clientY: 30, bubbles: true }),
      );
      expect(proxiedClicks).toBe(1);

      const styleOf = (id: string) =>
        frame.contentWindow!.getComputedStyle(chapterDoc.getElementById(id)!);

      for (const theme of skeletonThemes) {
        applyThemeCssVars(theme);
        for (const mode of ['light', 'dark'] as const) {
          session.applyAppearance({ ...defaultAppearance, mode, publisherStyles: true });
          const group = epubView.querySelector('g.turnleaf-highlight')!;
          const fill = group.getAttribute('fill')!;
          const opacity = Number(group.getAttribute('fill-opacity'));

          if (theme === 'eink') {
            const [r, g, b] = parseHex(fill);
            expect(r).toBe(g);
            expect(g).toBe(b);
          } else {
            expect(fill).toBe('#facc15');
            expect(opacity).toBe(mode === 'dark' ? 0.18 : 0.35);
          }

          const viewportBgHex = cssColorToHex(
            viewport.style.backgroundColor || viewport.style.background,
          )!;
          // Underlay compositing: highlight SVG paints over viewport background, untinted text paints on top.
          const highlightBgHex = compositeHex(fill, opacity, viewportBgHex);
          const textHex = cssColorToHex(styleOf('hl-para').color)!;
          const linkHex = cssColorToHex(styleOf('hl-link').color)!;

          expect(
            contrastRatio(textHex, highlightBgHex),
            `${theme} ${mode} highlighted text contrast`,
          ).toBeGreaterThanOrEqual(4.5);
          expect(
            contrastRatio(linkHex, highlightBgHex),
            `${theme} ${mode} highlighted link contrast`,
          ).toBeGreaterThanOrEqual(4.5);
        }
      }

      session.destroy();
    } finally {
      mockRendition.themes = originalThemes;
      mockRendition.annotations = originalAnnotations;
      testState.sections = [];
      for (const token of [
        '--color-surface-50',
        '--color-surface-950',
        '--color-primary-300',
        '--color-primary-700',
        '--color-primary-200',
        '--color-primary-800',
      ]) {
        rootStyle.removeProperty(token);
      }
      if (prevDatasetTheme === undefined) {
        delete document.documentElement.dataset.theme;
      } else {
        document.documentElement.dataset.theme = prevDatasetTheme;
      }
      viewport.remove();
    }
  });
});
