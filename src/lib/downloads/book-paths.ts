const BOOK_DIRECTORY = 'books';
const PARTIAL_SUFFIX = '.partial';
let nextBookDownloadTokenSequence = 0;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function assertSafeBookFileId(bookId: string): void {
  if (!bookId || bookId === '.' || bookId === '..' || /[\\/\0]/.test(bookId)) {
    throw new Error('Invalid EPUB file name.');
  }
}

export function assertSafeBookDownloadToken(token: string): void {
  if (!/^[a-z0-9-]+$/i.test(token)) {
    throw new Error('Invalid EPUB download token.');
  }
}

export function createBookDownloadToken(): string {
  const randomUuid = globalThis.crypto?.randomUUID?.();
  if (typeof randomUuid === 'string' && randomUuid.length > 0) {
    const compact = randomUuid.replaceAll('-', '').toLowerCase().slice(0, 12);
    if (compact) return compact;
  }
  return `${Date.now().toString(36)}-${(++nextBookDownloadTokenSequence).toString(36)}`;
}

export function bookFileId(bookId: string): string {
  const qualified = /^(.*):(\d+):(\d+):(\d+)$/.exec(bookId);
  if (!qualified) return bookId.replaceAll(':', '-');
  const [, serverId, seriesId, chapterId, fileId] = qualified;
  return `${serverId!.replaceAll(':', '-')}-${seriesId}-${chapterId}.file-${fileId}`;
}

export function createTokenizedBookFileId(
  bookId: string,
  token = createBookDownloadToken(),
): string {
  const baseId = bookFileId(bookId);
  assertSafeBookFileId(baseId);
  assertSafeBookDownloadToken(token);
  if (/\.dl-[a-z0-9-]+$/i.test(baseId)) return baseId;
  return `${baseId}.dl-${token}`;
}

export function isServerBookFileName(fileName: string, serverId: string): boolean {
  const namespacePrefix = serverId.replaceAll(':', '-');
  assertSafeBookFileId(namespacePrefix);
  const pattern = new RegExp(
    `^${escapeRegExp(namespacePrefix)}-\\d+-\\d+(?:\\.file-\\d+)?(?:\\.dl-[a-z0-9-]+)?(?:\\.[a-z0-9-]+(?=\\.epub\\.partial$))?\\.epub(?:${escapeRegExp(PARTIAL_SUFFIX)})?$`,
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
