export const IDLE_SYNC_DELAY_MS = 2_500;

export type SyncGuard = 'conflict' | 'resolvingOpenProgress' | 'acceptingRemoteProgress';

export interface RelocationPosition {
  cfi: string;
  xpath: string | null;
  percentage: number;
  spineIndex: number;
}

export interface ProgressSyncCoordinatorOptions<TBook extends { id: string }> {
  idleDelayMs?: number;
  saveLocal: (book: TBook, location: RelocationPosition) => Promise<void>;
  runSync: (showFeedback: boolean) => Promise<void>;
  onStatusChanged?: () => Promise<void> | void;
}

export class ProgressSyncCoordinator<TBook extends { id: string }> {
  private readonly idleDelayMs: number;
  private readonly guards = new Set<SyncGuard>();
  private readonly lastSpineByBook = new Map<string, number>();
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
      return;
    }
    this.lastSpineByBook.delete(bookId);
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
      if (spine === undefined) continue;
      this.lastSpineByBook.delete(fromId);
      if (!this.lastSpineByBook.has(toId)) {
        this.lastSpineByBook.set(toId, spine);
      }
    }
  }

  resolveBookId(bookId: string): string {
    return this.remappedBookIds.get(bookId) ?? bookId;
  }

  enqueueWrite<T>(task: () => Promise<T>): Promise<T> {
    this.writeRevision += 1;
    this.pendingWriteCount += 1;
    const run = this.writeQueue.then(task).finally(() => {
      this.pendingWriteCount -= 1;
    });
    this.writeQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  drainWrites(): Promise<void> {
    if (this.pendingWriteCount === 0) return Promise.resolve();
    return this.drainPendingWrites();
  }

  private async drainPendingWrites(): Promise<void> {
    while (this.pendingWriteCount > 0) {
      await this.writeQueue;
    }
  }

  recordRelocation(book: TBook, location: RelocationPosition): Promise<void> {
    if (this.destroyed) return Promise.resolve();
    const previousSpine = this.lastSpineByBook.get(book.id);
    const chapterChanged = previousSpine !== undefined && previousSpine !== location.spineIndex;
    this.lastSpineByBook.set(book.id, location.spineIndex);
    this.cancelIdleTimer();

    const write = this.enqueueWrite(async () => {
      await this.options.saveLocal(book, location);
      await this.options.onStatusChanged?.();
    });

    if (chapterChanged) {
      void this.sync(false);
    } else {
      this.scheduleIdleTimer();
    }
    return write;
  }

  async flushOnExit(bookId?: string): Promise<void> {
    this.cancelIdleTimer();
    if (bookId !== undefined) this.clearBookSpine(bookId);
    await this.drainWrites();
    if (this.destroyed) return;
    await this.options.onStatusChanged?.();
    if (this.destroyed) return;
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
      if (showFeedback) this.replayShowFeedback = true;
      return this.activeSyncPromise;
    }
    const current = this.executeSync(showFeedback).finally(() => {
      if (this.activeSyncPromise === current) this.activeSyncPromise = null;
    });
    this.activeSyncPromise = current;
    return current;
  }

  destroy(): void {
    this.destroyed = true;
    this.cancelIdleTimer();
    this.guards.clear();
    this.lastSpineByBook.clear();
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

  private async executeSync(initialFeedback: boolean): Promise<void> {
    let showFeedback = initialFeedback;
    while (!this.destroyed) {
      if (this.pendingWriteCount > 0) {
        await this.drainWrites();
        if (this.destroyed) return;
      }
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
      await this.options.runSync(showFeedback);
      if (this.destroyed) return;
      if (!this.replayAfterActive && this.requestedWriteRevision <= syncedRevision) {
        return;
      }
      showFeedback = this.replayShowFeedback;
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
