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
  userId: number | null;
  username: string;
  oidcId?: string | null | undefined;
  kavitaVersion?: string | null | undefined;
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
  coverImage?: string | null | undefined;
  hasCoverImage?: boolean | null | undefined;
  coverImageLocked?: boolean | null | undefined;
  lastModifiedUtc?: string | null | undefined;
  lastFolderScanned?: string | null | undefined;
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
  coverImage?: string | null | undefined;
  hasCoverImage?: boolean | null | undefined;
  coverImageLocked?: boolean | null | undefined;
  lastModifiedUtc?: string | null | undefined;
  lastFolderScanned?: string | null | undefined;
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
  coverImage?: string | null | undefined;
  hasCoverImage?: boolean | null | undefined;
  coverImageLocked?: boolean | null | undefined;
  lastModifiedUtc?: string | null | undefined;
  lastFolderScanned?: string | null | undefined;
}

export interface KavitaSeriesDetail {
  /** A partial response can update known books but must not remove missing local entries. */
  incomplete?: boolean;
  chapters: KavitaChapter[];
  specials: KavitaChapter[];
  volumes?: KavitaVolume[];
  storylineChapters: KavitaChapter[];
}
