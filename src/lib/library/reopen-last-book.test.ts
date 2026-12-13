import { afterEach, describe, expect, it } from 'vitest';
import {
  claimLaunchReopen,
  parseLastOpenBook,
  parseReopenLastBookSetting,
  resetLaunchReopenForTests,
  resolveReopenBook,
  serializeLastOpenBook,
} from './reopen-last-book';

const record = { serverId: 's1', bookId: 'b1' };

describe('reopen last book', () => {
  afterEach(() => resetLaunchReopenForTests());

  it('round trips the record and rejects malformed values', () => {
    expect(parseLastOpenBook(serializeLastOpenBook(record))).toEqual(record);
    expect(parseLastOpenBook('')).toBeNull();
    expect(parseLastOpenBook('{"serverId":"s1"}')).toBeNull();
    expect(parseLastOpenBook('{oops')).toBeNull();
  });

  it('defaults the setting on', () => {
    expect(parseReopenLastBookSetting(undefined)).toBe(true);
    expect(parseReopenLastBookSetting('true')).toBe(true);
    expect(parseReopenLastBookSetting('false')).toBe(false);
  });

  it('reopens only books still available offline or on a reachable server', () => {
    const downloaded = { id: 'b1', serverId: 's1', downloadPath: 'books/b1.epub' };
    const remote = { id: 'b1', serverId: 's1', downloadPath: null, remoteAvailable: true };
    const removed = { id: 'b1', serverId: 's1', downloadPath: null, remoteAvailable: false };
    const context = { serverId: 's1', offline: false };
    expect(resolveReopenBook(record, [downloaded], context)).toBe(downloaded);
    expect(resolveReopenBook(record, [downloaded], { ...context, offline: true })).toBe(downloaded);
    expect(resolveReopenBook(record, [remote], context)).toBe(remote);
    expect(resolveReopenBook(record, [remote], { ...context, offline: true })).toBeNull();
    expect(resolveReopenBook(record, [removed], context)).toBeNull();
    expect(resolveReopenBook(record, [], context)).toBeNull();
    expect(resolveReopenBook(record, [downloaded], { ...context, serverId: 's2' })).toBeNull();
    expect(resolveReopenBook(null, [downloaded], context)).toBeNull();
  });

  it('claims the launch reopen once', () => {
    expect(claimLaunchReopen()).toBe(true);
    expect(claimLaunchReopen()).toBe(false);
  });
});
