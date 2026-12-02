import {
  clearAnnotationCreateAttempt,
  confirmAnnotationSync,
  confirmBookmarkSync,
  confirmSync,
  getBookAnnotations,
  getBookBookmarks,
  getBookClaimedAnnotationRemoteIds,
  getBooks,
  getPendingAnnotationSync,
  getPendingBookmarkSync,
  getPendingSync,
  getServerAnnotations,
  isBookSyncEligible,
  markAnnotationSyncFailure,
  markBookmarkSyncFailure,
  markSyncFailure,
  recordAnnotationCreateAttempt,
  reconcileBookAnnotations,
  reconcileBookBookmarks,
  reconcileSeriesAnnotations,
  type BookAnnotationsGroup,
  type BookRecord,
  type PendingAnnotationSyncItem,
  type PendingBookmarkSyncItem,
  type PendingSyncItem,
} from '../database/database';
import {
  matchAmbiguousRemoteAnnotation,
  type AmbiguousAnnotationCreateAttempt,
} from '../database/study-records';
import { KavitaError, type KavitaClient } from '../kavita/client';
import type { KavitaAnnotation, KavitaProgress } from '../kavita/types';
import type { StoredAnnotation } from '../reader/annotations';
import type { StoredReaderLocation } from '../reader/bookmarks';

const flushing = new Map<string, Promise<void>>();
const flushingStudy = new Map<string, Promise<void>>();

export function flushProgress(
  client: KavitaClient,
  serverId: string,
  canSync?: () => boolean | Promise<boolean>,
): Promise<void> {
  const pending = flushing.get(serverId);
  if (pending) return pending;
  const current = run(client, serverId, canSync, true).finally(() => {
    if (flushing.get(serverId) === current) flushing.delete(serverId);
  });
  flushing.set(serverId, current);
  return current;
}

function flushStudyItems(
  client: KavitaClient,
  serverId: string,
  canSync?: () => boolean | Promise<boolean>,
): Promise<void> {
  const active = flushing.get(serverId) ?? flushingStudy.get(serverId);
  if (active) return active;
  const current = run(client, serverId, canSync, false).finally(() => {
    if (flushingStudy.get(serverId) === current) flushingStudy.delete(serverId);
  });
  flushingStudy.set(serverId, current);
  return current;
}

function isNotFoundOrAbsentError(error: unknown): error is KavitaError {
  return error instanceof KavitaError && (error.status === 404 || error.status === 400);
}

interface AnnotationFlushContext {
  chapterAnnotations: Map<number, KavitaAnnotation[]>;
  claimedRemoteIdsByBook: Map<string, Set<number>>;
}

async function loadChapterAnnotationsForCreate(
  client: KavitaClient,
  chapterId: number,
  context: AnnotationFlushContext,
): Promise<KavitaAnnotation[]> {
  const cached = context.chapterAnnotations.get(chapterId);
  if (cached) return cached;
  if (typeof client.getAnnotations !== 'function') return [];
  const fetched = await client.getAnnotations(chapterId);
  const copy = [...fetched];
  context.chapterAnnotations.set(chapterId, copy);
  return copy;
}

async function loadClaimedRemoteIdsForBook(
  bookId: string,
  context: AnnotationFlushContext,
): Promise<Set<number>> {
  const cached = context.claimedRemoteIdsByBook.get(bookId);
  if (cached) return cached;
  const claimed = await getBookClaimedAnnotationRemoteIds(bookId);
  context.claimedRemoteIdsByBook.set(bookId, claimed);
  return claimed;
}

async function finalizeCreatedOrAdoptedAnnotation(
  client: KavitaClient,
  item: PendingAnnotationSyncItem,
  remote: KavitaAnnotation,
  context: AnnotationFlushContext,
): Promise<void> {
  const confirmation = await confirmAnnotationSync({
    id: item.id,
    bookId: item.bookId,
    expectedState: item.syncState,
    expectedRevision: item.syncRevision,
    remote,
  });
  if (confirmation.deletedDuringCreate && remote.id > 0) {
    context.claimedRemoteIdsByBook.get(item.bookId)?.delete(remote.id);
    const cachedChapter = context.chapterAnnotations.get(item.chapterId);
    if (cachedChapter) {
      context.chapterAnnotations.set(
        item.chapterId,
        cachedChapter.filter((entry) => entry.id !== remote.id),
      );
    }
    try {
      await client.deleteAnnotation(remote.id);
    } catch {
      // Best-effort orphan cleanup; next reconciliation will stay clean locally.
    }
  }
}

