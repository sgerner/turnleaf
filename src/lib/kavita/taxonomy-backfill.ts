import type { BookRecord, SeriesTaxonomyUpdate } from '../database/database';
import { KavitaError, type KavitaClient } from './client';

export interface RunTaxonomyBackfillOptions {
  seriesIds: readonly number[];
  batchSize: number;
  refreshClient: KavitaClient;
  signal: AbortSignal;
  isCurrent: () => boolean;
  ensureTransport: (signal?: AbortSignal) => Promise<boolean>;
  persistBatch: (updates: readonly SeriesTaxonomyUpdate[]) => Promise<boolean>;
  applyBatchToState: (updates: readonly SeriesTaxonomyUpdate[]) => void;
  recordDiagnostic: (endpoint: string, cause: unknown) => void;
}

export function applyTaxonomyUpdatesToBooks(
  books: readonly BookRecord[],
  serverId: string,
  updates: readonly SeriesTaxonomyUpdate[],
): BookRecord[] {
  const bySeries = new Map(
    updates.map((entry) => [
      entry.seriesId,
      {
        genres: [...new Set(entry.genres.map((item) => item.trim()).filter(Boolean))],
        tags: [...new Set(entry.tags.map((item) => item.trim()).filter(Boolean))],
      },
    ]),
  );
  return books.map((book) => {
    if (book.serverId !== serverId) return book;
    const taxonomy = bySeries.get(book.seriesId);
    if (!taxonomy) return book;
    const next: BookRecord = { ...book, taxonomySynced: true };
    if (taxonomy.genres.length > 0) next.genres = taxonomy.genres;
    else delete next.genres;
    if (taxonomy.tags.length > 0) next.tags = taxonomy.tags;
    else delete next.tags;
    return next;
  });
}

function yieldToEventLoop(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, 0);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export async function runTaxonomyBackfill(options: RunTaxonomyBackfillOptions): Promise<void> {
  const {
    seriesIds,
    batchSize,
    refreshClient,
    signal,
    isCurrent,
    ensureTransport,
    persistBatch,
    applyBatchToState,
    recordDiagnostic,
  } = options;
  const step = Math.max(1, batchSize);
  for (let index = 0; index < seriesIds.length; index += step) {
    if (index > 0) {
      await yieldToEventLoop(signal);
    }
    if (signal.aborted || !isCurrent()) return;
    if (!(await ensureTransport(signal))) return;

    const batch = seriesIds.slice(index, index + step);
    const batchController = new AbortController();
    const forwardAbort = () => batchController.abort();
    if (signal.aborted) {
      batchController.abort();
    } else {
      signal.addEventListener('abort', forwardAbort, { once: true });
    }

    let shouldStop = false;
    const batchUpdates: SeriesTaxonomyUpdate[] = [];
    try {
      const results = await Promise.all(
        batch.map(async (seriesId) => {
          try {
            const metadata = await refreshClient.getSeriesMetadata(
              seriesId,
              batchController.signal,
            );
            return { seriesId, genres: metadata.genres, tags: metadata.tags };
          } catch (metadataCause) {
            if (signal.aborted || !isCurrent()) {
              shouldStop = true;
              return null;
            }
            if (
              metadataCause instanceof KavitaError &&
              (metadataCause.transportDenied || metadataCause.kind === 'authentication')
            ) {
              shouldStop = true;
              batchController.abort();
              return null;
            }
            if (batchController.signal.aborted) {
              shouldStop = true;
              return null;
            }
            if (!(await ensureTransport(batchController.signal))) {
              shouldStop = true;
              batchController.abort();
              return null;
            }
            recordDiagnostic('/api/Series/metadata', metadataCause);
            return null;
          }
        }),
      );
      for (const item of results) {
        if (item) batchUpdates.push(item);
      }
    } finally {
      signal.removeEventListener('abort', forwardAbort);
    }

    if (batchUpdates.length > 0 && !signal.aborted && isCurrent()) {
      const persisted = await persistBatch(batchUpdates);
      if (!persisted || signal.aborted || !isCurrent()) return;
      applyBatchToState(batchUpdates);
    }
    if (shouldStop) return;
  }
}
