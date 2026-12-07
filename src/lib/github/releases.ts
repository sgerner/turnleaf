import { recordDiagnostic } from '../diagnostics/log';
import { normalizeKavitaUtcTimestamp } from '../kavita/validation';

type GithubReleaseAsset = {
  name: string;
  browser_download_url: string;
  size?: number;
};

type GithubRelease = {
  html_url: string;
  name: string | null;
  tag_name: string;
  published_at: string | null;
  body?: string | null;
  assets: GithubReleaseAsset[];
  draft: boolean;
  prerelease: boolean;
};

export type ReleaseBanner = {
  version: string;
  releaseUrl: string;
  downloadUrl: string | null;
  apkSizeBytes: number | null;
  publishedAt: string | null;
  title: string | null;
  notesSummary: string | null;
};

export type ReleaseCheckErrorReason = 'rate_limited' | 'timeout' | 'http_error' | 'network_error';

export type ReleaseCheckResult =
  | { status: 'up_to_date' }
  | { status: 'update_available'; release: ReleaseBanner }
  | { status: 'error'; reason: ReleaseCheckErrorReason; httpStatus?: number | undefined };

const githubReleasesUrl = 'https://api.github.com/repos/sgerner/turnleaf/releases/latest';
const githubRepositoryPath = '/sgerner/turnleaf';
const githubDiagnosticsEndpoint = 'github/releases/latest';
const MAX_RELEASE_BODY_SCAN_CHARS = 8_192;
const MAX_RELEASE_SUMMARY_CHARS = 220;
const MAX_RELEASE_SUMMARY_ITEMS = 3;

type ParsedVersion = {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
  build: string[];
};

function parseVersion(raw: string): ParsedVersion | null {
  const match = raw
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
    build: match[5] ? match[5].split('.') : [],
  };
}

function isIntegerSegment(part: string): boolean {
  const numeric = Number(part);
  return Number.isInteger(numeric) && String(numeric) === part;
}

function hasNumericBuild(build: string[]): boolean {
  return build.length > 0 && build.every(isIntegerSegment);
}

function compareSegments(left: string[], right: string[]): number {
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left[index];
    const rightPart = right[index];
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (leftPart === rightPart) continue;

    const leftIsNumber = isIntegerSegment(leftPart);
    const rightIsNumber = isIntegerSegment(rightPart);
    if (leftIsNumber && rightIsNumber) return Number(leftPart) - Number(rightPart);
    if (leftIsNumber) return -1;
    if (rightIsNumber) return 1;
    return leftPart.localeCompare(rightPart);
  }

  return 0;
}

export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  if (!a || !b) return 0;

  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (!aPre.length && !bPre.length) return 0;
  if (!aPre.length) return 1;
  if (!bPre.length) return -1;

  return compareSegments(aPre, bPre);
}

export function isNewerReleaseVersion(candidateVersion: string, baselineVersion: string): boolean {
  const candidate = parseVersion(candidateVersion);
  const baseline = parseVersion(baselineVersion);
  if (!candidate || !baseline) return false;

  const precedence = compareVersions(candidateVersion, baselineVersion);
  if (precedence !== 0) return precedence > 0;

  if (!hasNumericBuild(candidate.build) || !hasNumericBuild(baseline.build)) {
    return false;
  }
  return compareSegments(candidate.build, baseline.build) > 0;
}

export function isReleaseDismissed(
  candidateVersion: string,
  dismissedVersion: string | null | undefined,
): boolean {
  if (!dismissedVersion) return false;
  const normalizedCandidate = candidateVersion.trim().replace(/^v/i, '');
  const normalizedDismissed = dismissedVersion.trim().replace(/^v/i, '');
  if (!normalizedDismissed) return false;
  if (normalizedCandidate === normalizedDismissed) return true;
  if (!parseVersion(normalizedDismissed)) return false;
  return !isNewerReleaseVersion(normalizedCandidate, normalizedDismissed);
}

