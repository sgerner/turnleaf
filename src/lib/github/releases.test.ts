import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clearDiagnostics, exportDiagnostics, getDiagnosticCount } from '../diagnostics/log';
import {
  checkLatestGithubRelease,
  compareVersions,
  fetchLatestGithubRelease,
  formatReleaseApkSizeMb,
  formatReleasePublishedDate,
  GITHUB_RELEASES_PAGE_URL,
  isNewerReleaseVersion,
  isReleaseDismissed,
  summarizeReleaseNotes,
} from './releases';

const trustedAsset = {
  name: 'app-release.apk',
  size: 15_204_352,
  browser_download_url:
    'https://github.com/sgerner/turnleaf/releases/download/v0.3.3%2B4/app-release.apk',
};

const trustedRelease = {
  html_url: 'https://github.com/sgerner/turnleaf/releases/tag/v0.3.3%2B4',
  name: 'Turnleaf 0.3.3',
  tag_name: 'v0.3.3+4',
  published_at: '2026-09-08T00:00:00Z',
  body: '## 0.3.3\n\n- feat: offline library filters\n- fix: restore reader position',
  draft: false,
  prerelease: false,
  assets: [trustedAsset],
};

const trustedBuildAsset = {
  name: 'app-release.apk',
  browser_download_url:
    'https://github.com/sgerner/turnleaf/releases/download/v0.3.5%2B271/app-release.apk',
};

const trustedBuildRelease = {
  html_url: 'https://github.com/sgerner/turnleaf/releases/tag/v0.3.5%2B271',
  name: 'Turnleaf 0.3.5',
  tag_name: 'v0.3.5+271',
  published_at: '2026-11-28T00:00:00Z',
  draft: false,
  prerelease: false,
  assets: [trustedBuildAsset],
};

function mockRelease(release: Record<string, unknown>) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      json: async () => release,
    }),
  );
}

