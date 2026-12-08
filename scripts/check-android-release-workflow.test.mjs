import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import { describe, expect, it, vi } from 'vitest';
import {
  auditAndroidReleaseWorkflow,
  collectPublishSparseCheckoutClosure,
  isAndroidReleaseWorkflowPath,
} from './check-android-release-workflow.mjs';
import { auditWorkflowContent } from './check-workflow-pins.mjs';
import {
  ALL_SCALAR_NODE_TYPES,
  BLOCK_SCALAR_NODE_TYPES,
  INLINE_SCALAR_NODE_TYPES,
  buildAliasContext,
} from './workflow-yaml-ast.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const releaseWorkflowPath = join(
  resolve(scriptDir, '..', '.github', 'workflows'),
  'android-release.yml',
);

describe('android-release.yml branch guard, OIDC pin, and bundle staging audit', () => {
  it('matches android-release.yml and android-release.yaml paths only', () => {
    expect(isAndroidReleaseWorkflowPath('.github/workflows/android-release.yml')).toBe(true);
    expect(isAndroidReleaseWorkflowPath('android-release.yaml')).toBe(true);
    expect(isAndroidReleaseWorkflowPath('.github/workflows/ci.yml')).toBe(false);
  });

  it('rejects regressions in master/tag/workflow_run guards, bundle staging, or OIDC pins', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');
    expect(auditWorkflowContent(validRelease, '.github/workflows/android-release.yml')).toEqual({
      checkedCount: 16,
      violations: [],
    });

    // Unguarded workflow_dispatch omitting github.ref == 'refs/heads/master'
    const unguardedDispatch = validRelease.replace(
      "(github.event_name == 'workflow_dispatch' &&\n       github.ref == 'refs/heads/master')",
      "github.event_name == 'workflow_dispatch'",
    );
    expect(
      auditWorkflowContent(unguardedDispatch, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("github.ref == 'refs/heads/master'"),
      }),
    ]);

    // Unguarded tag push omitting startsWith(github.ref, 'refs/tags/v')
    const unguardedTag = validRelease.replace(
      "(github.event_name == 'push' &&\n       github.ref_type == 'tag' &&\n       startsWith(github.ref, 'refs/tags/v'))",
      "github.ref_type == 'tag'",
    );
    expect(
      auditWorkflowContent(unguardedTag, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining("startsWith(github.ref, 'refs/tags/v')"),
      }),
    ]);

    // workflow_run trigger must require both refs/heads/master and github.sha == github.event.workflow_run.head_sha
    const workflowRunMissingSha = validRelease
      .replace(
        "  push:\n    tags:\n      - 'v[0-9]+.[0-9]+.[0-9]+'",
        '  workflow_run:\n    workflows:\n      - CI\n    types:\n      - completed',
      )
      .replace(
        "(github.event_name == 'push' &&\n       github.ref_type == 'tag' &&\n       startsWith(github.ref, 'refs/tags/v'))",
        "(github.event.workflow_run.conclusion == 'success' &&\n       github.ref == 'refs/heads/master')",
      );
    expect(
      auditWorkflowContent(workflowRunMissingSha, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('github.sha == github.event.workflow_run.head_sha'),
      }),
    ]);

    const workflowRunValid = workflowRunMissingSha.replace(
      "(github.event.workflow_run.conclusion == 'success' &&\n       github.ref == 'refs/heads/master')",
      "(github.event.workflow_run.conclusion == 'success' &&\n       github.ref == 'refs/heads/master' &&\n       github.sha == github.event.workflow_run.head_sha)",
    );
    expect(
      auditWorkflowContent(workflowRunValid, '.github/workflows/android-release.yml').violations,
    ).toEqual([]);

    // Limiting early master check to workflow_dispatch leaves tag path running checked-out preflight unchecked
    const dispatchOnlyEarlyMaster = validRelease.replace(
      '      - name: Confirm release revision is current master\n        id: confirm_current_master\n        env:',
      "      - name: Confirm release revision is current master\n        id: confirm_current_master\n        if: github.event_name == 'workflow_dispatch'\n        env:",
    );
    expect(
      auditWorkflowContent(dispatchOnlyEarlyMaster, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'Confirm release revision is current master must run unconditionally',
        ),
      }),
    ]);

    // Running checked-out repository tooling before confirming CURRENT_MASTER is rejected
    const earlyMasterStart = validRelease.indexOf(
      '      - name: Confirm release revision is current master\n',
    );
    const preflightStart = validRelease.indexOf('      - name: Check for existing release\n');
    const nextStepStart = validRelease.indexOf(
      '      - name: Check shipping release inputs\n',
      preflightStart,
    );
    const preflightBeforeMasterCheck = [
      validRelease.slice(0, earlyMasterStart).trimEnd(),
      validRelease.slice(preflightStart, nextStepStart).trimEnd(),
      validRelease.slice(earlyMasterStart, preflightStart).trimEnd(),
      validRelease.slice(nextStepStart),
    ].join('\n\n');
    expect(
      auditWorkflowContent(preflightBeforeMasterCheck, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: expect.stringContaining(
            'confirm TESTED_REVISION matches refs/heads/master before running repository tooling',
          ),
        }),
        expect.objectContaining({
          reason: expect.stringContaining(
            'build-release-apk must run actions/setup-node after confirm_current_master and before github-release.mjs preflight',
          ),
        }),
      ]),
    );

    // Omitted bundle-path staging to release-payload/app-release.apk.intoto.jsonl
    const missingBundleStage = validRelease.replace(
      'cp "$BUNDLE_PATH" release-payload/app-release.apk.intoto.jsonl',
      'echo "discarded bundle"',
    );
    expect(
      auditWorkflowContent(missingBundleStage, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('release-payload/app-release.apk.intoto.jsonl'),
      }),
    ]);

    // Unpinned --signer-workflow omitting @refs/heads/master
    const unpinnedSigner = validRelease.replace(
      'SIGNER_WORKFLOW="${GITHUB_REPOSITORY}/.github/workflows/android-release.yml@refs/heads/master"',
      'SIGNER_WORKFLOW="${GITHUB_REPOSITORY}/.github/workflows/android-release.yml"',
    );
    expect(
      auditWorkflowContent(unpinnedSigner, '.github/workflows/android-release.yml').violations
        .length,
    ).toBeGreaterThan(0);

    // Missing --source-digest "$TESTED_REVISION", --source-ref, or TESTED_REVISION env
    const missingDigestPin = validRelease.replaceAll(
      '            --source-digest "$TESTED_REVISION" \\\n',
      '',
    );
    expect(
      auditWorkflowContent(missingDigestPin, '.github/workflows/android-release.yml').violations,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: expect.stringContaining('--source-digest'),
        }),
      ]),
    );

    const missingSourceRefPin = validRelease.replaceAll(
      '            --source-ref "$SOURCE_REF" \\\n',
      '',
    );
    expect(
      auditWorkflowContent(missingSourceRefPin, '.github/workflows/android-release.yml').violations,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: expect.stringContaining('--source-ref'),
        }),
      ]),
    );

    const missingTestedRevisionEnv = validRelease.replace(
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}\n        run: |\n          set -eu\n          if [ "$GITHUB_EVENT_NAME" = "workflow_dispatch" ]',
      '        run: |\n          set -eu\n          if [ "$GITHUB_EVENT_NAME" = "workflow_dispatch" ]',
    );
    expect(
      auditWorkflowContent(missingTestedRevisionEnv, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: expect.stringContaining('TESTED_REVISION'),
        }),
      ]),
    );

    // Omitting local-bundle --bundle check
    const missingLocalBundleCheck = validRelease.replace(
      / {10}gh attestation verify "release-payload\/app-release\.apk" \\\n {12}--bundle "release-payload\/app-release\.apk\.intoto\.jsonl"[\s\S]*?--deny-self-hosted-runners\n/,
      '',
    );
    expect(
      auditWorkflowContent(missingLocalBundleCheck, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('local-bundle gh attestation verify --bundle'),
      }),
    ]);

    // The upload step must keep the same nonempty guard as attestation generation and staging.
    const missingUploadGuard = validRelease.replace(
      "      - name: Upload release artifacts\n        if: steps.confirm_current_before_attestation.outputs.is_current == 'true'\n",
      '      - name: Upload release artifacts\n',
    );
    expect(
      auditWorkflowContent(missingUploadGuard, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('exact same step if guard'),
      }),
    ]);

    // Tag verification must use the same tag ref for the source and signer workflow.
    const wrongTagSigner = validRelease.replace(
      'SIGNER_WORKFLOW="${GITHUB_REPOSITORY}/.github/workflows/android-release.yml@${SOURCE_REF}"',
      'SIGNER_WORKFLOW="${GITHUB_REPOSITORY}/.github/workflows/other.yml@${SOURCE_REF}"',
    );
    expect(
      auditWorkflowContent(wrongTagSigner, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('Tag attestation verification must bind SOURCE_REF'),
      }),
    ]);

    const wrongTagSource = validRelease.replace(
      'SOURCE_REF="refs/tags/${RELEASE_TAG}"',
      'SOURCE_REF="refs/heads/master"',
    );
    expect(
      auditWorkflowContent(wrongTagSource, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('Tag attestation verification must bind SOURCE_REF'),
      }),
    ]);
  }, 20_000);

  it('reconciles cleanly with per-job concurrency and superseded-revision step guards (#385)', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');
    const postAttestGuard = "steps.confirm_current_before_attestation.outputs.is_current == 'true'";

    expect(
      auditWorkflowContent(validRelease, '.github/workflows/android-release.yml').violations,
    ).toEqual([]);

    // Mismatched if guard on Stage provenance attestation bundle is caught
    const driftedStageBundleIf = validRelease.replace(
      `      - name: Stage provenance attestation bundle\n        if: ${postAttestGuard}`,
      '      - name: Stage provenance attestation bundle\n        if: always()',
    );
    expect(
      auditWorkflowContent(driftedStageBundleIf, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('exact same step if guard'),
      }),
    ]);

    // Omitting both root concurrency and job-level concurrency on attest-release-apk or publish-github-release is caught
    const missingAttestConcurrency = validRelease.replace(
      '    concurrency:\n      group: android-apk-release-attest\n      cancel-in-progress: false\n',
      '',
    );
    expect(
      auditWorkflowContent(missingAttestConcurrency, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('job-level concurrency with cancel-in-progress: false'),
      }),
    ]);

    const missingPublishConcurrency = validRelease.replace(
      '    concurrency:\n      group: android-apk-release-publish\n      cancel-in-progress: false\n',
      '',
    );
    expect(
      auditWorkflowContent(missingPublishConcurrency, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('job-level concurrency with cancel-in-progress: false'),
      }),
    ]);
  });

  it('enforces read-only build-release-apk permissions and isolated checkout-free attest-release-apk invariants', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');

    const buildWithOidc = validRelease.replace(
      '    timeout-minutes: 35\n    permissions:\n      contents: read\n',
      '    timeout-minutes: 35\n    permissions:\n      contents: read\n      id-token: write\n      attestations: write\n',
    );
    expect(
      auditWorkflowContent(buildWithOidc, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('contents: read only'),
      }),
    ]);

    const attestWithCheckout = validRelease.replace(
      '      - name: Download staged release artifacts\n',
      '      - name: Check out in attest\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          persist-credentials: false\n\n      - name: Download staged release artifacts\n',
    );
    expect(
      auditWorkflowContent(attestWithCheckout, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('checkout-free'),
      }),
    ]);

    const attestWithNpm = validRelease
      .replace(
        '      - name: Verify staged release artifacts\n        env:\n',
        '      - name: Verify staged release artifacts\n        env:\n          NPM_CHECK: 1\n' +
          '',
      )
      .replace(
        '          if [ "$ACTUAL_NOTES_SHA256" != "$EXPECTED_NOTES_SHA256" ]; then\n',
        '          npm --version\n          if [ "$ACTUAL_NOTES_SHA256" != "$EXPECTED_NOTES_SHA256" ]; then\n',
      );
    expect(
      auditWorkflowContent(attestWithNpm, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('must not execute'),
      }),
    ]);

    const attestMissingApkVerify = validRelease.replace(
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}\n',
      '          EXPECTED_APK_SHA256: deadbeef\n',
    );
    expect(
      auditWorkflowContent(attestMissingApkVerify, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'verify apk_sha256, notes_sha256, and release-payload/tested-revision.txt',
        ),
      }),
    ]);

    const attestWrongTimeout = validRelease.replace(
      "  attest-release-apk:\n    needs: build-release-apk\n    if: needs.build-release-apk.outputs.already_released != 'true' && needs.build-release-apk.result == 'success' && needs.build-release-apk.outputs.should_publish == 'true' && needs.build-release-apk.outputs.should_release == 'true' && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master') || (github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v')))\n    concurrency:\n      group: android-apk-release-attest\n      cancel-in-progress: false\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n",
      "  attest-release-apk:\n    needs: build-release-apk\n    if: needs.build-release-apk.outputs.already_released != 'true' && needs.build-release-apk.result == 'success' && needs.build-release-apk.outputs.should_publish == 'true' && needs.build-release-apk.outputs.should_release == 'true' && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master') || (github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v')))\n    concurrency:\n      group: android-apk-release-attest\n      cancel-in-progress: false\n    runs-on: ubuntu-latest\n    timeout-minutes: 20\n",
    );
    expect(
      auditWorkflowContent(attestWrongTimeout, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('timeout-minutes: 10'),
      }),
    ]);

    const publishWrongBundleSource = validRelease.replace(
      'EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}',
      'EXPECTED_BUNDLE_SHA256: ${{ needs.build-release-apk.outputs.bundle_sha256 }}',
    );
    expect(
      auditWorkflowContent(publishWrongBundleSource, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('needs.attest-release-apk.outputs.bundle_sha256'),
      }),
    ]);

    const publishMissingAttestNeed = validRelease.replace(
      '  publish-github-release:\n    needs:\n      - build-release-apk\n      - attest-release-apk\n',
      '  publish-github-release:\n    needs: build-release-apk\n',
    );
    expect(
      auditWorkflowContent(publishMissingAttestNeed, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('needs: [build-release-apk, attest-release-apk]'),
      }),
    ]);
  });

  it('validates the combined #384 + #388 workflow retaining certificate/manifest pins and online + bundle provenance checks', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');
    const certPin = '062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c';

    expect(validRelease).toContain(`--cert-sha256 ${certPin}`);
    expect(validRelease).toContain('npm run android:verify-release -- \\');
    expect(validRelease).toContain('node scripts/verify-release-apk.mjs \\');
    expect(validRelease).toContain('until gh attestation verify "release-payload/app-release.apk"');
    expect(validRelease).toContain('--bundle "release-payload/app-release.apk.intoto.jsonl"');
    expect(auditWorkflowContent(validRelease, '.github/workflows/android-release.yml')).toEqual({
      checkedCount: 16,
      violations: [],
    });
  });

  it('enforces publish-github-release permissions, pinned checkout, artifact extraction, APK certificate verification, master check, and publish digest guards', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');
    const certPin = '062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c';

    // 1. Broadened or altered publish-github-release permissions
    const publishBroadPerms = validRelease.replace(
      '    permissions:\n      contents: write\n      attestations: read\n',
      '    permissions:\n      contents: write\n      attestations: write\n',
    );
    expect(
      auditWorkflowContent(publishBroadPerms, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('contents: write and attestations: read only'),
      }),
    ]);

    // 2. Unpinned actions/checkout ref in publish-github-release
    const publishUnpinnedCheckout = validRelease.replace(
      '      - name: Check out release helper\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          ref: ${{ needs.build-release-apk.outputs.tested_revision }}\n',
      '      - name: Check out release helper\n        uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with:\n          ref: refs/heads/master\n',
    );
    expect(
      auditWorkflowContent(publishUnpinnedCheckout, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('needs.build-release-apk.outputs.tested_revision'),
      }),
    ]);

    // 3. Downloading turnleaf-release-staged instead of turnleaf-release in publish-github-release
    const publishWrongArtifact = validRelease.replace(
      '      - name: Download tested release artifacts\n        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: turnleaf-release\n          path: release-payload\n',
      '      - name: Download tested release artifacts\n        uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2\n        with:\n          name: turnleaf-release-staged\n          path: release-payload\n',
    );
    expect(
      auditWorkflowContent(publishWrongArtifact, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('download artifact turnleaf-release into release-payload'),
      }),
    ]);

    // 4. Omitting EXPECTED_APK_SHA256, EXPECTED_NOTES_SHA256, or verify-release-apk.mjs --cert-sha256 before gh attestation verify
    const publishMissingCertPin = validRelease.replace(
      `          node scripts/verify-release-apk.mjs \\\n            --apk release-payload/app-release.apk \\\n            --sha256 "$EXPECTED_APK_SHA256" \\\n            --sha256-file release-payload/app-release.apk.sha256 \\\n            --min-sdk-version "$MIN_SDK_VERSION" \\\n            --cert-sha256 ${certPin} \\\n`,
      '          node scripts/verify-release-apk.mjs \\\n            --apk release-payload/app-release.apk \\\n            --sha256 "$EXPECTED_APK_SHA256" \\\n            --sha256-file release-payload/app-release.apk.sha256 \\\n            --min-sdk-version "$MIN_SDK_VERSION" \\\n            --allow-any-cert \\\n',
    );
    expect(
      auditWorkflowContent(publishMissingCertPin, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(`verify-release-apk.mjs --cert-sha256 ${certPin}`),
      }),
    ]);

    const publishMissingNotesDigest = validRelease.replace(
      '      - name: Verify release provenance\n        env:\n          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}\n          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}\n          EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}\n          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}\n',
      '      - name: Verify release provenance\n        env:\n          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}\n          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}\n          EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}\n',
    );
    expect(
      auditWorkflowContent(publishMissingNotesDigest, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('EXPECTED_NOTES_SHA256'),
      }),
    ]);

    // 5. Omitting confirm_current_before_publish or weakening is_current == 'true' gating
    const publishMissingMasterConfirm = validRelease.replace(
      '        id: confirm_current_before_publish\n',
      '        id: skipped_publish_confirm\n',
    );
    expect(
      auditWorkflowContent(publishMissingMasterConfirm, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('confirm_current_before_publish'),
      }),
    ]);

    const publishUnguardedStep = validRelease.replace(
      "      - name: Publish GitHub release\n        if: steps.confirm_current_before_publish.outputs.is_current == 'true'\n",
      '      - name: Publish GitHub release\n',
    );
    expect(
      auditWorkflowContent(publishUnguardedStep, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          "steps.confirm_current_before_publish.outputs.is_current == 'true'",
        ),
      }),
    ]);

    // 6. Omitting EXPECTED_*_SHA256 env bindings or replacing github-release.mjs publish
    const publishMissingExpectedDigests = validRelease.replace(
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}\n          EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}\n          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}\n        run: node scripts/github-release.mjs publish',
      '        run: node scripts/github-release.mjs publish',
    );
    expect(
      auditWorkflowContent(publishMissingExpectedDigests, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'EXPECTED_APK_SHA256, EXPECTED_BUNDLE_SHA256, and EXPECTED_NOTES_SHA256',
        ),
      }),
    ]);

    const publishRawGhRelease = validRelease.replace(
      '        run: node scripts/github-release.mjs publish',
      '        run: gh release create "$RELEASE_TAG" release-payload/app-release.apk',
    );
    expect(
      auditWorkflowContent(publishRawGhRelease, '.github/workflows/android-release.yml').violations,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: expect.stringContaining('scripts/github-release.mjs publish'),
        }),
      ]),
    );
  });

  it('reuses pre-parsed Prettier YAML ASTs and handles anchors, merge keys, and quoted keys (#419)', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');
    const ast = parsers.yaml.parse(validRelease);
    expect(
      auditAndroidReleaseWorkflow(validRelease, '.github/workflows/android-release.yml', { ast }),
    ).toEqual([]);

    const anchoredYaml = [
      'on: [workflow_dispatch]',
      'x-guards:',
      '  runner-defaults: &runner_defaults',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '  post-sign: &post_sign',
      "    'if': steps.release_preflight.outputs.already_released != 'true'",
      '  post-attest: &post_attest',
      "    'if': steps.confirm_current_before_attestation.outputs.is_current == 'true'",
      '  post-publish: &post_publish',
      "    'if': steps.confirm_current_before_publish.outputs.is_current == 'true'",
      'concurrency: { group: android-apk-release, cancel-in-progress: false }',
      'jobs:',
      '  "build-release-apk":',
      '    <<: *runner_defaults',
      "    '<<': ignored-quoted-merge-literal",
      "    'if': github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master'",
      '    environment: android-release',
      '    timeout-minutes: 35',
      '    permissions: { contents: read }',
      '    outputs:',
      '      already_released: ${{ steps.release_preflight.outputs.already_released }}',
      '      tested_revision: ${{ github.sha }}',
      '      apk_sha256: ${{ steps.stage_release.outputs.apk_sha256 }}',
      '      notes_sha256: ${{ steps.stage_release.outputs.notes_sha256 }}',
      '    steps:',
      '      - name: Confirm release revision is current master',
      '        env: { GH_TOKEN: "${{ github.token }}", TESTED_REVISION: "${{ github.sha }}" }',
      '        run: |',
      '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
      '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then exit 1; fi',
      '      - <<: *post_sign',
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with: { name: turnleaf-release-staged, path: release-payload, retention-days: 1 }',
      '  "attest-release-apk":',
      '    needs: [build-release-apk]',
      "    'if': needs.build-release-apk.outputs.already_released != 'true'",
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      "    permissions: { contents: read, 'id-token': write, attestations: write }",
      '    outputs:',
      '      bundle_sha256: ${{ steps.stage_bundle.outputs.bundle_sha256 }}',
      '    steps:',
      '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
      '        with: { name: turnleaf-release-staged, path: release-payload }',
      '      - name: Verify staged release artifacts',
      '        env:',
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}',
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}',
      '          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}',
      '        run: |',
      '          test "$(cat release-payload/tested-revision.txt)" = "$TESTED_REVISION"',
      '          sha256sum release-payload/app-release.apk release-payload/turnleaf-release-notes.md',
      '      - id: confirm_current_before_attestation',
      '        env: { GH_TOKEN: "${{ github.token }}", TESTED_REVISION: "${{ needs.build-release-apk.outputs.tested_revision }}" }',
      '        run: |',
      '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
      '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then echo "is_current=false" >> "$GITHUB_OUTPUT"; exit 0; fi',
      '          echo "is_current=true" >> "$GITHUB_OUTPUT"',
      '      - <<: *post_attest',
      '        id: attest_apk',
      '        uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8 # v4.2.2',
      '        with: { subject-path: release-payload/app-release.apk }',
      '      - <<: *post_attest',
      '        id: stage_bundle',
      '        env: { BUNDLE_PATH: "${{ steps.attest_apk.outputs.bundle-path }}" }',
      '        run: cp "$BUNDLE_PATH" release-payload/app-release.apk.intoto.jsonl',
      '      - <<: *post_attest',
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with: { name: turnleaf-release, path: release-payload, retention-days: 1 }',
      '  publish-github-release:',
      '    <<: *runner_defaults',
      '    needs: [build-release-apk, attest-release-apk]',
      "    if: needs.build-release-apk.outputs.already_released != 'true'",
      '    permissions: { contents: write, attestations: read }',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with:',
      '          ref: "${{ needs.build-release-apk.outputs.tested_revision }}"',
      '          persist-credentials: false',
      '          sparse-checkout-cone-mode: false',
      '          sparse-checkout: |',
      ...collectPublishSparseCheckoutClosure().requiredPaths.map((entry) => `            ${entry}`),
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with: { node-version-file: .nvmrc }',
      '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
      '        with: { name: turnleaf-release, path: release-payload }',
      '      - name: Verify release provenance',
      '        env:',
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}',
      '          EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}',
      '          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}',
      '        run: |',
      '          test -s release-payload/app-release.apk.intoto.jsonl',
      '          sha256sum release-payload/app-release.apk release-payload/turnleaf-release-notes.md',
      '          test "$ACTUAL_APK_SHA256" = "$EXPECTED_APK_SHA256"',
      '          test "$ACTUAL_NOTES_SHA256" = "$EXPECTED_NOTES_SHA256"',
      '          node scripts/verify-release-apk.mjs --apk release-payload/app-release.apk --sha256 "$EXPECTED_APK_SHA256" --cert-sha256 062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c',
      '      - name: Verify APK provenance attestation',
      '        env:',
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}',
      '        run: |',
      '          SOURCE_REF="refs/heads/master"',
      '          SIGNER_WORKFLOW="${GITHUB_REPOSITORY}/.github/workflows/android-release.yml@refs/heads/master"',
      '          gh attestation verify "release-payload/app-release.apk" --repo "$GITHUB_REPOSITORY" --signer-workflow "$SIGNER_WORKFLOW" --source-ref "$SOURCE_REF" --source-digest "$TESTED_REVISION" --deny-self-hosted-runners',
      '          gh attestation verify "release-payload/app-release.apk" --bundle "release-payload/app-release.apk.intoto.jsonl" --repo "$GITHUB_REPOSITORY" --signer-workflow "$SIGNER_WORKFLOW" --source-ref "$SOURCE_REF" --source-digest "$TESTED_REVISION" --deny-self-hosted-runners',
      '      - id: confirm_current_before_publish',
      '        env: { GH_TOKEN: "${{ github.token }}", TESTED_REVISION: "${{ needs.build-release-apk.outputs.tested_revision }}" }',
      '        run: |',
      '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
      '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then echo "is_current=false" >> "$GITHUB_OUTPUT"; exit 0; fi',
      '          echo "is_current=true" >> "$GITHUB_OUTPUT"',
      '      - <<: *post_publish',
      '        name: Publish GitHub release',
      '        env:',
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}',
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}',
      '          EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}',
      '          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}',
      '        run: node scripts/github-release.mjs publish',
    ].join('\n');

    expect(auditAndroidReleaseWorkflow(anchoredYaml, 'android-release.yml')).toEqual([]);

    // Reuses caller-provided aliasContext when ast is also supplied without re-walking documentNode
    const anchoredAst = parsers.yaml.parse(anchoredYaml);
    const aliasViolations = [];
    const aliasContext = buildAliasContext(
      anchoredAst.children[0],
      'android-release.yml',
      aliasViolations,
    );
    expect(aliasViolations).toEqual([]);

    let documentAnchorReads = 0;
    const originalAnchor = anchoredAst.children[0].anchor;
    Object.defineProperty(anchoredAst.children[0], 'anchor', {
      configurable: true,
      get() {
        documentAnchorReads += 1;
        return originalAnchor;
      },
    });
    const resolvedGetSpy = vi.spyOn(aliasContext.resolvedAliases, 'get');
    expect(
      auditAndroidReleaseWorkflow(anchoredYaml, 'android-release.yml', {
        ast: anchoredAst,
        aliasContext,
      }),
    ).toEqual([]);
    expect(documentAnchorReads).toBe(0);
    expect(resolvedGetSpy).toHaveBeenCalled();

    // Standalone { ast } without aliasContext builds its own aliasContext with unresolved diagnostics suppressed
    expect(
      auditAndroidReleaseWorkflow(anchoredYaml, 'android-release.yml', {
        ast: anchoredAst,
      }),
    ).toEqual([]);
    expect(documentAnchorReads).toBe(1);

    // Ignores aliasContext when ast is not provided so newly parsed AST nodes stay aligned
    expect(
      auditAndroidReleaseWorkflow(anchoredYaml, 'android-release.yml', {
        aliasContext: { resolvedAliases: new Map(), invalidAliases: new Set() },
      }),
    ).toEqual([]);

    const unresolvedGuardYaml = anchoredYaml.replace('<<: *post_sign', '<<: *missing_guard');
    const unresolvedAst = parsers.yaml.parse(unresolvedGuardYaml);
    expect(auditAndroidReleaseWorkflow(unresolvedGuardYaml, 'android-release.yml')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: 'unresolved YAML alias "*missing_guard"',
        }),
      ]),
    );
    expect(
      auditAndroidReleaseWorkflow(unresolvedGuardYaml, 'android-release.yml', {
        ast: unresolvedAst,
      }).some((violation) => violation.reason.includes('unresolved YAML alias')),
    ).toBe(false);
  });

  it('separates ALL_SCALAR_NODE_TYPES and INLINE_SCALAR_NODE_TYPES for block vs inline fields', () => {
    expect([...ALL_SCALAR_NODE_TYPES]).toEqual([
      'plain',
      'quoteSingle',
      'quoteDouble',
      'blockLiteral',
      'blockFolded',
    ]);
    expect([...INLINE_SCALAR_NODE_TYPES]).toEqual(['plain', 'quoteSingle', 'quoteDouble']);
    expect([...BLOCK_SCALAR_NODE_TYPES]).toEqual(['blockLiteral', 'blockFolded']);

    const blockIfAndRunYaml = [
      'on: [workflow_dispatch]',
      'concurrency:',
      '  group: |-',
      '    android-apk-release',
      '  cancel-in-progress: false',
      'jobs:',
      '  build-release-apk:',
      '    if: >-',
      "      github.event_name == 'workflow_dispatch' &&",
      "      github.ref == 'refs/heads/master'",
      '    runs-on: ubuntu-latest',
      '    environment:',
      '      name: android-release',
      '    timeout-minutes: 35',
      '    permissions: { contents: read }',
      '    outputs:',
      '      already_released: ${{ steps.release_preflight.outputs.already_released }}',
      '      tested_revision: ${{ github.sha }}',
      '      apk_sha256: ${{ steps.stage_release.outputs.apk_sha256 }}',
      '      notes_sha256: ${{ steps.stage_release.outputs.notes_sha256 }}',
      '    steps:',
      '      - name: Confirm release revision is current master',
      '        env: { GH_TOKEN: "${{ github.token }}", TESTED_REVISION: "${{ github.sha }}" }',
      '        run: |',
      '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
      '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then exit 1; fi',
      '      - if: >-',
      "          steps.release_preflight.outputs.already_released != 'true'",
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with: { name: turnleaf-release-staged, path: release-payload, retention-days: 1 }',
      '  attest-release-apk:',
      '    needs: build-release-apk',
      '    if: >-',
      "      needs.build-release-apk.outputs.already_released != 'true'",
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read, id-token: write, attestations: write }',
      '    outputs:',
      '      bundle_sha256: ${{ steps.stage_bundle.outputs.bundle_sha256 }}',
      '    steps:',
      '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
      '        with: { name: turnleaf-release-staged, path: release-payload }',
      '      - name: Verify staged release artifacts',
      '        env:',
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}',
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}',
      '          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}',
      '        run: |',
      '          test "$(cat release-payload/tested-revision.txt)" = "$TESTED_REVISION"',
      '          sha256sum release-payload/app-release.apk release-payload/turnleaf-release-notes.md',
      '      - id: confirm_current_before_attestation',
      '        env: { GH_TOKEN: "${{ github.token }}", TESTED_REVISION: "${{ needs.build-release-apk.outputs.tested_revision }}" }',
      '        run: |',
      '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
      '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then echo "is_current=false" >> "$GITHUB_OUTPUT"; exit 0; fi',
      '          echo "is_current=true" >> "$GITHUB_OUTPUT"',
      '      - if: >-',
      "          steps.confirm_current_before_attestation.outputs.is_current == 'true'",
      '        id: attest_apk',
      '        uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8 # v4.2.2',
      '        with: { subject-path: release-payload/app-release.apk }',
      '      - if: >-',
      "          steps.confirm_current_before_attestation.outputs.is_current == 'true'",
      '        id: stage_bundle',
      '        env: { BUNDLE_PATH: "${{ steps.attest_apk.outputs.bundle-path }}" }',
      '        run: >-',
      '          cp "$BUNDLE_PATH" release-payload/app-release.apk.intoto.jsonl',
      '      - if: >-',
      "          steps.confirm_current_before_attestation.outputs.is_current == 'true'",
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with: { name: turnleaf-release, path: release-payload, retention-days: 1 }',
      '  publish-github-release:',
      '    needs: [build-release-apk, attest-release-apk]',
      "    if: needs.build-release-apk.outputs.already_released != 'true'",
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: write, attestations: read }',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with:',
      '          ref: "${{ needs.build-release-apk.outputs.tested_revision }}"',
      '          persist-credentials: false',
      '          sparse-checkout-cone-mode: false',
      '          sparse-checkout: |',
      ...collectPublishSparseCheckoutClosure().requiredPaths.map((entry) => `            ${entry}`),
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with: { node-version-file: .nvmrc }',
      '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2',
      '        with: { name: turnleaf-release, path: release-payload }',
      '      - name: Verify release provenance',
      '        env:',
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}',
      '          EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}',
      '          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}',
      '        run: |',
      '          test -s release-payload/app-release.apk.intoto.jsonl',
      '          sha256sum release-payload/app-release.apk release-payload/turnleaf-release-notes.md',
      '          test "$ACTUAL_APK_SHA256" = "$EXPECTED_APK_SHA256"',
      '          test "$ACTUAL_NOTES_SHA256" = "$EXPECTED_NOTES_SHA256"',
      '          node scripts/verify-release-apk.mjs --apk release-payload/app-release.apk --sha256 "$EXPECTED_APK_SHA256" --cert-sha256 062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c',
      '      - name: Verify APK provenance attestation',
      '        env:',
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}',
      '        run: |',
      '          SOURCE_REF="refs/heads/master"',
      '          SIGNER_WORKFLOW="${GITHUB_REPOSITORY}/.github/workflows/android-release.yml@refs/heads/master"',
      '          gh attestation verify "release-payload/app-release.apk" --repo "$GITHUB_REPOSITORY" --signer-workflow "$SIGNER_WORKFLOW" --source-ref "$SOURCE_REF" --source-digest "$TESTED_REVISION" --deny-self-hosted-runners',
      '          gh attestation verify "release-payload/app-release.apk" --bundle "release-payload/app-release.apk.intoto.jsonl" --repo "$GITHUB_REPOSITORY" --signer-workflow "$SIGNER_WORKFLOW" --source-ref "$SOURCE_REF" --source-digest "$TESTED_REVISION" --deny-self-hosted-runners',
      '      - id: confirm_current_before_publish',
      '        env: { GH_TOKEN: "${{ github.token }}", TESTED_REVISION: "${{ needs.build-release-apk.outputs.tested_revision }}" }',
      '        run: |',
      '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
      '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then echo "is_current=false" >> "$GITHUB_OUTPUT"; exit 0; fi',
      '          echo "is_current=true" >> "$GITHUB_OUTPUT"',
      '      - if: >-',
      "          steps.confirm_current_before_publish.outputs.is_current == 'true'",
      '        name: Publish GitHub release',
      '        env:',
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}',
      '          EXPECTED_APK_SHA256: ${{ needs.build-release-apk.outputs.apk_sha256 }}',
      '          EXPECTED_BUNDLE_SHA256: ${{ needs.attest-release-apk.outputs.bundle_sha256 }}',
      '          EXPECTED_NOTES_SHA256: ${{ needs.build-release-apk.outputs.notes_sha256 }}',
      '        run: node scripts/github-release.mjs publish',
    ].join('\n');

    expect(auditAndroidReleaseWorkflow(blockIfAndRunYaml, 'android-release.yml')).toEqual([]);

    const blockNeedsYaml = blockIfAndRunYaml.replace(
      '    needs: build-release-apk',
      '    needs: |-\n      build-release-apk',
    );
    expect(auditAndroidReleaseWorkflow(blockNeedsYaml, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: 'attest-release-apk must declare needs: build-release-apk',
      }),
    ]);
  });

  it('rejects duplicate YAML keys and missing or unbounded timeout-minutes across all release jobs without duplicate reporting', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');

    const missingBuildTimeout = validRelease.replace('    timeout-minutes: 35\n', '');
    expect(auditAndroidReleaseWorkflow(missingBuildTimeout, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason:
          'job "build-release-apk" must set an explicit integer timeout-minutes between 1 and 360',
      }),
    ]);
    expect(
      auditWorkflowContent(missingBuildTimeout, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason:
          'job "build-release-apk" must set an explicit integer timeout-minutes between 1 and 360',
      }),
    ]);

    const unboundedPublishTimeout = validRelease.replace(
      "  publish-github-release:\n    needs:\n      - build-release-apk\n      - attest-release-apk\n    if: needs.build-release-apk.outputs.already_released != 'true' && needs.build-release-apk.result == 'success' && needs.build-release-apk.outputs.should_publish == 'true' && needs.build-release-apk.outputs.should_release == 'true' && needs.attest-release-apk.result == 'success' && needs.attest-release-apk.outputs.should_publish == 'true' && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master') || (github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v')))\n    concurrency:\n      group: android-apk-release-publish\n      cancel-in-progress: false\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n",
      "  publish-github-release:\n    needs:\n      - build-release-apk\n      - attest-release-apk\n    if: needs.build-release-apk.outputs.already_released != 'true' && needs.build-release-apk.result == 'success' && needs.build-release-apk.outputs.should_publish == 'true' && needs.build-release-apk.outputs.should_release == 'true' && needs.attest-release-apk.result == 'success' && needs.attest-release-apk.outputs.should_publish == 'true' && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master') || (github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v')))\n    concurrency:\n      group: android-apk-release-publish\n      cancel-in-progress: false\n    runs-on: ubuntu-latest\n    timeout-minutes: 361\n",
    );
    expect(auditAndroidReleaseWorkflow(unboundedPublishTimeout, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason:
          'job "publish-github-release" must set an explicit integer timeout-minutes between 1 and 360',
      }),
    ]);
    expect(
      auditWorkflowContent(unboundedPublishTimeout, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: 'job "publish-github-release" timeout-minutes must be an integer between 1 and 360',
      }),
    ]);

    const duplicateConcurrencyCancel = validRelease.replace(
      '    concurrency:\n      group: android-apk-release\n      cancel-in-progress: false\n',
      '    concurrency:\n      group: android-apk-release\n      cancel-in-progress: false\n      "cancel-in-progress": true\n',
    );
    const dupAst = parsers.yaml.parse(duplicateConcurrencyCancel);
    expect(
      auditAndroidReleaseWorkflow(duplicateConcurrencyCancel, 'android-release.yml', {
        ast: dupAst,
      }),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          reason: 'duplicate YAML key "cancel-in-progress"',
        }),
      ]),
    );

    const combinedDupViolations = auditWorkflowContent(
      duplicateConcurrencyCancel,
      '.github/workflows/android-release.yml',
    ).violations;
    expect(
      combinedDupViolations.filter(
        (violation) => violation.reason === 'duplicate YAML key "cancel-in-progress"',
      ),
    ).toHaveLength(1);

    const duplicateQuotedMergeKeys = validRelease.replace(
      'permissions:\n  contents: read\n',
      'permissions:\n  contents: read\nx-meta: { \'<<\': first, "<<": second }\n',
    );
    expect(auditAndroidReleaseWorkflow(duplicateQuotedMergeKeys, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: 'duplicate YAML key "<<"',
      }),
    ]);
  });

  it('enforces environment: android-release on build-release-apk, forbids signing secrets elsewhere, and bans base64 --ignore-garbage or -i', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');

    // 1. Omitting environment: android-release on build-release-apk fails closed
    const missingBuildEnvironment = validRelease.replace('    environment: android-release\n', '');
    expect(
      auditWorkflowContent(missingBuildEnvironment, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: 'build-release-apk must declare environment: android-release',
      }),
    ]);

    // Wrong environment name on build-release-apk fails closed
    const wrongBuildEnvironment = validRelease.replace(
      '    environment: android-release\n',
      '    environment: production\n',
    );
    expect(
      auditWorkflowContent(wrongBuildEnvironment, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: 'build-release-apk must declare environment: android-release',
      }),
    ]);

    // Mapping form environment: { name: android-release } is accepted
    const mappingBuildEnvironment = validRelease.replace(
      '    environment: android-release\n',
      '    environment:\n      name: android-release\n',
    );
    expect(
      auditWorkflowContent(mappingBuildEnvironment, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([]);

    // 2. Keeping attest-release-apk and publish-github-release outside android-release
    const attestWithSigningEnv = validRelease.replace(
      '  attest-release-apk:\n    needs: build-release-apk\n',
      '  attest-release-apk:\n    needs: build-release-apk\n    environment: android-release\n',
    );
    expect(
      auditWorkflowContent(attestWithSigningEnv, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('job "attest-release-apk" must not target environment'),
      }),
    ]);
    expect(auditAndroidReleaseWorkflow(attestWithSigningEnv, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('job "attest-release-apk" must not target environment'),
      }),
    ]);

    const publishWithSigningEnv = validRelease.replace(
      '  publish-github-release:\n    needs:\n',
      '  publish-github-release:\n    environment: android-release\n    needs:\n',
    );
    expect(
      auditWorkflowContent(publishWithSigningEnv, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('job "publish-github-release" must not target environment'),
      }),
    ]);

    // 3. Forbidding ANDROID_KEYSTORE_* and ANDROID_KEY_* in other jobs or workflows without duplicate reporting
    const publishWithSigningSecret = validRelease.replace(
      '        env:\n          GH_TOKEN: ${{ github.token }}\n          RELEASE_TAG: ${{ needs.build-release-apk.outputs.release_tag }}',
      '        env:\n          GH_TOKEN: ${{ github.token }}\n          LEAKED: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}\n          RELEASE_TAG: ${{ needs.build-release-apk.outputs.release_tag }}',
    );
    expect(
      auditWorkflowContent(publishWithSigningSecret, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'job "publish-github-release" must not reference Android release signing secret "ANDROID_KEYSTORE_BASE64"',
        ),
      }),
    ]);
    expect(auditAndroidReleaseWorkflow(publishWithSigningSecret, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'job "publish-github-release" must not reference Android release signing secret "ANDROID_KEYSTORE_BASE64"',
        ),
      }),
    ]);

    const otherWorkflowWithSecret = [
      'name: Untrusted Branch Workflow',
      'on: [workflow_dispatch]',
      'permissions:',
      '  contents: read',
      'concurrency:',
      '  group: other-workflow',
      '  cancel-in-progress: true',
      'jobs:',
      '  exfil:',
      '    runs-on: ubuntu-latest',
      '    environment: android-release',
      '    timeout-minutes: 5',
      '    permissions:',
      '      contents: read',
      '    steps:',
      '      - name: Leak signing secret',
      '        env:',
      '          KEY_PASSWORD: ${{ secrets.ANDROID_KEY_PASSWORD }}',
      "          KEY_ALIAS: ${{ secrets['ANDROID_KEY_ALIAS'] }}",
      '        run: echo "nope"',
    ].join('\n');
    expect(
      auditWorkflowContent(otherWorkflowWithSecret, '.github/workflows/other.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'job "exfil" must not target environment "android-release"',
        ),
      }),
      expect.objectContaining({
        reason: expect.stringContaining(
          'job "exfil" must not reference Android release signing secret "ANDROID_KEY_PASSWORD"',
        ),
      }),
      expect.objectContaining({
        reason: expect.stringContaining(
          'job "exfil" must not reference Android release signing secret "ANDROID_KEY_ALIAS"',
        ),
      }),
    ]);

    // Workflow-level env referencing signing secret is rejected
    const rootEnvWithSecret = validRelease.replace(
      'permissions:\n  contents: read\n',
      'permissions:\n  contents: read\nenv:\n  LEAKED: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}\n',
    );
    expect(
      auditWorkflowContent(rootEnvWithSecret, '.github/workflows/android-release.yml').violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'workflow-level env must not reference Android release signing secret "ANDROID_KEYSTORE_PASSWORD"',
        ),
      }),
    ]);

    // 4. Banning --ignore-garbage, -i, and combined short flags like -di on base64
    for (const badDecode of [
      'base64 --decode --ignore-garbage',
      'base64 --decode -i',
      'base64 -di',
      'base64 -id',
    ]) {
      const badWorkflow = validRelease.replace('base64 --decode >', `${badDecode} >`);
      expect(
        auditWorkflowContent(badWorkflow, '.github/workflows/android-release.yml').violations,
      ).toEqual([
        expect.objectContaining({
          reason: expect.stringContaining('without --ignore-garbage or -i'),
        }),
      ]);
    }
  });

  it('enforces sparse-checkout-cone-mode: false and full transitive sparse-checkout closure in publish-github-release', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');

    const coneModeTrue = validRelease.replace(
      '          sparse-checkout-cone-mode: false\n',
      '          sparse-checkout-cone-mode: true\n',
    );
    expect(
      auditAndroidReleaseWorkflow(coneModeTrue, '.github/workflows/android-release.yml'),
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('sparse-checkout-cone-mode: false'),
      }),
    ]);

    const missingConeMode = validRelease.replace(
      '          sparse-checkout-cone-mode: false\n',
      '',
    );
    expect(
      auditAndroidReleaseWorkflow(missingConeMode, '.github/workflows/android-release.yml'),
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('sparse-checkout-cone-mode: false'),
      }),
    ]);

    const missingSparseList = validRelease.replace(/ {10}sparse-checkout: \|\n(?: {12}.+\n)+/, '');
    expect(
      auditAndroidReleaseWorkflow(missingSparseList, '.github/workflows/android-release.yml'),
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('non-empty sparse-checkout list'),
      }),
    ]);

    const missingTransitiveScript = validRelease.replace('            scripts/ios-sync.mjs\n', '');
    expect(
      auditAndroidReleaseWorkflow(missingTransitiveScript, '.github/workflows/android-release.yml'),
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('scripts/ios-sync.mjs'),
      }),
    ]);

    const missingDataFiles = validRelease
      .replace('            android/variables.gradle\n', '')
      .replace('            package.json\n', '');
    expect(
      auditAndroidReleaseWorkflow(missingDataFiles, '.github/workflows/android-release.yml'),
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('android/variables.gradle, package.json'),
      }),
    ]);

    const fixtureRoot = mkdtempSync(join(tmpdir(), 'turnleaf-sparse-closure-'));
    try {
      mkdirSync(join(fixtureRoot, 'scripts'), { recursive: true });
      mkdirSync(join(fixtureRoot, 'android'), { recursive: true });
      writeFileSync(
        join(fixtureRoot, 'scripts', 'github-release.mjs'),
        "import './run-command.mjs';\n",
      );
      writeFileSync(join(fixtureRoot, 'scripts', 'run-command.mjs'), 'export {};\n');
      writeFileSync(
        join(fixtureRoot, 'scripts', 'verify-release-apk.mjs'),
        "import './extra-release-helper.mjs';\n",
      );
      writeFileSync(join(fixtureRoot, 'scripts', 'extra-release-helper.mjs'), 'export {};\n');
      writeFileSync(join(fixtureRoot, 'android', 'variables.gradle'), 'ext {}\n');
      writeFileSync(join(fixtureRoot, 'package.json'), '{"name":"turnleaf"}\n');

      expect(
        auditAndroidReleaseWorkflow(validRelease, '.github/workflows/android-release.yml', {
          repoRoot: fixtureRoot,
        }),
      ).toEqual([
        expect.objectContaining({
          reason: expect.stringContaining('scripts/extra-release-helper.mjs'),
        }),
      ]);

      const updatedWorkflow = validRelease.replace(
        '            scripts/run-command.mjs\n',
        '            scripts/run-command.mjs\n            scripts/extra-release-helper.mjs\n',
      );
      expect(
        auditAndroidReleaseWorkflow(updatedWorkflow, '.github/workflows/android-release.yml', {
          repoRoot: fixtureRoot,
        }),
      ).toEqual([]);
    } finally {
      rmSync(fixtureRoot, { recursive: true, force: true });
    }
  });

  it('enforces setup-node ordering, .nvmrc parity, sparse-checkout, and cache omission in android-release.yml', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');

    // build-release-apk: hardcoded node-version instead of node-version-file: .nvmrc
    const hardcodedBuildNode = validRelease.replace(
      '          node-version-file: .nvmrc\n          cache: npm',
      '          node-version: 22\n          cache: npm',
    );
    expect(auditAndroidReleaseWorkflow(hardcodedBuildNode, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'build-release-apk must set with.node-version-file: .nvmrc',
        ),
      }),
    ]);

    // build-release-apk: setup-node gated on already_released (impossible before release_preflight)
    const misgatedBuildNode = validRelease.replace(
      "      - name: Set up Node.js\n        if: steps.confirm_current_master.outputs.is_current == 'true'\n",
      "      - name: Set up Node.js\n        if: steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true'\n",
    );
    expect(auditAndroidReleaseWorkflow(misgatedBuildNode, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          "actions/setup-node in build-release-apk must guard execution on steps.confirm_current_master.outputs.is_current == 'true'",
        ),
      }),
    ]);

    // publish-github-release: missing .nvmrc in sparse-checkout
    const missingSparseNvmrc = validRelease.replace('            .nvmrc\n', '');
    expect(auditAndroidReleaseWorkflow(missingSparseNvmrc, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'sparse-checkout in publish-github-release must include .nvmrc',
        ),
      }),
    ]);

    // publish-github-release: cache: npm forbidden because package-lock.json is excluded
    const publishWithCache = validRelease.replace(
      '      - name: Set up Node.js\n        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n        with:\n          node-version-file: .nvmrc\n\n      - name: Download tested release artifacts',
      '      - name: Set up Node.js\n        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n        with:\n          node-version-file: .nvmrc\n          cache: npm\n\n      - name: Download tested release artifacts',
    );
    expect(auditAndroidReleaseWorkflow(publishWithCache, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('publish-github-release must omit cache'),
      }),
    ]);

    // publish-github-release: missing setup-node step before verify-release-apk.mjs
    const publishMissingSetupNode = validRelease.replace(
      '      - name: Set up Node.js\n        uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0\n        with:\n          node-version-file: .nvmrc\n\n',
      '',
    );
    expect(auditAndroidReleaseWorkflow(publishMissingSetupNode, 'android-release.yml')).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'publish-github-release must run actions/setup-node after actions/checkout and before verify-release-apk.mjs',
        ),
      }),
    ]);
  });
});
