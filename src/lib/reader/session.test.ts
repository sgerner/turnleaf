// @vitest-environment jsdom

import type { Contents as EpubContents } from 'epubjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defaultAppearance } from './appearance';
import {
  kavitaXPathSteps,
  parseKavitaXPath,
  resolveContentXPath,
  toKavitaXPath,
} from './kavita-xpath';

const PAGE_WIDTH = 300;
const NON_RENDERED_TEST_TAGS = new Set([
  'title',
  'desc',
  'metadata',
  'defs',
  'symbol',
  'style',
  'script',
  'template',
]);

type MockSectionEntry = {
  href: string;
  index: number;
  contents: EpubContents;
  totalPages?: number;
  spineContents?: Element | undefined;
  spineDocument?: Document | undefined;
  load?: (request: (url: string) => Promise<Document>) => Promise<Element>;
  unload?: () => void;
};

const { testState, mockBook, mockRendition } = vi.hoisted(() => {
  const state = {
    sections: [] as MockSectionEntry[],
    activeSectionIndex: -1,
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
    getRange: vi.fn((cfi: string) => {
      const active = state.sections[state.activeSectionIndex];
      if (!active) throw new Error('No active section');
      const range = active.contents.range(cfi);
      if (!range) throw new Error(`Unresolved CFI: ${cfi}`);
      return range;
    }),
    currentLocation: vi.fn(() => {
      const active = state.sections[state.activeSectionIndex];
      if (!active) return undefined;
      return {
        start: {
          cfi: `epubcfi(/6/${(active.index + 1) * 2}!/4)`,
          href: active.href,
          index: active.index,
          percentage: 0,
          displayed: {
            page: state.displayedPage,
            total: active.totalPages ?? 1,
          },
        },
      };
    }),
    next: vi.fn(async () => {
      const active = state.sections[state.activeSectionIndex];
      if (!active) return;
      const total = active.totalPages ?? 1;
      if (state.displayedPage < total) {
        state.displayedPage += 1;
      } else if (state.activeSectionIndex + 1 < state.sections.length) {
        state.activeSectionIndex += 1;
        state.displayedPage = 1;
      }
    }),
    display: vi.fn(async (target?: string) => {
      if (!target) {
        state.activeSectionIndex = 0;
        state.displayedPage = 1;
        return;
      }
      if (target.startsWith('epubcfi(')) {
        const spineMatch = target.match(/^epubcfi\(\/6\/(\d+)/);
        if (spineMatch?.[1]) {
          const targetSectionIndex = Number(spineMatch[1]) / 2 - 1;
          if (state.sections[targetSectionIndex]) {
            state.activeSectionIndex = targetSectionIndex;
          }
        }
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
    load: vi.fn(async (url: string) => {
      const found = state.sections.find((section) => section.href === url);
      if (!found) throw new Error(`Unknown section url: ${url}`);
      return found.contents.document;
    }),
    spine: {
      each: vi.fn((visit: (section: Record<string, unknown>) => void) => {
        for (const section of state.sections) {
          visit({
            href: section.href,
            index: section.index,
            get contents() {
              return section.spineContents;
            },
            get document() {
              return section.spineDocument;
            },
            load:
              section.load ??
              (async (request: (url: string) => Promise<Document>) => {
                if (!section.spineContents) {
                  const xml = await request(section.href);
                  section.spineDocument = xml;
                  section.spineContents = xml.documentElement;
                }
                return section.spineContents;
              }),
            unload:
              section.unload ??
              (() => {
                section.spineContents = undefined;
                section.spineDocument = undefined;
              }),
          });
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

  it('parses, compares, and resolves singleton steps and direct text()[k] steps consistently', () => {
    expect(parseKavitaXPath('//body/DocFragment[1]/body/div/p[2]')).toEqual({
      spineIndex: 0,
      contentXPath: '/html/body/div/p[2]',
    });
    expect(kavitaXPathSteps('//body/DocFragment[1]/body/div/p[2]')).toEqual([
      { tag: 'DocFragment', index: 1 },
      { tag: 'div', index: 1 },
      { tag: 'p', index: 2 },
    ]);
    expect(parseKavitaXPath('//body/DocFragment[1]/body/text()[2]')).toEqual({
      spineIndex: 0,
      contentXPath: '/html/body/text()[2]',
    });
    expect(kavitaXPathSteps('//body/DocFragment[1]/body/text()[2]')).toEqual([
      { tag: 'DocFragment', index: 1 },
      { tag: 'text()', index: 2 },
    ]);
    expect(parseKavitaXPath('//body/DocFragment[1]/body/text()[1]/p[1]')).toBeNull();
    expect(kavitaXPathSteps('//body/DocFragment[1]/body/text()[1]/p[1]')).toBeNull();
    expect(parseKavitaXPath('//body/DocFragment[1]/body/p[0]')).toBeNull();

    const doc = new DOMParser().parseFromString(
      '<html xmlns="http://www.w3.org/1999/xhtml"><body>First line<br/><div><p>first para</p><p>second para</p></div>Third line</body></html>',
      'application/xhtml+xml',
    );
    expect(resolveContentXPath(doc, '/html/body/div/p[2]')?.textContent).toBe('second para');
    const resolvedText = resolveContentXPath(doc, '/html/body/text()[2]');
    expect(resolvedText?.nodeType).toBe(Node.TEXT_NODE);
    expect(resolvedText?.textContent).toBe('Third line');
  });
});

describe('ReaderSession XPath restoration', () => {
  const originalRangeRect = Range.prototype.getBoundingClientRect;
  let createdContents: EpubContents[] = [];

  beforeEach(() => {
    vi.clearAllMocks();
    testState.activeSectionIndex = -1;
    testState.displayedPage = 1;
    Range.prototype.getBoundingClientRect = function (this: Range): DOMRect {
      const startElement =
        this.startContainer.nodeType === Node.ELEMENT_NODE
          ? (this.startContainer as Element)
          : this.startContainer.parentElement;
      for (let ancestor = startElement; ancestor; ancestor = ancestor.parentElement) {
        const tag = (ancestor.localName || ancestor.tagName).toLowerCase();
        if (
          NON_RENDERED_TEST_TAGS.has(tag) ||
          ancestor.hasAttribute('hidden') ||
          /\bdisplay\s*:\s*none\b/i.test(ancestor.getAttribute('style') ?? '')
        ) {
          return new DOMRect(0, 0, 0, 0);
        }
        const view = ancestor.ownerDocument?.defaultView;
        if (typeof view?.getComputedStyle === 'function') {
          try {
            if (view.getComputedStyle(ancestor).display === 'none') {
              return new DOMRect(0, 0, 0, 0);
            }
          } catch {
            // Ignore detached XML nodes.
          }
        }
      }

      if (
        this.startContainer.nodeType === Node.TEXT_NODE &&
        this.startContainer.parentElement?.localName.toLowerCase() === 'body'
      ) {
        const textNode = this.startContainer as Text;
        const sibling = textNode.nextElementSibling ?? textNode.previousElementSibling;
        if (sibling) {
          const siblingRect = sibling.getBoundingClientRect();
          if (siblingRect.width > 0 || siblingRect.height > 0 || siblingRect.left > 0) {
            return siblingRect;
          }
        }
      }

      for (let current = startElement; current; current = current.parentElement) {
        const rect = current.getBoundingClientRect();
        if (rect.width > 0 || rect.height > 0 || rect.left > 0 || rect.top > 0) {
          return rect;
        }
      }
      return new DOMRect(0, 0, 0, 0);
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
      { href: 'chapter-one.xhtml', index: 0, contents: chapterOne, totalPages: 8 },
      { href: 'chapter-two.xhtml', index: 1, contents: chapterTwo, totalPages: 2 },
      { href: 'chapter-three.xhtml', index: 2, contents: chapterThree, totalPages: 1 },
      { href: 'chapter-four.xhtml', index: 3, contents: chapterFour, totalPages: 1 },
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

  it('preflights missing XPath nodes without unloading the active chapter and falls back to serverPercentage during open', async () => {
    const chapterOneEntry = testState.sections[0]!;
    const unloadSpy = vi.fn(() => {
      chapterOneEntry.spineContents = undefined;
      chapterOneEntry.spineDocument = undefined;
    });
    chapterOneEntry.unload = unloadSpy;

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

    expect(mockRendition.display).toHaveBeenCalledExactlyOnceWith('chapter-four.xhtml');
    expect(testState.activeSectionIndex).toBe(3);
    expect(unloadSpy).toHaveBeenCalledOnce();
    expect(chapterOneEntry.spineContents).toBeUndefined();

    mockRendition.display.mockClear();
    unloadSpy.mockClear();
    await expect(
      session.displayServerLocation('//body/DocFragment[1]/body/section[1]/p[99]'),
    ).resolves.toBe(false);
    expect(mockRendition.display).not.toHaveBeenCalled();
    expect(testState.activeSectionIndex).toBe(3);
    expect(unloadSpy).toHaveBeenCalledOnce();
    expect(chapterOneEntry.spineContents).toBeUndefined();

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

  it('verifies zero-rect SVG <title>/<desc> ranges and restores accessible SVG figures to page 7 instead of page 1', async () => {
    const svgChapter = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:svg="http://www.w3.org/2000/svg"><body>
        <section id="illustrated">
          <p id="lead">Opening text</p>
          <figure id="map-figure">
            <svg viewBox="0 0 200 200">
              <title>World Map</title>
              <desc>Detailed continent outline</desc>
              <metadata>Author metadata</metadata>
              <defs><text>Hidden definition label</text></defs>
              <symbol id="icon"><text>Symbol text</text></symbol>
              <rect width="200" height="200" />
            </svg>
          </figure>
        </section>
      </body></html>`,
      0,
      {
        '#lead': 1,
        '#map-figure': 7,
      },
    );
    createdContents.push(svgChapter);
    testState.sections[0] = {
      href: 'chapter-one.xhtml',
      index: 0,
      contents: svgChapter,
      totalPages: 8,
    };

    // Verify the test shim enforces real zero-rect behavior on SVG <title> and <desc> text ranges
    const titleText = svgChapter.document.querySelector('title')!.firstChild!;
    const titleRange = svgChapter.document.createRange();
    titleRange.setStart(titleText, 0);
    titleRange.setEnd(titleText, 5);
    expect(titleRange.getBoundingClientRect().left).toBe(0);
    expect(titleRange.getBoundingClientRect().width).toBe(0);

    const descText = svgChapter.document.querySelector('desc')!.firstChild!;
    const descRange = svgChapter.document.createRange();
    descRange.selectNodeContents(descText);
    expect(descRange.getBoundingClientRect().left).toBe(0);

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/figure[1]',
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(testState.activeSectionIndex).toBe(0);
    expect(testState.displayedPage).toBe(7);
    session.destroy();
  });

  it('skips <style>, <script>, <template>, [hidden], and display: none nodes when selecting CFI anchors', async () => {
    const hiddenChapter = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>
        <div id="wrapper">
          <style>.hidden { display: none; }</style>
          <script>const ignored = "script text";</script>
          <template><span>Template text</span></template>
          <p hidden="hidden">Hidden attribute text</p>
          <p style="display: none">Inline display none text</p>
          <p id="visible-copy">Rendered fifth-page copy</p>
        </div>
        <div id="only-hidden" hidden="hidden"><p>Completely hidden target</p></div>
      </body></html>`,
      0,
      {
        '#visible-copy': 5,
        '#only-hidden': 6,
      },
    );
    createdContents.push(hiddenChapter);
    testState.sections[0] = {
      href: 'chapter-one.xhtml',
      index: 0,
      contents: hiddenChapter,
      totalPages: 6,
    };

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/div/p[3]',
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );
    expect(testState.displayedPage).toBe(5);

    await expect(session.displayServerLocation('//body/DocFragment[1]/body/div[1]')).resolves.toBe(
      true,
    );
    expect(testState.displayedPage).toBe(5);

    mockRendition.display.mockClear();
    await expect(session.displayServerLocation('//body/DocFragment[1]/body/div[2]')).resolves.toBe(
      false,
    );
    expect(mockRendition.display).not.toHaveBeenCalled();
    expect(testState.displayedPage).toBe(5);

    session.destroy();
  });

  it('exports indexed text()[k] and br[k] steps for direct <body> prose and round-trips to the matching page', async () => {
    const verseChapter = createSectionContents(
      `<html xmlns="http://www.w3.org/1999/xhtml"><body>First stanza line<br id="br-1"/>Middle stanza line<br id="br-2"/>Sixth page stanza line<br id="br-3"/></body></html>`,
      0,
      {
        '#br-1': 1,
        '#br-2': 3,
        '#br-3': 6,
      },
    );
    createdContents.push(verseChapter);
    testState.sections[0] = {
      href: 'chapter-one.xhtml',
      index: 0,
      contents: verseChapter,
      totalPages: 6,
    };

    const reportedLocations: Array<{ cfi: string; xpath: string | null }> = [];
    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      null,
      null,
      defaultAppearance,
      (loc) => reportedLocations.push({ cfi: loc.cfi, xpath: loc.xpath }),
      vi.fn(),
    );

    const relocatedListener = mockRendition.on.mock.calls.find(
      ([event]) => event === 'relocated',
    )?.[1] as (loc: unknown) => void;

    // Emit relocated for direct body text node on page 6
    const sixthPageText = verseChapter.document.body.childNodes[4] as Text;
    const textRange = verseChapter.document.createRange();
    textRange.setStart(sixthPageText, 0);
    textRange.collapse(true);
    const sixthPageTextCfi = verseChapter.cfiFromRange(textRange);

    relocatedListener({
      start: {
        cfi: sixthPageTextCfi,
        href: 'chapter-one.xhtml',
        index: 0,
        percentage: 0.8,
        displayed: { page: 6, total: 6 },
      },
    });
    const exportedTextXPath = reportedLocations.at(-1)?.xpath ?? null;
    expect(exportedTextXPath).toBe('//body/DocFragment[1]/body/text()[3]');

    // Emit relocated for direct body <br> element on page 3
    const middleBr = verseChapter.document.getElementById('br-2')!;
    const brCfi = verseChapter.cfiFromNode(middleBr);
    relocatedListener({
      start: {
        cfi: brCfi,
        href: 'chapter-one.xhtml',
        index: 0,
        percentage: 0.4,
        displayed: { page: 3, total: 6 },
      },
    });
    const exportedBrXPath = reportedLocations.at(-1)?.xpath ?? null;
    expect(exportedBrXPath).toBe('//body/DocFragment[1]/body/br[2]');

    // Round-trip both exported XPaths back to their exact pages
    await expect(session.displayServerLocation(exportedTextXPath!)).resolves.toBe(true);
    expect(testState.displayedPage).toBe(6);

    await expect(session.displayServerLocation(exportedBrXPath!)).resolves.toBe(true);
    expect(testState.displayedPage).toBe(3);

    session.destroy();
  });

  it('paginates to the proportional intra-chapter page when restoring from serverPercentage', async () => {
    const session = new ReaderSession('book.epub');
    // 4 sections; percentage = 0.125 => scaled = 0.5 => section 0, intra = 0.5 => page 5 of 8
    await session.open(
      document.createElement('div'),
      null,
      null,
      0.125,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
    );

    expect(testState.activeSectionIndex).toBe(0);
    expect(testState.displayedPage).toBe(5);

    // percentage = 0.375 => scaled = 1.5 => section 1, intra = 0.5 => page 2 of 2
    await expect(session.displayServerPercentage(0.375)).resolves.toBe(true);
    expect(testState.activeSectionIndex).toBe(1);
    expect(testState.displayedPage).toBe(2);

    session.destroy();
  });

  it('falls back to fallbackCfi when a chapter-1 remote XPath fails and serverPercentage is null', async () => {
    const chapterTwoContents = testState.sections[1]!.contents;
    const afterHero = chapterTwoContents.document.getElementById('after-hero')!.firstChild!;
    const localRange = chapterTwoContents.document.createRange();
    localRange.setStart(afterHero, 0);
    localRange.collapse(true);
    const fallbackCfi = chapterTwoContents.cfiFromRange(localRange);

    const session = new ReaderSession('book.epub');
    await session.open(
      document.createElement('div'),
      null,
      '//body/DocFragment[1]/body/section[1]/p[99]',
      null,
      defaultAppearance,
      vi.fn(),
      vi.fn(),
      undefined,
      undefined,
      fallbackCfi,
    );

    expect(session.didRestoreFallbackCfi()).toBe(true);
    expect(testState.activeSectionIndex).toBe(1);
    expect(testState.displayedPage).toBe(2);
    session.destroy();
  });

  it('suppresses intermediate section-root relocated events during displayXPath and reports the validated element CFI', async () => {
    const reported: Array<{ cfi: string; xpath: string | null; origin: string }> = [];
    const originalDisplay = mockRendition.display.getMockImplementation()!;
    mockRendition.display.mockImplementation(async (target?: string) => {
      await originalDisplay(target);
      const listener = mockRendition.on.mock.calls.find(([event]) => event === 'relocated')?.[1] as
        ((loc: unknown) => void) | undefined;
      if (!listener) return;
      if (target === 'chapter-one.xhtml') {
        listener({
          start: {
            cfi: 'epubcfi(/6/2!/4/2[main]/2[opening]/1:0)',
            href: 'chapter-one.xhtml',
            index: 0,
            percentage: 0,
            displayed: { page: 1, total: 8 },
          },
        });
      } else if (target?.startsWith('epubcfi(')) {
        listener({
          start: {
            cfi: 'epubcfi(/6/2!/4/2[main]/2[opening]/1:0)',
            href: 'chapter-one.xhtml',
            index: 0,
            percentage: 0.5,
            displayed: { page: 5, total: 8 },
          },
        });
      }
    });

    try {
      const session = new ReaderSession('book.epub');
      await session.open(
        document.createElement('div'),
        null,
        '//body/DocFragment[1]/body/section[1]/figure[1]',
        null,
        defaultAppearance,
        (loc, origin) => reported.push({ cfi: loc.cfi, xpath: loc.xpath, origin }),
        vi.fn(),
      );

      expect(reported).toHaveLength(1);
      expect(reported[0]).toMatchObject({
        cfi: 'epubcfi(/6/2[section-1]!/2/2[main]/10[media-figure])',
        xpath: '//body/DocFragment[1]/body/section[1]/figure[1]',
        origin: 'restore',
      });
      session.destroy();
    } finally {
      mockRendition.display.mockImplementation(originalDisplay);
    }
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
});