async function syncPendingAnnotation(
  client: KavitaClient,
  item: PendingAnnotationSyncItem,
  context: AnnotationFlushContext,
): Promise<void> {
  if (item.syncState === 'pending_delete') {
    let remoteIdToDelete = item.remoteId;
    if (remoteIdToDelete === null && item.ambiguousCreate) {
      const [existingRemote, claimedRemoteIds] = await Promise.all([
        loadChapterAnnotationsForCreate(client, item.chapterId, context),
        loadClaimedRemoteIdsForBook(item.bookId, context),
      ]);
      const matched = matchAmbiguousRemoteAnnotation(
        item.ambiguousCreate,
        existingRemote,
        claimedRemoteIds,
      );
      if (matched) {
        remoteIdToDelete = matched.id;
      }
    }
    if (remoteIdToDelete !== null) {
      try {
        await client.deleteAnnotation(remoteIdToDelete);
      } catch (error) {
        if (!isNotFoundOrAbsentError(error)) throw error;
        const remaining = await client.getAnnotations(item.chapterId);
        context.chapterAnnotations.set(item.chapterId, [...remaining]);
        if (remaining.some((remote) => remote.id === remoteIdToDelete)) throw error;
      }
      context.claimedRemoteIdsByBook.get(item.bookId)?.delete(remoteIdToDelete);
      const cachedChapter = context.chapterAnnotations.get(item.chapterId);
      if (cachedChapter) {
        context.chapterAnnotations.set(
          item.chapterId,
          cachedChapter.filter((entry) => entry.id !== remoteIdToDelete),
        );
      }
    }
    await confirmAnnotationSync({
      id: item.id,
      bookId: item.bookId,
      expectedState: 'pending_delete',
      expectedRevision: item.syncRevision,
    });
    return;
  }

  let unclaimStaleRemoteId: number | null = null;
  let adoptableAttempt: AmbiguousAnnotationCreateAttempt | null = item.ambiguousCreate ?? null;
  if (item.syncState === 'pending_update' && item.remoteId !== null) {
    try {
      const updated = await client.updateAnnotation({
        id: item.remoteId,
        libraryId: item.libraryId,
        seriesId: item.seriesId,
        volumeId: item.volumeId,
        chapterId: item.chapterId,
        xPath: item.xpath,
        endingXPath: item.endingXPath ?? item.xpath,
        selectedText: item.excerpt,
        note: item.note,
        context: item.context,
        chapterTitle: item.chapterTitle,
        pageNumber: item.pageNumber,
        selectedSlotIndex: item.slotIndex,
        containsSpoiler: item.containsSpoiler,
      });
      await confirmAnnotationSync({
        id: item.id,
        bookId: item.bookId,
        expectedState: 'pending_update',
        expectedRevision: item.syncRevision,
        remote: updated,
      });
      return;
    } catch (error) {
      if (!isNotFoundOrAbsentError(error)) throw error;
      const remoteList = await client.getAnnotations(item.chapterId);
      context.chapterAnnotations.set(item.chapterId, [...remoteList]);
      if (remoteList.some((remote) => remote.id === item.remoteId)) throw error;
      unclaimStaleRemoteId = item.remoteId;
      adoptableAttempt = null;
      // Annotation was deleted remotely; fall through to re-create so local edits aren't lost.
    }
  }

  const [existingRemote, claimedRemoteIds] = await Promise.all([
    loadChapterAnnotationsForCreate(client, item.chapterId, context),
    loadClaimedRemoteIdsForBook(item.bookId, context),
  ]);
  if (unclaimStaleRemoteId !== null) {
    claimedRemoteIds.delete(unclaimStaleRemoteId);
  }
  const matched = matchAmbiguousRemoteAnnotation(
    adoptableAttempt,
    existingRemote,
    claimedRemoteIds,
  );
  if (matched) {
    claimedRemoteIds.add(matched.id);
    const remoteMatchesPayload =
      matched.commentPlainText.trim() === item.note.trim() &&
      matched.selectedSlotIndex === item.slotIndex &&
      matched.containsSpoiler === item.containsSpoiler;
    if (remoteMatchesPayload) {
      await finalizeCreatedOrAdoptedAnnotation(client, item, matched, context);
      return;
    }
    const updated = await client.updateAnnotation({
      id: matched.id,
      libraryId: item.libraryId,
      seriesId: item.seriesId,
      volumeId: item.volumeId,
      chapterId: item.chapterId,
      xPath: item.xpath,
      endingXPath: item.endingXPath ?? item.xpath,
      selectedText: item.excerpt,
      note: item.note,
      context: item.context,
      chapterTitle: item.chapterTitle,
      pageNumber: item.pageNumber,
      selectedSlotIndex: item.slotIndex,
      containsSpoiler: item.containsSpoiler,
    });
    const cachedChapter = context.chapterAnnotations.get(item.chapterId);
    if (cachedChapter) {
      context.chapterAnnotations.set(
        item.chapterId,
        cachedChapter.map((entry) => (entry.id === updated.id ? updated : entry)),
      );
    }
    await finalizeCreatedOrAdoptedAnnotation(client, item, updated, context);
    return;
  }

  const createAttempt: AmbiguousAnnotationCreateAttempt = {
    xpath: item.xpath,
    endingXPath: item.endingXPath ?? item.xpath,
    excerpt: item.excerpt,
    pageNumber: item.pageNumber,
    note: item.note,
    slotIndex: item.slotIndex,
    containsSpoiler: item.containsSpoiler,
    preExistingRemoteIds: existingRemote.map((entry) => entry.id),
    startedAt: new Date().toISOString(),
  };
  await recordAnnotationCreateAttempt(item.bookId, item.id, createAttempt);

  let created: KavitaAnnotation;
  try {
    created = await client.createAnnotation({
      libraryId: item.libraryId,
      seriesId: item.seriesId,
      volumeId: item.volumeId,
      chapterId: item.chapterId,
      xPath: item.xpath,
      endingXPath: item.endingXPath ?? item.xpath,
      selectedText: item.excerpt,
      note: item.note,
      context: item.context,
      chapterTitle: item.chapterTitle,
      pageNumber: item.pageNumber,
      selectedSlotIndex: item.slotIndex,
      containsSpoiler: item.containsSpoiler,
    });
  } catch (error) {
    context.chapterAnnotations.delete(item.chapterId);
    const definitelyNotCommitted =
      error instanceof KavitaError &&
      (error.transportDenied ||
        (error.status !== undefined &&
          error.status >= 400 &&
          error.status < 500 &&
          error.status !== 408 &&
          error.status !== 429));
    if (definitelyNotCommitted) {
      await clearAnnotationCreateAttempt(item.bookId, item.id).catch(() => {});
    }
    throw error;
  }
  claimedRemoteIds.add(created.id);
  context.chapterAnnotations.get(item.chapterId)?.push(created);
  await finalizeCreatedOrAdoptedAnnotation(client, item, created, context);
}

