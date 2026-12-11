import type { capTask } from '@capacitor-community/sqlite';
import { normalizeKavitaUtcTimestamp, sanitizeEpubFileName } from '../kavita/normalization';
import type {
  BookRecord,
  SeriesFingerprint,
  SeriesSyncState,
  SeriesTaxonomyUpdate,
} from './database';

// An upload can finish while the catalog is in flight and clear pending_sync.
const preserveReadingProgress = `EXISTS (
  SELECT 1 FROM reading_state WHERE book_id=excluded.id AND (
    pending_sync=1 OR julianday(local_updated_at)>=julianday(?) OR
    julianday(local_synced_at)>=julianday(?)
  )
) OR EXISTS (SELECT 1 FROM sync_queue WHERE book_id=excluded.id)`;

const replaceBookStatement = `INSERT INTO books
  (id, server_id, library_id, series_id, volume_id, chapter_id, title, author, writers_json,
   genres_json, tags_json, taxonomy_synced, series,
   description_html, format, metadata_refreshed_at, download_path, download_status, file_size,
   pages, pages_read, created_at, last_read_at, remote_available,
   remote_file_size, downloaded_bytes, downloaded_pages, chapter_key, cover_path, has_cover_image,
   file_id, file_name, chapter_epub_index, multi_file_chapter, sync_progress,
   sort_order, min_number, volume_number)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET
   library_id=excluded.library_id, series_id=excluded.series_id,
   volume_id=excluded.volume_id, chapter_id=excluded.chapter_id,
   title=excluded.title, author=excluded.author, writers_json=excluded.writers_json,
   genres_json=CASE WHEN excluded.taxonomy_synced=1 THEN excluded.genres_json WHEN books.series_id=excluded.series_id THEN books.genres_json ELSE NULL END,
   tags_json=CASE WHEN excluded.taxonomy_synced=1 THEN excluded.tags_json WHEN books.series_id=excluded.series_id THEN books.tags_json ELSE NULL END,
   taxonomy_synced=CASE WHEN excluded.taxonomy_synced=1 THEN 1 WHEN books.series_id=excluded.series_id THEN books.taxonomy_synced ELSE 0 END,
   series=excluded.series,
   description_html=excluded.description_html, format=excluded.format,
   metadata_refreshed_at=excluded.metadata_refreshed_at,
   download_path=COALESCE(books.download_path, excluded.download_path),
   download_status=CASE
     WHEN books.download_path IS NOT NULL OR books.download_status='available' THEN books.download_status
     ELSE excluded.download_status
   END,
   file_size=CASE
     WHEN books.download_path IS NOT NULL OR books.download_status='available'
       OR excluded.download_path IS NOT NULL OR excluded.download_status='available'
       THEN COALESCE(books.downloaded_bytes, excluded.downloaded_bytes, books.file_size, excluded.file_size)
     ELSE COALESCE(excluded.remote_file_size, excluded.file_size, books.file_size)
   END,
   remote_file_size=COALESCE(excluded.remote_file_size, books.remote_file_size),
   downloaded_bytes=COALESCE(
     books.downloaded_bytes,
     excluded.downloaded_bytes,
     CASE WHEN books.download_path IS NOT NULL OR books.download_status='available' THEN books.file_size ELSE NULL END
   ),
   downloaded_pages=COALESCE(
     books.downloaded_pages,
     excluded.downloaded_pages,
     CASE WHEN (books.download_path IS NOT NULL OR books.download_status='available') AND books.pages>0 THEN books.pages ELSE NULL END
   ),
   chapter_key=COALESCE(excluded.chapter_key, books.chapter_key),
   pages=excluded.pages,
   pages_read=CASE
     WHEN books.sync_progress=0 OR excluded.sync_progress=0 OR ?=0 OR ${preserveReadingProgress} THEN
       CASE
         WHEN books.pages>0 AND books.pages_read>=books.pages AND excluded.pages>0
           AND NOT (books.file_id IS NULL AND books.multi_file_chapter=0 AND excluded.multi_file_chapter=1)
           THEN excluded.pages
         WHEN books.pages>0 AND books.pages_read>0 AND books.pages_read<books.pages AND excluded.pages>0 AND excluded.pages<>books.pages
           AND NOT (books.file_id IS NULL AND books.multi_file_chapter=0 AND excluded.multi_file_chapter=1)
           THEN
           MIN(
             MAX(0, excluded.pages - 1),
             MAX(1, CAST((CAST(books.pages_read AS REAL) * excluded.pages) / books.pages + 0.5 AS INTEGER))
           )
         ELSE books.pages_read
       END
     ELSE excluded.pages_read
   END,
   created_at=excluded.created_at,
   last_read_at=CASE WHEN books.sync_progress=0 OR excluded.sync_progress=0 OR ?=0 OR ?=0 OR ${preserveReadingProgress}
     THEN books.last_read_at ELSE excluded.last_read_at END,
   remote_available=excluded.remote_available,
   cover_path=excluded.cover_path,
   has_cover_image=CASE
     WHEN books.series_id=excluded.series_id THEN COALESCE(excluded.has_cover_image, books.has_cover_image)
     ELSE excluded.has_cover_image
   END,
   file_id=COALESCE(excluded.file_id, books.file_id), file_name=excluded.file_name,
   chapter_epub_index=excluded.chapter_epub_index,
   multi_file_chapter=excluded.multi_file_chapter,
   sync_progress=excluded.sync_progress,
   sort_order=excluded.sort_order,
   min_number=excluded.min_number,
   volume_number=excluded.volume_number`;

