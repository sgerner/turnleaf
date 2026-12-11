import type { capTask, SQLiteDBConnection } from '@capacitor-community/sqlite';
import { sanitizeEpubFileName } from '../kavita/normalization';
import type * as NotesBackupModule from '../reader/notes-backup';
import type { PortableReadingState, ReadingNotesBackup } from '../reader/notes-backup';
import type { BookRecord, RestoredBackupBookSummary, StagedReadingNoteRecord } from './database';

const SQLITE_PARAMETER_CHUNK_SIZE = 500;
const SYNTHETIC_STAGED_OR_OFFLINE_SUFFIX = /:(?:offline|staged)(?:-\d+)?$/;

export interface StagedLineageCandidate {
  id: string;
  libraryId: number;
  seriesId: number;
  chapterId: number;
  fileId?: number | null;
  title: string;
  author: string | null;
  series: string | null;
  chapterKey?: string | null;
  fileName?: string | null;
  syncProgress?: boolean;
}

export interface StagedReconciliationDeps {
  hasNonEmptyReaderPreferenceValue: (value: string | undefined) => boolean;
  parseBookIdCoordinates: (
    bookId: string,
  ) => { seriesId: number; chapterId: number; fileId: number | null } | null;
  extractNormalizedWorkIsbn: (chapterKey: string | null | undefined) => string | null;
  extractNormalizedIsbn: (book: { chapterKey?: string | null }) => string | null;
  normalizeLineageText: (value: string | null | undefined) => string;
  hasSameWorkIdentity: (a: StagedLineageCandidate, b: StagedLineageCandidate) => boolean;
  hasConflictingChapterIdentity: (a: StagedLineageCandidate, b: StagedLineageCandidate) => boolean;
  matchBookLineage: (
    existing: readonly StagedLineageCandidate[],
    incoming: readonly StagedLineageCandidate[],
    preMatchedOldIds?: ReadonlySet<string>,
    preMatchedNewIds?: ReadonlySet<string>,
    options?: { allowUnsyncedBooks?: boolean },
  ) => { remapped: Map<string, string>; sameIdMatchedIds: Set<string> };
}

interface StagedTableCandidate extends StagedLineageCandidate {
  libraryId: number;
  seriesId: number;
  chapterId: number;
  fileId: number | null;
  sourceBookId: string;
  normalizedSourceBookId: string;
  hasSemanticMeta: boolean;
}

function chunkValues<T>(items: readonly T[], size = SQLITE_PARAMETER_CHUNK_SIZE): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

export function serializeStagedNoteMeta(row: StagedReadingNoteRecord): string | undefined {
  const normalizedSourceId = row.sourceBookId.replace(SYNTHETIC_STAGED_OR_OFFLINE_SUFFIX, '');
  const cleanTitle = row.title.trim();
  const hasRealTitle = Boolean(
    cleanTitle && cleanTitle !== row.sourceBookId && cleanTitle !== normalizedSourceId,
  );
  const meta: Record<string, unknown> = {
    title: hasRealTitle ? cleanTitle : row.sourceBookId,
    author: row.author ?? null,
    series: row.series ?? null,
    ...(row.chapterKey ? { chapterKey: row.chapterKey } : {}),
    ...(row.fileName ? { fileName: row.fileName } : {}),
    ...(row.libraryId != null ? { libraryId: row.libraryId } : {}),
    ...(row.seriesId != null ? { seriesId: row.seriesId } : {}),
    ...(row.chapterId != null ? { chapterId: row.chapterId } : {}),
    ...(row.fileId != null ? { fileId: row.fileId } : {}),
  };
  if (
    !hasRealTitle &&
    !row.author &&
    !row.series &&
    !row.chapterKey &&
    !row.fileName &&
    row.libraryId == null &&
    row.seriesId == null &&
    row.chapterId == null &&
    row.fileId == null
  ) {
    return undefined;
  }
  return JSON.stringify(meta);
}