function isTrustedGithubUrl(rawUrl: string, expectedPath: string): boolean {
  try {
    const url = new URL(rawUrl);
    if (
      url.protocol !== 'https:' ||
      url.hostname.toLowerCase() !== 'github.com' ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    ) {
      return false;
    }

    return decodeURIComponent(url.pathname) === expectedPath;
  } catch {
    return false;
  }
}

function resolveTrustedReleasesPageUrl(): string {
  const candidate = 'https://github.com/sgerner/turnleaf/releases';
  if (!isTrustedGithubUrl(candidate, `${githubRepositoryPath}/releases`)) {
    throw new Error('Untrusted GitHub releases page URL');
  }
  return candidate;
}

export const GITHUB_RELEASES_PAGE_URL = resolveTrustedReleasesPageUrl();

const CANONICAL_RELEASE_APK_NAME = 'app-release.apk';

function isSafeAssetName(name: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]*\.apk$/i.test(name);
}

function isTrustedApkAsset(asset: unknown, tagName: string): asset is GithubReleaseAsset {
  if (
    !asset ||
    typeof asset !== 'object' ||
    typeof (asset as GithubReleaseAsset).name !== 'string' ||
    typeof (asset as GithubReleaseAsset).browser_download_url !== 'string'
  ) {
    return false;
  }
  const candidate = asset as GithubReleaseAsset;
  if (!isSafeAssetName(candidate.name)) return false;

  return isTrustedGithubUrl(
    candidate.browser_download_url,
    `${githubRepositoryPath}/releases/download/${tagName}/${candidate.name}`,
  );
}

function pickApkAsset(
  release: GithubRelease,
  tagName: string,
): { downloadUrl: string; sizeBytes: number | null } | null {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  const canonicalAssets = assets.filter(
    (asset) =>
      Boolean(asset) &&
      typeof asset === 'object' &&
      typeof asset.name === 'string' &&
      asset.name.trim().toLowerCase() === CANONICAL_RELEASE_APK_NAME,
  );

  let apkAsset: GithubReleaseAsset | undefined;
  if (canonicalAssets.length > 0) {
    if (
      canonicalAssets.length !== 1 ||
      canonicalAssets[0]?.name !== CANONICAL_RELEASE_APK_NAME ||
      !isTrustedApkAsset(canonicalAssets[0], tagName)
    ) {
      return null;
    }
    apkAsset = canonicalAssets[0];
  } else {
    apkAsset = assets.find((asset) => isTrustedApkAsset(asset, tagName));
  }

  if (!apkAsset) return null;
  const sizeBytes =
    typeof apkAsset.size === 'number' && Number.isSafeInteger(apkAsset.size) && apkAsset.size > 0
      ? apkAsset.size
      : null;
  return {
    downloadUrl: apkAsset.browser_download_url,
    sizeBytes,
  };
}

const BLOCK_TAG_NAMES = new Set([
  'blockquote',
  'br',
  'div',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'hr',
  'li',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tr',
  'ul',
]);

const SKIPPED_CONTAINER_TAG_NAMES = new Set([
  'head',
  'iframe',
  'noscript',
  'object',
  'script',
  'style',
  'svg',
  'template',
  'title',
]);

function readHtmlTagName(
  source: string,
  openAngleIndex: number,
): {
  name: string;
  closing: boolean;
  closeAngleIndex: number;
} | null {
  let cursor = openAngleIndex + 1;
  let closing = false;
  if (source[cursor] === '/') {
    closing = true;
    cursor += 1;
  }
  const nameStart = cursor;
  while (cursor < source.length) {
    const code = source.charCodeAt(cursor);
    const isAlphaNum =
      (code >= 0x30 && code <= 0x39) ||
      (code >= 0x41 && code <= 0x5a) ||
      (code >= 0x61 && code <= 0x7a) ||
      code === 0x2d;
    if (!isAlphaNum) break;
    cursor += 1;
  }
  if (cursor === nameStart) return null;
  const nextChar = source[cursor];
  if (
    nextChar !== undefined &&
    nextChar !== '>' &&
    nextChar !== '/' &&
    nextChar !== ' ' &&
    nextChar !== '\t' &&
    nextChar !== '\n' &&
    nextChar !== '\r'
  ) {
    return null;
  }
  const closeAngleIndex = source.indexOf('>', cursor);
  return {
    name: source.slice(nameStart, cursor).toLowerCase(),
    closing,
    closeAngleIndex: closeAngleIndex < 0 ? source.length - 1 : closeAngleIndex,
  };
}

