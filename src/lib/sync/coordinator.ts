export const IDLE_SYNC_DELAY_MS = 2_500;

export type SyncGuard = 'conflict' | 'resolvingOpenProgress' | 'acceptingRemoteProgress';

export interface RelocationPosition {
  cfi: string;
  xpath: string | null;
  percentage: number;
  spineIndex: number;
}

export interface RelocationWriteContext {
  isCurrent: () => boolean;
  generation: number;
}

interface HeldRelocation<TBook extends { id: string; syncProgress?: boolean }> {
  book: TBook;
  location: RelocationPosition;
  seq: number;
  generation: number;
  error: unknown;
}

export interface ProgressSyncCoordinatorOptions<
  TBook extends { id: string; syncProgress?: boolean },
> {
  idleDelayMs?: number;
  getGeneration?: () => number;
  saveLocal: (
    book: TBook,
    location: RelocationPosition,
    context: RelocationWriteContext,
  ) => Promise<void>;
  runSync: (showFeedback: boolean) => Promise<void>;
  hasUnheldUploads?: (heldBookIds: ReadonlySet<string>) => Promise<boolean> | boolean;
  onStatusChanged?: () => Promise<void> | void;
}

export class ProgressSyncCoordinator<TBook extends { id: string; syncProgress?: boolean }> {
  private readonly idleDelayMs: number;
  private readonly guards = new Set<SyncGuard>();
  private readonly lastSpineByBook = new Map<string, number>();
  private readonly persistedSpineByBook = new Map<string, number>();
  private readonly latestRelocationSeqByBook = new Map<string, number>();
  private readonly latestWriteRevisionByBook = new Map<string, number>();
  private readonly pendingUploadBooks = new Set<string>();
  private readonly overdueHeldBooks = new Set<string>();
  private readonly heldBooks = new Map<string, HeldRelocation<TBook>>();
  private readonly remappedBookIds = new Map<string, string>();
  private writeQueue: Promise<void> = Promise.resolve();
  private pendingWriteCount = 0;
  private writeRevision = 0;
  private requestedWriteRevision = 0;
  private replayAfterActive = false;
  private replayShowFeedback = false;
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private activeSyncPromise: Promise<void> | null = null;
  private deferredSync = false;
  private deferredShowFeedback = false;
  private destroyed = false;

  constructor(private readonly options: ProgressSyncCoordinatorOptions<TBook>) {
    this.idleDelayMs = options.idleDelayMs ?? IDLE_SYNC_DELAY_MS;
  }

  get activeSync(): Promise<void> | null {
    return this.activeSyncPromise;
  }

  get hasIdleTimer(): boolean {
    return this.idleTimer !== null;
  }

  get hasPendingWrites(): boolean {
    return this.pendingWriteCount > 0;
  }

  get heldBookIds(): ReadonlySet<string> {
    this.pruneInvalidatedHeldBooks();
    return new Set(this.heldBooks.keys());
  }

  isBookHeld(bookId: string): boolean {
    this.pruneInvalidatedHeldBooks();
    return this.heldBooks.has(bookId) || this.heldBooks.has(this.resolveBookId(bookId));
  }

  isHeldBookSyncable(bookId: string): boolean {
    this.pruneInvalidatedHeldBooks();
    const held = this.heldBooks.get(this.resolveBookId(bookId)) ?? this.heldBooks.get(bookId);
    return held ? this.shouldSyncBook(held.book) : false;
  }

  getHeldWriteError(bookId?: string): unknown {
    this.pruneInvalidatedHeldBooks();
    if (bookId !== undefined) {
      return (
        this.heldBooks.get(this.resolveBookId(bookId))?.error ??
        this.heldBooks.get(bookId)?.error ??
        null
      );
    }
    for (const held of this.heldBooks.values()) {
      return held.error;
    }
    return null;
  }

  isGuarded(): boolean {
    return this.guards.size > 0;
  }

  setGuard(guard: SyncGuard, active: boolean): void {
    if (active) {
      this.guards.add(guard);
      return;
    }
    const removed = this.guards.delete(guard);
    if (!removed || this.guards.size > 0 || !this.deferredSync || this.destroyed) {
      return;
    }
    const showFeedback = this.deferredShowFeedback;
    this.deferredSync = false;
    this.deferredShowFeedback = false;
    if (this.activeSyncPromise) {
      this.replayAfterActive = true;
      if (showFeedback) this.replayShowFeedback = true;
      return;
    }
    void this.sync(showFeedback);
  }

