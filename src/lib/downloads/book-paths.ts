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

export function bookFileId(bookId: string): string {
  const qualified = /^(.*):(\d+):(\d+):(\d+)$/.exec(bookId);
  if (!qualified) return bookId.replaceAll(':', '-');
  const [, serverId, seriesId, chapterId, fileId] = qualified;
  return `${serverId!.replaceAll(':', '-')}-${seriesId}-${chapterId}.file-${fileId}`;
}

export function isServerBookFileName(fileName: string, serverId: string): boolean {
  const namespacePrefix = serverId.replaceAll(':', '-');
  assertSafeBookFileId(namespacePrefix);
  const pattern = new RegExp(
    `^${escapeRegExp(namespacePrefix)}-\\d+-\\d+(?:\\.file-\\d+)?(?:\\.[a-z0-9-]+(?=\\.epub\\.partial$))?\\.epub(?:${escapeRegExp(PARTIAL_SUFFIX)})?$`,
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
