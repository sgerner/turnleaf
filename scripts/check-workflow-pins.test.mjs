import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  auditWorkflowContent,
  checkWorkflowPins,
  formatPinViolations,
  validateUsesReference,
} from './check-workflow-pins.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = resolve(scriptDir, 'check-workflow-pins.mjs');
const workflowsDir = resolve(scriptDir, '..', '.github', 'workflows');
const releaseWorkflowPath = join(workflowsDir, 'android-release.yml');

describe('workflow SHA pin verification', () => {
  it('passes on all repository workflows with 45 pinned uses steps', async () => {
    const result = await checkWorkflowPins();
    expect(result.ok).toBe(true);
    expect(result.workflowCount).toBe(4);
    expect(result.checkedCount).toBe(45);
    expect(result.violations).toEqual([]);
  });

  it('gates macos-latest jobs on iOS changes and skips closed pull_request runs without path filters', async () => {
    const [ciWorkflow, codeqlWorkflow] = await Promise.all([
      readFile(join(workflowsDir, 'ci.yml'), 'utf8'),
      readFile(join(workflowsDir, 'codeql.yml'), 'utf8'),
    ]);

    expect(ciWorkflow).not.toMatch(/^\s+paths\s*:/m);
    expect(codeqlWorkflow).not.toMatch(/^\s+paths\s*:/m);

    expect(ciWorkflow).toContain('- closed');
    expect(ciWorkflow).toContain(
      "if: github.event.action != 'closed' && needs.web-and-android-checks.outputs.ios_changed == 'true'",
    );
    expect(ciWorkflow).toContain('run: npm run ios:check');
    expect(ciWorkflow).toContain('ci-gate:');
    expect(ciWorkflow).toContain("if: always() && github.event.action != 'closed'");

    expect(codeqlWorkflow).toContain('- closed');
    expect(codeqlWorkflow).toContain('name: analyze (swift)');
    expect(codeqlWorkflow).toContain(
      "if: github.event.action != 'closed' && needs.detect-ios-changes.outputs.ios_changed == 'true'",
    );
    expect(codeqlWorkflow).toContain('category: /language:swift');
  });

  it('accepts lowercase 40-hex commit SHAs with # vX.Y.Z comments and sub-actions', () => {
    expect(
      validateUsesReference('actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1'),
    ).toEqual({
      ok: true,
      local: false,
      action: 'actions/checkout',
      sha: '3d3c42e5aac5ba805825da76410c181273ba90b1',
      version: 'v7.0.1',
    });

    expect(
      validateUsesReference(
        "'github/codeql-action/init@33d7b85da1a04171e211befe2c739303b9a4c066' # v4.39.3",
      ),
    ).toEqual({
      ok: true,
      local: false,
      action: 'github/codeql-action/init',
      sha: '33d7b85da1a04171e211befe2c739303b9a4c066',
      version: 'v4.39.3',
    });
  });

  it('allows local ./ actions and reusable workflows without commit SHAs', () => {
    const workflow = [
      'name: Local action check',
      'jobs:',
      '  local-check:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: ./.github/actions/local-setup',
      "      - uses: './tools/custom-step' # local helper",
    ].join('\n');

    const result = auditWorkflowContent(workflow, '.github/workflows/local.yml');
    expect(result.checkedCount).toBe(2);
    expect(result.violations).toEqual([]);
  });

  it('flags mutable tags, branch refs, uppercase SHAs, and missing version comments with line numbers', () => {
    const workflow = [
      'name: Invalid pins',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v7',
      '      - uses: actions/setup-node@main',
      '      - uses: actions/setup-java@D1374F8AC74474200D16EF8ECEE22C7AE7A51880 # v6.3.0',
      '      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8',
    ].join('\n');

    const result = auditWorkflowContent(workflow, '.github/workflows/ci.yml');
    expect(result.checkedCount).toBe(5);
    expect(result.violations.map((item) => item.line)).toEqual([6, 7, 8, 9, 10]);
    expect(formatPinViolations(result.violations)).toContain('.github/workflows/ci.yml:6');
    expect(formatPinViolations(result.violations)).toContain('.github/workflows/ci.yml:7');
  });

  it('ignores uses strings inside YAML block scalars and comments while rejecting multiline uses', () => {
    const workflow = [
      'name: Block scalar check',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      # uses: actions/checkout@v7',
      '      - name: Echo text',
      '        run: |',
      '          echo "uses: actions/checkout@v7"',
      '      - name: Multiline uses bypass attempt',
      '        uses: >-',
      '          actions/checkout@v7',
    ].join('\n');

    const result = auditWorkflowContent(workflow, '.github/workflows/scalar.yml');
    expect(result.checkedCount).toBe(1);
    expect(result.violations).toEqual([
      {
        filePath: '.github/workflows/scalar.yml',
        line: 11,
        reason: 'empty or multiline uses reference is not allowed',
      },
    ]);
  });

  it('audits both .yml and .yaml fixtures and exits with code 1 on @v7 or @main', async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'turnleaf-workflow-pins-'));
    try {
      await writeFile(
        join(tempDir, 'tag.yml'),
        'jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v7\n',
      );
      await writeFile(
        join(tempDir, 'branch.yaml'),
        'jobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/setup-node@main\n',
      );

      const cliResult = spawnSync(process.execPath, [scriptPath, tempDir], {
        encoding: 'utf8',
      });
      expect(cliResult.status).toBe(1);
      expect(cliResult.stderr).toContain('branch.yaml:5');
      expect(cliResult.stderr).toContain('tag.yml:5');

      const singleFileResult = spawnSync(process.execPath, [scriptPath, join(tempDir, 'tag.yml')], {
        encoding: 'utf8',
      });
      expect(singleFileResult.status).toBe(1);
      expect(singleFileResult.stderr).toContain('tag.yml:5');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('rejects android-release.yml regressions in master/tag/workflow_run guards, bundle staging, or OIDC pins', async () => {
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
});
