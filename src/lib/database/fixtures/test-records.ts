import type { BookRecord, ServerConfig } from '../database';

export const testServer: ServerConfig = {
  id: 'server',
  displayName: 'Test server',
  baseUrl: 'https://books.example.com',
  credentialRef: 'credential',
  kavitaVersion: null,
  lastConnectedAt: '2026-01-01T00:00:00.000Z',
};

export function createTestBook(overrides: Partial<BookRecord> = {}): BookRecord {
  return {
    id: 'server:1:10',
    serverId: testServer.id,
    libraryId: 1,
    seriesId: 1,
    volumeId: 10,
    chapterId: 10,
    title: 'Book',
    author: null,
    series: null,
    descriptionHtml: null,
    format: 'epub',
    pages: 100,
    pagesRead: 0,
    createdAt: testServer.lastConnectedAt,
    lastReadAt: null,
    downloadPath: null,
    downloadStatus: 'none',
    fileSize: null,
    ...overrides,
  };
}