async function deleteRemoteBookmarkIdempotent(
  client: KavitaClient,
  chapterId: number,
  pageNumber: number,
  title: string,
): Promise<void> {
  try {
    await client.deletePersonalToc(chapterId, pageNumber, title);
  } catch (error) {
    if (!isNotFoundOrAbsentError(error)) throw error;
    const remaining = await client.getPersonalToc(chapterId);
    const stillPresent = remaining.some(
      (entry) => entry.pageNumber === pageNumber && entry.title.trim() === title.trim(),
    );
    if (stillPresent) throw error;
  }
}

async function createRemoteBookmarkIdempotent(
  client: KavitaClient,
  item: PendingBookmarkSyncItem,
): Promise<number | null> {
  try {
    await client.createPersonalToc({
      libraryId: item.libraryId,
      seriesId: item.seriesId,
      volumeId: item.volumeId,
      chapterId: item.chapterId,
      pageNumber: item.pageNumber,
      title: item.label,
      bookScrollId: item.xpath,
      selectedText: item.excerpt || null,
    });
    return item.remoteId;
  } catch (error) {
    if (!(error instanceof KavitaError) || error.status !== 400) throw error;
    const existing = await client.getPersonalToc(item.chapterId);
    const match = existing.find(
      (entry) => entry.pageNumber === item.pageNumber && entry.title.trim() === item.label.trim(),
    );
    if (!match) throw error;
    return match.id;
  }
}

async function syncPendingBookmark(
  client: KavitaClient,
  item: PendingBookmarkSyncItem,
): Promise<void> {
  if (item.syncState === 'pending_delete') {
    const targetTitle = item.remoteTitle ?? item.label;
    const targetPage = item.remotePageNumber ?? item.pageNumber;
    await deleteRemoteBookmarkIdempotent(client, item.chapterId, targetPage, targetTitle);
    await confirmBookmarkSync({
      id: item.id,
      bookId: item.bookId,
      expectedState: 'pending_delete',
      expectedRevision: item.syncRevision,
    });
    return;
  }

  if (item.syncState === 'pending_update' && item.remoteTitle !== null) {
    const oldPage = item.remotePageNumber ?? item.pageNumber;
    await deleteRemoteBookmarkIdempotent(client, item.chapterId, oldPage, item.remoteTitle);
  }

  const remoteId = await createRemoteBookmarkIdempotent(client, item);
  const confirmation = await confirmBookmarkSync({
    id: item.id,
    bookId: item.bookId,
    expectedState: item.syncState,
    expectedRevision: item.syncRevision,
    syncedTitle: item.label,
    syncedPageNumber: item.pageNumber,
    remoteId,
  });
  if (confirmation.deletedDuringSync) {
    try {
      await deleteRemoteBookmarkIdempotent(client, item.chapterId, item.pageNumber, item.label);
    } catch {
      // Best-effort cleanup if deleted locally during flight.
    }
  }
}