function stripHtmlAndControlCharacters(raw: string): string {
  const lower = raw.toLowerCase();
  let output = '';
  let index = 0;

  while (index < raw.length) {
    if (raw[index] === '<') {
      if (lower.startsWith('<!--', index)) {
        const commentEnd = lower.indexOf('-->', index + 4);
        index = commentEnd < 0 ? raw.length : commentEnd + 3;
        continue;
      }
      const tag = readHtmlTagName(raw, index);
      if (tag) {
        if (!tag.closing && SKIPPED_CONTAINER_TAG_NAMES.has(tag.name)) {
          const closeToken = `</${tag.name}`;
          let searchFrom = tag.closeAngleIndex + 1;
          let endIndex = raw.length;
          while (searchFrom < raw.length) {
            const candidate = lower.indexOf(closeToken, searchFrom);
            if (candidate < 0) break;
            const afterName = lower[candidate + closeToken.length];
            if (
              afterName === '>' ||
              afterName === ' ' ||
              afterName === '\t' ||
              afterName === '\n' ||
              afterName === '\r'
            ) {
              const closeAngle = raw.indexOf('>', candidate + closeToken.length);
              endIndex = closeAngle < 0 ? raw.length : closeAngle + 1;
              break;
            }
            searchFrom = candidate + closeToken.length;
          }
          index = endIndex;
          output += ' ';
          continue;
        }
        if (BLOCK_TAG_NAMES.has(tag.name)) {
          output += '\n';
        }
        index = tag.closeAngleIndex + 1;
        continue;
      }
      // Stray or unclosed '<' inside tag-like markup: drop '<' so raw HTML cannot pass through.
      index += 1;
      continue;
    }

    const ch = raw[index]!;
    if (ch === '\r') {
      if (raw[index + 1] !== '\n') output += '\n';
      index += 1;
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code === 0x09 || code === 0x0a || code === 0x00a0) {
      output += code === 0x00a0 ? ' ' : ch;
    } else if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) {
      output += ch;
    }
    index += 1;
  }

  return output;
}

function stripMarkdownLinks(line: string): string {
  let output = '';
  let index = 0;

  while (index < line.length) {
    const isImage = line[index] === '!' && line[index + 1] === '[';
    if (isImage || line[index] === '[') {
      const labelStart = index + (isImage ? 2 : 1);
      const closeBracket = line.indexOf(']', labelStart);
      if (closeBracket >= 0 && line[closeBracket + 1] === '(') {
        const closeParen = line.indexOf(')', closeBracket + 2);
        if (closeParen >= 0) {
          const label = line.slice(labelStart, closeBracket).trim();
          if (label) output += label;
          index = closeParen + 1;
          continue;
        }
      }
    }
    output += line[index]!;
    index += 1;
  }

  return output;
}

function isBoilerplateHeading(heading: string, version: string): boolean {
  const normalized = heading
    .toLowerCase()
    .replace(/[^a-z0-9.+ -]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!normalized) return true;
  const rawVersion = version.trim().replace(/^v/i, '').toLowerCase();
  const baseVersion = rawVersion.split('+', 1)[0] ?? rawVersion;
  return (
    normalized === baseVersion ||
    normalized === `v${baseVersion}` ||
    normalized === rawVersion ||
    normalized === `v${rawVersion}` ||
    normalized === `turnleaf ${baseVersion}` ||
    normalized === `turnleaf v${baseVersion}` ||
    normalized === `turnleaf ${rawVersion}` ||
    normalized === `turnleaf v${rawVersion}` ||
    normalized === 'release notes' ||
    normalized === 'changelog' ||
    normalized === 'whats changed' ||
    normalized === 'changes'
  );
}

