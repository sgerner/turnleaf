import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import { describe, expect, it } from 'vitest';
import {
  auditAndroidReleaseWorkflow,
  isAndroidReleaseWorkflowPath,
} from './check-android-release-workflow.mjs';
import { auditWorkflowContent } from './check-workflow-pins.mjs';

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
      checkedCount: 12,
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
      '      - name: Confirm release revision is current master\n        env:',
      "      - name: Confirm release revision is current master\n        if: github.event_name == 'workflow_dispatch'\n        env:",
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
    const preflightBeforeMasterCheck = validRelease.replace(
      [
        '      - name: Confirm release revision is current master',
        '        env:',
        '          GH_TOKEN: ${{ github.token }}',
        '          TESTED_REVISION: ${{ env.TESTED_REVISION }}',
        '        run: |',
        '          set -eu',
        '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
        '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then',
        '            echo "The tested revision is no longer current on master; refusing to build a release." >&2',
        '            exit 1',
        '          fi',
        '',
        '      - name: Check for existing release',
        '        id: release_preflight',
        '        env:',
        '          GH_TOKEN: ${{ github.token }}',
        '          TESTED_REVISION: ${{ env.TESTED_REVISION }}',
        '        run: node scripts/github-release.mjs preflight',
      ].join('\n'),
      [
        '      - name: Check for existing release',
        '        id: release_preflight',
        '        env:',
        '          GH_TOKEN: ${{ github.token }}',
        '          TESTED_REVISION: ${{ env.TESTED_REVISION }}',
        '        run: node scripts/github-release.mjs preflight',
        '',
        '      - name: Confirm release revision is current master',
        '        env:',
        '          GH_TOKEN: ${{ github.token }}',
        '          TESTED_REVISION: ${{ env.TESTED_REVISION }}',
        '        run: |',
        '          set -eu',
        '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
        '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then',
        '            echo "The tested revision is no longer current on master; refusing to build a release." >&2',
        '            exit 1',
        '          fi',
      ].join('\n'),
    );
    expect(
      auditWorkflowContent(preflightBeforeMasterCheck, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining(
          'confirm TESTED_REVISION matches refs/heads/master before running repository tooling',
        ),
      }),
    ]);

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

    // Omitting offline --bundle check
    const missingOfflineBundleCheck = validRelease.replace(
      / {10}gh attestation verify "release-payload\/app-release\.apk" \\\n {12}--bundle "release-payload\/app-release\.apk\.intoto\.jsonl"[\s\S]*?--deny-self-hosted-runners\n/,
      '',
    );
    expect(
      auditWorkflowContent(missingOfflineBundleCheck, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('offline gh attestation verify --bundle'),
      }),
    ]);
  });

  it('reconciles cleanly with per-job concurrency and superseded-revision step guards (#385)', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');
    const postSignGuard =
      "steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true' && steps.confirm_current_before_signing.outputs.is_current == 'true'";

    const reconciledWith385 = validRelease
      .replace('concurrency:\n  group: android-apk-release\n  cancel-in-progress: false\n\n', '')
      .replace(
        '    runs-on: ubuntu-latest\n    timeout-minutes: 35',
        '    concurrency:\n      group: android-apk-release\n      cancel-in-progress: false\n    runs-on: ubuntu-latest\n    timeout-minutes: 35',
      )
      .replace(
        '      already_released: ${{ steps.release_preflight.outputs.already_released }}',
        "      already_released: ${{ steps.release_preflight.outputs.already_released }}\n      should_publish: ${{ steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true' && steps.confirm_current_before_signing.outputs.is_current == 'true' }}",
      )
      .replace(
        [
          '      - name: Confirm release revision is current master',
          '        env:',
          '          GH_TOKEN: ${{ github.token }}',
          '          TESTED_REVISION: ${{ env.TESTED_REVISION }}',
          '        run: |',
          '          set -eu',
          '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
          '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then',
          '            echo "The tested revision is no longer current on master; refusing to build a release." >&2',
          '            exit 1',
          '          fi',
          '',
          '      - name: Check for existing release',
          '        id: release_preflight',
        ].join('\n'),
        [
          '      - name: Confirm release revision is current master',
          '        id: confirm_current_master',
          '        env:',
          '          GH_TOKEN: ${{ github.token }}',
          '          TESTED_REVISION: ${{ env.TESTED_REVISION }}',
          '        run: |',
          '          set -eu',
          '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
          '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then',
          '            echo "is_current=false" >> "$GITHUB_OUTPUT"',
          '            exit 0',
          '          fi',
          '          echo "is_current=true" >> "$GITHUB_OUTPUT"',
          '',
          '      - name: Check for existing release',
          "        if: steps.confirm_current_master.outputs.is_current == 'true'",
          '        id: release_preflight',
        ].join('\n'),
      )
      .replace(
        "      - name: Attest release APK build provenance\n        if: steps.release_preflight.outputs.already_released != 'true'",
        `      - name: Attest release APK build provenance\n        if: ${postSignGuard}`,
      )
      .replace(
        "      - name: Stage provenance attestation bundle\n        if: steps.release_preflight.outputs.already_released != 'true'",
        `      - name: Stage provenance attestation bundle\n        if: ${postSignGuard}`,
      )
      .replace(
        "      - name: Upload release artifacts\n        if: steps.release_preflight.outputs.already_released != 'true'",
        `      - name: Upload release artifacts\n        if: ${postSignGuard}`,
      )
      .replace(
        "  publish-github-release:\n    needs: build-release-apk\n    if: needs.build-release-apk.outputs.already_released != 'true'\n    runs-on: ubuntu-latest",
        "  publish-github-release:\n    needs: build-release-apk\n    if: >-\n      needs.build-release-apk.outputs.already_released != 'true' &&\n      needs.build-release-apk.result == 'success' &&\n      needs.build-release-apk.outputs.should_publish == 'true'\n    concurrency:\n      group: android-apk-release-publish\n      cancel-in-progress: false\n    runs-on: ubuntu-latest",
      );

    expect(
      auditWorkflowContent(reconciledWith385, '.github/workflows/android-release.yml').violations,
    ).toEqual([]);

    // Mismatched if guard on Stage provenance attestation bundle is caught
    const driftedStageBundleIf = reconciledWith385.replace(
      `      - name: Stage provenance attestation bundle\n        if: ${postSignGuard}`,
      "      - name: Stage provenance attestation bundle\n        if: steps.release_preflight.outputs.already_released != 'true'",
    );
    expect(
      auditWorkflowContent(driftedStageBundleIf, '.github/workflows/android-release.yml')
        .violations,
    ).toEqual([
      expect.objectContaining({
        reason: expect.stringContaining('exact same step if guard'),
      }),
    ]);

    // Omitting both root concurrency and job-level concurrency is caught
    const missingPublishConcurrency = reconciledWith385.replace(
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

  it('validates the combined #384 + #388 workflow retaining certificate/manifest pins and online + bundle provenance checks', async () => {
    const validRelease = await readFile(releaseWorkflowPath, 'utf8');
    const certPin = '062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c';

    const combinedWith388 = validRelease
      .replace(
        '      version_base: ${{ steps.release_version.outputs.version_base }}',
        '      version_base: ${{ steps.release_version.outputs.version_base }}\n      version_code: ${{ steps.release_version.outputs.version_code }}\n      version_name: ${{ steps.release_version.outputs.version_name }}',
      )
      .replace(
        '          echo "version_base=${BASE_VERSION}" >> "$GITHUB_OUTPUT"',
        '          echo "version_base=${BASE_VERSION}" >> "$GITHUB_OUTPUT"\n          echo "version_code=${GITHUB_RUN_NUMBER}" >> "$GITHUB_OUTPUT"\n          echo "version_name=${RELEASE_VERSION}" >> "$GITHUB_OUTPUT"',
      )
      .replace(
        '        id: stage_release\n        env:\n          TESTED_REVISION: ${{ steps.release_version.outputs.tested_revision }}',
        '        id: stage_release\n        env:\n          TESTED_REVISION: ${{ steps.release_version.outputs.tested_revision }}\n          VERSION_CODE: ${{ steps.release_version.outputs.version_code }}\n          VERSION_NAME: ${{ steps.release_version.outputs.version_name }}',
      )
      .replace(
        '          npm run android:verify-release -- release-payload/app-release.apk',
        `          npm run android:verify-release -- \\\n            --apk release-payload/app-release.apk \\\n            --sha256 "$APK_SHA256" \\\n            --sha256-file release-payload/app-release.apk.sha256 \\\n            --min-sdk-version "$MIN_SDK_VERSION" \\\n            --cert-sha256 ${certPin} \\\n            --version-code "$VERSION_CODE" \\\n            --version-name "$VERSION_NAME"`,
      )
      .replace(
        '          sparse-checkout: |\n            scripts/github-release.mjs',
        '          sparse-checkout: |\n            scripts/github-release.mjs\n            scripts/verify-release-apk.mjs\n            scripts/android-build.mjs\n            scripts/check-android-sdk.mjs\n            scripts/run-command.mjs\n            android/variables.gradle\n            package.json',
      )
      .replace(
        '          MIN_SDK_VERSION: ${{ needs.build-release-apk.outputs.min_sdk_version }}',
        '          MIN_SDK_VERSION: ${{ needs.build-release-apk.outputs.min_sdk_version }}\n          VERSION_CODE: ${{ needs.build-release-apk.outputs.version_code }}\n          VERSION_NAME: ${{ needs.build-release-apk.outputs.version_name }}',
      )
      .replace(
        / {10}SDK_ROOT="\$[\s\S]*?"\$APKSIGNER" verify --min-sdk-version "\$MIN_SDK_VERSION" --print-certs release-payload\/app-release\.apk/,
        `          node scripts/verify-release-apk.mjs \\\n            --apk release-payload/app-release.apk \\\n            --sha256 "$EXPECTED_APK_SHA256" \\\n            --sha256-file release-payload/app-release.apk.sha256 \\\n            --min-sdk-version "$MIN_SDK_VERSION" \\\n            --cert-sha256 ${certPin} \\\n            --version-code "$VERSION_CODE" \\\n            --version-name "$VERSION_NAME"`,
      );

    expect(combinedWith388).toContain('--bundle "release-payload/app-release.apk.intoto.jsonl"');
    expect(auditWorkflowContent(combinedWith388, '.github/workflows/android-release.yml')).toEqual({
      checkedCount: 12,
      violations: [],
    });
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
      '  post-sign: &post_sign',
      "    'if': steps.release_preflight.outputs.already_released != 'true'",
      'concurrency: { group: android-apk-release, cancel-in-progress: false }',
      'jobs:',
      '  "build-release-apk":',
      "    'if': github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master'",
      '    runs-on: ubuntu-latest',
      '    outputs:',
      '      bundle_sha256: ${{ steps.stage_bundle.outputs.bundle_sha256 }}',
      '    steps:',
      '      - name: Confirm release revision is current master',
      '        env: { GH_TOKEN: "${{ github.token }}", TESTED_REVISION: "${{ github.sha }}" }',
      '        run: |',
      '          CURRENT_MASTER="$(gh api "repos/${GITHUB_REPOSITORY}/git/ref/heads/master" --jq \'.object.sha\')"',
      '          if [ "$CURRENT_MASTER" != "$TESTED_REVISION" ]; then exit 1; fi',
      '      - <<: *post_sign',
      '        id: attest_apk',
      '        uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8 # v4.2.2',
      '        with: { subject-path: release-payload/app-release.apk }',
      '      - <<: *post_sign',
      '        id: stage_bundle',
      '        env: { BUNDLE_PATH: "${{ steps.attest_apk.outputs.bundle-path }}" }',
      '        run: cp "$BUNDLE_PATH" release-payload/app-release.apk.intoto.jsonl',
      '      - <<: *post_sign',
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with: { name: turnleaf-release, path: release-payload }',
      '  publish-github-release:',
      '    needs: build-release-apk',
      "    if: needs.build-release-apk.outputs.already_released != 'true'",
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Verify release provenance',
      '        env:',
      '          EXPECTED_BUNDLE_SHA256: ${{ needs.build-release-apk.outputs.bundle_sha256 }}',
      '        run: test -s release-payload/app-release.apk.intoto.jsonl',
      '      - name: Verify APK provenance attestation',
      '        env:',
      '          TESTED_REVISION: ${{ needs.build-release-apk.outputs.tested_revision }}',
      '        run: |',
      '          SOURCE_REF="refs/heads/master"',
      '          SIGNER_WORKFLOW="${GITHUB_REPOSITORY}/.github/workflows/android-release.yml@refs/heads/master"',
      '          gh attestation verify "release-payload/app-release.apk" --repo "$GITHUB_REPOSITORY" --signer-workflow "$SIGNER_WORKFLOW" --source-ref "$SOURCE_REF" --source-digest "$TESTED_REVISION" --deny-self-hosted-runners',
      '          gh attestation verify "release-payload/app-release.apk" --bundle "release-payload/app-release.apk.intoto.jsonl" --repo "$GITHUB_REPOSITORY" --signer-workflow "$SIGNER_WORKFLOW" --source-ref "$SOURCE_REF" --source-digest "$TESTED_REVISION" --deny-self-hosted-runners',
    ].join('\n');

    expect(auditAndroidReleaseWorkflow(anchoredYaml, 'android-release.yml')).toEqual([]);
  });
});
