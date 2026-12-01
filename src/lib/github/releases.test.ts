import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  compareVersions,
  fetchLatestGithubRelease,
  isNewerReleaseVersion,
  isReleaseDismissed,
} from './releases';

const trustedAsset = {
  name: 'app-release.apk',
  browser_download_url:
    'https://github.com/sgerner/turnleaf/releases/download/v0.3.3%2B4/app-release.apk',
};

const trustedRelease = {
  html_url: 'https://github.com/sgerner/turnleaf/releases/tag/v0.3.3%2B4',
  name: 'Turnleaf 0.3.3',
  tag_name: 'v0.3.3+4',
  published_at: '2026-09-08T00:00:00Z',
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

function mockRelease(release: typeof trustedRelease) {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => release,
    }),
  );
}

afterEach(() => {
  vi.unstubAllGlobals();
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

describe('fetchLatestGithubRelease', () => {
  it('keeps links for the expected GitHub release and APK asset', async () => {
    mockRelease(trustedRelease);

    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toEqual({
      version: '0.3.3+4',
      releaseUrl: trustedRelease.html_url,
      downloadUrl: trustedAsset.browser_download_url,
      publishedAt: trustedRelease.published_at,
      title: trustedRelease.name,
    });
  });

  it('skips matching core versions without build metadata and detects newer signed Android builds', async () => {
    mockRelease(trustedBuildRelease);

    await expect(fetchLatestGithubRelease('0.3.5')).resolves.toBeNull();
    await expect(fetchLatestGithubRelease('0.3.5+251')).resolves.toEqual({
      version: '0.3.5+271',
      releaseUrl: trustedBuildRelease.html_url,
      downloadUrl: trustedBuildAsset.browser_download_url,
      publishedAt: trustedBuildRelease.published_at,
      title: trustedBuildRelease.name,
    });
  });

  it.each([
    'javascript:alert(1)',
    'http://github.com/sgerner/turnleaf/releases/tag/v0.3.3%2B4',
    'https://evil.example/releases/tag/v0.3.3%2B4',
    'https://github.com/another/repository/releases/tag/v0.3.3%2B4',
  ])('omits a banner when the release URL is unsafe or foreign: %s', async (htmlUrl) => {
    mockRelease({ ...trustedRelease, html_url: htmlUrl });

    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toBeNull();
  });

  it.each([
    'javascript:alert(1)',
    'http://github.com/sgerner/turnleaf/releases/download/v0.3.3%2B4/app-release.apk',
    'https://evil.example/releases/download/v0.3.3%2B4/app-release.apk',
    'https://github.com/sgerner/other/releases/download/v0.3.3%2B4/app-release.apk',
  ])('omits an unsafe or foreign APK URL: %s', async (browserDownloadUrl) => {
    mockRelease({
      ...trustedRelease,
      assets: [{ ...trustedAsset, browser_download_url: browserDownloadUrl }],
    });

    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toMatchObject({
      releaseUrl: trustedRelease.html_url,
      downloadUrl: null,
    });
  });

  it('omits APK assets with path traversal or a mismatched asset path', async () => {
    mockRelease({
      ...trustedRelease,
      assets: [
        {
          name: '../app-release.apk',
          browser_download_url:
            'https://github.com/sgerner/turnleaf/releases/download/v0.3.3%2B4/../app-release.apk',
        },
      ],
    });

    await expect(fetchLatestGithubRelease('0.3.2')).resolves.toMatchObject({
      releaseUrl: trustedRelease.html_url,
      downloadUrl: null,
    });
  });
});