function serializeStringListJson(values: readonly string[] | undefined): string | null {
  if (!values || values.length === 0) return null;
  const normalized = values.map((item) => item.trim()).filter(Boolean);
  return normalized.length > 0 ? JSON.stringify([...new Set(normalized)]) : null;
}

export function replaceBookTask(
  serverId: string,
  book: BookRecord,
  refreshedAt: string,
  snapshotStartedAt: string | null = null,
): capTask {
  const normalizedSnapshotStartedAt = normalizeKavitaUtcTimestamp(snapshotStartedAt);
  const hasDownload = Boolean(book.downloadPath) || book.downloadStatus === 'available';
  const remoteFileSize = book.remoteFileSize !== undefined ? book.remoteFileSize : book.fileSize;
  const downloadedBytes = hasDownload
    ? book.downloadedBytes !== undefined
      ? book.downloadedBytes
      : book.fileSize
    : null;
  const downloadedPages = hasDownload
    ? book.downloadedPages !== undefined
      ? book.downloadedPages
      : book.pages > 0
        ? book.pages
        : null
    : null;
  return {
    statement: replaceBookStatement,
    values: [
      book.id,
      serverId,
      book.libraryId,
      book.seriesId,
      book.volumeId,
      book.chapterId,
      book.title,
      book.author,
      serializeStringListJson(book.writers),
      serializeStringListJson(book.genres),
      serializeStringListJson(book.tags),
      book.taxonomySynced === true ? 1 : 0,
      book.series,
      book.descriptionHtml,
      book.format,
      refreshedAt,
      book.downloadPath,
      book.downloadStatus,
      book.fileSize,
      book.pages,
      book.pagesRead,
      book.createdAt,
      normalizeKavitaUtcTimestamp(book.lastReadAt),
      book.remoteAvailable !== false ? 1 : 0,
      remoteFileSize,
      downloadedBytes,
      downloadedPages,
      book.chapterKey ?? null,
      book.coverKey ?? null,
      typeof book.hasCoverImage === 'boolean' ? (book.hasCoverImage ? 1 : 0) : null,
      book.fileId ?? null,
      sanitizeEpubFileName(book.fileName),
      book.chapterEpubIndex ?? 0,
      book.multiFileChapter ? 1 : 0,
      book.syncProgress === false ? 0 : 1,
      book.sortOrder ?? null,
      book.minNumber ?? null,
      book.volumeNumber ?? null,
      book.remoteProgressKnown === false ? 0 : 1,
      normalizedSnapshotStartedAt,
      normalizedSnapshotStartedAt,
      book.remoteProgressKnown === false ? 0 : 1,
      book.remoteReadDateKnown === false ? 0 : 1,
      normalizedSnapshotStartedAt,
      normalizedSnapshotStartedAt,
    ],
  };
}