beforeEach(async () => {
  await clearDiagnostics();
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('GITHUB_RELEASES_PAGE_URL', () => {
  it('exports the validated canonical GitHub Releases URL', () => {
    expect(GITHUB_RELEASES_PAGE_URL).toBe('https://github.com/sgerner/turnleaf/releases');
  });
});

describe('compareVersions', () => {
  it('orders patch and minor versions', () => {
    expect(compareVersions('0.1.1', '0.1.0')).toBeGreaterThan(0);
    expect(compareVersions('0.2.0', '0.1.9')).toBeGreaterThan(0);
  });

  it('treats stable releases as newer than prereleases', () => {
    expect(compareVersions('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0-beta.1', '1.0.0')).toBeLessThan(0);
  });

  it('ignores build metadata when determining version precedence per SemVer Item 10', () => {
    expect(compareVersions('0.3.5+271', '0.3.5')).toBe(0);
    expect(compareVersions('0.3.5', '0.3.5+271')).toBe(0);
    expect(compareVersions('0.3.5+271', '0.3.5+251')).toBe(0);
    expect(compareVersions('0.1.3+124', '0.1.3+123')).toBe(0);
    expect(compareVersions('1.0.0-beta.1+10', '1.0.0-beta.1+2')).toBe(0);
  });

  it('treats equal versions as equal', () => {
    expect(compareVersions('1.2.3', '1.2.3')).toBe(0);
  });
});

describe('isNewerReleaseVersion and isReleaseDismissed', () => {
  it('compares numeric build metadata only when both versions carry numeric build tags', () => {
    expect(isNewerReleaseVersion('0.3.5+271', '0.3.5')).toBe(false);
    expect(isNewerReleaseVersion('0.3.5', '0.3.5+251')).toBe(false);
    expect(isNewerReleaseVersion('0.3.5+271', '0.3.5+251')).toBe(true);
    expect(isNewerReleaseVersion('0.3.5+251', '0.3.5+271')).toBe(false);
    expect(isNewerReleaseVersion('0.3.5+sha.def', '0.3.5+sha.abc')).toBe(false);
    expect(isNewerReleaseVersion('0.3.6+280', '0.3.5+271')).toBe(true);
  });

  it('suppresses dismissed releases and older builds while allowing newer releases', () => {
    expect(isReleaseDismissed('0.3.5+271', null)).toBe(false);
    expect(isReleaseDismissed('0.3.5+271', '')).toBe(false);
    expect(isReleaseDismissed('0.3.5+271', '0.3.5+271')).toBe(true);
    expect(isReleaseDismissed('0.5.0+12', '0.5.0')).toBe(true);
    expect(isReleaseDismissed('0.3.5+251', '0.3.5+271')).toBe(true);
    expect(isReleaseDismissed('0.3.4+999', '0.3.5+271')).toBe(true);
    expect(isReleaseDismissed('0.3.5+280', '0.3.5+271')).toBe(false);
    expect(isReleaseDismissed('0.3.6+280', '0.3.5+271')).toBe(false);
  });
});

describe('fetchLatestGithubRelease and checkLatestGithubRelease', () => {
  it('keeps links, APK size, normalized publish date, and plain-text summary for a newer GitHub release', async () => {
    mockRelease(trustedRelease);

    const expectedBanner = {
      version: '0.3.3+4',
      releaseUrl: trustedRelease.html_url,
      downloadUrl: trustedAsset.browser_download_url,
      apkSizeBytes: 15_204_352,
      publishedAt: '2026-09-08T00:00:00.000Z',
      title: trustedRelease.name,
      notesSummary: 'feat: offline library filters · fix: restore reader position',
    };

    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'update_available',
      release: expectedBanner,
    });
    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toEqual(expectedBanner);
    expect(getDiagnosticCount()).toBe(0);
  });

  it('skips matching core versions without build metadata and detects newer signed Android builds', async () => {
    mockRelease(trustedBuildRelease);

    await expect(checkLatestGithubRelease('0.3.5')).resolves.toEqual({ status: 'up_to_date' });
    await expect(fetchLatestGithubRelease('0.3.5')).resolves.toBeNull();
    expect(getDiagnosticCount()).toBe(0);

    await expect(fetchLatestGithubRelease('0.3.5+251')).resolves.toEqual({
      version: '0.3.5+271',
      releaseUrl: trustedBuildRelease.html_url,
      downloadUrl: trustedBuildAsset.browser_download_url,
      apkSizeBytes: null,
      publishedAt: '2026-11-28T00:00:00.000Z',
      title: trustedBuildRelease.name,
      notesSummary: null,
    });
  });

  it.each([
    'javascript:alert(1)',
    'http://github.com/sgerner/turnleaf/releases/tag/v0.3.3%2B4',
    'https://evil.example/releases/tag/v0.3.3%2B4',
    'https://github.com/another/repository/releases/tag/v0.3.3%2B4',
  ])(
    'classifies unsafe or foreign html_url as http_error while fetchLatestGithubRelease returns null: %s',
    async (htmlUrl) => {
      mockRelease({ ...trustedRelease, html_url: htmlUrl });

      await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
        status: 'error',
        reason: 'http_error',
        httpStatus: 200,
      });
      await expect(fetchLatestGithubRelease('0.3.2')).resolves.toBeNull();

      const log = exportDiagnostics({ appVersion: '0.3.2', platform: 'android' });
      expect(log).toContain(
        'validation endpoint=github/releases/latest status=200 detail=invalid-response',
      );
      expect(log).not.toContain('evil.example');
    },
  );

  it.each([
    'javascript:alert(1)',
    'http://github.com/sgerner/turnleaf/releases/download/v0.3.3%2B4/app-release.apk',
    'https://evil.example/releases/download/v0.3.3%2B4/app-release.apk',
    'https://github.com/sgerner/other/releases/download/v0.3.3%2B4/app-release.apk',
  ])('omits an unsafe or foreign APK URL and its size: %s', async (browserDownloadUrl) => {
    mockRelease({
      ...trustedRelease,
      assets: [{ ...trustedAsset, browser_download_url: browserDownloadUrl }],
    });

    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toMatchObject({
      releaseUrl: trustedRelease.html_url,
      downloadUrl: null,
      apkSizeBytes: null,
    });
  });

  it('omits APK assets with path traversal or a mismatched asset path', async () => {
    mockRelease({
      ...trustedRelease,
      assets: [
        {
          name: '../app-release.apk',
          size: 12_345_678,
          browser_download_url:
            'https://github.com/sgerner/turnleaf/releases/download/v0.3.3%2B4/../app-release.apk',
        },
      ],
    });

    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toMatchObject({
      releaseUrl: trustedRelease.html_url,
      downloadUrl: null,
      apkSizeBytes: null,
    });
  });

  it('prefers app-release.apk over earlier APK assets and rejects untrusted app-release.apk without falling back', async () => {
    const extraApkAsset = {
      name: 'extra-unsigned.apk',
      size: 2_097_152,
      browser_download_url:
        'https://github.com/sgerner/turnleaf/releases/download/v0.3.3%2B4/extra-unsigned.apk',
    };

    mockRelease({
      ...trustedRelease,
      assets: [extraApkAsset, trustedAsset],
    });

    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'update_available',
      release: expect.objectContaining({
        downloadUrl: trustedAsset.browser_download_url,
        apkSizeBytes: trustedAsset.size,
      }),
    });

    // Rejects untrusted app-release.apk rather than falling back to extra-unsigned.apk
    mockRelease({
      ...trustedRelease,
      assets: [
        extraApkAsset,
        {
          ...trustedAsset,
          browser_download_url:
            'https://evil.example/sgerner/turnleaf/releases/download/v0.3.3%2B4/app-release.apk',
        },
      ],
    });

    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'update_available',
      release: expect.objectContaining({
        downloadUrl: null,
        apkSizeBytes: null,
      }),
    });

    // Falls back to another trusted APK only when app-release.apk is absent from the release
    mockRelease({
      ...trustedRelease,
      assets: [extraApkAsset],
    });

    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'update_available',
      release: expect.objectContaining({
        downloadUrl: extraApkAsset.browser_download_url,
        apkSizeBytes: extraApkAsset.size,
      }),
    });
  });

  it('classifies HTTP 429 and rate-limit-exhausted HTTP 403 as rate_limited and records diagnostics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        headers: new Headers(),
      }),
    );
    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'rate_limited',
      httpStatus: 429,
    });
    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toBeNull();

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        headers: new Headers({ 'x-ratelimit-remaining': '0' }),
      }),
    );
    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'rate_limited',
      httpStatus: 403,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        headers: new Headers({ 'retry-after': '60' }),
      }),
    );
    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'rate_limited',
      httpStatus: 403,
    });

    const log = exportDiagnostics({ appVersion: '0.3.2', platform: 'android' });
    expect(log).toContain(
      'response endpoint=github/releases/latest status=429 detail=rate-limited',
    );
    expect(log).toContain(
      'response endpoint=github/releases/latest status=403 detail=rate-limited',
    );
  });

  it('classifies non-exhausted HTTP 403 and HTTP 500 responses as http_error with diagnostics', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        headers: new Headers({ 'x-ratelimit-remaining': '42' }),
      }),
    );
    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'http_error',
      httpStatus: 403,
    });

    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        headers: new Headers(),
      }),
    );
    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'http_error',
      httpStatus: 500,
    });

    const log = exportDiagnostics({ appVersion: '0.3.2', platform: 'android' });
    expect(log).toContain('response endpoint=github/releases/latest status=403 detail=http-error');
    expect(log).toContain('response endpoint=github/releases/latest status=500 detail=http-error');
  });

  it('classifies request timeouts and network failures distinctly and logs sanitized diagnostics', async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      'fetch',
      vi.fn((_url: string, init?: RequestInit) => {
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(new DOMException('Aborted', 'AbortError'));
          });
        });
      }),
    );

    const pendingTimeout = checkLatestGithubRelease('0.3.2', 4500);
    await vi.advanceTimersByTimeAsync(4500);
    await expect(pendingTimeout).resolves.toEqual({
      status: 'error',
      reason: 'timeout',
    });

    vi.useRealTimers();
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new TypeError('Failed to fetch')));
    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'network_error',
    });

    const log = exportDiagnostics({ appVersion: '0.3.2', platform: 'android' });
    expect(log).toContain('request endpoint=github/releases/latest detail=timeout');
    expect(log).toContain('request endpoint=github/releases/latest detail=network-error');
    expect(log).not.toContain('api.github.com');
  });

  it('classifies malformed JSON and missing required fields as http_error', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        headers: new Headers(),
        json: async () => {
          throw new SyntaxError('Unexpected token < in JSON');
        },
      }),
    );

    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'http_error',
      httpStatus: 200,
    });

    mockRelease({ name: 'Missing tag and url' });
    await expect(checkLatestGithubRelease('0.3.2')).resolves.toEqual({
      status: 'error',
      reason: 'http_error',
      httpStatus: 200,
    });

    const log = exportDiagnostics({ appVersion: '0.3.2', platform: 'android' });
    expect(log).toContain(
      'response endpoint=github/releases/latest status=200 detail=invalid-json',
    );
    expect(log).toContain(
      'validation endpoint=github/releases/latest status=200 detail=invalid-response',
    );
  });

  it('rejects invalid calendar dates like 2026-02-30 without rollover and sanitizes HTML/Markdown release notes', async () => {
    mockRelease({
      ...trustedRelease,
      published_at: '2026-02-30T12:00:00Z',
      assets: [{ ...trustedAsset, size: -10 }],
      body: [
        '## v0.3.3+4',
        '<!-- hidden comment -->',
        '<script>alert("xss")</script>',
        '<style>.evil { display: none; }</style>',
        '- **Fixed** <img src=x onerror=alert(1)>unvalidated `Wi-Fi` checks',
        '- Added [GitHub Releases](https://github.com/sgerner/turnleaf/releases) link',
      ].join('\n'),
    });

    const result = await checkLatestGithubRelease('0.3.2');
    expect(result).toEqual({
      status: 'update_available',
      release: {
        version: '0.3.3+4',
        releaseUrl: trustedRelease.html_url,
        downloadUrl: trustedAsset.browser_download_url,
        apkSizeBytes: null,
        publishedAt: null,
        title: trustedRelease.name,
        notesSummary: 'Fixed unvalidated Wi-Fi checks · Added GitHub Releases link',
      },
    });

    expect(summarizeReleaseNotes('<script>alert(1)</script>   ', '0.3.3')).toBeNull();
    expect(formatReleasePublishedDate('2026-02-30T00:00:00Z', 'en')).toBeNull();
    expect(formatReleasePublishedDate('2026-11-28T00:00:00Z', 'en-US')).toBe('Nov 28, 2026');
    expect(formatReleaseApkSizeMb(15_204_352, 'en-US')).toBe('14.5');
    expect(formatReleaseApkSizeMb(0, 'en-US')).toBeNull();
  });
});