async function run(
  client: KavitaClient,
  serverId: string,
  canSync?: () => boolean | Promise<boolean>,
  includeProgress = true,
): Promise<void> {
  const failures: unknown[] = [];
  let progressFailureCount = 0;
  let studyFailureCount = 0;
  const attemptedProgress = new Map<string, PendingSyncItem>();
  const attemptedAnnotations = new Map<string, string>();
  const attemptedBookmarks = new Map<string, string>();
  const checkOnline = (): boolean | Promise<boolean> => (canSync ? canSync() : true);

  while (true) {
    let stoppedOffline = false;
    let stoppedByTransport = false;
    let nextProgress: PendingSyncItem[] = [];

    if (includeProgress) {
      const pendingProgress = await getPendingSync(serverId);
      nextProgress = pendingProgress.filter((item) => {
        const previous = attemptedProgress.get(item.bookId);
        return previous?.revision !== item.revision || previous.updatedAt !== item.updatedAt;
      });

      for (const item of nextProgress) {
        const online = checkOnline();
        if (!(typeof online === 'boolean' ? online : await online)) {
          stoppedOffline = true;
          break;
        }
        attemptedProgress.set(item.bookId, item);
        try {
          await client.saveProgress(JSON.parse(item.payload) as KavitaProgress);
          await confirmSync(item.bookId, new Date().toISOString(), item.revision, item.updatedAt);
        } catch (error) {
          if (error instanceof KavitaError && error.transportDenied) {
            stoppedByTransport = true;
            break;
          }
          await markSyncFailure(
            item.bookId,
            error instanceof Error ? error.message : 'Sync failed',
            item.revision,
            item.updatedAt,
          );
          progressFailureCount += 1;
          failures.push(error);
        }
      }
    }

    if (stoppedByTransport) break;

    if (stoppedOffline) {
      if (failures.length > 0) break;
      throw new KavitaError(
        'Kavita could not be reached. Check the address and network.',
        'network',
      );
    }

    if (includeProgress) {
      await flushingStudy.get(serverId)?.catch(() => {});
    }

    const [pendingAnnotations, pendingBookmarks] = await Promise.all([
      getPendingAnnotationSync(serverId),
      getPendingBookmarkSync(serverId),
    ]);

    const nextAnnotations = pendingAnnotations.filter((item) => {
      const key = `${item.syncState}:${item.syncRevision}:${item.updatedAt}`;
      return attemptedAnnotations.get(item.id) !== key;
    });
    const nextBookmarks = pendingBookmarks.filter((item) => {
      const key = `${item.syncState}:${item.syncRevision}:${item.updatedAt}`;
      return attemptedBookmarks.get(item.id) !== key;
    });

    if (nextProgress.length === 0 && nextAnnotations.length === 0 && nextBookmarks.length === 0) {
      break;
    }

    const annotationContext: AnnotationFlushContext = {
      chapterAnnotations: new Map(),
      claimedRemoteIdsByBook: new Map(),
    };

    for (const item of nextAnnotations) {
      const online = checkOnline();
      if (!(typeof online === 'boolean' ? online : await online)) {
        stoppedOffline = true;
        break;
      }
      attemptedAnnotations.set(item.id, `${item.syncState}:${item.syncRevision}:${item.updatedAt}`);
      try {
        await syncPendingAnnotation(client, item, annotationContext);
      } catch (error) {
        if (error instanceof KavitaError && error.transportDenied) {
          stoppedByTransport = true;
          break;
        }
        await markAnnotationSyncFailure(
          item.id,
          item.bookId,
          error instanceof Error ? error.message : 'Annotation sync failed',
          item.syncRevision,
        );
        studyFailureCount += 1;
        failures.push(error);
      }
    }

    if (stoppedByTransport) break;

    if (!stoppedOffline) {
      for (const item of nextBookmarks) {
        const online = checkOnline();
        if (!(typeof online === 'boolean' ? online : await online)) {
          stoppedOffline = true;
          break;
        }
        attemptedBookmarks.set(item.id, `${item.syncState}:${item.syncRevision}:${item.updatedAt}`);
        try {
          await syncPendingBookmark(client, item);
        } catch (error) {
          if (error instanceof KavitaError && error.transportDenied) {
            stoppedByTransport = true;
            break;
          }
          await markBookmarkSyncFailure(
            item.id,
            item.bookId,
            error instanceof Error ? error.message : 'Bookmark sync failed',
            item.syncRevision,
          );
          studyFailureCount += 1;
          failures.push(error);
        }
      }
    }

    if (stoppedByTransport) break;

    if (stoppedOffline) {
      if (failures.length > 0) break;
      throw new KavitaError(
        'Kavita could not be reached. Check the address and network.',
        'network',
      );
    }
  }

  if (failures.length > 0) {
    const message =
      studyFailureCount === 0
        ? `${progressFailureCount} reading progress item${progressFailureCount === 1 ? '' : 's'} failed to sync.`
        : progressFailureCount === 0
          ? `${studyFailureCount} study item${studyFailureCount === 1 ? '' : 's'} failed to sync.`
          : `${failures.length} sync items failed to sync.`;
    throw new AggregateError(failures, message);
  }
}

