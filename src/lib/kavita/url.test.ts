import { describe, expect, it } from 'vitest';
import {
  extractPastedOpdsUrl,
  hasSameServerOrigin,
  normalizeServerUrl,
  ServerUrlError,
} from './url';

describe('normalizeServerUrl', () => {
  it('defaults to HTTPS and removes a trailing API path', () => {
    expect(normalizeServerUrl(' books.example.com/kavita/api/ ')).toEqual({
      baseUrl: 'https://books.example.com/kavita',
      insecure: false,
    });
  });

  it('preserves an explicit port and reports plain HTTP', () => {
    expect(normalizeServerUrl('http://192.168.1.8:5000/')).toEqual({
      baseUrl: 'http://192.168.1.8:5000',
      insecure: true,
    });
  });

  it('rejects empty, malformed, unsupported-protocol, and credential/query URLs with typed reasons', () => {
    const captureReason = (input: string) => {
      try {
        normalizeServerUrl(input);
        return null;
      } catch (error) {
        expect(error).toBeInstanceOf(ServerUrlError);
        return (error as ServerUrlError).reason;
      }
    };

    expect(captureReason('   ')).toBe('empty');
    expect(captureReason('https://[invalid')).toBe('invalid');
    expect(captureReason('ftp://books.example.com')).toBe('protocol');
    expect(captureReason('https://user:pass@example.com?q=secret')).toBe('credentials-or-query');
    expect(captureReason('https://books.example.com/api/opds/key?token=1')).toBe(
      'credentials-or-query',
    );
  });

  it('accepts bare hosts with or without explicit ports', () => {
    expect(normalizeServerUrl('books.example.com')).toEqual({
      baseUrl: 'https://books.example.com',
      insecure: false,
    });
    expect(normalizeServerUrl('192.168.1.8:5000')).toEqual({
      baseUrl: 'https://192.168.1.8:5000',
      insecure: false,
    });
  });

  it('strips URL fragments and known Kavita web route suffixes while preserving subpaths', () => {
    expect(normalizeServerUrl('https://books.example.com/preferences#clients')).toEqual({
      baseUrl: 'https://books.example.com',
      insecure: false,
    });
    expect(normalizeServerUrl('https://books.example.com/kavita/preferences#clients')).toEqual({
      baseUrl: 'https://books.example.com/kavita',
      insecure: false,
    });
    expect(normalizeServerUrl('https://books.example.com/kavita/home')).toEqual({
      baseUrl: 'https://books.example.com/kavita',
      insecure: false,
    });
    expect(normalizeServerUrl('https://books.example.com/kavita/login')).toEqual({
      baseUrl: 'https://books.example.com/kavita',
      insecure: false,
    });
    expect(normalizeServerUrl('https://books.example.com/kavita/library/2/series/9')).toEqual({
      baseUrl: 'https://books.example.com/kavita',
      insecure: false,
    });
    expect(normalizeServerUrl('https://books.example.com/library')).toEqual({
      baseUrl: 'https://books.example.com/library',
      insecure: false,
    });
  });

  it('extracts embedded OPDS keys and strips OPDS paths from baseUrl', () => {
    expect(normalizeServerUrl('https://books.example.com/kavita/api/opds/opds-key-123')).toEqual({
      baseUrl: 'https://books.example.com/kavita',
      insecure: false,
      apiKey: 'opds-key-123',
    });
    expect(normalizeServerUrl('books.example.com/api/opds/opds-key-123/libraries#top')).toEqual({
      baseUrl: 'https://books.example.com',
      insecure: false,
      apiKey: 'opds-key-123',
    });
    expect(extractPastedOpdsUrl('https://books.example.com/kavita/api/opds/opds-key-123')).toEqual({
      baseUrl: 'https://books.example.com/kavita',
      apiKey: 'opds-key-123',
    });
    expect(extractPastedOpdsUrl('https://books.example.com/kavita')).toBeNull();
  });

  it('compares server origins across subpaths, ports, schemes, and hosts', () => {
    expect(
      hasSameServerOrigin('https://books.example.com', 'https://books.example.com/kavita'),
    ).toBe(true);
    expect(hasSameServerOrigin('http://192.168.1.8:5000', 'http://192.168.1.8:5000/kavita')).toBe(
      true,
    );
    expect(hasSameServerOrigin('https://old.example.com', 'https://new.example.com')).toBe(false);
    expect(hasSameServerOrigin('https://192.168.1.8:5000', 'https://192.168.1.8:5001')).toBe(false);
    expect(hasSameServerOrigin('http://books.example.com', 'https://books.example.com')).toBe(
      false,
    );
    expect(hasSameServerOrigin('not-a-url', 'https://books.example.com')).toBe(false);
  });
});
