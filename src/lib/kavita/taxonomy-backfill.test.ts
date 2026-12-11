import { describe, expect, it, vi } from 'vitest';
import type { BookRecord } from '../database/database';
import { KavitaError, type KavitaClient } from './client';
import { applyTaxonomyUpdatesToBooks, runTaxonomyBackfill } from './taxonomy-backfill';

function makeBook(id: string, seriesId: number): BookRecord {
  return {
    id,
    serverId: 'server-1',
    libraryId: 1,
    seriesId,
    volumeId: seriesId * 10,
    chapterId: seriesId * 100,
    title: `Book ${id}`,
    author: 'Author',
    series: `Series ${seriesId}`,
    descriptionHtml: null,
    format: 'epub',
    pages: 100,
    pagesRead: 0,
    createdAt: '2026-01-01T00:00:00Z',
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
  };
}

describe('taxonomy-backfill', () => {
  it('batches /api/Series/metadata requests by batchSize and persists each batch', async () => {
    const batchSize = 4;
    const seriesIds = [1, 2, 3, 4, 5, 6];
    const inFlightPeaks: number[] = [];
    let inFlight = 0;
    const getSeriesMetadata = vi.fn(async (seriesId: number) => {
      inFlight += 1;
      inFlightPeaks.push(inFlight);
      await Promise.resolve();
      inFlight -= 1;
      return {
        summary: '',
        writers: [],
        genres: [`Genre ${seriesId}`],
        tags: [`Tag ${seriesId}`],
      };
    });
    const persistedBatches: number[][] = [];
    const appliedBatches: number[][] = [];

    await runTaxonomyBackfill({
      seriesIds,
      batchSize,
      refreshClient: { getSeriesMetadata } as unknown as KavitaClient,
      signal: new AbortController().signal,
      isCurrent: () => true,
      ensureTransport: async () => true,
      persistBatch: async (updates) => {
        persistedBatches.push(updates.map((u) => u.seriesId));
        return true;
      },
      applyBatchToState: (updates) => {
        appliedBatches.push(updates.map((u) => u.seriesId));
      },
      recordDiagnostic: vi.fn(),
    });

    expect(getSeriesMetadata).toHaveBeenCalledTimes(6);
    expect(Math.max(...inFlightPeaks)).toBeLessThanOrEqual(batchSize);
    expect(persistedBatches).toEqual([
      [1, 2, 3, 4],
      [5, 6],
    ]);
    expect(appliedBatches).toEqual(persistedBatches);
  });

  it('pauses cleanly on authentication/transport denial or abort without losing prior batches', async () => {
    const batchSize = 3;
    const seriesIds = [1, 2, 3, 4, 5];
    const getSeriesMetadata = vi.fn(async (seriesId: number) => {
      if (seriesId > batchSize) {
        throw new KavitaError('Unauthorized', 'authentication', 401);
      }
      return {
        summary: '',
        writers: [],
        genres: ['Sci-Fi'],
        tags: ['Space Opera'],
      };
    });
    const persistedBatches: number[][] = [];

    await runTaxonomyBackfill({
      seriesIds,
      batchSize,
      refreshClient: { getSeriesMetadata } as unknown as KavitaClient,
      signal: new AbortController().signal,
      isCurrent: () => true,
      ensureTransport: async () => true,
      persistBatch: async (updates) => {
        persistedBatches.push(updates.map((u) => u.seriesId));
        return true;
      },
      applyBatchToState: () => undefined,
      recordDiagnostic: vi.fn(),
    });

    expect(persistedBatches).toEqual([[1, 2, 3]]);

    const aborted = new AbortController();
    aborted.abort();
    const afterAbort = vi.fn();
    await runTaxonomyBackfill({
      seriesIds: [99],
      batchSize,
      refreshClient: { getSeriesMetadata: afterAbort } as unknown as KavitaClient,
      signal: aborted.signal,
      isCurrent: () => true,
      ensureTransport: async () => true,
      persistBatch: async () => true,
      applyBatchToState: () => undefined,
      recordDiagnostic: vi.fn(),
    });
    expect(afterAbort).not.toHaveBeenCalled();
  });

  it('applies series taxonomy updates to all books in matching series', () => {
    const books = [makeBook('b1', 10), makeBook('b2', 10), makeBook('b3', 20)];
    const updated = applyTaxonomyUpdatesToBooks(books, 'server-1', [
      { seriesId: 10, genres: ['Sci-Fi'], tags: ['Space Opera'] },
    ]);

    expect(updated[0]).toMatchObject({
      id: 'b1',
      genres: ['Sci-Fi'],
      tags: ['Space Opera'],
      taxonomySynced: true,
    });
    expect(updated[1]).toMatchObject({
      id: 'b2',
      genres: ['Sci-Fi'],
      tags: ['Space Opera'],
      taxonomySynced: true,
    });
    expect(updated[2]).toBe(books[2]);
    expect(updated[2]!.taxonomySynced).toBeUndefined();
  });
});