function cleanMarkdownLine(rawLine: string, version: string): string {
  let line = rawLine.trim();
  if (!line) return '';
  if (/^[-*_]{3,}$/.test(line)) return '';

  const headingMatch = /^#{1,6}\s+(.*)$/.exec(line);
  if (headingMatch) {
    const headingText = headingMatch[1]?.trim() ?? '';
    if (isBoilerplateHeading(headingText, version)) return '';
    line = headingText;
  }

  while (line.startsWith('>')) {
    line = line.slice(1).trimStart();
  }
  line = line.replace(/^(?:[-*+]|(?:\d+\.))\s+/, '');
  line = line.replace(/^\[[ xX]\]\s+/, '');
  line = stripMarkdownLinks(line);
  line = line
    .replaceAll('`', '')
    .replaceAll('**', '')
    .replaceAll('__', '')
    .replaceAll('~~', '')
    .replace(/(^|\s)\*([^\s*][^*]*)\*(?=\s|$|[.,;:!?])/g, '$1$2')
    .replace(/\s+/g, ' ')
    .trim();

  return line;
}

export function formatReleasePublishedDate(
  publishedAt: string | null | undefined,
  locale?: string,
): string | null {
  const normalized = normalizeKavitaUtcTimestamp(publishedAt);
  if (!normalized) return null;
  const parsed = new Date(normalized);
  if (Number.isNaN(parsed.getTime())) return null;
  try {
    return new Intl.DateTimeFormat(locale, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(parsed);
  } catch {
    return new Intl.DateTimeFormat(undefined, {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      timeZone: 'UTC',
    }).format(parsed);
  }
}

export function formatReleaseApkSizeMb(
  apkSizeBytes: number | null | undefined,
  locale?: string,
): string | null {
  if (typeof apkSizeBytes !== 'number' || !Number.isFinite(apkSizeBytes) || apkSizeBytes <= 0) {
    return null;
  }
  const megabytes = Math.max(0.1, apkSizeBytes / 1_048_576);
  try {
    return new Intl.NumberFormat(locale, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(megabytes);
  } catch {
    return new Intl.NumberFormat(undefined, {
      minimumFractionDigits: 1,
      maximumFractionDigits: 1,
    }).format(megabytes);
  }
}

export function summarizeReleaseNotes(
  body: string | null | undefined,
  version = '',
): string | null {
  if (typeof body !== 'string') return null;
  const bounded = body.slice(0, MAX_RELEASE_BODY_SCAN_CHARS);
  if (!bounded.trim()) return null;

  const stripped = stripHtmlAndControlCharacters(bounded);
  const items: string[] = [];
  let inCodeFence = false;

  for (const rawLine of stripped.split('\n')) {
    const trimmed = rawLine.trim();
    if (trimmed.startsWith('```') || trimmed.startsWith('~~~')) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;
    const cleaned = cleanMarkdownLine(trimmed, version);
    if (!cleaned) continue;
    items.push(cleaned);
    if (items.length >= MAX_RELEASE_SUMMARY_ITEMS) break;
  }

  if (items.length === 0) return null;
  const joined = items.join(' · ');
  if (joined.length <= MAX_RELEASE_SUMMARY_CHARS) return joined;
  const truncated = joined.slice(0, MAX_RELEASE_SUMMARY_CHARS - 1).trimEnd();
  return `${truncated}…`;
}

type ParsedReleaseOutcome =
  | { status: 'up_to_date' }
  | { status: 'update_available'; release: ReleaseBanner }
  | { status: 'invalid' };

function evaluateReleasePayload(raw: unknown, currentVersion: string): ParsedReleaseOutcome {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'invalid' };
  }
  const release = raw as Partial<GithubRelease>;
  if (typeof release.tag_name !== 'string' || typeof release.html_url !== 'string') {
    return { status: 'invalid' };
  }

  const tagName = release.tag_name.trim();
  const latestVersion = tagName.replace(/^v/i, '');
  if (!tagName || !parseVersion(latestVersion)) {
    return { status: 'invalid' };
  }
  if (!isTrustedGithubUrl(release.html_url, `${githubRepositoryPath}/releases/tag/${tagName}`)) {
    return { status: 'invalid' };
  }
  if (!isNewerReleaseVersion(latestVersion, currentVersion)) {
    return { status: 'up_to_date' };
  }

  const fullRelease = release as GithubRelease;
  const apkAsset = pickApkAsset(fullRelease, tagName);
  return {
    status: 'update_available',
    release: {
      version: latestVersion,
      releaseUrl: release.html_url,
      downloadUrl: apkAsset?.downloadUrl ?? null,
      apkSizeBytes: apkAsset?.sizeBytes ?? null,
      publishedAt: normalizeKavitaUtcTimestamp(release.published_at),
      title: typeof release.name === 'string' ? release.name : null,
      notesSummary: summarizeReleaseNotes(release.body, latestVersion),
    },
  };
}

