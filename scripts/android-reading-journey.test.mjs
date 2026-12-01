import { afterEach, describe, expect, it, vi } from 'vitest';
import { startFixture, turnUntilChapter } from './android-reading-journey.mjs';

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

  it('supports multi-series catalogs, chapter-specific progress lookups, and chapter-ID remapping without 404s', async () => {
    const fixture = await startFixture();
    fixtures.push(fixture);

    fixture.setSeriesCatalog([
      {
        id: 1,
        libraryId: 1,
        volumeId: 1,
        chapterId: 101,
        title: 'Turnleaf CI EPUB',
        pages: 2,
        isbn: '9780000000001',
      },
      {
        id: 3,
        libraryId: 1,
        volumeId: 3,
        chapterId: 30,
        title: 'Retained Notes EPUB',
        pages: 4,
        isbn: '9780000000003',
      },
    ]);

    const headers = { 'x-api-key': 'turnleaf-ci-only', 'Content-Type': 'application/json' };
    await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/progress`, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        libraryId: 1,
        seriesId: 3,
        volumeId: 3,
        chapterId: 30,
        pageNum: 2,
        bookScrollId: '//body/DocFragment[2]/body/p[1]',
      }),
    });

    const seriesPage = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/v2?PageNumber=1&PageSize=50`, {
        method: 'POST',
        headers,
      })
    ).json();
    expect(seriesPage).toEqual([
      expect.objectContaining({ id: 1, name: 'Turnleaf CI EPUB', pagesRead: 0 }),
      expect.objectContaining({ id: 3, name: 'Retained Notes EPUB', pages: 4, pagesRead: 2 }),
    ]);

    const detail3 = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Series/series-detail?seriesId=3`, {
        headers,
      })
    ).json();
    expect(detail3.volumes[0].chapters[0]).toMatchObject({
      id: 30,
      title: 'Retained Notes EPUB',
      pages: 4,
      pagesRead: 2,
      isbn: '9780000000003',
    });

    const progress101 = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/get-progress?chapterId=101`, {
        headers,
      })
    ).json();
    expect(progress101).toMatchObject({ seriesId: 1, chapterId: 101, pageNum: 0 });

    const progress30 = await (
      await fetch(`http://127.0.0.1:${fixture.port}/api/Reader/get-progress?chapterId=30`, {
        headers,
      })
    ).json();
    expect(progress30).toMatchObject({ seriesId: 3, chapterId: 30, pageNum: 2 });
    expect(fixture.notFoundPaths).toEqual([]);
  });
});
