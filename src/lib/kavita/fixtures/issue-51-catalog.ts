import type { KavitaSeries, KavitaSeriesDetail } from '../types';
import { issue51VolumeDetail } from './issue-51-volume-detail';

/**
 * Multi-book Kavita series summary and mutated detail modeled on Issue #51
 * (series 82, 4 volumes, 5 EPUB files). Upstream Kavita omits `lastModifiedUtc`
 * on `SeriesDto` and leaves `SeriesDto` summary fields unchanged when chapters
 * are deleted or chapter metadata/covers are edited.
 */
export const issue51SeriesSummary = {
  id: 82,
  libraryId: 1,
  name: 'The Seven Great Monarchies Of The Ancient Eastern World',
  format: 3,
  pages: 44,
  pagesRead: 0,
  created: '2026-09-05T18:30:00Z',
  latestReadDate: '0001-01-01T00:00:00',
  lastChapterAddedUtc: '2026-09-05T18:30:00Z',
  coverImage: 'series82.webp',
  hasCoverImage: true,
  coverImageLocked: false,
  lastFolderScanned: '2026-09-05T18:30:00Z',
} satisfies KavitaSeries;

export function createIssue51MutatedDetail(options?: {
  deleteChapter1407?: boolean;
  editedChapter1409Title?: string;
  editedChapter1409CoverImage?: string;
  editedChapter1409LastModifiedUtc?: string;
}) {
  const deleteChapter1407 = options?.deleteChapter1407 ?? true;
  const editedTitle =
    options?.editedChapter1409Title ??
    'The Seven Great Monarchies Of The Ancient Eastern World, Vol 6 (Revised Edition)';
  const editedCoverImage = options?.editedChapter1409CoverImage ?? 'c1409-revised.webp';
  const editedLastModifiedUtc = options?.editedChapter1409LastModifiedUtc ?? '2026-09-12T14:00:00Z';

  return {
    specials: [...issue51VolumeDetail.specials],
    chapters: [...issue51VolumeDetail.chapters],
    storylineChapters: [...issue51VolumeDetail.storylineChapters],
    volumes: issue51VolumeDetail.volumes.flatMap((volume) => {
      const chapters = volume.chapters
        .filter((chapter) => !(deleteChapter1407 && chapter.id === 1407))
        .map((chapter) => {
          if (chapter.id !== 1409) {
            return {
              ...chapter,
              files: chapter.files.map((file) => ({ ...file })),
              writers: chapter.writers.map((writer) => ({ ...writer })),
            };
          }
          return {
            ...chapter,
            title: `Book ${editedTitle}`,
            titleName: editedTitle,
            summary: 'Revised sixth volume metadata.',
            coverImage: editedCoverImage,
            hasCoverImage: true,
            lastModifiedUtc: editedLastModifiedUtc,
            files: chapter.files.map((file) => ({ ...file })),
            writers: chapter.writers.map((writer) => ({ ...writer })),
          };
        });
      if (chapters.length === 0) return [];
      return [{ ...volume, chapters }];
    }),
  } satisfies KavitaSeriesDetail;
}