function isAbortError(error: unknown): boolean {
  return (
    (error instanceof DOMException && error.name === 'AbortError') ||
    (typeof error === 'object' &&
      error !== null &&
      (error as { name?: unknown }).name === 'AbortError')
  );
}

function isRateLimitedResponse(response: Response): boolean {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  const remaining = response.headers?.get?.('x-ratelimit-remaining')?.trim();
  if (remaining === '0') return true;
  const retryAfter = response.headers?.get?.('retry-after')?.trim();
  return Boolean(retryAfter);
}

function sanitizeHttpStatus(status: unknown): number | undefined {
  return typeof status === 'number' && Number.isInteger(status) && status >= 100 && status <= 599
    ? status
    : undefined;
}

export async function checkLatestGithubRelease(
  currentVersion: string,
  timeoutMs = 4500,
): Promise<ReleaseCheckResult> {
  const controller = new AbortController();
  let timedOut = false;
  const timeout = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(githubReleasesUrl, {
        signal: controller.signal,
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
        },
      });
    } catch (error) {
      if (timedOut || isAbortError(error)) {
        recordDiagnostic({
          category: 'request',
          endpoint: githubDiagnosticsEndpoint,
          detail: 'timeout',
        });
        return { status: 'error', reason: 'timeout' };
      }
      recordDiagnostic({
        category: 'request',
        endpoint: githubDiagnosticsEndpoint,
        detail: 'network-error',
      });
      return { status: 'error', reason: 'network_error' };
    }

    const httpStatus = sanitizeHttpStatus(response.status);
    if (!response.ok) {
      if (isRateLimitedResponse(response)) {
        recordDiagnostic({
          category: 'response',
          endpoint: githubDiagnosticsEndpoint,
          status: httpStatus,
          detail: 'rate-limited',
        });
        return {
          status: 'error',
          reason: 'rate_limited',
          ...(httpStatus !== undefined ? { httpStatus } : {}),
        };
      }
      recordDiagnostic({
        category: 'response',
        endpoint: githubDiagnosticsEndpoint,
        status: httpStatus,
        detail: 'http-error',
      });
      return {
        status: 'error',
        reason: 'http_error',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }

    let payload: unknown;
    try {
      payload = await response.json();
    } catch (error) {
      if (timedOut || isAbortError(error)) {
        recordDiagnostic({
          category: 'request',
          endpoint: githubDiagnosticsEndpoint,
          detail: 'timeout',
        });
        return { status: 'error', reason: 'timeout' };
      }
      recordDiagnostic({
        category: 'response',
        endpoint: githubDiagnosticsEndpoint,
        status: httpStatus,
        detail: 'invalid-json',
      });
      return {
        status: 'error',
        reason: 'http_error',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }

    const outcome = evaluateReleasePayload(payload, currentVersion);
    if (outcome.status === 'invalid') {
      recordDiagnostic({
        category: 'validation',
        endpoint: githubDiagnosticsEndpoint,
        status: httpStatus,
        detail: 'invalid-response',
      });
      return {
        status: 'error',
        reason: 'http_error',
        ...(httpStatus !== undefined ? { httpStatus } : {}),
      };
    }

    return outcome;
  } finally {
    clearTimeout(timeout);
  }
}

export async function fetchLatestGithubRelease(
  currentVersion: string,
  timeoutMs = 4500,
): Promise<ReleaseBanner | null> {
  const result = await checkLatestGithubRelease(currentVersion, timeoutMs);
  return result.status === 'update_available' ? result.release : null;
}