export function parseStagedReadingState(
  raw: string | null | undefined,
): PortableReadingState | null {
  if (!raw || !raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (typeof record.cfi !== 'string') return null;
  const cfi = record.cfi.trim();
  if (!cfi) return null;
  if (
    typeof record.percentage !== 'number' ||
    !Number.isFinite(record.percentage) ||
    record.percentage < 0 ||
    record.percentage > 1
  ) {
    return null;
  }
  if (typeof record.localUpdatedAt !== 'string') return null;
  const localUpdatedAt = record.localUpdatedAt.trim();
  if (!localUpdatedAt) return null;
  const xpath =
    typeof record.xpath === 'string' && record.xpath.trim() ? record.xpath.trim() : null;
  const chapterLabel =
    typeof record.chapterLabel === 'string' && record.chapterLabel.trim()
      ? record.chapterLabel.trim()
      : null;
  return {
    cfi,
    xpath,
    percentage: record.percentage,
    ...(chapterLabel !== null ? { chapterLabel } : {}),
    localUpdatedAt,
  };
}

export function isStrictlyNewerStagedTimestamp(candidate: string, baseline: string): boolean {
  const candidateTime = Date.parse(candidate);
  const baselineTime = Date.parse(baseline);
  if (Number.isFinite(candidateTime) && Number.isFinite(baselineTime)) {
    return candidateTime > baselineTime;
  }
  return candidate > baseline;
}

export function applyStagedReadingStateToBrowserState(
  stagedRow: StagedReadingNoteRecord,
  targetId: string,
  state: {
    readingState: Record<
      string,
      {
        cfi: string;
        xpath: string | null;
        percentage: number;
        chapterLabel?: string | null;
        localUpdatedAt: string;
        syncedLocalUpdatedAt: string | null;
        localSyncedAt?: string | null;
        serverPageNum?: number | null;
        serverXpath?: string | null;
        serverUpdatedAt: string | null;
        pendingSync: boolean;
        syncRevision?: number | null;
      }
    >;
    syncQueue: Record<string, { revision?: number }>;
  },
  normalizeChapterLabel: (value: string | null | undefined) => string | null,
): void {
  const stagedReadingState = parseStagedReadingState(stagedRow.readingStateJson);
  if (!stagedReadingState) return;
  const currentReading = state.readingState[targetId];
  if (
    currentReading &&
    currentReading.localUpdatedAt &&
    !isStrictlyNewerStagedTimestamp(
      stagedReadingState.localUpdatedAt,
      currentReading.localUpdatedAt,
    )
  ) {
    return;
  }
  state.readingState[targetId] = {
    cfi: stagedReadingState.cfi,
    xpath: stagedReadingState.xpath,
    percentage: stagedReadingState.percentage,
    chapterLabel: normalizeChapterLabel(stagedReadingState.chapterLabel),
    localUpdatedAt: stagedReadingState.localUpdatedAt,
    syncedLocalUpdatedAt: currentReading?.syncedLocalUpdatedAt ?? null,
    localSyncedAt: currentReading?.localSyncedAt ?? currentReading?.syncedLocalUpdatedAt ?? null,
    serverPageNum: currentReading?.serverPageNum ?? null,
    serverXpath: currentReading?.serverXpath ?? null,
    serverUpdatedAt: currentReading?.serverUpdatedAt ?? null,
    pendingSync: false,
    syncRevision:
      Math.max(
        Number(currentReading?.syncRevision ?? 0),
        Number(state.syncQueue[targetId]?.revision ?? 0),
      ) + 1,
  };
  delete state.syncQueue[targetId];
}

export function buildStagedReadingStatePromotionTasks(
  stagedRow: StagedReadingNoteRecord,
  targetId: string,
  readingByBookId: Map<
    string,
    {
      cfi: string;
      xpath: string | null;
      localUpdatedAt: string;
      localSyncedAt: string | null;
      pendingSync: boolean;
      percentage: number | null;
      serverPageNum: number | null;
      syncRevision: number;
    }
  >,
  createReadingStateTask: (
    bookId: string,
    cfi: string,
    xpath: string | null,
    percentage: number,
    chapterLabel: string | null,
    updatedAt: string,
    pendingSync?: boolean,
  ) => capTask,
  normalizeChapterLabel: (value: string | null | undefined) => string | null,
): capTask[] {
  const stagedReadingState = parseStagedReadingState(stagedRow.readingStateJson);
  if (!stagedReadingState) return [];
  const currentReading = readingByBookId.get(targetId);
  if (
    currentReading &&
    currentReading.localUpdatedAt &&
    !isStrictlyNewerStagedTimestamp(
      stagedReadingState.localUpdatedAt,
      currentReading.localUpdatedAt,
    )
  ) {
    return [];
  }
  readingByBookId.set(targetId, {
    cfi: stagedReadingState.cfi,
    xpath: stagedReadingState.xpath,
    localUpdatedAt: stagedReadingState.localUpdatedAt,
    localSyncedAt: currentReading?.localSyncedAt ?? null,
    pendingSync: false,
    percentage: stagedReadingState.percentage,
    serverPageNum: currentReading?.serverPageNum ?? null,
    syncRevision: (currentReading?.syncRevision ?? 0) + 1,
  });
  return [
    createReadingStateTask(
      targetId,
      stagedReadingState.cfi,
      stagedReadingState.xpath,
      stagedReadingState.percentage,
      normalizeChapterLabel(stagedReadingState.chapterLabel),
      stagedReadingState.localUpdatedAt,
      false,
    ),
    {
      statement: 'DELETE FROM sync_queue WHERE book_id=?',
      values: [targetId],
    },
  ];
}

export const SELECT_STAGED_READING_NOTES_SQL = `SELECT staged_id, server_id, source_book_id, title, author, series, chapter_key,
        file_name, library_id, series_id, chapter_id, file_id,
        bookmarks_json, annotations_json, reading_state_json, updated_at
 FROM staged_reading_notes
 WHERE server_id = ?
 ORDER BY updated_at ASC, staged_id ASC`;

export const SELECT_ALL_STAGED_READING_NOTES_SQL = `SELECT staged_id, server_id, source_book_id, title, author, series, chapter_key,
        file_name, library_id, series_id, chapter_id, file_id,
        bookmarks_json, annotations_json, reading_state_json, updated_at
 FROM staged_reading_notes
 ORDER BY updated_at ASC, staged_id ASC`;

export async function queryStagedReadingNotesOnConnection(
  queryFn: (statement: string, values?: unknown[]) => Promise<{ values?: unknown[] }>,
  serverId: string | undefined,
  deps: {
    parseStagedReadingNoteRecord: (raw: unknown) => StagedReadingNoteRecord | null;
    isMissingTableError: (error: unknown, tableName: string) => boolean;
  },
): Promise<StagedReadingNoteRecord[]> {
  try {
    const result =
      serverId !== undefined
        ? await queryFn(SELECT_STAGED_READING_NOTES_SQL, [serverId])
        : await queryFn(SELECT_ALL_STAGED_READING_NOTES_SQL);
    const rows: StagedReadingNoteRecord[] = [];
    for (const row of (result.values ?? []) as Record<string, unknown>[]) {
      const normalized = deps.parseStagedReadingNoteRecord({
        stagedId: row.staged_id,
        serverId: row.server_id,
        sourceBookId: row.source_book_id,
        title: row.title,
        author: row.author,
        series: row.series,
        chapterKey: row.chapter_key,
        fileName: row.file_name,
        libraryId: row.library_id,
        seriesId: row.series_id,
        chapterId: row.chapter_id,
        fileId: row.file_id,
        bookmarksJson: row.bookmarks_json,
        annotationsJson: row.annotations_json,
        readingStateJson: row.reading_state_json,
        updatedAt: row.updated_at,
      });
      if (normalized) rows.push(normalized);
    }
    return rows;
  } catch (error) {
    if (deps.isMissingTableError(error, 'staged_reading_notes')) return [];
    throw error;
  }
}

export function upsertStagedReadingNoteTask(
  row: StagedReadingNoteRecord,
  options?: { includeReadingState?: boolean },
): capTask {
  if (options?.includeReadingState === false) {
    return {
      statement: `INSERT INTO staged_reading_notes (
          staged_id, server_id, source_book_id, title, author, series, chapter_key,
          file_name, library_id, series_id, chapter_id, file_id,
          bookmarks_json, annotations_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(staged_id) DO UPDATE SET
          source_book_id=excluded.source_book_id,
          title=excluded.title,
          author=excluded.author,
          series=excluded.series,
          chapter_key=excluded.chapter_key,
          file_name=excluded.file_name,
          library_id=excluded.library_id,
          series_id=excluded.series_id,
          chapter_id=excluded.chapter_id,
          file_id=excluded.file_id,
          bookmarks_json=excluded.bookmarks_json,
          annotations_json=excluded.annotations_json,
          updated_at=excluded.updated_at`,
      values: [
        row.stagedId,
        row.serverId,
        row.sourceBookId,
        row.title,
        row.author,
        row.series,
        row.chapterKey,
        row.fileName,
        row.libraryId,
        row.seriesId,
        row.chapterId,
        row.fileId,
        row.bookmarksJson,
        row.annotationsJson,
        row.updatedAt,
      ],
    };
  }
  return {
    statement: `INSERT INTO staged_reading_notes (
        staged_id, server_id, source_book_id, title, author, series, chapter_key,
        file_name, library_id, series_id, chapter_id, file_id,
        bookmarks_json, annotations_json, reading_state_json, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(staged_id) DO UPDATE SET
        source_book_id=excluded.source_book_id,
        title=excluded.title,
        author=excluded.author,
        series=excluded.series,
        chapter_key=excluded.chapter_key,
        file_name=excluded.file_name,
        library_id=excluded.library_id,
        series_id=excluded.series_id,
        chapter_id=excluded.chapter_id,
        file_id=excluded.file_id,
        bookmarks_json=excluded.bookmarks_json,
        annotations_json=excluded.annotations_json,
        reading_state_json=excluded.reading_state_json,
        updated_at=excluded.updated_at`,
    values: [
      row.stagedId,
      row.serverId,
      row.sourceBookId,
      row.title,
      row.author,
      row.series,
      row.chapterKey,
      row.fileName,
      row.libraryId,
      row.seriesId,
      row.chapterId,
      row.fileId,
      row.bookmarksJson,
      row.annotationsJson,
      row.readingStateJson ?? null,
      row.updatedAt,
    ],
  };
}

export async function buildLegacyStagedNotesMigrationTasks(
  db: Pick<SQLiteDBConnection, 'query'>,
  deps: {
    isMissingTableError: (error: unknown, tableName: string) => boolean;
    extractLegacyOrphanedStagedNotes: (
      entries: Iterable<readonly [string, string]>,
      activeBookIds: ReadonlySet<string>,
      now: string,
      allowedServerIds?: ReadonlySet<string>,
    ) => { records: StagedReadingNoteRecord[]; keysToDelete: string[] };
  },
): Promise<capTask[]> {
  let preferenceRows: Record<string, unknown>[];
  try {
    preferenceRows =
      (
        await db.query(
          `SELECT key, value FROM preferences
           WHERE (key LIKE 'readerBookmarks:%'
               OR key LIKE 'readerAnnotations:%'
               OR key LIKE 'readerNoteMeta:%')
             AND (key LIKE '%:offline%' OR key LIKE '%:staged%')`,
        )
      ).values ?? [];
  } catch (error) {
    if (deps.isMissingTableError(error, 'preferences')) return [];
    throw error;
  }
  if (preferenceRows.length === 0) return [];

  let bookRows: Record<string, unknown>[];
  let serverRows: Record<string, unknown>[];
  try {
    const [booksResult, serversResult] = await Promise.all([
      db.query('SELECT id FROM books'),
      db.query('SELECT id FROM server_config'),
    ]);
    bookRows = booksResult.values ?? [];
    serverRows = serversResult.values ?? [];
  } catch (error) {
    if (
      deps.isMissingTableError(error, 'books') ||
      deps.isMissingTableError(error, 'server_config')
    ) {
      return [];
    }
    throw error;
  }

  const activeBookIds = new Set(bookRows.map((row) => String(row.id)));
  const serverIds = new Set(serverRows.map((row) => String(row.id)));
  if (serverIds.size === 0) return [];

  const extracted = deps.extractLegacyOrphanedStagedNotes(
    preferenceRows.map((row) => [String(row.key), String(row.value)] as const),
    activeBookIds,
    new Date().toISOString(),
    serverIds,
  );
  const tasks: capTask[] = extracted.records.map((record) =>
    upsertStagedReadingNoteTask(record, { includeReadingState: false }),
  );
  for (const chunk of chunkValues(extracted.keysToDelete, SQLITE_PARAMETER_CHUNK_SIZE)) {
    tasks.push({
      statement: `DELETE FROM preferences WHERE key IN (${placeholders(chunk.length)})`,
      values: chunk,
    });
  }
  return tasks;
}

export function planStagedReadingNotesReconciliation(
  stagedNotes: readonly StagedReadingNoteRecord[],
  incomingBooks: readonly BookRecord[],
  unchangedActiveBooks: readonly StagedLineageCandidate[],
  alreadyClaimedIncomingIds: ReadonlySet<string>,
  preserveMissing: boolean,
  deps: StagedReconciliationDeps,
): Map<string, string> {
  const matchedTargetByStagedId = new Map<string, string>();
  if (
    stagedNotes.length === 0 ||
    (incomingBooks.length === 0 && unchangedActiveBooks.length === 0)
  ) {
    return matchedTargetByStagedId;
  }

  const stagedCandidates: StagedTableCandidate[] = [];
  for (const row of stagedNotes) {
    const hasBookmarks = deps.hasNonEmptyReaderPreferenceValue(row.bookmarksJson);
    const hasAnnotations = deps.hasNonEmptyReaderPreferenceValue(row.annotationsJson);
    const hasReadingState = parseStagedReadingState(row.readingStateJson) !== null;
    if (!hasBookmarks && !hasAnnotations && !hasReadingState) continue;
    const coords = deps.parseBookIdCoordinates(row.sourceBookId);
    const normalizedSourceBookId = row.sourceBookId.replace(SYNTHETIC_STAGED_OR_OFFLINE_SUFFIX, '');
    const seriesId = row.seriesId ?? coords?.seriesId ?? 0;
    const chapterId = row.chapterId ?? coords?.chapterId ?? 0;
    const libraryId = row.libraryId ?? 0;
    const fileId = row.fileId ?? coords?.fileId ?? null;
    const fileName = row.fileName ?? null;
    const chapterKey = row.chapterKey ?? null;
    const rawTitle = row.title.trim();
    const hasSemanticMeta =
      Boolean(
        rawTitle &&
        rawTitle !== row.sourceBookId &&
        rawTitle !== normalizedSourceBookId &&
        rawTitle !== `Book ${chapterId}`,
      ) || Boolean(deps.extractNormalizedWorkIsbn(chapterKey));
    stagedCandidates.push({
      id: row.stagedId,
      sourceBookId: row.sourceBookId,
      normalizedSourceBookId,
      libraryId,
      seriesId,
      chapterId,
      fileId,
      fileName,
      title: hasSemanticMeta ? rawTitle : '',
      author: row.author ?? null,
      series: row.series ?? null,
      chapterKey,
      hasSemanticMeta,
    });
  }
  if (stagedCandidates.length === 0) {
    return matchedTargetByStagedId;
  }

  const incomingById = new Map(incomingBooks.map((book) => [book.id, book]));
  const claimedStagedIds = new Set<string>();
  const claimedNewIds = new Set<string>(alreadyClaimedIncomingIds);
  const claimedByStagedNewIds = new Set<string>();

  const matchesStagedWork = (staged: StagedTableCandidate, book: BookRecord): boolean => {
    if (book.syncProgress === false) {
      const stagedFileName = deps.normalizeLineageText(staged.fileName);
      const bookFileName = deps.normalizeLineageText(book.fileName);
      if (stagedFileName && bookFileName && stagedFileName !== bookFileName) {
        return false;
      }
    }
    if (!staged.hasSemanticMeta) return true;
    return (
      deps.hasSameWorkIdentity(staged, book) && !deps.hasConflictingChapterIdentity(staged, book)
    );
  };

  for (const staged of stagedCandidates) {
    const exact =
      incomingById.get(staged.sourceBookId) ?? incomingById.get(staged.normalizedSourceBookId);
    if (exact && !claimedByStagedNewIds.has(exact.id) && matchesStagedWork(staged, exact)) {
      claimedStagedIds.add(staged.id);
      claimedNewIds.add(exact.id);
      claimedByStagedNewIds.add(exact.id);
      matchedTargetByStagedId.set(staged.id, exact.id);
    }
  }

  for (const staged of stagedCandidates) {
    if (claimedStagedIds.has(staged.id)) continue;
    if (staged.fileId != null) {
      const fileMatches = incomingBooks.filter(
        (book) =>
          !claimedNewIds.has(book.id) &&
          book.fileId === staged.fileId &&
          matchesStagedWork(staged, book),
      );
      if (fileMatches.length === 1) {
        const matched = fileMatches[0]!;
        claimedStagedIds.add(staged.id);
        claimedNewIds.add(matched.id);
        claimedByStagedNewIds.add(matched.id);
        matchedTargetByStagedId.set(staged.id, matched.id);
        continue;
      }
    }

    if (staged.seriesId > 0 && staged.chapterId > 0) {
      const coordMatches = incomingBooks.filter(
        (book) =>
          !claimedNewIds.has(book.id) &&
          book.seriesId === staged.seriesId &&
          book.chapterId === staged.chapterId &&
          (staged.libraryId === 0 || book.libraryId === staged.libraryId) &&
          matchesStagedWork(staged, book),
      );
      const stagedFileName = deps.normalizeLineageText(staged.fileName);
      const narrowedCoordMatches =
        coordMatches.length > 1 && stagedFileName
          ? coordMatches.filter(
              (book) => deps.normalizeLineageText(book.fileName) === stagedFileName,
            )
          : coordMatches;
      if (narrowedCoordMatches.length === 1) {
        const matched = narrowedCoordMatches[0]!;
        claimedStagedIds.add(staged.id);
        claimedNewIds.add(matched.id);
        claimedByStagedNewIds.add(matched.id);
        matchedTargetByStagedId.set(staged.id, matched.id);
        continue;
      }
    }

    const stagedIsbn = deps.extractNormalizedIsbn(staged);
    if (stagedIsbn) {
      const isbnMatches = incomingBooks.filter(
        (book) =>
          !claimedNewIds.has(book.id) &&
          deps.extractNormalizedIsbn(book) === stagedIsbn &&
          matchesStagedWork(staged, book),
      );
      if (isbnMatches.length === 1) {
        const matched = isbnMatches[0]!;
        claimedStagedIds.add(staged.id);
        claimedNewIds.add(matched.id);
        claimedByStagedNewIds.add(matched.id);
        matchedTargetByStagedId.set(staged.id, matched.id);
      }
    }
  }

  if (!preserveMissing) {
    const semanticRemaining = stagedCandidates.filter(
      (staged) => !claimedStagedIds.has(staged.id) && staged.hasSemanticMeta,
    );
    if (semanticRemaining.length > 0) {
      const lineage = deps.matchBookLineage(
        semanticRemaining,
        [...unchangedActiveBooks, ...incomingBooks],
        undefined,
        claimedNewIds,
        { allowUnsyncedBooks: true },
      );
      for (const [stagedId, targetId] of lineage.remapped) {
        claimedStagedIds.add(stagedId);
        claimedNewIds.add(targetId);
        claimedByStagedNewIds.add(targetId);
        matchedTargetByStagedId.set(stagedId, targetId);
      }
    }
  }

  return matchedTargetByStagedId;
}

export function mergeStagedReadingNotesWithBackup(
  existingRows: readonly StagedReadingNoteRecord[],
  stagedEntries: readonly ReadingNotesBackup['books'][number][],
  serverId: string,
  now: string,
  notesBackupModule: Pick<
    typeof NotesBackupModule,
    | 'canMergeStagedReadingNotes'
    | 'mergeAnnotations'
    | 'mergeBookmarks'
    | 'mergePortableReadingState'
    | 'parsePortableReadingState'
  >,
  deps: {
    createStagedReadingNoteId: () => string;
    hasNonEmptyReaderPreferenceValue: (value: string | undefined) => boolean;
    parseBookIdCoordinates: (
      bookId: string,
    ) => { seriesId: number; chapterId: number; fileId: number | null } | null;
  },
): {
  changedRows: StagedReadingNoteRecord[];
  stagedBookCount: number;
  stagedPositionCount: number;
  restoredBooks: RestoredBackupBookSummary[];
} {
  const working = [...existingRows];
  const changedRows = new Map<string, StagedReadingNoteRecord>();
  const restoredBooks: RestoredBackupBookSummary[] = [];
  let stagedPositionCount = 0;

  for (const entry of stagedEntries) {
    if (entry.bookmarks.length === 0 && entry.annotations.length === 0 && !entry.readingState) {
      continue;
    }
    const sourceBookId = entry.bookId.trim();
    const normalizedSourceId = sourceBookId.replace(SYNTHETIC_STAGED_OR_OFFLINE_SUFFIX, '');
    const coords = deps.parseBookIdCoordinates(sourceBookId);
    const rawTitle = entry.title.trim();
    const cleanTitle =
      rawTitle && rawTitle !== sourceBookId && rawTitle !== normalizedSourceId ? rawTitle : '';
    const incomingCandidate = {
      sourceBookId,
      title: cleanTitle,
      author: entry.author ?? null,
      series: entry.series ?? null,
      chapterKey: entry.chapterKey ?? null,
      fileName: entry.fileName != null ? sanitizeEpubFileName(entry.fileName) : null,
      libraryId: entry.libraryId ?? null,
      seriesId: entry.seriesId ?? coords?.seriesId ?? null,
      chapterId: entry.chapterId ?? coords?.chapterId ?? null,
      fileId: entry.fileId ?? coords?.fileId ?? null,
    };

    let restoredPosition: boolean;
    const matches = working.filter((row) =>
      notesBackupModule.canMergeStagedReadingNotes(row, incomingCandidate),
    );
    if (matches.length === 1) {
      const current = matches[0]!;
      const existingBookmarks = deps.hasNonEmptyReaderPreferenceValue(current.bookmarksJson)
        ? (JSON.parse(current.bookmarksJson) as ReadingNotesBackup['books'][number]['bookmarks'])
        : [];
      const existingAnnotations = deps.hasNonEmptyReaderPreferenceValue(current.annotationsJson)
        ? (JSON.parse(
            current.annotationsJson,
          ) as ReadingNotesBackup['books'][number]['annotations'])
        : [];
      let existingReadingState: PortableReadingState | undefined;
      if (current.readingStateJson && current.readingStateJson.trim()) {
        try {
          existingReadingState = notesBackupModule.parsePortableReadingState(
            JSON.parse(current.readingStateJson),
          );
        } catch {
          existingReadingState = undefined;
        }
      }
      const mergedBookmarks = notesBackupModule.mergeBookmarks(existingBookmarks, entry.bookmarks);
      const mergedAnnotations = notesBackupModule.mergeAnnotations(
        existingAnnotations,
        entry.annotations,
      );
      const mergedReadingState = notesBackupModule.mergePortableReadingState(
        existingReadingState,
        entry.readingState,
      );
      restoredPosition = Boolean(entry.readingState && mergedReadingState === entry.readingState);
      const nextBookmarksJson = JSON.stringify(mergedBookmarks);
      const nextAnnotationsJson = JSON.stringify(mergedAnnotations);
      const nextReadingStateJson = mergedReadingState ? JSON.stringify(mergedReadingState) : null;
      const nextRow: StagedReadingNoteRecord = {
        stagedId: current.stagedId,
        serverId: current.serverId,
        sourceBookId: current.sourceBookId,
        title: current.title || incomingCandidate.title,
        author: current.author ?? incomingCandidate.author,
        series: current.series ?? incomingCandidate.series,
        chapterKey: current.chapterKey ?? incomingCandidate.chapterKey,
        fileName: current.fileName ?? incomingCandidate.fileName,
        libraryId: current.libraryId ?? incomingCandidate.libraryId,
        seriesId: current.seriesId ?? incomingCandidate.seriesId,
        chapterId: current.chapterId ?? incomingCandidate.chapterId,
        fileId: current.fileId ?? incomingCandidate.fileId,
        bookmarksJson: nextBookmarksJson,
        annotationsJson: nextAnnotationsJson,
        readingStateJson: nextReadingStateJson,
        updatedAt: now,
      };
      const changed =
        nextRow.title !== current.title ||
        nextRow.author !== current.author ||
        nextRow.series !== current.series ||
        nextRow.chapterKey !== current.chapterKey ||
        nextRow.fileName !== current.fileName ||
        nextRow.libraryId !== current.libraryId ||
        nextRow.seriesId !== current.seriesId ||
        nextRow.chapterId !== current.chapterId ||
        nextRow.fileId !== current.fileId ||
        nextRow.bookmarksJson !== current.bookmarksJson ||
        nextRow.annotationsJson !== current.annotationsJson ||
        nextRow.readingStateJson !== (current.readingStateJson ?? null);
      if (changed) {
        const index = working.findIndex((item) => item.stagedId === current.stagedId);
        if (index >= 0) working[index] = nextRow;
        changedRows.set(nextRow.stagedId, nextRow);
      }
    } else {
      restoredPosition = Boolean(entry.readingState);
      const nextRow: StagedReadingNoteRecord = {
        stagedId: deps.createStagedReadingNoteId(),
        serverId,
        sourceBookId: incomingCandidate.sourceBookId,
        title: incomingCandidate.title,
        author: incomingCandidate.author,
        series: incomingCandidate.series,
        chapterKey: incomingCandidate.chapterKey,
        fileName: incomingCandidate.fileName,
        libraryId: incomingCandidate.libraryId,
        seriesId: incomingCandidate.seriesId,
        chapterId: incomingCandidate.chapterId,
        fileId: incomingCandidate.fileId,
        bookmarksJson: JSON.stringify(entry.bookmarks),
        annotationsJson: JSON.stringify(entry.annotations),
        readingStateJson: entry.readingState ? JSON.stringify(entry.readingState) : null,
        updatedAt: now,
      };
      working.push(nextRow);
      changedRows.set(nextRow.stagedId, nextRow);
    }

    if (restoredPosition) {
      stagedPositionCount += 1;
    }
    restoredBooks.push({
      bookId: sourceBookId,
      title: entry.title,
      author: entry.author,
      series: entry.series,
      ...(incomingCandidate.fileName ? { fileName: incomingCandidate.fileName } : {}),
      noteCount: entry.bookmarks.length + entry.annotations.length,
      ...(restoredPosition && entry.readingState
        ? {
            readingPercentage: entry.readingState.percentage,
            chapterLabel: entry.readingState.chapterLabel ?? null,
          }
        : {}),
      restoredPosition,
      staged: true,
    });
  }

  return {
    changedRows: [...changedRows.values()],
    stagedBookCount: restoredBooks.length,
    stagedPositionCount,
    restoredBooks,
  };
}

export function partitionRestoredNotesBooks(
  remappedBackup: ReadingNotesBackup,
  existingPreferences: ReadonlyMap<string, string>,
  activeBookIds: ReadonlySet<string>,
  hasSavedNotes: typeof NotesBackupModule.hasSavedNotesInPreferences,
  restoredPositionBookIds: ReadonlySet<string>,
): {
  matchedBookCount: number;
  stagedBookCount: number;
  matchedBookIds: string[];
  restoredBooks: RestoredBackupBookSummary[];
} {
  let matchedBookCount = 0;
  let stagedBookCount = 0;
  const matchedBookIds: string[] = [];
  const restoredBooks: RestoredBackupBookSummary[] = [];
  for (const book of remappedBackup.books) {
    const isActive = activeBookIds.has(book.bookId);
    const hasNotes =
      book.bookmarks.length > 0 ||
      book.annotations.length > 0 ||
      hasSavedNotes(existingPreferences, book.bookId);
    const hasActiveReadingState = isActive && book.readingState !== undefined;
    if (!hasNotes && !hasActiveReadingState) {
      continue;
    }
    const restoredPosition = restoredPositionBookIds.has(book.bookId);
    if (isActive) {
      matchedBookCount += 1;
      matchedBookIds.push(book.bookId);
    } else {
      stagedBookCount += 1;
    }
    restoredBooks.push({
      bookId: book.bookId,
      title: book.title,
      author: book.author,
      series: book.series,
      ...(book.fileName ? { fileName: book.fileName } : {}),
      noteCount: book.bookmarks.length + book.annotations.length,
      ...(restoredPosition && book.readingState
        ? {
            readingPercentage: book.readingState.percentage,
            chapterLabel: book.readingState.chapterLabel ?? null,
          }
        : {}),
      restoredPosition,
      staged: !isActive,
    });
  }
  return { matchedBookCount, stagedBookCount, matchedBookIds, restoredBooks };
}

export function buildNativeReadingStateRestorePlan(
  matchedBooks: ReadingNotesBackup['books'],
  existingReadingUpdatedAt: ReadonlyMap<string, string>,
  isStrictlyNewerTimestamp: typeof NotesBackupModule.isStrictlyNewerTimestamp,
  createReadingStateTask: (
    bookId: string,
    cfi: string,
    xpath: string | null,
    percentage: number,
    chapterLabel: string | null,
    localUpdatedAt: string,
    isDirty: boolean,
  ) => capTask,
  normalizeChapterLabel: (label: string | null | undefined) => string | null,
): {
  readingStateTasks: Array<[capTask, capTask]>;
  restoredPositionBookIds: Set<string>;
} {
  const readingStateTasks: Array<[capTask, capTask]> = [];
  const restoredPositionBookIds = new Set<string>();
  for (const book of matchedBooks) {
    if (!book.readingState) continue;
    const currentUpdatedAt = existingReadingUpdatedAt.get(book.bookId);
    if (
      !currentUpdatedAt ||
      isStrictlyNewerTimestamp(book.readingState.localUpdatedAt, currentUpdatedAt)
    ) {
      readingStateTasks.push([
        createReadingStateTask(
          book.bookId,
          book.readingState.cfi,
          book.readingState.xpath,
          book.readingState.percentage,
          normalizeChapterLabel(book.readingState.chapterLabel),
          book.readingState.localUpdatedAt,
          false,
        ),
        {
          statement: 'DELETE FROM sync_queue WHERE book_id=?',
          values: [book.bookId],
        },
      ]);
      restoredPositionBookIds.add(book.bookId);
    }
  }
  return { readingStateTasks, restoredPositionBookIds };
}

export interface BrowserReadingStateRecordLike {
  cfi: string;
  xpath: string | null;
  percentage: number;
  chapterLabel?: string | null;
  localUpdatedAt: string;
  syncedLocalUpdatedAt: string | null;
  localSyncedAt?: string | null;
  serverPageNum?: number | null;
  serverXpath?: string | null;
  serverUpdatedAt: string | null;
  pendingSync: boolean;
  syncRevision?: number | null;
}

export function buildBrowserReadingStateRestorePlan(
  matchedBooks: ReadingNotesBackup['books'],
  existingReadingState: Readonly<Record<string, BrowserReadingStateRecordLike>>,
  isStrictlyNewerTimestamp: typeof NotesBackupModule.isStrictlyNewerTimestamp,
): {
  readingStateUpdates: Array<{
    bookId: string;
    readingState: PortableReadingState;
  }>;
  restoredPositionBookIds: Set<string>;
} {
  const readingStateUpdates: Array<{
    bookId: string;
    readingState: PortableReadingState;
  }> = [];
  const restoredPositionBookIds = new Set<string>();
  for (const book of matchedBooks) {
    if (!book.readingState) continue;
    const currentReading = existingReadingState[book.bookId];
    if (
      !currentReading ||
      !currentReading.localUpdatedAt ||
      isStrictlyNewerTimestamp(book.readingState.localUpdatedAt, currentReading.localUpdatedAt)
    ) {
      readingStateUpdates.push({ bookId: book.bookId, readingState: book.readingState });
      restoredPositionBookIds.add(book.bookId);
    }
  }
  return { readingStateUpdates, restoredPositionBookIds };
}

export function applyBrowserReadingStateUpdates(
  state: {
    readingState: Record<string, BrowserReadingStateRecordLike>;
    syncQueue: Record<string, { revision?: number }>;
  },
  readingStateUpdates: ReadonlyArray<{
    bookId: string;
    readingState: PortableReadingState;
  }>,
  normalizeChapterLabel: (label: string | null | undefined) => string | null,
): void {
  for (const { bookId, readingState: rs } of readingStateUpdates) {
    const previous = state.readingState[bookId];
    state.readingState[bookId] = {
      cfi: rs.cfi,
      xpath: rs.xpath,
      percentage: rs.percentage,
      chapterLabel: normalizeChapterLabel(rs.chapterLabel),
      localUpdatedAt: rs.localUpdatedAt,
      syncedLocalUpdatedAt: previous?.syncedLocalUpdatedAt ?? null,
      localSyncedAt: previous?.localSyncedAt ?? previous?.syncedLocalUpdatedAt ?? null,
      serverPageNum: previous?.serverPageNum ?? null,
      serverXpath: previous?.serverXpath ?? null,
      serverUpdatedAt: previous?.serverUpdatedAt ?? null,
      pendingSync: false,
      syncRevision:
        Math.max(
          Number(previous?.syncRevision ?? 0),
          Number(state.syncQueue[bookId]?.revision ?? 0),
        ) + 1,
    };
    delete state.syncQueue[bookId];
  }
}
