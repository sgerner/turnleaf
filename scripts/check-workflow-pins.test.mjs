import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  DIAGNOSTIC_ARTIFACT_ALLOWED_FILES,
  auditDiagnosticArtifactUploads,
  auditWorkflowContent,
  checkWorkflowPins,
  extractUploadArtifactSteps,
  formatPinViolations,
  resolveUploadArtifactFiles,
  validateUsesReference,
} from './check-workflow-pins.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = resolve(scriptDir, 'check-workflow-pins.mjs');
const workflowsDir = resolve(scriptDir, '..', '.github', 'workflows');

describe('workflow SHA pin verification', () => {
  it('passes on all repository workflows with 47 pinned uses steps and failure diagnostic uploads', async () => {
    const result = await checkWorkflowPins();
    expect(result.ok).toBe(true);
    expect(result.workflowCount).toBe(4);
    expect(result.checkedCount).toBe(47);
    expect(result.violations).toEqual([]);

    const [ciWorkflow, releaseWorkflow] = await Promise.all([
      readFile(join(workflowsDir, 'ci.yml'), 'utf8'),
      readFile(join(workflowsDir, 'android-release.yml'), 'utf8'),
    ]);
    expect(ciWorkflow).toContain('ANDROID_DIAGNOSTICS_DIR:');
    expect(ciWorkflow).toContain('name: android-emulator-diagnostics');
    expect(ciWorkflow).toContain('if: failure()');
    expect(releaseWorkflow).toContain('ANDROID_DIAGNOSTICS_DIR:');
    expect(releaseWorkflow).toContain('name: android-release-emulator-diagnostics');
    expect(releaseWorkflow).toContain(
      "if: failure() && steps.release_preflight.outputs.already_released != 'true'",
    );
  });

  it('enforces an explicit diagnostic artifact allowlist so raw screenshots cannot be uploaded', async () => {
    const [ciWorkflow, releaseWorkflow] = await Promise.all([
      readFile(join(workflowsDir, 'ci.yml'), 'utf8'),
      readFile(join(workflowsDir, 'android-release.yml'), 'utf8'),
    ]);

    expect(auditDiagnosticArtifactUploads(ciWorkflow, '.github/workflows/ci.yml')).toEqual([]);
    expect(
      auditDiagnosticArtifactUploads(releaseWorkflow, '.github/workflows/android-release.yml'),
    ).toEqual([]);

    const ciDiagStep = extractUploadArtifactSteps(ciWorkflow, '.github/workflows/ci.yml').find(
      (step) => step.artifactName === 'android-emulator-diagnostics',
    );
    const releaseDiagStep = extractUploadArtifactSteps(
      releaseWorkflow,
      '.github/workflows/android-release.yml',
    ).find((step) => step.artifactName === 'android-release-emulator-diagnostics');

    expect(ciDiagStep).toBeDefined();
    expect(releaseDiagStep).toBeDefined();

    for (const [step, dir] of [
      [ciDiagStep, '/tmp/runner/android-emulator-diagnostics'],
      [releaseDiagStep, '/tmp/runner/android-release-emulator-diagnostics'],
    ]) {
      const candidateFiles = [
        ...DIAGNOSTIC_ARTIFACT_ALLOWED_FILES.map((file) => `${dir}/${file}`),
        `${dir}/screencap.png`,
        `${dir}/screenshots/screencap.png`,
        `${dir}/capture.jpg`,
        `${dir}/frame.webp`,
        `${dir}/unredacted-dump.txt`,
      ];

      const uploaded = resolveUploadArtifactFiles(step.pathPatterns, candidateFiles, {
        'runner.temp': '/tmp/runner',
      });

      expect(uploaded).toEqual(
        [...DIAGNOSTIC_ARTIFACT_ALLOWED_FILES].sort().map((file) => `${dir}/${file}`),
      );
      expect(uploaded.some((file) => file.endsWith('.png'))).toBe(false);
      expect(uploaded).not.toContain(`${dir}/screencap.png`);
      expect(uploaded).not.toContain(`${dir}/screenshots/screencap.png`);
    }

    const wholeDirWorkflow = [
      'name: Unsafe directory upload',
      'jobs:',
      '  smoke:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Upload Android emulator diagnostics',
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with:',
      '          name: android-emulator-diagnostics',
      '          path: ${{ runner.temp }}/android-emulator-diagnostics',
    ].join('\n');
    expect(auditDiagnosticArtifactUploads(wholeDirWorkflow, 'ci.yml')).toEqual([
      expect.objectContaining({
        filePath: 'ci.yml',
        line: 7,
        reason: expect.stringContaining('must allowlist only'),
      }),
    ]);

    const rawPngWorkflow = [
      'name: Unsafe PNG upload',
      'jobs:',
      '  smoke:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Upload Android emulator diagnostics',
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with:',
      '          name: android-emulator-diagnostics',
      '          path: |',
      '            ${{ runner.temp }}/android-emulator-diagnostics/logcat.txt',
      '            ${{ runner.temp }}/android-emulator-diagnostics/screencap.png',
    ].join('\n');
    const pngViolations = auditDiagnosticArtifactUploads(rawPngWorkflow, 'ci.yml');
    expect(pngViolations.length).toBeGreaterThan(0);
    expect(pngViolations.map((item) => item.reason).join('\n')).toContain('screencap.png');

    const wildcardAndEnvWorkflow = [
      'name: Unsafe wildcard and opt-in env',
      'jobs:',
      '  smoke:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - name: Run journey',
      '        env:',
      "          ANDROID_DIAGNOSTICS_INCLUDE_SCREENSHOT: '1'",
      "          ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE: '1'",
      '        run: npm run android:journey',
      '      - name: Upload Android emulator diagnostics',
      '        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2',
      '        with:',
      '          name: android-emulator-diagnostics',
      '          path: ${{ runner.temp }}/android-emulator-diagnostics/*',
    ].join('\n');
    const wildcardViolations = auditDiagnosticArtifactUploads(wildcardAndEnvWorkflow, 'ci.yml');
    expect(wildcardViolations.map((item) => item.line)).toEqual([8, 9, 12]);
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
});