  clearBookSpine(bookId?: string): void {
    if (bookId === undefined) {
      this.lastSpineByBook.clear();
      this.persistedSpineByBook.clear();
      return;
    }
    const resolvedId = this.resolveBookId(bookId);
    this.lastSpineByBook.delete(bookId);
    this.lastSpineByBook.delete(resolvedId);
    this.persistedSpineByBook.delete(bookId);
    this.persistedSpineByBook.delete(resolvedId);
  }

  clearHeldBook(bookId?: string): void {
    if (bookId === undefined) {
      for (const id of new Set([
        ...this.latestRelocationSeqByBook.keys(),
        ...this.heldBooks.keys(),
      ])) {
        this.latestRelocationSeqByBook.set(id, (this.latestRelocationSeqByBook.get(id) ?? 0) + 1);
      }
      this.heldBooks.clear();
      this.overdueHeldBooks.clear();
      this.pendingUploadBooks.clear();
      return;
    }
    const resolvedId = this.resolveBookId(bookId);
    const nextSeq =
      Math.max(
        this.latestRelocationSeqByBook.get(bookId) ?? 0,
        this.latestRelocationSeqByBook.get(resolvedId) ?? 0,
      ) + 1;
    this.latestRelocationSeqByBook.set(resolvedId, nextSeq);
    if (bookId !== resolvedId) {
      this.latestRelocationSeqByBook.delete(bookId);
    }
    this.heldBooks.delete(bookId);
    this.heldBooks.delete(resolvedId);
    this.overdueHeldBooks.delete(bookId);
    this.overdueHeldBooks.delete(resolvedId);
    this.pendingUploadBooks.delete(bookId);
    this.pendingUploadBooks.delete(resolvedId);
  }

  remapBooks(remapped: ReadonlyMap<string, string>): void {
    for (const [fromId, toId] of remapped) {
      if (fromId === toId) continue;
      for (const [sourceId, currentTarget] of this.remappedBookIds) {
        if (currentTarget === fromId) {
          if (sourceId === toId) this.remappedBookIds.delete(sourceId);
          else this.remappedBookIds.set(sourceId, toId);
        }
      }
      this.remappedBookIds.set(fromId, toId);

      const spine = this.lastSpineByBook.get(fromId);
      if (spine !== undefined) {
        this.lastSpineByBook.delete(fromId);
        if (!this.lastSpineByBook.has(toId)) {
          this.lastSpineByBook.set(toId, spine);
        }
      }

      const persistedSpine = this.persistedSpineByBook.get(fromId);
      if (persistedSpine !== undefined) {
        this.persistedSpineByBook.delete(fromId);
        if (!this.persistedSpineByBook.has(toId)) {
          this.persistedSpineByBook.set(toId, persistedSpine);
        }
      }

      const fromSeq = this.latestRelocationSeqByBook.get(fromId);
      if (fromSeq !== undefined) {
        this.latestRelocationSeqByBook.delete(fromId);
        const toSeq = this.latestRelocationSeqByBook.get(toId) ?? 0;
        if (fromSeq > toSeq) {
          this.latestRelocationSeqByBook.set(toId, fromSeq);
        }
      }

      const fromWriteRev = this.latestWriteRevisionByBook.get(fromId);
      if (fromWriteRev !== undefined) {
        this.latestWriteRevisionByBook.delete(fromId);
        const toWriteRev = this.latestWriteRevisionByBook.get(toId) ?? 0;
        if (fromWriteRev > toWriteRev) {
          this.latestWriteRevisionByBook.set(toId, fromWriteRev);
        }
      }

      if (this.pendingUploadBooks.delete(fromId)) {
        this.pendingUploadBooks.add(toId);
      }

      if (this.overdueHeldBooks.delete(fromId)) {
        this.overdueHeldBooks.add(toId);
      }

      const held = this.heldBooks.get(fromId);
      if (held !== undefined) {
        this.heldBooks.delete(fromId);
        const existingHeld = this.heldBooks.get(toId);
        if (!existingHeld || held.seq >= existingHeld.seq) {
          this.heldBooks.set(toId, {
            ...held,
            book: { ...held.book, id: toId },
          });
        }
      }
    }
  }

  resolveBookId(bookId: string): string {
    return this.remappedBookIds.get(bookId) ?? bookId;
  }

  enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    this.writeRevision += 1;
    const isIdle = this.pendingWriteCount === 0;
    this.pendingWriteCount += 1;
    let releaseQueue!: () => void;
    const previousQueue = this.writeQueue;
    this.writeQueue = new Promise<void>((resolve) => {
      releaseQueue = resolve;
    });
    let run: Promise<T>;
    if (isIdle) {
      try {
        run = Promise.resolve(task());
      } catch (error) {
        run = Promise.reject(error);
      }
    } else {
      run = previousQueue.then(task);
    }
    return run.finally(() => {
      this.pendingWriteCount -= 1;
      releaseQueue();
    });
  }

  enqueueAuthoritativeWrite<T>(
    bookId: string | undefined,
    task: () => Promise<T>,
    options?: {
      clearHoldWhen?: (result: T) => boolean;
      queuesUpload?: boolean;
    },
  ): Promise<T> {
    return this.enqueueWrite(async () => {
      const result = await task();
      const shouldClear = options?.clearHoldWhen ? options.clearHoldWhen(result) : true;
      if (shouldClear) {
        this.clearHeldBook(bookId);
        this.clearBookSpine(bookId);
        if (options?.queuesUpload && bookId !== undefined) {
          const resolvedId = this.resolveBookId(bookId);
          this.pendingUploadBooks.add(resolvedId);
          this.latestWriteRevisionByBook.set(resolvedId, this.writeRevision);
        }
      }
      return result;
    });
  }

  drainWrites(): Promise<void> {
    if (this.pendingWriteCount === 0) return Promise.resolve();
    return this.drainPendingWrites();
  }

  async retryHeldWrites(bookId?: string): Promise<void> {
    this.pruneInvalidatedHeldBooks();
    const preExisting = this.snapshotHeldSeqs(bookId);
    await this.drainWrites();
    this.pruneInvalidatedHeldBooks();
    if (this.destroyed || preExisting.size === 0) return;
    await this.retrySnapshotHeldWrites(preExisting);
  }

  private currentGeneration(): number {
    return this.options.getGeneration?.() ?? 0;
  }

  private shouldSyncBook(book: TBook): boolean {
    return book.syncProgress !== false;
  }

  private pruneInvalidatedHeldBooks(): void {
    if (!this.options.getGeneration || this.heldBooks.size === 0) return;
    const currentGen = this.options.getGeneration();
    for (const [id, held] of [...this.heldBooks]) {
      if (held.generation !== currentGen) {
        this.heldBooks.delete(id);
        this.overdueHeldBooks.delete(id);
        this.pendingUploadBooks.delete(id);
      }
    }
  }

  private async drainPendingWrites(): Promise<void> {
    while (this.pendingWriteCount > 0) {
      await this.writeQueue;
    }
  }

  private snapshotHeldSeqs(bookId?: string): Map<string, number> {
    this.pruneInvalidatedHeldBooks();
    const snapshot = new Map<string, number>();
    if (bookId !== undefined) {
      const resolvedId = this.resolveBookId(bookId);
      const entry = this.heldBooks.get(resolvedId) ?? this.heldBooks.get(bookId);
      if (entry) {
        snapshot.set(this.heldBooks.has(resolvedId) ? resolvedId : bookId, entry.seq);
      }
      return snapshot;
    }
    for (const [id, entry] of this.heldBooks) {
      snapshot.set(id, entry.seq);
    }
    return snapshot;
  }

  private async retrySnapshotHeldWrites(snapshot: ReadonlyMap<string, number>): Promise<void> {
    for (const [originalId, expectedSeq] of snapshot) {
      if (this.destroyed) return;
      this.pruneInvalidatedHeldBooks();
      const targetId = this.resolveBookId(originalId);
      const held = this.heldBooks.get(targetId) ?? this.heldBooks.get(originalId);
      if (!held || held.seq !== expectedSeq) continue;
      if ((this.latestRelocationSeqByBook.get(targetId) ?? held.seq) !== held.seq) continue;
      try {
        await this.enqueueRelocationSave(held.book, held.location, held.seq, held.generation);
      } catch {
        // Keep the book held until a subsequent retry or newer local save succeeds.
      }
    }
  }

  private enqueueRelocationSave(
    book: TBook,
    location: RelocationPosition,
    seq: number,
    generation: number,
  ): Promise<void> {
    return this.enqueueWrite(async () => {
      const isGenerationValid = () =>
        !this.options.getGeneration || this.options.getGeneration() === generation;
      const isCurrent = () => {
        if (this.destroyed || !isGenerationValid()) return false;
        const resolvedId = this.resolveBookId(book.id);
        return (this.latestRelocationSeqByBook.get(resolvedId) ?? 0) === seq;
      };
      if (!isGenerationValid()) {
        this.pruneInvalidatedHeldBooks();
        return;
      }
      try {
        await this.options.saveLocal(book, location, { isCurrent, generation });
      } catch (error) {
        const failedId = this.resolveBookId(book.id);
        if (
          !this.destroyed &&
          isGenerationValid() &&
          (this.latestRelocationSeqByBook.get(failedId) ?? 0) === seq
        ) {
          this.heldBooks.set(failedId, {
            book: failedId === book.id ? book : { ...book, id: failedId },
            location,
            seq,
            generation,
            error,
          });
          if (this.shouldSyncBook(book)) {
            this.pendingUploadBooks.add(failedId);
          } else {
            this.pendingUploadBooks.delete(failedId);
          }
        } else {
          this.pruneInvalidatedHeldBooks();
        }
        try {
          await this.options.onStatusChanged?.();
        } catch {
          // Preserve the saveLocal error for callers awaiting the write.
        }
        throw error;
      }
      if (!isGenerationValid()) {
        this.pruneInvalidatedHeldBooks();
        return;
      }
      if (isCurrent()) {
        const committedId = this.resolveBookId(book.id);
        this.persistedSpineByBook.set(committedId, location.spineIndex);
        if (this.shouldSyncBook(book)) {
          this.pendingUploadBooks.add(committedId);
        } else {
          this.pendingUploadBooks.delete(committedId);
        }
        this.latestWriteRevisionByBook.set(committedId, this.writeRevision);
        const held = this.heldBooks.get(committedId);
        if (held && held.seq <= seq) {
          this.heldBooks.delete(committedId);
          this.overdueHeldBooks.delete(committedId);
        }
      }
      await this.options.onStatusChanged?.();
    });
  }

  recordRelocation(book: TBook, location: RelocationPosition): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    this.pruneInvalidatedHeldBooks();
    const resolvedId = this.resolveBookId(book.id);
    if (!this.shouldSyncBook(book)) {
      this.lastSpineByBook.set(resolvedId, location.spineIndex);
      const seq = (this.latestRelocationSeqByBook.get(resolvedId) ?? 0) + 1;
      this.latestRelocationSeqByBook.set(resolvedId, seq);
      const generation = this.currentGeneration();
      return this.enqueueRelocationSave(book, location, seq, generation);
    }
    const previousSpine =
      this.persistedSpineByBook.get(resolvedId) ?? this.lastSpineByBook.get(resolvedId);
    const shouldFlushImmediately =
      (previousSpine !== undefined && previousSpine !== location.spineIndex) ||
      this.overdueHeldBooks.has(resolvedId);
    if (shouldFlushImmediately && this.heldBooks.has(resolvedId)) {
      this.overdueHeldBooks.add(resolvedId);
    }
    this.lastSpineByBook.set(resolvedId, location.spineIndex);
    const seq = (this.latestRelocationSeqByBook.get(resolvedId) ?? 0) + 1;
    this.latestRelocationSeqByBook.set(resolvedId, seq);
    const generation = this.currentGeneration();
    this.cancelIdleTimer();

    const write = this.enqueueRelocationSave(book, location, seq, generation);

    if (shouldFlushImmediately) {
      void this.sync(false);
    } else {
      this.scheduleIdleTimer();
    }
    return write;
  }

  async flushOnExit(bookId?: string): Promise<void> {
    const hadIdleTimer = this.idleTimer !== null;
    this.cancelIdleTimer();
    const preExistingHeld = this.snapshotHeldSeqs(bookId);
    if (bookId !== undefined) this.clearBookSpine(bookId);
    if (this.pendingWriteCount > 0) {
      await this.drainWrites();
      if (this.destroyed) return;
    }
    if (preExistingHeld.size > 0) {
      await this.retrySnapshotHeldWrites(preExistingHeld);
      if (this.destroyed) return;
    }
    this.pruneInvalidatedHeldBooks();
    let hasUnheldCoordinatorUpload = false;
    for (const pendingId of this.pendingUploadBooks) {
      if (!this.heldBooks.has(pendingId)) {
        hasUnheldCoordinatorUpload = true;
        break;
      }
    }
    const shouldSync = hadIdleTimer || hasUnheldCoordinatorUpload || this.deferredSync;
    await this.options.onStatusChanged?.();
    if (this.destroyed || !shouldSync) return;
    void this.sync(false);
  }

  sync(showFeedback = true): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    this.cancelIdleTimer();
    if (this.isGuarded()) {
      this.deferredSync = true;
      if (showFeedback) this.deferredShowFeedback = true;
      return this.drainAndRefreshStatus();
    }
    if (this.activeSyncPromise) {
      this.requestedWriteRevision = this.writeRevision;
      this.replayAfterActive = true;
      if (showFeedback) this.replayShowFeedback = true;
      return this.activeSyncPromise;
    }
    const current = this.executeSync(showFeedback);
    this.activeSyncPromise = current;
    return current;
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelIdleTimer();
    this.guards.clear();
    this.lastSpineByBook.clear();
    this.persistedSpineByBook.clear();
    this.latestRelocationSeqByBook.clear();
    this.latestWriteRevisionByBook.clear();
    this.pendingUploadBooks.clear();
    this.overdueHeldBooks.clear();
    this.heldBooks.clear();
    this.remappedBookIds.clear();
    this.deferredSync = false;
    this.deferredShowFeedback = false;
    this.replayAfterActive = false;
    this.replayShowFeedback = false;
  }

  private async drainAndRefreshStatus(): Promise<void> {
    if (this.pendingWriteCount > 0) {
      await this.drainWrites();
    }
    if (!this.destroyed) {
      await this.options.onStatusChanged?.();
    }
  }

  private async hasUnheldPendingUploads(): Promise<boolean> {
    this.pruneInvalidatedHeldBooks();
    if (this.options.hasUnheldUploads) {
      return await this.options.hasUnheldUploads(this.heldBookIds);
    }
    for (const bookId of this.pendingUploadBooks) {
      if (!this.heldBooks.has(bookId)) {
        return true;
      }
    }
    return false;
  }

  private async executeSync(initialFeedback: boolean): Promise<void> {
    let showFeedback = initialFeedback;
    try {
      while (!this.destroyed) {
        const preExistingHeld = this.snapshotHeldSeqs();
        if (this.pendingWriteCount > 0) {
          await this.drainWrites();
          if (this.destroyed) return;
        }
        if (preExistingHeld.size > 0) {
          await this.retrySnapshotHeldWrites(preExistingHeld);
          if (this.destroyed) return;
          if (this.pendingWriteCount > 0) {
            await this.drainWrites();
            if (this.destroyed) return;
          }
        }
        this.pruneInvalidatedHeldBooks();
        if (this.isGuarded()) {
          this.deferredSync = true;
          if (showFeedback) this.deferredShowFeedback = true;
          await this.options.onStatusChanged?.();
          if (this.destroyed) return;
          if (this.replayAfterActive && !this.isGuarded()) {
            showFeedback = showFeedback || this.replayShowFeedback;
            continue;
          }
          return;
        }
        const syncedRevision = this.writeRevision;
        this.replayAfterActive = false;
        this.replayShowFeedback = false;
        let hasSyncableHeldBooks = false;
        for (const [heldId, held] of this.heldBooks) {
          if (this.shouldSyncBook(held.book)) {
            hasSyncableHeldBooks = true;
            this.overdueHeldBooks.add(heldId);
          }
        }
        if (hasSyncableHeldBooks && !showFeedback && !(await this.hasUnheldPendingUploads())) {
          await this.options.onStatusChanged?.();
          if (this.destroyed) return;
          if (!this.replayAfterActive && this.requestedWriteRevision <= syncedRevision) {
            return;
          }
          showFeedback = this.replayShowFeedback;
          continue;
        }
        await this.options.runSync(showFeedback);
        if (this.destroyed) return;
        this.pruneInvalidatedHeldBooks();
        for (const bookId of [...this.pendingUploadBooks]) {
          if (
            !this.heldBooks.has(bookId) &&
            (this.latestWriteRevisionByBook.get(bookId) ?? 0) <= syncedRevision
          ) {
            this.pendingUploadBooks.delete(bookId);
          }
        }
        if (!this.replayAfterActive && this.requestedWriteRevision <= syncedRevision) {
          return;
        }
        showFeedback = this.replayShowFeedback;
      }
    } finally {
      this.activeSyncPromise = null;
    }
  }

  private scheduleIdleTimer(): void {
    this.cancelIdleTimer();
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      void this.sync(false);
    }, this.idleDelayMs);
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }
}
