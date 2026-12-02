import { saveLocalProgress, type BookRecord } from '../database/database';
import { getDatabaseResetGeneration } from '../database/reset-generation';
import type { ReaderLocation } from '../reader/session';

export interface LocalProgressWriteContext {
  readonly signal: AbortSignal;
  readonly resetGeneration: number;
  isCurrent: () => boolean;
}

export type LocalProgressWriter = (
  book: BookRecord,
  location: ReaderLocation,
  context: LocalProgressWriteContext,
) => Promise<void>;

export interface RunAuthoritativeOptions<T> {
  beforeAction?: (() => Promise<void>) | undefined;
  committed?: ((result: T) => boolean) | undefined;
}

interface BufferedProgressEntry {
  book: BookRecord;
  location: ReaderLocation;
  version: number;
  resetGeneration: number;
  lastError?: unknown;
}

interface ActiveAuthoritativeState {
  targetId: string | undefined;
  savedPending: BufferedProgressEntry | undefined;
  clearBookAtStart: number;
}

export interface LocalProgressBuffer {
  queue: (book: BookRecord, location: ReaderLocation) => Promise<void>;
  flush: () => Promise<void>;
  clear: (bookId?: string) => Promise<void>;
  remap: (remapped: ReadonlyMap<string, string>, updatedBooks?: readonly BookRecord[]) => void;
  runAuthoritative: <T>(
    bookId: string | undefined,
    action: () => Promise<T>,
    options?: RunAuthoritativeOptions<T>,
  ) => Promise<T>;
  hasPending: (bookId?: string) => boolean;
}

function defaultWriteLocalProgress(
  book: BookRecord,
  location: ReaderLocation,
  context: LocalProgressWriteContext,
): Promise<void> {
  if (!context.isCurrent()) return Promise.resolve();
  return saveLocalProgress(
    book,
    location.cfi,
    location.xpath,
    location.percentage,
    location.spineIndex,
    {
      shouldCommit: context.isCurrent,
      resetGeneration: context.resetGeneration,
    },
  );
}

