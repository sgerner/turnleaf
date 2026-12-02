const BOOK_DIRECTORY = 'books';
const PARTIAL_SUFFIX = '.partial';

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function assertSafeBookFileId(bookId: string): void {
  if (!bookId || bookId === '.' || bookId === '..' || /[\\/\0]/.test(bookId)) {
    throw new Error('Invalid EPUB file name.');
  }
}

export function bookDownloadPath(bookId: string): string | null {
  const fileId = bookId.replaceAll(':', '-');
  try {
    assertSafeBookFileId(fileId);
  } catch {
    return null;
  }
  return `${BOOK_DIRECTORY}/${fileId}.epub`;
}

export function isServerBookFileName(fileName: string, serverId: string): boolean {
  const namespacePrefix = serverId.replaceAll(':', '-');
  assertSafeBookFileId(namespacePrefix);
  const pattern = new RegExp(
    `^${escapeRegExp(namespacePrefix)}-\\d+-\\d+\\.epub(?:${escapeRegExp(PARTIAL_SUFFIX)})?$`,
    'i',
  );
  return pattern.test(fileName);
}

export function isServerBookDownloadPath(relativePath: string, serverId: string): boolean {
  if (!relativePath.startsWith(`${BOOK_DIRECTORY}/`)) return false;
  const fileName = relativePath.slice(BOOK_DIRECTORY.length + 1);
  if (!fileName || fileName.includes('/') || fileName.includes('\\')) return false;
  return isServerBookFileName(fileName, serverId);
}

const COVER_SLOT_KEY_PATTERN = /^s(\d+)-v(\d+)-c(\d+)\.([a-z]+)(?:--([a-z0-9_-]+))?$/i;

export interface ResolvedCoverCacheKey {
  fileName: string;
  slotPrefix: string | null;
  seriesId: number | null;
}

function safeCoverToken(value: string): string {
  const normalized = value.replace(/[^a-z0-9_-]+/gi, '_').replace(/^\.+|\.+$/g, '');
  if (!normalized) throw new Error('Invalid cover cache key.');
  return normalized.slice(0, 96);
}

export function resolveCoverCacheKey(coverKey: number | string): ResolvedCoverCacheKey {
  if (typeof coverKey === 'number') {
    if (!Number.isSafeInteger(coverKey) || coverKey < 0) {
      throw new Error('Invalid cover cache key.');
    }
    return {
      fileName: `${coverKey}.img`,
      slotPrefix: null,
      seriesId: coverKey,
    };
  }
  const trimmed = coverKey.trim();
  if (!trimmed) throw new Error('Invalid cover cache key.');
  const slotMatch = COVER_SLOT_KEY_PATTERN.exec(trimmed);
  if (slotMatch) {
    const seriesId = Number(slotMatch[1]);
    const volumeId = Number(slotMatch[2]);
    const chapterId = Number(slotMatch[3]);
    const rawRev = slotMatch[5] ?? null;
    if (
      Number.isSafeInteger(seriesId) &&
      Number.isSafeInteger(volumeId) &&
      Number.isSafeInteger(chapterId)
    ) {
      const slotPrefix = `s${seriesId}-v${volumeId}-c${chapterId}`;
      const rev = rawRev ? safeCoverToken(rawRev) : null;
      const fileName = rev ? `${slotPrefix}--${rev}.img` : `${slotPrefix}.img`;
      return {
        fileName,
        slotPrefix,
        seriesId: seriesId > 0 ? seriesId : null,
      };
    }
  }
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed);
    if (Number.isSafeInteger(numeric) && numeric >= 0) {
      return {
        fileName: `${numeric}.img`,
        slotPrefix: null,
        seriesId: numeric,
      };
    }
  }
  const seriesMatch = /^s(\d+)-/i.exec(trimmed);
  const seriesId =
    seriesMatch && Number.isSafeInteger(Number(seriesMatch[1])) && Number(seriesMatch[1]) > 0
      ? Number(seriesMatch[1])
      : null;
  const separatorMatch = /^(.*?)(?:--|:|@)(.+)$/.exec(trimmed);
  if (separatorMatch && separatorMatch[1] && separatorMatch[2]) {
    const slotPrefix = safeCoverToken(separatorMatch[1]);
    const rev = safeCoverToken(separatorMatch[2]);
    return {
      fileName: `${slotPrefix}--${rev}.img`,
      slotPrefix,
      seriesId,
    };
  }
  const slotPrefix = safeCoverToken(trimmed);
  return {
    fileName: `${slotPrefix}.img`,
    slotPrefix,
    seriesId,
  };
}