export async function syncBookStudyData(
  client: KavitaClient,
  book: BookRecord,
  signal?: AbortSignal,
  canSync?: () => boolean | Promise<boolean>,
): Promise<{ annotations: StoredAnnotation[]; bookmarks: StoredReaderLocation[] }> {
  const loadLocalStudyData = async () => {
    const [annotations, bookmarks] = await Promise.all([
      getBookAnnotations(book.id),
      getBookBookmarks(book.id),
    ]);
    return { annotations, bookmarks };
  };

  if (book.remoteAvailable === false || book.syncProgress === false) {
    return loadLocalStudyData();
  }

  if (!(await isBookSyncEligible(book.id))) {
    return loadLocalStudyData();
  }

  if (signal?.aborted || (canSync && !(await canSync()))) {
    throw new DOMException('Aborted', 'AbortError');
  }

  try {
    await flushStudyItems(client, book.serverId, canSync);
  } catch {
    // Reconcile preserves still-pending local items if a flush item failed.
  }

  if (signal?.aborted || (canSync && !(await canSync()))) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const [remoteAnnotations, remoteBookmarks] = await Promise.all([
    client.getAnnotations(book.chapterId, signal),
    client.getPersonalToc(book.chapterId, signal),
  ]);
  const [annotations, bookmarks] = await Promise.all([
    reconcileBookAnnotations(book.id, remoteAnnotations),
    reconcileBookBookmarks(book.id, remoteBookmarks),
  ]);
  return { annotations, bookmarks };
}

export async function syncLibraryAnnotations(
  client: KavitaClient,
  serverId: string,
  books?: readonly BookRecord[],
  signal?: AbortSignal,
  canSync?: () => boolean | Promise<boolean>,
): Promise<BookAnnotationsGroup[]> {
  if (signal?.aborted || (canSync && !(await canSync()))) {
    throw new DOMException('Aborted', 'AbortError');
  }

  try {
    await flushStudyItems(client, serverId, canSync);
  } catch {
    // Continue pulling remote annotations even if an unrelated queue item failed.
  }

  if (signal?.aborted || (canSync && !(await canSync()))) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const storedBooks = await getBooks(serverId, { includeDescription: false });
  const storedById = new Map(storedBooks.map((item) => [item.id, item]));
  const catalog = books ?? storedBooks;
  if (signal?.aborted || (canSync && !(await canSync()))) {
    throw new DOMException('Aborted', 'AbortError');
  }

  const seriesIds = [
    ...new Set(
      catalog
        .filter((book) => {
          if (
            book.serverId !== serverId ||
            book.remoteAvailable === false ||
            book.syncProgress === false
          ) {
            return false;
          }
          const stored = storedById.get(book.id);
          return !stored || (stored.remoteAvailable !== false && stored.syncProgress !== false);
        })
        .map((book) => book.seriesId),
    ),
  ];

  const concurrency = 4;
  let cursor = 0;
  const workers = Array.from({ length: Math.min(concurrency, seriesIds.length) }, async () => {
    while (cursor < seriesIds.length) {
      if (signal?.aborted || (canSync && !(await canSync()))) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const index = cursor;
      cursor += 1;
      const seriesId = seriesIds[index]!;
      const remote = await client.getSeriesAnnotations(seriesId, signal);
      await reconcileSeriesAnnotations(serverId, seriesId, remote);
    }
  });
  await Promise.all(workers);

  return getServerAnnotations(serverId);
}
