export interface KavitaLibrary {
  id: number;
  name?: string | null;
  type: number;
}

export interface KavitaProgress {
  libraryId: number;
  seriesId: number;
  volumeId: number;
  chapterId: number;
  pageNum: number;
  bookScrollId?: string | null;
  lastModifiedUtc?: string;
}

export interface ConnectedServer {
  version: string | null;
  bookLibraries: KavitaLibrary[];
}

export interface KavitaAccountIdentity {
  kavitaVersion?: string;
  userId: number | null;
  username: string;
  oidcId?: string | null;
}

export interface KavitaSeries {
  id: number;
  name?: string | null;
  libraryId: number;
  format: number;
  pages: number;
  pagesRead?: number;
  created: string;
  latestReadDate: string;
  lastChapterAddedUtc?: string;
  coverImage?: string | null;
  hasCoverImage?: boolean | null;
  coverImageLocked?: boolean | null;
  lastFolderScanned?: string | null;
  /** The signed-in user's own series rating (0.5..5); omitted when unrated. */
  userRating?: number;
}

export interface KavitaPerson {
  name: string;
}

export interface KavitaFile {
  id: number;
  bytes: number;
  pages?: number;
  fileName?: string | null;
  extension?: string | null;
  format: number;
}

export interface KavitaChapter {
  id: number;
  title: string;
  titleName: string;
  volumeTitle?: string;
  volumeId: number;
  pages: number;
  pagesRead?: number;
  summary: string;
  format?: number | null;
  hasMultipleFiles?: boolean;
  files: KavitaFile[];
  writers: KavitaPerson[];
  lastReadingProgressUtc?: string | null;
  coverImage?: string | null;
  hasCoverImage?: boolean | null;
  coverImageLocked?: boolean | null;
  lastModifiedUtc?: string | null;
  lastFolderScanned?: string | null;
  range?: string | null;
  number?: string | null;
  sortOrder?: number | null;
  minNumber?: number | null;
  maxNumber?: number | null;
  volumeNumber?: number | null;
  isSpecial?: boolean | null;
  isbn?: string | null;
}

export interface KavitaVolume {
  id: number;
  name?: string;
  minNumber?: number | null;
  maxNumber?: number | null;
  number?: number | null;
  chapters: KavitaChapter[];
  coverImage?: string | null;
  hasCoverImage?: boolean | null;
  coverImageLocked?: boolean | null;
  lastModifiedUtc?: string | null;
  lastFolderScanned?: string | null;
}

export interface KavitaSeriesDetail {
  /** A partial response can update known books but must not remove missing local entries. */
  incomplete?: boolean;
  chapters: KavitaChapter[];
  specials: KavitaChapter[];
  volumes?: KavitaVolume[];
  storylineChapters: KavitaChapter[];
}

export interface KavitaSeriesMetadata {
  summary: string;
  writers: KavitaPerson[];
  genres: string[];
  tags: string[];
}

export interface KavitaReadingList {
  id: number;
  title: string;
  promoted: boolean;
  itemCount: number;
}

export interface KavitaReadingListItem {
  id: number;
  order: number;
  seriesId: number;
  chapterId: number;
  seriesFormat?: number;
}

export interface KavitaCollection {
  id: number;
  title: string;
  promoted: boolean;
  itemCount: number;
}

export interface KavitaUserReview {
  seriesId: number;
  body: string;
}
