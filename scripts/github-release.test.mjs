import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  findPublishedReleaseForRevision,
  GH_COMMAND_TIMEOUT_MS,
  GH_UPLOAD_TIMEOUT_MS,
  hasCompleteReleaseAssets,
  isCleanSemverTag,
  matchesTestedRevision,
  parsePaginatedReleases,
  runGh,
  runPreflight,
  runPublish,
  validateLocalPayload,
} from './github-release.mjs';

const TESTED_REVISION = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4';

function makeRelease({
  tagName = 'v0.3.5+42',
  draft = false,
  prerelease = false,
  body = `## Changes\n\n- Improve release safety\n\nTested revision: \`${TESTED_REVISION}\`\n`,
  assets = [
    { name: 'app-release.apk', size: 4096, state: 'uploaded' },
    { name: 'app-release.apk.sha256', size: 85, state: 'uploaded' },
    { name: 'app-release.apk.intoto.jsonl', size: 1536, state: 'uploaded' },
  ],
} = {}) {
  return {
    tag_name: tagName,
    draft,
    prerelease,
    body,
    assets,
  };
}

function createFakeSpawn(handler) {
  const calls = [];
  const spawnImpl = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();

    queueMicrotask(async () => {
      try {
        const result = (await handler(command, args, calls.length - 1)) ?? {};
        if (result.stdout) {
          child.stdout.emit('data', Buffer.from(result.stdout, 'utf8'));
        }
        if (result.stderr) {
          child.stderr.emit('data', Buffer.from(result.stderr, 'utf8'));
        }
        child.emit('close', result.exitCode ?? 0, result.signal ?? null);
      } catch (error) {
        child.emit('error', error);
      }
    });

    return child;
  };

  return { calls, spawnImpl };
}

