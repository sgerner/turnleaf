import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeThemeCssIncludes,
  applyReaderAppearance,
  startFixture,
  turnUntilChapter,
  visibleParagraph,
} from './android-reading-journey.mjs';

const fixtures = [];

afterEach(() => {
  while (fixtures.length > 0) {
    fixtures.pop()?.close();
  }
});

describe('Android reading journey fixture', () => {
  it('serves series covers as PNG with zero 404 responses and enforces the API key', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    const unauthorized = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/series-cover?seriesId=1`,
    );
    expect(unauthorized.status).toBe(401);

    const response = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/series-cover?seriesId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('image/png');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect(Array.from(bytes.slice(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(fixture.covers).toBe(1);
    expect(fixture.notFoundPaths).toEqual([]);
  });

  it('tracks cross-origin redirect isolation for cover and EPUB endpoints', async () => {
    const fixture = await startFixture({ crossOriginRedirects: true });
    fixtures.push(fixture);

    const coverRedirect = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Image/series-cover?seriesId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
        redirect: 'manual',
      },
    );
    expect(coverRedirect.status).toBe(302);
    expect(coverRedirect.headers.get('location')).toBe(
      `http://127.0.0.1:${fixture.foreignPort}/api/Image/series-cover?seriesId=1`,
    );

    const downloadRedirect = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
        redirect: 'manual',
      },
    );
    expect(downloadRedirect.status).toBe(302);
    expect(downloadRedirect.headers.get('location')).toBe(
      `http://127.0.0.1:${fixture.foreignPort}/api/Download/chapter?chapterId=1`,
    );
    expect(fixture.coverRedirects).toBe(1);
    expect(fixture.downloadRedirects).toBe(1);
    expect(fixture.foreignRequests).toEqual([]);
    expect(fixture.foreignAuthHeaders).toBe(0);

    await fetch(`http://127.0.0.1:${fixture.foreignPort}/probe`);
    expect(fixture.foreignRequests).toEqual(['/probe']);
    expect(fixture.foreignAuthHeaders).toBe(0);

    await fetch(`http://127.0.0.1:${fixture.foreignPort}/probe-auth`, {
      headers: { 'x-api-key': 'turnleaf-ci-only' },
    });
    expect(fixture.foreignRequests).toEqual(['/probe', '/probe-auth']);
    expect(fixture.foreignAuthHeaders).toBe(1);
  });

  it('turns across multiple pages in chapter 1 until chapter 2 is visible', async () => {
    let page = 0;
    const evaluate = vi.fn(async (expression) => {
      if (expression.includes("textContent === 'Chapter 2'")) {
        return page >= 2;
      }
      if (expression.includes('.reader-progress')) {
        return page * 25;
      }
      if (expression.includes('Next page')) {
        page += 1;
        return true;
      }
      return false;
    });

    await turnUntilChapter({ evaluate }, 2);
    expect(page).toBe(2);
  });

  it('serves configured remote XPath progress overrides and resets cleanly to uploaded progress', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    fixture.setRemoteProgress({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 0,
      bookScrollId: '//body/DocFragment[1]/body/p[4]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    });

    const initial = await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/get-progress`, {
      headers: { 'x-api-key': 'turnleaf-ci-only' },
    });
    expect(await initial.json()).toEqual({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 0,
      bookScrollId: '//body/DocFragment[1]/body/p[4]',
      lastModifiedUtc: '2026-09-01T00:00:00.000Z',
    });

    await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': 'turnleaf-ci-only',
      },
      body: JSON.stringify({
        libraryId: 1,
        seriesId: 1,
        volumeId: 1,
        chapterId: 1,
        pageNum: 1,
        bookScrollId: '//body/DocFragment[2]/body/p[2]',
      }),
    });

    fixture.setRemoteProgress(null);
    const reset = await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/get-progress`, {
      headers: { 'x-api-key': 'turnleaf-ci-only' },
    });
    expect(await reset.json()).toEqual({
      libraryId: 1,
      seriesId: 1,
      volumeId: 1,
      chapterId: 1,
      pageNum: 1,
      bookScrollId: '//body/DocFragment[2]/body/p[2]',
    });
  });

  it('applies coalesced #291 appearance controls and checks visible paragraphs and theme CSS', async () => {
    let controlsOpen = false;
    let panelOpen = false;
    let appliedFont = 18;
    let appliedMargin = 20;
    const evaluate = vi.fn(async (expression) => {
      if (expression === "Boolean(document.querySelector('#reader-appearance'))") {
        return panelOpen;
      }
      if (expression.includes('aria-controls') && expression.includes('reader-appearance')) {
        if (!controlsOpen) return false;
        panelOpen = true;
        return true;
      }
      if (expression.includes('Show reading controls')) {
        controlsOpen = true;
        return true;
      }
      if (expression.includes("setSlider('Text size'")) {
        appliedFont = 34;
        appliedMargin = 48;
        return true;
      }
      if (expression.includes('#epubjs-inserted-css-turnleaf')) {
        return expression.includes(`font-size: ${appliedFont}px !important;`);
      }
      if (expression.includes('--reader-margin')) {
        return expression.includes(`'${appliedMargin}px'`);
      }
      if (expression.includes('#reader-appearance button[title=')) {
        panelOpen = false;
        return true;
      }
      return false;
    });

    await applyReaderAppearance(
      { evaluate },
      {
        fontSizes: [24, 30, 34],
        lineHeight: 2.0,
        margin: 48,
        paragraphSpacing: 1.2,
        publisherStyles: false,
      },
    );

    expect(appliedFont).toBe(34);
    expect(appliedMargin).toBe(48);
    expect(panelOpen).toBe(false);
    expect(visibleParagraph('Nemo enim ipsam')).toContain('getClientRects()');
    expect(activeThemeCssIncludes('font-size: 34px !important;')).toContain(
      '#epubjs-inserted-css-turnleaf',
    );
  });
});