export function buildSeriesSyncStateFromBrowser(
  serverId: string,
  seriesFingerprints: Record<string, SeriesFingerprint & { serverId: string }>,
  books: readonly BookRecord[],
): SeriesSyncState {
  const fingerprints = new Map<number, SeriesFingerprint>();
  for (const row of Object.values(seriesFingerprints)) {
    if (row.serverId !== serverId) continue;
    const coverToken = String(row.coverToken ?? '');
    fingerprints.set(row.seriesId, {
      seriesId: Number(row.seriesId),
      libraryId: Number(row.libraryId),
      name: row.name ?? null,
      format: Number(row.format),
      pages: Number(row.pages ?? 0),
      pagesRead: row.pagesRead == null ? null : Number(row.pagesRead),
      created: String(row.created ?? ''),
      latestReadDate: String(row.latestReadDate ?? ''),
      lastChapterAddedUtc: String(row.lastChapterAddedUtc ?? ''),
      ...(coverToken ? { coverToken } : {}),
    });
  }
  const seriesIdsWithBooks = new Set<number>();
  for (const book of books) {
    if (book.serverId === serverId && book.remoteAvailable !== false) {
      seriesIdsWithBooks.add(book.seriesId);
    }
  }
  return { fingerprints, seriesIdsWithBooks };
}

export function buildSeriesSyncStateFromNativeRows(
  fingerprintRows: readonly Record<string, unknown>[],
  seriesRows: readonly Record<string, unknown>[],
): SeriesSyncState {
  const fingerprints = new Map<number, SeriesFingerprint>();
  for (const row of fingerprintRows) {
    const seriesId = Number(row.series_id);
    const coverToken = String(row.cover_token ?? '');
    fingerprints.set(seriesId, {
      seriesId,
      libraryId: Number(row.library_id),
      name: row.name == null ? null : String(row.name),
      format: Number(row.format),
      pages: Number(row.pages ?? 0),
      pagesRead: row.pages_read == null ? null : Number(row.pages_read),
      created: String(row.created ?? ''),
      latestReadDate: String(row.latest_read_date ?? ''),
      lastChapterAddedUtc: String(row.last_chapter_added_utc ?? ''),
      ...(coverToken ? { coverToken } : {}),
    });
  }
  const seriesIdsWithBooks = new Set<number>(seriesRows.map((row) => Number(row.series_id)));
  return { fingerprints, seriesIdsWithBooks };
}

export function normalizeTaxonomyValues(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  return [...new Set(values.map((item) => item.trim()).filter(Boolean))];
}

export function applySeriesTaxonomyToBrowserBooks(
  books: readonly BookRecord[],
  serverId: string,
  updates: readonly SeriesTaxonomyUpdate[],
): BookRecord[] {
  const bySeries = new Map(
    updates.map((entry) => [
      entry.seriesId,
      {
        genres: normalizeTaxonomyValues(entry.genres),
        tags: normalizeTaxonomyValues(entry.tags),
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

export function buildSeriesTaxonomyUpdateTasks(
  serverId: string,
  updates: readonly SeriesTaxonomyUpdate[],
  serializeList: (values: readonly string[] | undefined) => string | null,
): capTask[] {
  return updates.map((entry) => ({
    statement:
      'UPDATE books SET genres_json=?, tags_json=?, taxonomy_synced=1 WHERE server_id=? AND series_id=?',
    values: [serializeList(entry.genres), serializeList(entry.tags), serverId, entry.seriesId],
  }));
}