export function createLocalProgressBuffer(
  write: LocalProgressWriter = defaultWriteLocalProgress,
): LocalProgressBuffer {
  const pending = new Map<string, BufferedProgressEntry>();
  const clearedVersions = new Map<string, number>();
  const latestPersistedVersion = new Map<string, number>();
  const externalBookClearRevisions = new Map<string, number>();
  const activeAuthoritativeRuns = new Set<ActiveAuthoritativeState>();
  let clearedAllVersion = 0;
  let externalClearAllRevision = 0;
  let nextVersion = 0;
  let activeDrain: Promise<void> | null = null;
  let drainAcceptingNewWork = false;
  let inFlight: {
    bookId: string;
    version: number;
    resetGeneration: number;
    controller: AbortController;
  } | null = null;
  let exclusiveQueue: Promise<void> = Promise.resolve();

  function isInvalidated(bookId: string, version: number, resetGeneration: number): boolean {
    return (
      resetGeneration !== getDatabaseResetGeneration() ||
      version <= clearedAllVersion ||
      version <= (clearedVersions.get(bookId) ?? 0)
    );
  }

  function purgeStaleResetEntries(): void {
    const currentGeneration = getDatabaseResetGeneration();
    for (const [bookId, entry] of pending) {
      if (entry.resetGeneration !== currentGeneration) {
        pending.delete(bookId);
      }
    }
    if (inFlight && inFlight.resetGeneration !== currentGeneration) {
      inFlight.controller.abort();
    }
  }

  function invalidateSync(bookId?: string): void {
    const cutoff = nextVersion;
    if (bookId === undefined) {
      clearedAllVersion = cutoff;
      clearedVersions.clear();
      pending.clear();
      if (inFlight && inFlight.version <= cutoff) {
        inFlight.controller.abort();
      }
      return;
    }
    clearedVersions.set(bookId, cutoff);
    pending.delete(bookId);
    if (inFlight && inFlight.bookId === bookId && inFlight.version <= cutoff) {
      inFlight.controller.abort();
    }
  }

  function enqueueExclusive<T>(operation: () => Promise<T>): Promise<T> {
    const next = exclusiveQueue.then(operation, operation);
    exclusiveQueue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  async function drain(): Promise<void> {
    const attemptedVersions = new Set<number>();
    while (true) {
      drainAcceptingNewWork = true;
      purgeStaleResetEntries();
      const candidates = [...pending.values()].filter(
        (entry) =>
          !isInvalidated(entry.book.id, entry.version, entry.resetGeneration) &&
          !attemptedVersions.has(entry.version),
      );
      if (candidates.length === 0) {
        drainAcceptingNewWork = false;
        break;
      }

      for (const candidate of candidates) {
        const queued = pending.get(candidate.book.id);
        if (
          !queued ||
          isInvalidated(queued.book.id, queued.version, queued.resetGeneration) ||
          attemptedVersions.has(queued.version)
        ) {
          continue;
        }
        await enqueueExclusive(async () => {
          purgeStaleResetEntries();
          const current = pending.get(candidate.book.id);
          if (
            !current ||
            isInvalidated(current.book.id, current.version, current.resetGeneration) ||
            attemptedVersions.has(current.version)
          ) {
            return;
          }
          attemptedVersions.add(current.version);
          const controller = new AbortController();
          const { version, resetGeneration } = current;
          const flight = { bookId: current.book.id, version, resetGeneration, controller };
          const context: LocalProgressWriteContext = {
            signal: controller.signal,
            resetGeneration,
            isCurrent: () =>
              !isInvalidated(flight.bookId, version, resetGeneration) && !controller.signal.aborted,
          };
          inFlight = flight;
          try {
            await write(current.book, current.location, context);
            if (!isInvalidated(flight.bookId, version, resetGeneration)) {
              const prevPersisted = latestPersistedVersion.get(flight.bookId) ?? 0;
              if (version > prevPersisted) {
                latestPersistedVersion.set(flight.bookId, version);
              }
              if (pending.get(flight.bookId)?.version === version) {
                pending.delete(flight.bookId);
              }
            }
          } catch (error) {
            const latest = pending.get(flight.bookId);
            if (
              !isInvalidated(flight.bookId, version, resetGeneration) &&
              latest?.version === version
            ) {
              latest.lastError = error;
            } else if (latest && latest.resetGeneration !== getDatabaseResetGeneration()) {
              pending.delete(flight.bookId);
            }
          } finally {
            if (inFlight === flight) {
              inFlight = null;
            }
          }
        });
      }
    }

    purgeStaleResetEntries();
    const failures: unknown[] = [];
    for (const entry of pending.values()) {
      if (
        !isInvalidated(entry.book.id, entry.version, entry.resetGeneration) &&
        entry.lastError !== undefined
      ) {
        failures.push(entry.lastError);
      }
    }
    if (failures.length === 1) {
      throw failures[0];
    }
    if (failures.length > 1) {
      throw new AggregateError(
        failures,
        `${failures.length} local reading positions could not be saved.`,
      );
    }
  }

  function startDrain(): Promise<void> {
    purgeStaleResetEntries();
    if (activeDrain) {
      if (drainAcceptingNewWork) return activeDrain;
      const chained = activeDrain
        .then(
          () => undefined,
          () => undefined,
        )
        .then(() => {
          purgeStaleResetEntries();
          if (pending.size === 0) return;
          return drain();
        })
        .finally(() => {
          if (activeDrain === chained) activeDrain = null;
        });
      activeDrain = chained;
      return chained;
    }
    if (pending.size === 0) return Promise.resolve();
    const current = drain().finally(() => {
      if (activeDrain === current) activeDrain = null;
    });
    activeDrain = current;
    return current;
  }

  return {
    queue(book: BookRecord, location: ReaderLocation): Promise<void> {
      const resetGeneration = getDatabaseResetGeneration();
      pending.set(book.id, {
        book,
        location,
        version: ++nextVersion,
        resetGeneration,
      });
      return startDrain();
    },

    flush(): Promise<void> {
      return startDrain();
    },

    clear(bookId?: string): Promise<void> {
      if (bookId === undefined) {
        externalClearAllRevision += 1;
        externalBookClearRevisions.clear();
      } else {
        externalBookClearRevisions.set(bookId, (externalBookClearRevisions.get(bookId) ?? 0) + 1);
      }
      invalidateSync(bookId);
      return enqueueExclusive(async () => {});
    },

    remap(remapped: ReadonlyMap<string, string>, updatedBooks?: readonly BookRecord[]): void {
      if (remapped.size === 0) return;
      const booksById = updatedBooks ? new Map(updatedBooks.map((item) => [item.id, item])) : null;
      const resolveTargetId = (startId: string): string => {
        let current = startId;
        const seen = new Set<string>();
        while (remapped.has(current) && !seen.has(current)) {
          seen.add(current);
          current = remapped.get(current)!;
        }
        return current;
      };

      for (const [oldId] of remapped) {
        const newId = resolveTargetId(oldId);
        if (oldId === newId) continue;

        const oldCleared = clearedVersions.get(oldId);
        if (oldCleared !== undefined) {
          clearedVersions.delete(oldId);
          if (oldCleared > (clearedVersions.get(newId) ?? 0)) {
            clearedVersions.set(newId, oldCleared);
          }
        }

        const oldPersisted = latestPersistedVersion.get(oldId);
        if (oldPersisted !== undefined) {
          latestPersistedVersion.delete(oldId);
          if (oldPersisted > (latestPersistedVersion.get(newId) ?? 0)) {
            latestPersistedVersion.set(newId, oldPersisted);
          }
        }

        const oldExternalClear = externalBookClearRevisions.get(oldId);
        if (oldExternalClear !== undefined) {
          externalBookClearRevisions.delete(oldId);
          if (oldExternalClear > (externalBookClearRevisions.get(newId) ?? 0)) {
            externalBookClearRevisions.set(newId, oldExternalClear);
          }
        }

        if (inFlight && inFlight.bookId === oldId) {
          inFlight.bookId = newId;
        }

        for (const run of activeAuthoritativeRuns) {
          if (run.targetId === oldId) {
            run.targetId = newId;
            if (run.savedPending) {
              const updatedBook = booksById?.get(newId) ?? { ...run.savedPending.book, id: newId };
              run.savedPending = {
                ...run.savedPending,
                book: updatedBook,
              };
            }
          }
        }

        const oldEntry = pending.get(oldId);
        if (oldEntry) {
          pending.delete(oldId);
          const existingNew = pending.get(newId);
          if (!existingNew || oldEntry.version > existingNew.version) {
            const updatedBook = booksById?.get(newId) ?? { ...oldEntry.book, id: newId };
            pending.set(newId, {
              ...oldEntry,
              book: updatedBook,
            });
          }
        }
      }
    },

    async runAuthoritative<T>(
      bookId: string | undefined,
      action: () => Promise<T>,
      options?: RunAuthoritativeOptions<T>,
    ): Promise<T> {
      purgeStaleResetEntries();
      const initialPending = bookId !== undefined ? pending.get(bookId) : undefined;
      const clearAllAtStart = externalClearAllRevision;
      const runState: ActiveAuthoritativeState = {
        targetId: bookId,
        savedPending:
          initialPending &&
          !isInvalidated(
            initialPending.book.id,
            initialPending.version,
            initialPending.resetGeneration,
          )
            ? { ...initialPending }
            : undefined,
        clearBookAtStart: bookId !== undefined ? (externalBookClearRevisions.get(bookId) ?? 0) : 0,
      };
      activeAuthoritativeRuns.add(runState);

      const canRestoreSavedPending = (): BufferedProgressEntry | undefined => {
        const targetId = runState.targetId;
        const saved = runState.savedPending;
        if (targetId === undefined || !saved) return undefined;
        if (saved.resetGeneration !== getDatabaseResetGeneration()) return undefined;
        if (externalClearAllRevision !== clearAllAtStart) return undefined;
        if ((externalBookClearRevisions.get(targetId) ?? 0) !== runState.clearBookAtStart) {
          return undefined;
        }
        if ((latestPersistedVersion.get(targetId) ?? 0) > saved.version) {
          return undefined;
        }
        if (pending.has(targetId)) return undefined;
        return saved;
      };

      const restoreIntoPending = (
        saved: BufferedProgressEntry,
        fallbackError?: unknown,
      ): boolean => {
        const targetId = runState.targetId;
        if (targetId === undefined) return false;
        const restoredEntry: BufferedProgressEntry = {
          book: saved.book,
          location: saved.location,
          version: ++nextVersion,
          resetGeneration: saved.resetGeneration,
        };
        const nextError = saved.lastError ?? fallbackError;
        if (nextError !== undefined) {
          restoredEntry.lastError = nextError;
        }
        pending.set(targetId, restoredEntry);
        return true;
      };

      try {
        invalidateSync(runState.targetId);
        if (options?.beforeAction) {
          try {
            await options.beforeAction();
          } catch (error) {
            let shouldDrain = false;
            await enqueueExclusive(async () => {
              const targetId = runState.targetId;
              if (targetId !== undefined) {
                const newer = pending.get(targetId);
                if (
                  newer &&
                  !isInvalidated(newer.book.id, newer.version, newer.resetGeneration) &&
                  (!runState.savedPending || newer.version > runState.savedPending.version)
                ) {
                  runState.savedPending = { ...newer };
                }
              }
              const saved = canRestoreSavedPending();
              if (
                saved &&
                restoreIntoPending(saved, saved.lastError !== undefined ? error : undefined)
              ) {
                shouldDrain = saved.lastError === undefined;
              }
            });
            if (shouldDrain) {
              void startDrain().catch(() => {});
            }
            throw error;
          }
        }

        let shouldAwaitDrain = false;
        let shouldBackgroundDrain = false;
        let actionResult!: T;
        let actionError: unknown;
        let actionThrew = false;

        await enqueueExclusive(async () => {
          const targetId = runState.targetId;
          if (targetId !== undefined) {
            const newer = pending.get(targetId);
            if (
              newer &&
              !isInvalidated(newer.book.id, newer.version, newer.resetGeneration) &&
              (!runState.savedPending || newer.version > runState.savedPending.version)
            ) {
              runState.savedPending = { ...newer };
            }
          }
          invalidateSync(targetId);
          try {
            actionResult = await action();
            const didCommit = options?.committed ? options.committed(actionResult) : true;
            if (!didCommit) {
              const saved = canRestoreSavedPending();
              if (saved && restoreIntoPending(saved)) {
                shouldAwaitDrain = saved.lastError === undefined;
              } else if (targetId !== undefined) {
                const existing = pending.get(targetId);
                if (
                  existing &&
                  !isInvalidated(existing.book.id, existing.version, existing.resetGeneration) &&
                  existing.lastError === undefined
                ) {
                  shouldAwaitDrain = true;
                }
              }
            }
          } catch (error) {
            actionThrew = true;
            actionError = error;
            const saved = canRestoreSavedPending();
            if (
              saved &&
              restoreIntoPending(saved, saved.lastError !== undefined ? error : undefined)
            ) {
              shouldBackgroundDrain = saved.lastError === undefined;
            }
          }
        });

        if (actionThrew) {
          if (shouldBackgroundDrain) {
            void startDrain().catch(() => {});
          }
          throw actionError;
        }
        if (shouldAwaitDrain) {
          await startDrain().catch(() => {});
        }
        return actionResult;
      } finally {
        activeAuthoritativeRuns.delete(runState);
      }
    },

    hasPending(bookId?: string): boolean {
      purgeStaleResetEntries();
      if (bookId !== undefined) return pending.has(bookId);
      return pending.size > 0 || activeDrain !== null || inFlight !== null;
    },
  };
}