describe('GitHub release deduplication and draft staging', () => {
  const tempDirs = [];

  function createTempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'turnleaf-github-release-test-'));
    tempDirs.push(dir);
    return dir;
  }

  function sha256Hex(value) {
    return createHash('sha256').update(value).digest('hex');
  }

  function createPayloadDir({
    apkContent = 'signed-apk-binary-payload',
    shaContent = `${sha256Hex(apkContent)}  app-release.apk\n`,
    bundleContent = '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}\n',
    notesContent = `- Ship release improvements\n\nTested revision: \`${TESTED_REVISION}\`\n`,
  } = {}) {
    const payloadDir = createTempDir();
    writeFileSync(join(payloadDir, 'app-release.apk'), apkContent);
    writeFileSync(join(payloadDir, 'app-release.apk.sha256'), shaContent);
    writeFileSync(join(payloadDir, 'app-release.apk.intoto.jsonl'), bundleContent);
    writeFileSync(join(payloadDir, 'turnleaf-release-notes.md'), notesContent);
    const apkSha256 = sha256Hex(apkContent);
    const shaFileSha256 = sha256Hex(shaContent);
    const bundleSha256 = sha256Hex(bundleContent);
    const notesSha256 = sha256Hex(notesContent);
    const apkSize = Buffer.byteLength(apkContent);
    const shaSize = Buffer.byteLength(shaContent);
    const bundleSize = Buffer.byteLength(bundleContent);
    const stagedAssets = [
      {
        name: 'app-release.apk',
        size: apkSize,
        digest: `sha256:${apkSha256}`,
        state: 'uploaded',
      },
      {
        name: 'app-release.apk.sha256',
        size: shaSize,
        digest: `sha256:${shaFileSha256}`,
        state: 'uploaded',
      },
      {
        name: 'app-release.apk.intoto.jsonl',
        size: bundleSize,
        digest: `sha256:${bundleSha256}`,
        state: 'uploaded',
      },
    ];
    return {
      payloadDir,
      apkSize,
      shaSize,
      bundleSize,
      apkSha256,
      shaFileSha256,
      bundleSha256,
      notesSha256,
      stagedAssets,
    };
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it('parses multi-page concatenated JSON arrays from gh api --paginate', () => {
    const pageOne = Array.from({ length: 100 }, (_, index) =>
      makeRelease({
        tagName: `v0.3.5+${index + 1}`,
        body: `See [guide][ref] for "details"\n\nTested revision: \`other-${index}\``,
      }),
    );
    const matchingRelease = makeRelease({ tagName: 'v0.3.4+9' });
    const rawPaginated = `${JSON.stringify(pageOne)}${JSON.stringify([matchingRelease])}`;

    const parsed = parsePaginatedReleases(rawPaginated);
    expect(parsed).toHaveLength(101);
    expect(findPublishedReleaseForRevision(parsed, TESTED_REVISION)?.tag_name).toBe('v0.3.4+9');
  });

  it('normalizes CRLF release notes before matching the tested revision', () => {
    const crlfBody = `## Changes\r\n\r\n- Fix reader sync\r\n\r\nTested revision: \`${TESTED_REVISION}\`\r\n`;
    expect(matchesTestedRevision(crlfBody, TESTED_REVISION)).toBe(true);

    const release = makeRelease({ body: crlfBody });
    expect(findPublishedReleaseForRevision([release], TESTED_REVISION)).toEqual(release);
  });

  it('skips 30+ draft releases while finding a complete published release or rejecting drafts-only', async () => {
    const outputDir = createTempDir();
    const githubOutput = join(outputDir, 'github-output.txt');

    const thirtyFiveDrafts = Array.from({ length: 35 }, (_, index) =>
      makeRelease({
        tagName: `v0.3.5+${200 - index}`,
        draft: true,
        body:
          index === 0
            ? `Draft for same revision\r\n\r\nTested revision: \`${TESTED_REVISION}\`\r\n`
            : `Draft ${index}`,
      }),
    );

    const draftsOnlyRun = createFakeSpawn(() => ({
      stdout: JSON.stringify(thirtyFiveDrafts),
    }));
    const draftsOnlyResult = await runPreflight({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        TESTED_REVISION,
        GITHUB_OUTPUT: githubOutput,
      },
      spawnImpl: draftsOnlyRun.spawnImpl,
      log: () => {},
    });

    expect(draftsOnlyResult.alreadyReleased).toBe(false);
    expect(readFileSync(githubOutput, 'utf8')).toBe('already_released=false\n');
    expect(draftsOnlyRun.calls[0].args).toEqual([
      'api',
      '--paginate',
      'repos/sgerner/turnleaf/releases?per_page=100',
    ]);

    const publishedAfterDrafts = [
      ...thirtyFiveDrafts,
      makeRelease({ tagName: 'v0.3.5+150', draft: false }),
    ];
    const secondOutput = join(outputDir, 'github-output-2.txt');
    const foundRun = createFakeSpawn(() => ({
      stdout: `${JSON.stringify(publishedAfterDrafts.slice(0, 30))}\n${JSON.stringify(publishedAfterDrafts.slice(30))}`,
    }));
    const foundResult = await runPreflight({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        TESTED_REVISION,
        GITHUB_OUTPUT: secondOutput,
      },
      spawnImpl: foundRun.spawnImpl,
      log: () => {},
    });

    expect(foundResult.alreadyReleased).toBe(true);
    expect(foundResult.release?.tag_name).toBe('v0.3.5+150');
    expect(readFileSync(secondOutput, 'utf8')).toBe('already_released=true\n');
  });

  it('treats published releases missing any required asset or with zero-byte sizes as incomplete', async () => {
    const incompleteCases = [
      makeRelease({ tagName: 'v0.3.5+1', assets: [] }),
      makeRelease({
        tagName: 'v0.3.5+2',
        assets: [
          { name: 'app-release.apk', size: 4096, state: 'uploaded' },
          { name: 'app-release.apk.sha256', size: 85, state: 'uploaded' },
        ],
      }),
      makeRelease({
        tagName: 'v0.3.5+3',
        assets: [
          { name: 'app-release.apk', size: 4096, state: 'uploaded' },
          { name: 'app-release.apk.intoto.jsonl', size: 1536, state: 'uploaded' },
        ],
      }),
      makeRelease({
        tagName: 'v0.3.5+4',
        assets: [
          { name: 'app-release.apk.sha256', size: 85, state: 'uploaded' },
          { name: 'app-release.apk.intoto.jsonl', size: 1536, state: 'uploaded' },
        ],
      }),
      makeRelease({
        tagName: 'v0.3.5+5',
        assets: [
          { name: 'app-release.apk', size: 4096, state: 'uploaded' },
          { name: 'app-release.apk.sha256', size: 85, state: 'uploaded' },
          { name: 'app-release.apk.intoto.jsonl', size: 0, state: 'uploaded' },
        ],
      }),
      makeRelease({
        tagName: 'v0.3.5+6',
        assets: [
          { name: 'app-release.apk', size: 4096, state: 'uploaded' },
          { name: 'app-release.apk.sha256', size: 85, state: 'uploaded' },
          { name: 'app-release.apk.intoto.jsonl', size: 1536, state: 'starter' },
        ],
      }),
      makeRelease({ tagName: 'v0.3.5+7', prerelease: true }),
    ];

    for (const candidate of incompleteCases.slice(0, 6)) {
      expect(hasCompleteReleaseAssets(candidate)).toBe(false);
    }

    const outputDir = createTempDir();
    const githubOutput = join(outputDir, 'output.txt');
    const { spawnImpl } = createFakeSpawn(() => ({
      stdout: JSON.stringify(incompleteCases),
    }));

    const preflight = await runPreflight({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        TESTED_REVISION,
        GITHUB_OUTPUT: githubOutput,
      },
      spawnImpl,
      log: () => {},
    });

    expect(preflight.alreadyReleased).toBe(false);
    expect(readFileSync(githubOutput, 'utf8')).toBe('already_released=false\n');

    const missingBundleDir = createTempDir();
    writeFileSync(join(missingBundleDir, 'app-release.apk'), 'signed-apk');
    writeFileSync(join(missingBundleDir, 'app-release.apk.sha256'), '0123  app-release.apk\n');
    writeFileSync(
      join(missingBundleDir, 'turnleaf-release-notes.md'),
      `## Changes\n\nTested revision: \`${TESTED_REVISION}\`\n`,
    );

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.3.5+282',
          VERSION_BASE: '0.3.5',
          TESTED_REVISION,
        },
        payloadDir: missingBundleDir,
        spawnImpl,
        log: () => {},
      }),
    ).rejects.toThrow(/app-release\.apk\.intoto\.jsonl/);
  });

  it('stages a new snapshot draft, uploads with --clobber, verifies byte sizes and digests, and publishes with --latest=false', async () => {
    const { payloadDir, apkSha256, bundleSha256, notesSha256, stagedAssets } = createPayloadDir();
    let releaseListCalls = 0;

    const { calls, spawnImpl } = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        releaseListCalls += 1;
        if (releaseListCalls === 1) {
          return { stdout: '[]' };
        }
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.3.5+77',
              draft: true,
              assets: stagedAssets,
            }),
          ]),
        };
      }
      if (args[0] === 'api' && args[1] === 'repos/sgerner/turnleaf/git/ref/heads/master') {
        return { stdout: JSON.stringify({ object: { sha: TESTED_REVISION } }) };
      }
      return { stdout: '' };
    });

    const result = await runPublish({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        RELEASE_TAG: 'v0.3.5+77',
        VERSION_BASE: '0.3.5',
        TESTED_REVISION,
        EXPECTED_APK_SHA256: apkSha256,
        EXPECTED_BUNDLE_SHA256: bundleSha256,
        EXPECTED_NOTES_SHA256: notesSha256,
      },
      payloadDir,
      spawnImpl,
      log: () => {},
    });

    expect(result).toEqual({ skipped: false, releaseTag: 'v0.3.5+77' });
    expect(calls.map((call) => call.args)).toEqual([
      ['api', '--paginate', 'repos/sgerner/turnleaf/releases?per_page=100'],
      [
        'release',
        'create',
        'v0.3.5+77',
        '--draft',
        '--title',
        'Turnleaf 0.3.5',
        '--notes-file',
        join(payloadDir, 'turnleaf-release-notes.md'),
        '--repo',
        'sgerner/turnleaf',
        '--target',
        TESTED_REVISION,
      ],
      [
        'release',
        'upload',
        'v0.3.5+77',
        join(payloadDir, 'app-release.apk'),
        join(payloadDir, 'app-release.apk.sha256'),
        join(payloadDir, 'app-release.apk.intoto.jsonl'),
        '--clobber',
        '--repo',
        'sgerner/turnleaf',
      ],
      ['api', '--paginate', 'repos/sgerner/turnleaf/releases?per_page=100'],
      ['api', 'repos/sgerner/turnleaf/git/ref/heads/master'],
      [
        'release',
        'edit',
        'v0.3.5+77',
        '--draft=false',
        '--latest=false',
        '--repo',
        'sgerner/turnleaf',
      ],
    ]);
  });

  it('promotes clean vX.Y.Z SemVer tags with --latest and never lets a +build snapshot skip a clean SemVer tag', async () => {
    expect(isCleanSemverTag('v0.5.0')).toBe(true);
    expect(isCleanSemverTag('v12.34.56')).toBe(true);
    expect(isCleanSemverTag('v0.5.0+287')).toBe(false);
    expect(isCleanSemverTag('v0.5.0-rc.1')).toBe(false);
    expect(isCleanSemverTag('0.5.0')).toBe(false);

    const { payloadDir, apkSha256, bundleSha256, notesSha256, stagedAssets } = createPayloadDir();
    const publishedSnapshot = makeRelease({
      tagName: 'v0.5.0+287',
      draft: false,
      assets: stagedAssets,
    });

    expect(findPublishedReleaseForRevision([publishedSnapshot], TESTED_REVISION)?.tag_name).toBe(
      'v0.5.0+287',
    );
    expect(
      findPublishedReleaseForRevision([publishedSnapshot], TESTED_REVISION, {
        releaseTag: 'v0.5.0',
      }),
    ).toBeNull();
    expect(
      findPublishedReleaseForRevision([publishedSnapshot], TESTED_REVISION, {
        requireCleanSemver: true,
      }),
    ).toBeNull();

    // 1. Tag preflight ignores published +build snapshot for the same revision
    const outputDir = createTempDir();
    const tagPreflightOutput = join(outputDir, 'tag-preflight.txt');
    const snapshotOnlySpawn = createFakeSpawn(() => ({
      stdout: JSON.stringify([publishedSnapshot]),
    }));

    const tagPreflight = await runPreflight({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: 'refs/tags/v0.5.0',
        GITHUB_REF_TYPE: 'tag',
        GITHUB_REF_NAME: 'v0.5.0',
        TESTED_REVISION,
        GITHUB_OUTPUT: tagPreflightOutput,
      },
      spawnImpl: snapshotOnlySpawn.spawnImpl,
      log: () => {},
    });
    expect(tagPreflight.alreadyReleased).toBe(false);
    expect(tagPreflight.release).toBeNull();
    expect(readFileSync(tagPreflightOutput, 'utf8')).toBe('already_released=false\n');

    // 2. Manual workflow_dispatch preflight on master still deduplicates against the +build snapshot
    const dispatchPreflightOutput = join(outputDir, 'dispatch-preflight.txt');
    const dispatchPreflight = await runPreflight({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        GITHUB_EVENT_NAME: 'workflow_dispatch',
        GITHUB_REF: 'refs/heads/master',
        GITHUB_REF_TYPE: 'branch',
        GITHUB_REF_NAME: 'master',
        TESTED_REVISION,
        GITHUB_OUTPUT: dispatchPreflightOutput,
      },
      spawnImpl: snapshotOnlySpawn.spawnImpl,
      log: () => {},
    });
    expect(dispatchPreflight.alreadyReleased).toBe(true);
    expect(dispatchPreflight.release?.tag_name).toBe('v0.5.0+287');
    expect(readFileSync(dispatchPreflightOutput, 'utf8')).toBe('already_released=true\n');

    // 3. Clean v0.5.0 runPublish proceeds past v0.5.0+287 and promotes with --latest
    let publishListCalls = 0;
    const cleanPublishRun = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        publishListCalls += 1;
        if (publishListCalls === 1) {
          return { stdout: JSON.stringify([publishedSnapshot]) };
        }
        return {
          stdout: JSON.stringify([
            publishedSnapshot,
            makeRelease({
              tagName: 'v0.5.0',
              draft: true,
              assets: stagedAssets,
            }),
          ]),
        };
      }
      if (args[0] === 'api' && args[1] === 'repos/sgerner/turnleaf/git/ref/heads/master') {
        return { stdout: JSON.stringify({ object: { sha: TESTED_REVISION } }) };
      }
      return { stdout: '' };
    });

    const cleanPublishResult = await runPublish({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        RELEASE_TAG: 'v0.5.0',
        VERSION_BASE: '0.5.0',
        TESTED_REVISION,
        EXPECTED_APK_SHA256: apkSha256,
        EXPECTED_BUNDLE_SHA256: bundleSha256,
        EXPECTED_NOTES_SHA256: notesSha256,
      },
      payloadDir,
      spawnImpl: cleanPublishRun.spawnImpl,
      log: () => {},
    });
    expect(cleanPublishResult).toEqual({ skipped: false, releaseTag: 'v0.5.0' });
    expect(cleanPublishRun.calls.at(-1)?.args).toEqual([
      'release',
      'edit',
      'v0.5.0',
      '--draft=false',
      '--latest',
      '--repo',
      'sgerner/turnleaf',
    ]);

    // 4. Once clean v0.5.0 is published with verified digests, both tag preflight and runPublish deduplicate cleanly
    const publishedClean = makeRelease({
      tagName: 'v0.5.0',
      draft: false,
      assets: stagedAssets,
    });
    const cleanExistsSpawn = createFakeSpawn(() => ({
      stdout: JSON.stringify([publishedSnapshot, publishedClean]),
    }));
    const secondTagPreflight = await runPreflight({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        GITHUB_REF: 'refs/tags/v0.5.0',
        TESTED_REVISION,
      },
      spawnImpl: cleanExistsSpawn.spawnImpl,
      log: () => {},
    });
    expect(secondTagPreflight.alreadyReleased).toBe(true);
    expect(secondTagPreflight.release?.tag_name).toBe('v0.5.0');

    const skippedCleanPublish = await runPublish({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        RELEASE_TAG: 'v0.5.0',
        VERSION_BASE: '0.5.0',
        TESTED_REVISION,
        EXPECTED_APK_SHA256: apkSha256,
        EXPECTED_BUNDLE_SHA256: bundleSha256,
        EXPECTED_NOTES_SHA256: notesSha256,
      },
      payloadDir,
      spawnImpl: cleanExistsSpawn.spawnImpl,
      log: () => {},
    });
    expect(skippedCleanPublish).toEqual({ skipped: true, releaseTag: 'v0.5.0' });
  });

  it('reuses an existing draft for the same tag and overwrites partial assets via --clobber', async () => {
    const { payloadDir, stagedAssets } = createPayloadDir();
    let releaseListCalls = 0;

    const { calls, spawnImpl } = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        releaseListCalls += 1;
        if (releaseListCalls === 1) {
          return {
            stdout: JSON.stringify([
              makeRelease({
                tagName: 'v0.3.5+78',
                draft: true,
                assets: [{ name: 'app-release.apk', size: 12, state: 'uploaded' }],
              }),
            ]),
          };
        }
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.3.5+78',
              draft: true,
              assets: stagedAssets,
            }),
          ]),
        };
      }
      if (args[0] === 'api' && args[1] === 'repos/sgerner/turnleaf/git/ref/heads/master') {
        return { stdout: JSON.stringify({ object: { sha: TESTED_REVISION } }) };
      }
      return { stdout: '' };
    });

    await runPublish({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        RELEASE_TAG: 'v0.3.5+78',
        VERSION_BASE: '0.3.5',
        TESTED_REVISION,
      },
      payloadDir,
      spawnImpl,
      log: () => {},
    });

    expect(calls[1].args).toEqual([
      'release',
      'edit',
      'v0.3.5+78',
      '--draft',
      '--title',
      'Turnleaf 0.3.5',
      '--notes-file',
      join(payloadDir, 'turnleaf-release-notes.md'),
      '--target',
      TESTED_REVISION,
      '--repo',
      'sgerner/turnleaf',
    ]);
    expect(calls[2].args).toContain('--clobber');
    expect(calls.at(-1)?.args).toEqual([
      'release',
      'edit',
      'v0.3.5+78',
      '--draft=false',
      '--latest=false',
      '--repo',
      'sgerner/turnleaf',
    ]);
  });

  it('repairs an incomplete release matching the tested revision and rejects mismatched published tags', async () => {
    const { payloadDir, apkSize, shaSize, stagedAssets } = createPayloadDir();
    let repairListCalls = 0;

    const repairRun = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        repairListCalls += 1;
        if (repairListCalls === 1) {
          return {
            stdout: JSON.stringify([
              makeRelease({
                tagName: 'v0.3.5+79',
                draft: false,
                assets: [
                  { name: 'app-release.apk', size: apkSize, state: 'uploaded' },
                  { name: 'app-release.apk.sha256', size: shaSize, state: 'uploaded' },
                ],
              }),
            ]),
          };
        }
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.3.5+79',
              draft: false,
              assets: stagedAssets,
            }),
          ]),
        };
      }
      if (args[0] === 'api' && args[1] === 'repos/sgerner/turnleaf/git/ref/heads/master') {
        return { stdout: JSON.stringify({ object: { sha: TESTED_REVISION } }) };
      }
      return { stdout: '' };
    });

    await runPublish({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        RELEASE_TAG: 'v0.3.5+79',
        VERSION_BASE: '0.3.5',
        TESTED_REVISION,
      },
      payloadDir,
      spawnImpl: repairRun.spawnImpl,
      log: () => {},
    });

    expect(repairRun.calls[1].args).toEqual([
      'release',
      'edit',
      'v0.3.5+79',
      '--title',
      'Turnleaf 0.3.5',
      '--notes-file',
      join(payloadDir, 'turnleaf-release-notes.md'),
      '--target',
      TESTED_REVISION,
      '--repo',
      'sgerner/turnleaf',
    ]);
    expect(repairRun.calls.map((call) => call.args[1])).toEqual([
      '--paginate',
      'edit',
      'upload',
      '--paginate',
      'repos/sgerner/turnleaf/git/ref/heads/master',
      'edit',
    ]);

    const mismatchedTagRun = createFakeSpawn(() => ({
      stdout: JSON.stringify([
        makeRelease({
          tagName: 'v0.3.5+79',
          draft: false,
          body: 'Tested revision: `deadbeef`',
          assets: [],
        }),
      ]),
    }));

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.3.5+79',
          VERSION_BASE: '0.3.5',
          TESTED_REVISION,
        },
        payloadDir,
        spawnImpl: mismatchedTagRun.spawnImpl,
        log: () => {},
      }),
    ).rejects.toThrow('does not match tested revision');
  });

  it('keeps the release in draft when asset upload fails, remote sizes mismatch, or master advances', async () => {
    const { payloadDir, bundleSize, stagedAssets } = createPayloadDir();

    // 1. Asset upload failure
    const uploadFailure = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        return { stdout: '[]' };
      }
      if (args[0] === 'release' && args[1] === 'upload') {
        return { exitCode: 1, stderr: 'HTTP 502 Bad Gateway' };
      }
      return { stdout: '' };
    });

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.3.5+80',
          VERSION_BASE: '0.3.5',
          TESTED_REVISION,
        },
        payloadDir,
        spawnImpl: uploadFailure.spawnImpl,
        log: () => {},
      }),
    ).rejects.toThrow('HTTP 502 Bad Gateway');
    expect(uploadFailure.calls.some((call) => call.args.includes('--draft=false'))).toBe(false);

    // 2. Remote byte size mismatch
    let mismatchListCalls = 0;
    const sizeMismatch = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        mismatchListCalls += 1;
        if (mismatchListCalls === 1) return { stdout: '[]' };
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.3.5+81',
              draft: true,
              assets: [
                stagedAssets[0],
                stagedAssets[1],
                { ...stagedAssets[2], size: bundleSize - 1 },
              ],
            }),
          ]),
        };
      }
      return { stdout: '' };
    });

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.3.5+81',
          VERSION_BASE: '0.3.5',
          TESTED_REVISION,
        },
        payloadDir,
        spawnImpl: sizeMismatch.spawnImpl,
        log: () => {},
      }),
    ).rejects.toThrow('failed verification');
    expect(sizeMismatch.calls.some((call) => call.args.includes('--draft=false'))).toBe(false);

    // 3. Master advances before promotion
    let movedMasterListCalls = 0;
    const movedMaster = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        movedMasterListCalls += 1;
        if (movedMasterListCalls === 1) return { stdout: '[]' };
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.3.5+82',
              draft: true,
              assets: stagedAssets,
            }),
          ]),
        };
      }
      if (args[0] === 'api' && args[1] === 'repos/sgerner/turnleaf/git/ref/heads/master') {
        return {
          stdout: JSON.stringify({
            object: { sha: 'ffffffffffffffffffffffffffffffffffffffff' },
          }),
        };
      }
      return { stdout: '' };
    });

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.3.5+82',
          VERSION_BASE: '0.3.5',
          TESTED_REVISION,
        },
        payloadDir,
        spawnImpl: movedMaster.spawnImpl,
        log: () => {},
      }),
    ).rejects.toThrow('Master moved before release promotion');
    expect(movedMaster.calls.some((call) => call.args.includes('--draft=false'))).toBe(false);
  });

  it('verifies local SHA-256 digests against app-release.apk.sha256 and EXPECTED_*_SHA256 env vars and rejects remote digest mismatches', async () => {
    const { payloadDir, apkSha256, shaFileSha256, bundleSha256, notesSha256, stagedAssets } =
      createPayloadDir();

    const validated = validateLocalPayload(payloadDir, TESTED_REVISION, {
      EXPECTED_APK_SHA256: apkSha256,
      EXPECTED_BUNDLE_SHA256: bundleSha256,
      EXPECTED_NOTES_SHA256: notesSha256,
    });
    expect(validated.notesDigest).toBe(`sha256:${notesSha256}`);
    expect(validated.expectedDigests).toEqual({
      'app-release.apk': `sha256:${apkSha256}`,
      'app-release.apk.sha256': `sha256:${shaFileSha256}`,
      'app-release.apk.intoto.jsonl': `sha256:${bundleSha256}`,
    });

    // Local app-release.apk.sha256 mismatch
    const wrongChecksumPayload = createPayloadDir({
      shaContent: `${'0'.repeat(64)}  app-release.apk\n`,
    });
    expect(() => validateLocalPayload(wrongChecksumPayload.payloadDir, TESTED_REVISION)).toThrow(
      /app-release\.apk\.sha256/,
    );

    // Local EXPECTED_APK_SHA256, EXPECTED_BUNDLE_SHA256, EXPECTED_NOTES_SHA256 mismatches and malformed values
    expect(() =>
      validateLocalPayload(payloadDir, TESTED_REVISION, {
        EXPECTED_APK_SHA256: 'a'.repeat(64),
      }),
    ).toThrow(/EXPECTED_APK_SHA256/);
    expect(() =>
      validateLocalPayload(payloadDir, TESTED_REVISION, {
        EXPECTED_BUNDLE_SHA256: 'b'.repeat(64),
      }),
    ).toThrow(/EXPECTED_BUNDLE_SHA256/);
    expect(() =>
      validateLocalPayload(payloadDir, TESTED_REVISION, {
        EXPECTED_NOTES_SHA256: 'c'.repeat(64),
      }),
    ).toThrow(/EXPECTED_NOTES_SHA256/);
    expect(() =>
      validateLocalPayload(payloadDir, TESTED_REVISION, {
        EXPECTED_APK_SHA256: '',
      }),
    ).toThrow(/Invalid EXPECTED_APK_SHA256/);

    // Allow null/omitted asset.digest on older published releases during preflight, but reject malformed sha256: values and extra assets
    const legacyNullDigestRelease = makeRelease({
      tagName: 'v0.4.0',
      assets: [
        { name: 'app-release.apk', size: 4096, digest: null, state: 'uploaded' },
        { name: 'app-release.apk.sha256', size: 85, digest: null, state: 'uploaded' },
        { name: 'app-release.apk.intoto.jsonl', size: 1536, digest: null, state: 'uploaded' },
      ],
    });
    expect(hasCompleteReleaseAssets(legacyNullDigestRelease)).toBe(true);
    expect(findPublishedReleaseForRevision([legacyNullDigestRelease], TESTED_REVISION)).toEqual(
      legacyNullDigestRelease,
    );

    for (const badDigest of [
      'sha256:short',
      'sha256:' + 'A'.repeat(64),
      'md5:' + '0'.repeat(64),
      '',
    ]) {
      const malformedDigestRelease = makeRelease({
        tagName: 'v0.5.0',
        assets: [{ ...stagedAssets[0], digest: badDigest }, stagedAssets[1], stagedAssets[2]],
      });
      expect(hasCompleteReleaseAssets(malformedDigestRelease)).toBe(false);
    }

    const extraAssetRelease = makeRelease({
      tagName: 'v0.5.0',
      assets: [
        ...stagedAssets,
        {
          name: 'extra-unsigned.apk',
          size: 1024,
          digest: `sha256:${'f'.repeat(64)}`,
          state: 'uploaded',
        },
      ],
    });
    expect(hasCompleteReleaseAssets(extraAssetRelease)).toBe(false);

    // Remote asset.digest mismatch or missing digest during publish keeps draft unpublished
    let tamperedListCalls = 0;
    const tamperedRemoteDigest = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        tamperedListCalls += 1;
        if (tamperedListCalls === 1) return { stdout: '[]' };
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.5.0+90',
              draft: true,
              assets: [
                { ...stagedAssets[0], digest: `sha256:${'9'.repeat(64)}` },
                stagedAssets[1],
                stagedAssets[2],
              ],
            }),
          ]),
        };
      }
      return { stdout: '' };
    });

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.5.0+90',
          VERSION_BASE: '0.5.0',
          TESTED_REVISION,
          EXPECTED_APK_SHA256: apkSha256,
          EXPECTED_BUNDLE_SHA256: bundleSha256,
          EXPECTED_NOTES_SHA256: notesSha256,
        },
        payloadDir,
        spawnImpl: tamperedRemoteDigest.spawnImpl,
        log: () => {},
      }),
    ).rejects.toThrow(/failed verification/);
    expect(tamperedRemoteDigest.calls.some((call) => call.args.includes('--draft=false'))).toBe(
      false,
    );
  });

  it('deletes unexpected assets from reused drafts via gh release delete-asset and aborts promotion if deletion fails', async () => {
    const { payloadDir, apkSha256, bundleSha256, notesSha256, stagedAssets } = createPayloadDir();
    let cleanListCalls = 0;

    const cleanDraftRun = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        cleanListCalls += 1;
        if (cleanListCalls === 1) {
          return {
            stdout: JSON.stringify([
              makeRelease({
                tagName: 'v0.5.0+91',
                draft: true,
                assets: [
                  { name: 'extra-unsigned.apk', size: 2048, state: 'uploaded' },
                  { name: 'app-release.apk', size: 512, state: 'uploaded' },
                  { name: 'stale-notes.txt', size: 64, state: 'uploaded' },
                ],
              }),
            ]),
          };
        }
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.5.0+91',
              draft: true,
              assets: stagedAssets,
            }),
          ]),
        };
      }
      if (args[0] === 'api' && args[1] === 'repos/sgerner/turnleaf/git/ref/heads/master') {
        return { stdout: JSON.stringify({ object: { sha: TESTED_REVISION } }) };
      }
      return { stdout: '' };
    });

    await runPublish({
      env: {
        GITHUB_REPOSITORY: 'sgerner/turnleaf',
        RELEASE_TAG: 'v0.5.0+91',
        VERSION_BASE: '0.5.0',
        TESTED_REVISION,
        EXPECTED_APK_SHA256: apkSha256,
        EXPECTED_BUNDLE_SHA256: bundleSha256,
        EXPECTED_NOTES_SHA256: notesSha256,
      },
      payloadDir,
      spawnImpl: cleanDraftRun.spawnImpl,
      log: () => {},
    });

    expect(cleanDraftRun.calls.map((call) => call.args)).toEqual([
      ['api', '--paginate', 'repos/sgerner/turnleaf/releases?per_page=100'],
      [
        'release',
        'edit',
        'v0.5.0+91',
        '--draft',
        '--title',
        'Turnleaf 0.5.0',
        '--notes-file',
        join(payloadDir, 'turnleaf-release-notes.md'),
        '--target',
        TESTED_REVISION,
        '--repo',
        'sgerner/turnleaf',
      ],
      [
        'release',
        'delete-asset',
        'v0.5.0+91',
        'extra-unsigned.apk',
        '--yes',
        '--repo',
        'sgerner/turnleaf',
      ],
      [
        'release',
        'delete-asset',
        'v0.5.0+91',
        'stale-notes.txt',
        '--yes',
        '--repo',
        'sgerner/turnleaf',
      ],
      [
        'release',
        'upload',
        'v0.5.0+91',
        join(payloadDir, 'app-release.apk'),
        join(payloadDir, 'app-release.apk.sha256'),
        join(payloadDir, 'app-release.apk.intoto.jsonl'),
        '--clobber',
        '--repo',
        'sgerner/turnleaf',
      ],
      ['api', '--paginate', 'repos/sgerner/turnleaf/releases?per_page=100'],
      ['api', 'repos/sgerner/turnleaf/git/ref/heads/master'],
      [
        'release',
        'edit',
        'v0.5.0+91',
        '--draft=false',
        '--latest=false',
        '--repo',
        'sgerner/turnleaf',
      ],
    ]);

    // Failure of gh release delete-asset keeps draft unpublished
    const failedDeleteRun = createFakeSpawn((_command, args) => {
      if (args[0] === 'api' && args[1] === '--paginate') {
        return {
          stdout: JSON.stringify([
            makeRelease({
              tagName: 'v0.5.0+92',
              draft: true,
              assets: [{ name: 'extra-unsigned.apk', size: 2048, state: 'uploaded' }],
            }),
          ]),
        };
      }
      if (args[0] === 'release' && args[1] === 'delete-asset') {
        return { exitCode: 1, stderr: 'HTTP 403 Forbidden' };
      }
      return { stdout: '' };
    });

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.5.0+92',
          VERSION_BASE: '0.5.0',
          TESTED_REVISION,
        },
        payloadDir,
        spawnImpl: failedDeleteRun.spawnImpl,
        log: () => {},
      }),
    ).rejects.toThrow('HTTP 403 Forbidden');
    expect(failedDeleteRun.calls.some((call) => call.args.includes('--draft=false'))).toBe(false);
  });

  it('enforces 60s default and 300s upload timeouts in runGh and escalates hung gh calls to SIGKILL', async () => {
    expect(GH_COMMAND_TIMEOUT_MS).toBe(60_000);
    expect(GH_UPLOAD_TIMEOUT_MS).toBe(300_000);

    const killSignals = [];
    const hungSpawn = (_command, _args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (signal) => {
        killSignals.push(signal);
      };
      return child;
    };

    await expect(
      runGh(['api', 'repos/sgerner/turnleaf/releases'], {
        label: 'gh api releases',
        spawnImpl: hungSpawn,
        timeoutMs: 25,
        killGraceMs: 25,
      }),
    ).rejects.toMatchObject({
      message: 'gh api releases timed out after 25ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });
    expect(killSignals).toEqual(['SIGTERM', 'SIGKILL']);

    const { payloadDir } = createPayloadDir();
    const uploadKillSignals = [];
    const hungUploadSpawn = (_command, args) => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = (signal) => {
        uploadKillSignals.push(signal);
      };
      if (args[0] === 'release' && args[1] === 'upload') {
        return child;
      }
      queueMicrotask(() => {
        child.stdout.emit('data', Buffer.from(args[0] === 'api' ? '[]' : '', 'utf8'));
        child.emit('close', 0, null);
      });
      return child;
    };

    await expect(
      runPublish({
        env: {
          GITHUB_REPOSITORY: 'sgerner/turnleaf',
          RELEASE_TAG: 'v0.5.0',
          VERSION_BASE: '0.5.0',
          TESTED_REVISION,
        },
        payloadDir,
        spawnImpl: hungUploadSpawn,
        timeoutMs: 500,
        uploadTimeoutMs: 25,
        killGraceMs: 25,
        log: () => {},
      }),
    ).rejects.toMatchObject({
      message: 'gh release upload timed out after 25ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });
    expect(uploadKillSignals).toEqual(['SIGTERM', 'SIGKILL']);
  });
});
