import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  matchesAdvancedMidChapter,
  matchesRestoredMidChapter,
  readerChapterSnapshot,
  startFixture,
  turnUntilChapter,
  waitForOfflineState,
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

  it('serves the multi-page sample EPUB with valid navigation and chapter anchors', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    const epubResponse = await fetch(
      `http://127.0.0.1:${fixture.port}/api/Download/chapter?chapterId=1`,
      {
        headers: { 'x-api-key': 'turnleaf-ci-only' },
      },
    );
    expect(epubResponse.status).toBe(200);
    expect(epubResponse.headers.get('content-type')).toBe('application/epub+zip');
    const epubBytes = new Uint8Array(await epubResponse.arrayBuffer());
    // Uncompressed leading mimetype record ("application/epub+zip" at offset 38).
    const headerText = new TextDecoder().decode(epubBytes.slice(30, 58));
    expect(headerText).toBe('mimetypeapplication/epub+zip');
    expect(epubBytes.byteLength).toBeGreaterThan(3_000);
    expect(fixture.downloads).toBe(1);
  });

  it('tracks requestCount and inFlightRequests until request bodies finish', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    expect(fixture.requestCount).toBe(0);
    expect(fixture.inFlightRequests).toBe(0);

    const portalProbe = await fetch(`http://127.0.0.1:${fixture.port}/connectivity-check`);
    expect(portalProbe.status).toBe(503);
    expect(fixture.requestCount).toBe(0);
    expect(fixture.inFlightRequests).toBe(0);

    let releaseBody;
    const bodyGate = new Promise((resolve) => {
      releaseBody = resolve;
    });
    const stream = new ReadableStream({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode('{"chapterId":1,'));
        await bodyGate;
        controller.enqueue(new TextEncoder().encode('"pageNum":1}'));
        controller.close();
      },
    });

    const uploadPromise = fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'turnleaf-ci-only',
      },
      body: stream,
      duplex: 'half',
    });

    const deadline = Date.now() + 2_000;
    while (fixture.inFlightRequests === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    expect(fixture.requestCount).toBe(1);
    expect(fixture.inFlightRequests).toBe(1);

    releaseBody();
    const response = await uploadPromise;
    expect(response.status).toBe(200);
    expect(fixture.requestCount).toBe(1);
    expect(fixture.inFlightRequests).toBe(0);
    expect(fixture.uploads).toEqual([{ chapterId: 1, pageNum: 1 }]);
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

  it('waits for Capacitor Network disconnect to settle without requiring navigator.onLine to flip false', async () => {
    const evaluations = [];
    const sequence = [false, true, false, true, true, true];
    let index = 0;
    let clock = 1_000;
    const evaluate = vi.fn(async (expression) => {
      evaluations.push(expression);
      const disconnected = sequence[Math.min(index, sequence.length - 1)];
      index += 1;
      clock += 200;
      return disconnected;
    });

    await waitForOfflineState({ evaluate }, { settleMs: 350, now: () => clock });
    expect(evaluations[0]).not.toContain('navigator.onLine');
    expect(evaluations[0]).toContain("connectionType === 'none'");
    expect(evaluate).toHaveBeenCalledTimes(6);
  });

  it('matches mid-chapter restore and next-column advance across 1px fractional-DPR viewport rounding while rejecting rewinds', () => {
    const saved = {
      scrollLeft: 726,
      viewportWidth: 363,
      scrollWidth: 2904,
      progressValue: 63,
      headingVisible: false,
      visibleParagraphIds: ['ch2-p6', 'ch2-p7'],
    };

    const restoredSubpixel = {
      scrollLeft: 728,
      viewportWidth: 364,
      scrollWidth: 2912,
      progressValue: 63,
      headingVisible: false,
      visibleParagraphIds: ['ch2-p6', 'ch2-p7'],
    };
    expect(matchesRestoredMidChapter(saved, restoredSubpixel)).toBe(true);

    const rewound = {
      ...restoredSubpixel,
      scrollLeft: 364,
      progressValue: 56,
      visibleParagraphIds: ['ch2-p3', 'ch2-p4'],
    };
    expect(matchesRestoredMidChapter(saved, rewound)).toBe(false);

    const advancedSubpixel = {
      scrollLeft: 1089,
      viewportWidth: 363,
      scrollWidth: 2904,
      progressValue: 69,
      headingVisible: false,
      visibleParagraphIds: ['ch2-p8', 'ch2-p9'],
    };
    expect(matchesAdvancedMidChapter(restoredSubpixel, advancedSubpixel)).toBe(true);
    expect(matchesAdvancedMidChapter(restoredSubpixel, restoredSubpixel)).toBe(false);
  });

  it('extracts epub.js body and iframe column dimensions in readerChapterSnapshot and avoids global mobile_data polling', async () => {
    const snapshotExpr = readerChapterSnapshot(2);
    expect(snapshotExpr).toContain('frame.contentDocument.body?.style?.width');
    expect(snapshotExpr).toContain('frame.style.width');

    const { readFile } = await import('node:fs/promises');
    const source = await readFile(
      new URL('./android-reading-journey.mjs', import.meta.url),
      'utf8',
    );
    expect(source).not.toContain('mobile_data');
  });
});
