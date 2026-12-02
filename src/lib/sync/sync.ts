import {
  confirmSync,
  getBookById,
  getPendingSync,
  getReadingState,
  getSyncGeneration,
  markSyncFailure,
  recordChapterZeroBootstrap,
  type PendingSyncItem,
} from '../database/database';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaProgress } from '../kavita/types';
import { bodyContentSteps, parseKavitaXPath } from '../reader/kavita-xpath';

interface ActiveFlush {
  generation: number;
  promise: Promise<void>;
}

const flushing = new Map<string, ActiveFlush>();
const activeFlushes = new Set<ActiveFlush>();

export function flushProgress(client: KavitaClient, serverId: string): Promise<void> {
  const generation = getSyncGeneration();
  const existing = flushing.get(serverId);
  if (existing && existing.generation === generation) return existing.promise;

  const priorGenerationFlushes = [...activeFlushes]
    .filter((entry) => entry.generation !== generation)
    .map((entry) => entry.promise);

  const entry: ActiveFlush = {
    generation,
    promise: Promise.resolve(),
  };
  const promise = (async () => {
    if (priorGenerationFlushes.length > 0) {
      await Promise.allSettled(priorGenerationFlushes);
      if (getSyncGeneration() !== generation) return;
    }
    await run(client, serverId, generation);
  })().finally(() => {
    activeFlushes.delete(entry);
    if (flushing.get(serverId) === entry) flushing.delete(serverId);
  });
  entry.promise = promise;
  activeFlushes.add(entry);
  flushing.set(serverId, entry);
  return promise;
}

function isNonZeroChapterZeroProgress(
  payload: KavitaProgress,
  percentage: number | undefined,
): boolean {
  if (typeof percentage === 'number' && Number.isFinite(percentage) && percentage > 0) return true;
  const scrollId = payload.bookScrollId?.trim();
  if (!scrollId) return false;
  const target = parseKavitaXPath(scrollId, 0);
  if (!target) return scrollId.toLowerCase() !== '//body';
  return (
    target.contentXPath.startsWith('id(') ||
    Boolean(bodyContentSteps(target.contentXPath)?.some((step) => step.index > 1))
  );
}

async function saveProgressWithBootstrap(
  client: KavitaClient,
  serverId: string,
  bookId: string,
  payload: KavitaProgress,
  generation: number,
): Promise<boolean> {
  if (getSyncGeneration() !== generation) return false;

  if (payload.pageNum === 0) {
    const readingState = await getReadingState(bookId);
    if (getSyncGeneration() !== generation) return false;

    if (isNonZeroChapterZeroProgress(payload, readingState?.percentage)) {
      const book = await getBookById(bookId, { includeDescription: false });
      if (getSyncGeneration() !== generation) return false;
      if (!book || book.serverId !== serverId || book.remoteAvailable === false) {
        throw new Error(`Book "${bookId}" is unavailable in the local catalog.`);
      }
      // Never bootstrap single-spine (pages === 1) or unknown-page (pages <= 0)
      // EPUBs with pageNum = 1, which Kavita treats as explicit book completion.
      if (book.pages > 1) {
        const alreadyBootstrapped = readingState?.chapterZeroBootstrap === 'sent';
        let needsBootstrap: boolean;
        if (typeof client.getProgress === 'function') {
          if (getSyncGeneration() !== generation) return false;
          const remote = await client.getProgress(payload.chapterId);
          if (getSyncGeneration() !== generation) return false;
          needsBootstrap = remote.pageNum <= 0 && !remote.bookScrollId?.trim();
          if (!needsBootstrap && readingState?.chapterZeroBootstrap === 'pending') {
            await recordChapterZeroBootstrap(bookId, 'sent', generation);
            if (getSyncGeneration() !== generation) return false;
          }
        } else {
          needsBootstrap = !alreadyBootstrapped && !readingState?.serverUpdatedAt;
        }

        if (needsBootstrap) {
          await recordChapterZeroBootstrap(bookId, 'pending', generation);
          if (getSyncGeneration() !== generation) return false;
          await client.saveProgress({
            libraryId: payload.libraryId,
            seriesId: payload.seriesId,
            volumeId: payload.volumeId,
            chapterId: payload.chapterId,
            pageNum: 1,
            bookScrollId: null,
          });
          if (getSyncGeneration() !== generation) return false;
          await recordChapterZeroBootstrap(bookId, 'sent', generation);
          if (getSyncGeneration() !== generation) return false;
        }
      }
    }
  }

  if (getSyncGeneration() !== generation) return false;
  await client.saveProgress(payload);
  return getSyncGeneration() === generation;
}

async function run(client: KavitaClient, serverId: string, generation: number): Promise<void> {
  const failures: unknown[] = [];
  const attempted = new Map<string, PendingSyncItem>();
  let stoppedByTransport = false;

  while (!stoppedByTransport && getSyncGeneration() === generation) {
    const queued = await getPendingSync(serverId);
    if (getSyncGeneration() !== generation) break;
    const pending = queued.filter((item) => {
      const previous = attempted.get(item.bookId);
      return !previous || previous.revision !== item.revision;
    });
    if (pending.length === 0) break;

    for (const item of pending) {
      if (getSyncGeneration() !== generation) break;
      attempted.set(item.bookId, item);
      try {
        const completed = await saveProgressWithBootstrap(
          client,
          serverId,
          item.bookId,
          JSON.parse(item.payload) as KavitaProgress,
          generation,
        );
        if (!completed || getSyncGeneration() !== generation) break;
        await confirmSync(
          item.bookId,
          new Date().toISOString(),
          item.revision,
          item.updatedAt,
          generation,
        );
      } catch (error) {
        if (getSyncGeneration() !== generation) break;
        if (error instanceof KavitaError && error.transportDenied) {
          stoppedByTransport = true;
          break;
        }
        await markSyncFailure(
          item.bookId,
          error instanceof Error ? error.message : String(error),
          item.revision,
          item.updatedAt,
          generation,
        ).catch(() => undefined);
        failures.push(error);
      }
    }
  }

  if (failures.length > 0 && getSyncGeneration() === generation) {
    throw new AggregateError(
      failures,
      `${failures.length} reading progress item${failures.length === 1 ? '' : 's'} failed to sync.`,
    );
  }
}
