import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { auditWorkflowContent, checkWorkflowPins } from './check-workflow-pins.mjs';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const releaseWorkflowPath = join(repoRoot, '.github', 'workflows', 'android-release.yml');

const CURRENT_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4';
const NEWER_MASTER_SHA = 'ffffffffffffffffffffffffffffffffffffffff';

const PRE_SIGNING_GUARD =
  "steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true'";
const POST_SIGNING_GUARD =
  "steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true' && steps.release_check.outputs.should_release == 'true' && steps.confirm_current_before_signing.outputs.is_current == 'true'";

function yamlAstNodeToJs(node) {
  if (!node) return undefined;

  if (node.type === 'plain') {
    if (node.value === 'true') return true;
    if (node.value === 'false') return false;
    return node.value;
  }

  if (node.type === 'quoteSingle' || node.type === 'quoteDouble') {
    return node.value;
  }

  if (node.type === 'blockFolded') {
    return String(node.value ?? '')
      .replace(/\s+/g, ' ')
      .trim();
  }

  if (node.type === 'blockLiteral') {
    const text = String(node.value ?? '');
    return text.endsWith('\n') ? text : `${text}\n`;
  }

  if (node.type === 'sequence' || node.type === 'flowSequence') {
    return (node.children ?? []).map((item) => yamlAstNodeToJs(item.children?.[0] ?? null));
  }

  if (node.type === 'mapping' || node.type === 'flowMapping') {
    const map = {};
    for (const item of node.children ?? []) {
      const keyNode = item.children?.[0]?.children?.[0] ?? null;
      const valueNode = item.children?.[1]?.children?.[0] ?? null;
      if (!keyNode || typeof keyNode.value !== 'string') continue;
      map[keyNode.value] = yamlAstNodeToJs(valueNode);
    }
    return map;
  }

  return node.value;
}

function parseWorkflowYaml(source) {
  const ast = parsers.yaml.parse(source);
  const documentNode = ast?.children?.[0];
  const bodyNode = documentNode?.children?.find((child) => child.type === 'documentBody');
  const rootNode = bodyNode?.children?.[0];
  const parsed = yamlAstNodeToJs(rootNode) ?? {};
  const topLevelKeys = (rootNode?.children ?? [])
    .map((item) => item.children?.[0]?.children?.[0]?.value)
    .filter((key) => typeof key === 'string');

  return {
    ...parsed,
    topLevelKeys,
  };
}

function validatePostSigningStepGating(buildJob) {
  const preSignIndex = buildJob.steps.findIndex(
    (step) => step.id === 'confirm_current_before_signing',
  );
  if (preSignIndex === -1) {
    return ['missing confirm_current_before_signing step'];
  }

  const issues = [];
  for (const step of buildJob.steps.slice(preSignIndex + 1)) {
    if (step.name === 'Clean up signing files') {
      if (step.if !== 'always()') {
        issues.push(`${step.name}: expected if === "always()", got "${step.if ?? '<unset>'}"`);
      }
      continue;
    }

    if (step.if !== POST_SIGNING_GUARD) {
      issues.push(
        `${step.name}: expected post-signing revision guard "${POST_SIGNING_GUARD}", got "${step.if ?? '<unset>'}"`,
      );
    }
  }
  return issues;
}

describe('android-release.yml concurrency scoping and superseded revision skips', () => {
  const workflowSource = readFileSync(releaseWorkflowPath, 'utf8');
  const workflow = parseWorkflowYaml(workflowSource);
  const tempDirs = [];

  function createTempDir() {
    const dir = mkdtempSync(join(tmpdir(), 'turnleaf-android-release-wf-'));
    tempDirs.push(dir);
    return dir;
  }

  function runGuardScript(
    script,
    {
      currentMasterStdout = `${CURRENT_SHA}\n`,
      ghExitCode = 0,
      ghStderr = '',
      eventName = 'push',
      githubRef = 'refs/tags/v0.4.0',
      githubRefType,
      testedRevision = CURRENT_SHA,
      repository = 'sgerner/turnleaf',
    } = {},
  ) {
    const dir = createTempDir();
    const binDir = join(dir, 'bin');
    const outputFile = join(dir, 'github-output.txt');
    const argsLogFile = join(dir, 'gh-args.txt');
    const ghPath = join(binDir, 'gh');

    mkdirSync(binDir, { recursive: true });
    writeFileSync(outputFile, '', 'utf8');
    writeFileSync(
      ghPath,
      [
        '#!/usr/bin/env sh',
        'printf "%s\\n" "$*" >> "$FAKE_GH_ARGS_LOG"',
        'if [ "${FAKE_GH_EXIT_CODE:-0}" -ne 0 ]; then',
        '  printf "%s" "${FAKE_GH_STDERR:-}" >&2',
        '  exit "${FAKE_GH_EXIT_CODE}"',
        'fi',
        'printf "%s" "${FAKE_GH_STDOUT:-}"',
        '',
      ].join('\n'),
      'utf8',
    );
    chmodSync(ghPath, 0o755);

    const env = {
      PATH: `${binDir}:${process.env.PATH ?? '/usr/bin:/bin'}`,
      GH_TOKEN: 'test-token',
      GITHUB_REPOSITORY: repository,
      GITHUB_EVENT_NAME: eventName,
      GITHUB_REF: githubRef,
      GITHUB_OUTPUT: outputFile,
      TESTED_REVISION: testedRevision,
      FAKE_GH_STDOUT: currentMasterStdout,
      FAKE_GH_STDERR: ghStderr,
      FAKE_GH_EXIT_CODE: String(ghExitCode),
      FAKE_GH_ARGS_LOG: argsLogFile,
    };
    if (githubRefType !== undefined) {
      env.GITHUB_REF_TYPE = githubRefType;
    }

    const result = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env,
    });

    const ghCalls = readOptionalFile(argsLogFile)
      .split('\n')
      .filter((line) => line.length > 0);

    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      githubOutput: readFileSync(outputFile, 'utf8'),
      ghCalls,
    };
  }

  function readOptionalFile(targetPath) {
    try {
      return readFileSync(targetPath, 'utf8');
    } catch {
      return '';
    }
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      rmSync(tempDirs.length > 0 ? tempDirs.pop() : '', { recursive: true, force: true });
    }
  });

  it('passes Prettier YAML AST parsing and repository workflow SHA pin checks', async () => {
    const singleAudit = auditWorkflowContent(
      workflowSource,
      '.github/workflows/android-release.yml',
    );
    expect(singleAudit.checkedCount).toBe(15);
    expect(singleAudit.violations).toEqual([]);

    const repoPinCheck = await checkWorkflowPins();
    expect(repoPinCheck.ok).toBe(true);
    expect(repoPinCheck.violations).toEqual([]);
  });

  it('removes root concurrency and isolates build-release-apk, attest-release-apk, and publish-github-release concurrency groups and permissions', () => {
    expect(workflow.topLevelKeys).not.toContain('concurrency');
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.permissions).toEqual({ contents: 'read' });

    const buildJob = workflow.jobs['build-release-apk'];
    const attestJob = workflow.jobs['attest-release-apk'];
    const publishJob = workflow.jobs['publish-github-release'];

    expect(buildJob.concurrency).toEqual({
      group: 'android-apk-release',
      'cancel-in-progress': false,
    });
    expect(attestJob.concurrency).toEqual({
      group: 'android-apk-release-attest',
      'cancel-in-progress': false,
    });
    expect(publishJob.concurrency).toEqual({
      group: 'android-apk-release-publish',
      'cancel-in-progress': false,
    });
    expect(buildJob.environment).toBe('android-release');
    expect(attestJob.environment).toBeUndefined();
    expect(publishJob.environment).toBeUndefined();
    expect(buildJob.permissions).toEqual({
      contents: 'read',
    });
    expect(attestJob.permissions).toEqual({
      contents: 'read',
      'id-token': 'write',
      attestations: 'write',
    });
    expect(publishJob.permissions).toEqual({
      contents: 'write',
      attestations: 'read',
    });
  });

  it('enforces master workflow_dispatch and SemVer tag push guards ahead of all three job concurrency queues', () => {
    expect(workflow.on).toEqual({
      push: {
        tags: ['v[0-9]+.[0-9]+.[0-9]+'],
      },
      workflow_dispatch: undefined,
    });
    expect(workflowSource).not.toContain('workflow_run:');

    const buildIf = workflow.jobs['build-release-apk'].if;
    expect(buildIf).toBe(
      "(github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master') || (github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v'))",
    );

    const attestIf = workflow.jobs['attest-release-apk'].if;
    expect(attestIf).toBe(
      "needs.build-release-apk.outputs.already_released != 'true' && needs.build-release-apk.result == 'success' && needs.build-release-apk.outputs.should_publish == 'true' && needs.build-release-apk.outputs.should_release == 'true' && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master') || (github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v')))",
    );

    const publishIf = workflow.jobs['publish-github-release'].if;
    expect(publishIf).toBe(
      "needs.build-release-apk.outputs.already_released != 'true' && needs.build-release-apk.result == 'success' && needs.build-release-apk.outputs.should_publish == 'true' && needs.build-release-apk.outputs.should_release == 'true' && needs.attest-release-apk.result == 'success' && needs.attest-release-apk.outputs.should_publish == 'true' && ((github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/master') || (github.event_name == 'push' && github.ref_type == 'tag' && startsWith(github.ref, 'refs/tags/v')))",
    );
  });

  it('gates intermediate, signing, provenance, artifact, and publish steps on revision guard outputs while keeping signing cleanup always()', () => {
    const buildJob = workflow.jobs['build-release-apk'];
    const attestJob = workflow.jobs['attest-release-apk'];
    const publishJob = workflow.jobs['publish-github-release'];

    expect(buildJob.outputs).toMatchObject({
      already_released: '${{ steps.release_preflight.outputs.already_released }}',
      should_publish: `\${{ ${POST_SIGNING_GUARD} }}`,
      release_tag: '${{ steps.release_version.outputs.release_tag }}',
      version_base: '${{ steps.release_version.outputs.version_base }}',
      tested_revision: '${{ steps.release_version.outputs.tested_revision }}',
      apk_sha256: '${{ steps.stage_release.outputs.apk_sha256 }}',
      notes_sha256: '${{ steps.stage_release.outputs.notes_sha256 }}',
      min_sdk_version: '${{ steps.stage_release.outputs.min_sdk_version }}',
    });
    expect(buildJob.outputs.bundle_sha256).toBeUndefined();
    expect(attestJob.outputs).toEqual({
      should_publish:
        "${{ steps.confirm_current_before_attestation.outputs.is_current == 'true' }}",
      bundle_sha256: '${{ steps.stage_bundle.outputs.bundle_sha256 }}',
    });
    expect(publishJob.needs).toEqual(['build-release-apk', 'attest-release-apk']);

    const stepByName = new Map(buildJob.steps.map((step) => [step.name, step]));
    const confirmMasterIndex = buildJob.steps.findIndex(
      (step) => step.id === 'confirm_current_master',
    );
    const preflightIndex = buildJob.steps.findIndex((step) => step.id === 'release_preflight');
    const preSignIndex = buildJob.steps.findIndex(
      (step) => step.id === 'confirm_current_before_signing',
    );

    expect(confirmMasterIndex).toBe(1);
    expect(preflightIndex).toBe(2);
    expect(preSignIndex).toBeGreaterThan(preflightIndex);

    expect(stepByName.get('Confirm release revision is current master')?.if).toBeUndefined();
    expect(stepByName.get('Check for existing release')?.if).toBe(
      "steps.confirm_current_master.outputs.is_current == 'true'",
    );

    for (const step of buildJob.steps.slice(preflightIndex + 1, preSignIndex + 1)) {
      expect(step.if, `Expected ${step.name} to require confirm_current_master`).toContain(
        PRE_SIGNING_GUARD,
      );
    }

    const verifyStepIndex = buildJob.steps.findIndex(
      (step) => step.name === 'Run release quality gates',
    );
    const androidTestStepIndex = buildJob.steps.findIndex(
      (step) => step.name === 'Run Android unit tests',
    );
    expect(verifyStepIndex).toBeGreaterThan(-1);
    expect(androidTestStepIndex).toBe(verifyStepIndex + 1);
    expect(androidTestStepIndex).toBeLessThan(preSignIndex);
    expect(stepByName.get('Run Android unit tests')).toMatchObject({
      if: `${PRE_SIGNING_GUARD} && steps.release_check.outputs.should_release == 'true'`,
      env: {
        TURNLEAF_REUSE_WEB_BUILD: 'true',
      },
      run: 'npm run android:test',
    });

    for (const manualStep of [
      'Build debug APK for manual release journey',
      'Run Android lint for manual release',
      'Verify manually dispatched revision with reading journey',
    ]) {
      expect(stepByName.get(manualStep)?.if).toContain("github.event_name == 'workflow_dispatch'");
    }

    for (const expectedPostSignStep of [
      'Restore signing key',
      'Build signed release APK',
      'Verify Android Capacitor sync and manifests',
      'Smoke-test signed release APK',
      'Stage release artifacts and notes',
      'Upload staged release artifacts',
    ]) {
      expect(stepByName.has(expectedPostSignStep), `Missing ${expectedPostSignStep}`).toBe(true);
    }

    expect(validatePostSigningStepGating(buildJob)).toEqual([]);

    const attestStepByName = new Map(attestJob.steps.map((step) => [step.name, step]));
    expect(attestStepByName.get('Attest release APK build provenance')?.id).toBe('attest_apk');
    const attestConfirmIndex = attestJob.steps.findIndex(
      (step) => step.id === 'confirm_current_before_attestation',
    );
    expect(attestConfirmIndex).toBe(2);
    for (const step of attestJob.steps.slice(attestConfirmIndex + 1)) {
      expect(step.if, `Expected ${step.name} to require confirm_current_before_attestation`).toBe(
        "steps.confirm_current_before_attestation.outputs.is_current == 'true'",
      );
    }

    // Ensure post-signing steps in build-release-apk must carry POST_SIGNING_GUARD
    const unguardedBundleStepJob = {
      ...buildJob,
      steps: [
        ...buildJob.steps.slice(0, -1),
        {
          name: 'Extra post-sign step',
          if: "steps.release_preflight.outputs.already_released != 'true'",
        },
        buildJob.steps.at(-1),
      ],
    };
    expect(validatePostSigningStepGating(unguardedBundleStepJob)).toEqual([
      expect.stringContaining('Extra post-sign step'),
    ]);

    const guardedBundleStepJob = {
      ...buildJob,
      steps: [
        ...buildJob.steps.slice(0, -1),
        {
          name: 'Extra post-sign step',
          if: POST_SIGNING_GUARD,
        },
        buildJob.steps.at(-1),
      ],
    };
    expect(validatePostSigningStepGating(guardedBundleStepJob)).toEqual([]);

    const publishConfirmIndex = publishJob.steps.findIndex(
      (step) => step.id === 'confirm_current_before_publish',
    );
    const verifyProvenanceIndex = publishJob.steps.findIndex(
      (step) => step.name === 'Verify release provenance',
    );
    const verifyAttestationIndex = publishJob.steps.findIndex(
      (step) => step.name === 'Verify APK provenance attestation',
    );
    expect(verifyProvenanceIndex).toBeGreaterThan(-1);
    expect(verifyAttestationIndex).toBeGreaterThan(verifyProvenanceIndex);
    expect(publishConfirmIndex).toBeGreaterThan(verifyAttestationIndex);

    for (const step of publishJob.steps.slice(publishConfirmIndex + 1)) {
      expect(step.if, `Expected ${step.name} to require confirm_current_before_publish`).toBe(
        "steps.confirm_current_before_publish.outputs.is_current == 'true'",
      );
    }

    const publishReleaseStep = publishJob.steps.find(
      (step) => step.name === 'Publish GitHub release',
    );
    expect(publishReleaseStep).toMatchObject({
      if: "steps.confirm_current_before_publish.outputs.is_current == 'true'",
      env: {
        GH_TOKEN: '${{ github.token }}',
        RELEASE_TAG: '${{ needs.build-release-apk.outputs.release_tag }}',
        VERSION_BASE: '${{ needs.build-release-apk.outputs.version_base }}',
        TESTED_REVISION: '${{ needs.build-release-apk.outputs.tested_revision }}',
        EXPECTED_APK_SHA256: '${{ needs.build-release-apk.outputs.apk_sha256 }}',
        EXPECTED_BUNDLE_SHA256: '${{ needs.attest-release-apk.outputs.bundle_sha256 }}',
        EXPECTED_NOTES_SHA256: '${{ needs.build-release-apk.outputs.notes_sha256 }}',
      },
      run: 'node scripts/github-release.mjs publish',
    });
  });

  it('marks is_current=true and exits 0 across all four guards when TESTED_REVISION matches current master', () => {
    const guards = [
      workflow.jobs['build-release-apk'].steps.find((step) => step.id === 'confirm_current_master'),
      workflow.jobs['build-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_signing',
      ),
      workflow.jobs['attest-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_attestation',
      ),
      workflow.jobs['publish-github-release'].steps.find(
        (step) => step.id === 'confirm_current_before_publish',
      ),
    ];

    for (const guard of guards) {
      expect(guard?.run).toBeTruthy();

      const tagRun = runGuardScript(guard.run, {
        eventName: 'push',
        githubRef: 'refs/tags/v0.4.0',
        githubRefType: 'tag',
      });
      expect(tagRun.status).toBe(0);
      expect(tagRun.githubOutput).toBe('is_current=true\n');
      expect(tagRun.stdout).not.toContain('::notice::');
      expect(tagRun.ghCalls).toEqual([
        'api repos/sgerner/turnleaf/git/ref/heads/master --jq .object.sha',
      ]);

      const dispatchMasterRun = runGuardScript(guard.run, {
        eventName: 'workflow_dispatch',
        githubRef: 'refs/heads/master',
      });
      expect(dispatchMasterRun.status).toBe(0);
      expect(dispatchMasterRun.githubOutput).toBe('is_current=true\n');
      expect(dispatchMasterRun.stdout).not.toContain('::notice::');
    }
  });

  it('cleanly skips with exit 0, is_current=false, and ::notice:: when master has moved past TESTED_REVISION', () => {
    const guards = [
      workflow.jobs['build-release-apk'].steps.find((step) => step.id === 'confirm_current_master'),
      workflow.jobs['build-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_signing',
      ),
      workflow.jobs['attest-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_attestation',
      ),
      workflow.jobs['publish-github-release'].steps.find(
        (step) => step.id === 'confirm_current_before_publish',
      ),
    ];

    for (const guard of guards) {
      const supersededTagRun = runGuardScript(guard.run, {
        currentMasterStdout: `${NEWER_MASTER_SHA}\n`,
        eventName: 'push',
        githubRef: 'refs/tags/v0.4.0',
        githubRefType: 'tag',
        testedRevision: CURRENT_SHA,
      });
      expect(supersededTagRun.status).toBe(0);
      expect(supersededTagRun.githubOutput).toBe('is_current=false\n');
      expect(supersededTagRun.stdout).toContain('::notice::');
      expect(supersededTagRun.stdout).toContain(CURRENT_SHA);
      expect(supersededTagRun.stdout).toContain(NEWER_MASTER_SHA);

      const supersededDispatchRun = runGuardScript(guard.run, {
        currentMasterStdout: `${NEWER_MASTER_SHA}\n`,
        eventName: 'workflow_dispatch',
        githubRef: 'refs/heads/master',
        testedRevision: CURRENT_SHA,
      });
      expect(supersededDispatchRun.status).toBe(0);
      expect(supersededDispatchRun.githubOutput).toBe('is_current=false\n');
      expect(supersededDispatchRun.stdout).toContain('::notice::');
    }
  });

  it('exits with code 1 on non-master dispatches, non-SemVer tag pushes, unsupported triggers, malformed SHAs, and API failures', () => {
    const guards = [
      workflow.jobs['build-release-apk'].steps.find((step) => step.id === 'confirm_current_master'),
      workflow.jobs['build-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_signing',
      ),
      workflow.jobs['attest-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_attestation',
      ),
      workflow.jobs['publish-github-release'].steps.find(
        (step) => step.id === 'confirm_current_before_publish',
      ),
    ];

    for (const guard of guards) {
      const nonMasterDispatch = runGuardScript(guard.run, {
        eventName: 'workflow_dispatch',
        githubRef: 'refs/heads/feature/custom-branch',
      });
      expect(nonMasterDispatch.status).toBe(1);
      expect(nonMasterDispatch.stderr).toContain('refs/heads/master');
      expect(nonMasterDispatch.githubOutput).toBe('');
      expect(nonMasterDispatch.ghCalls).toEqual([]);

      const branchPush = runGuardScript(guard.run, {
        eventName: 'push',
        githubRef: 'refs/heads/master',
        githubRefType: 'branch',
      });
      expect(branchPush.status).toBe(1);
      expect(branchPush.stderr).toContain('tag refs');
      expect(branchPush.githubOutput).toBe('');
      expect(branchPush.ghCalls).toEqual([]);

      const prereleaseTagPush = runGuardScript(guard.run, {
        eventName: 'push',
        githubRef: 'refs/tags/v0.4.0-rc.1',
        githubRefType: 'tag',
      });
      expect(prereleaseTagPush.status).toBe(1);
      expect(prereleaseTagPush.stderr).toContain('refs/tags/vX.Y.Z');
      expect(prereleaseTagPush.githubOutput).toBe('');
      expect(prereleaseTagPush.ghCalls).toEqual([]);

      const unsupportedEvent = runGuardScript(guard.run, {
        eventName: 'pull_request',
        githubRef: 'refs/pull/385/merge',
      });
      expect(unsupportedEvent.status).toBe(1);
      expect(unsupportedEvent.stderr).toContain('Unsupported release trigger');
      expect(unsupportedEvent.githubOutput).toBe('');
      expect(unsupportedEvent.ghCalls).toEqual([]);

      const emptyMaster = runGuardScript(guard.run, {
        currentMasterStdout: '',
      });
      expect(emptyMaster.status).toBe(1);
      expect(emptyMaster.stderr).toContain('Unable to read current master SHA');
      expect(emptyMaster.githubOutput).toBe('');

      const nullMaster = runGuardScript(guard.run, {
        currentMasterStdout: 'null\n',
      });
      expect(nullMaster.status).toBe(1);
      expect(nullMaster.stderr).toContain('Unable to read current master SHA');
      expect(nullMaster.githubOutput).toBe('');

      const missingRevision = runGuardScript(guard.run, {
        testedRevision: '',
      });
      expect(missingRevision.status).toBe(1);
      expect(missingRevision.stderr).toContain('TESTED_REVISION');
      expect(missingRevision.githubOutput).toBe('');

      const apiFailure = runGuardScript(guard.run, {
        ghExitCode: 1,
        ghStderr: 'HTTP 503 Service Unavailable',
      });
      expect(apiFailure.status).toBe(1);
      expect(apiFailure.stderr).toContain('HTTP 503 Service Unavailable');
      expect(apiFailure.githubOutput).toBe('');
    }
  });

  it('executes attest-release-apk staged artifact verification and bundle staging shell logic', () => {
    const attestJob = workflow.jobs['attest-release-apk'];
    const verifyStagedStep = attestJob.steps.find(
      (step) => step.name === 'Verify staged release artifacts',
    );
    const stageBundleStep = attestJob.steps.find((step) => step.id === 'stage_bundle');
    expect(verifyStagedStep?.run).toBeTruthy();
    expect(stageBundleStep?.run).toBeTruthy();

    function setupStagedPayload() {
      const dir = createTempDir();
      const payloadDir = join(dir, 'release-payload');
      mkdirSync(payloadDir, { recursive: true });
      const apkContent = Buffer.from('signed-release-apk-bytes');
      const apkSha256 = createHash('sha256').update(apkContent).digest('hex');
      const notesContent = `## v0.4.0\n\n- feat: release\n\nTested revision: \`${CURRENT_SHA}\`\n`;
      const notesSha256 = createHash('sha256').update(notesContent, 'utf8').digest('hex');

      writeFileSync(join(payloadDir, 'app-release.apk'), apkContent);
      writeFileSync(
        join(payloadDir, 'app-release.apk.sha256'),
        `${apkSha256}  app-release.apk\n`,
        'utf8',
      );
      writeFileSync(join(payloadDir, 'turnleaf-release-notes.md'), notesContent, 'utf8');
      writeFileSync(join(payloadDir, 'tested-revision.txt'), `${CURRENT_SHA}\n`, 'utf8');

      return { dir, payloadDir, apkSha256, notesSha256 };
    }

    const valid = setupStagedPayload();
    const okRun = spawnSync('sh', ['-c', verifyStagedStep.run], {
      cwd: valid.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GITHUB_SHA: CURRENT_SHA,
        TESTED_REVISION: CURRENT_SHA,
        EXPECTED_APK_SHA256: valid.apkSha256,
        EXPECTED_NOTES_SHA256: valid.notesSha256,
      },
    });
    expect(okRun.status).toBe(0);

    // Mismatched GITHUB_SHA is rejected
    const wrongGithubSha = spawnSync('sh', ['-c', verifyStagedStep.run], {
      cwd: valid.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GITHUB_SHA: NEWER_MASTER_SHA,
        TESTED_REVISION: CURRENT_SHA,
        EXPECTED_APK_SHA256: valid.apkSha256,
        EXPECTED_NOTES_SHA256: valid.notesSha256,
      },
    });
    expect(wrongGithubSha.status).toBe(1);
    expect(wrongGithubSha.stderr).toContain('GITHUB_SHA');

    // Tampered APK bytes fail verification
    const tamperedApk = setupStagedPayload();
    writeFileSync(join(tamperedApk.payloadDir, 'app-release.apk'), 'tampered-apk');
    const tamperedApkRun = spawnSync('sh', ['-c', verifyStagedStep.run], {
      cwd: tamperedApk.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GITHUB_SHA: CURRENT_SHA,
        TESTED_REVISION: CURRENT_SHA,
        EXPECTED_APK_SHA256: tamperedApk.apkSha256,
        EXPECTED_NOTES_SHA256: tamperedApk.notesSha256,
      },
    });
    expect(tamperedApkRun.status).toBe(1);

    // Tampered release notes fail verification
    const tamperedNotes = setupStagedPayload();
    writeFileSync(
      join(tamperedNotes.payloadDir, 'turnleaf-release-notes.md'),
      `## v0.4.0\n\n- feat: tampered\n\nTested revision: \`${CURRENT_SHA}\`\n`,
      'utf8',
    );
    const tamperedNotesRun = spawnSync('sh', ['-c', verifyStagedStep.run], {
      cwd: tamperedNotes.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GITHUB_SHA: CURRENT_SHA,
        TESTED_REVISION: CURRENT_SHA,
        EXPECTED_APK_SHA256: tamperedNotes.apkSha256,
        EXPECTED_NOTES_SHA256: tamperedNotes.notesSha256,
      },
    });
    expect(tamperedNotesRun.status).toBe(1);
    expect(tamperedNotesRun.stderr).toContain('Release notes SHA-256 digest mismatch');

    // Tampered tested-revision.txt fails verification
    const tamperedRevision = setupStagedPayload();
    writeFileSync(
      join(tamperedRevision.payloadDir, 'tested-revision.txt'),
      `${NEWER_MASTER_SHA}\n`,
      'utf8',
    );
    const tamperedRevisionRun = spawnSync('sh', ['-c', verifyStagedStep.run], {
      cwd: tamperedRevision.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        GITHUB_SHA: CURRENT_SHA,
        TESTED_REVISION: CURRENT_SHA,
        EXPECTED_APK_SHA256: tamperedRevision.apkSha256,
        EXPECTED_NOTES_SHA256: tamperedRevision.notesSha256,
      },
    });
    expect(tamperedRevisionRun.status).toBe(1);

    // Bundle staging writes app-release.apk.intoto.jsonl and emits bundle_sha256
    const bundleSourcePath = join(valid.dir, 'generated-bundle.intoto.jsonl');
    const bundleContent = '{"mediaType":"application/vnd.dev.sigstore.bundle.v0.3+json"}\n';
    const expectedBundleSha = createHash('sha256').update(bundleContent, 'utf8').digest('hex');
    const githubOutputPath = join(valid.dir, 'github-output.txt');
    writeFileSync(bundleSourcePath, bundleContent, 'utf8');
    writeFileSync(githubOutputPath, '', 'utf8');

    const stageOk = spawnSync('sh', ['-c', stageBundleStep.run], {
      cwd: valid.dir,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        BUNDLE_PATH: bundleSourcePath,
        GITHUB_OUTPUT: githubOutputPath,
      },
    });
    expect(stageOk.status).toBe(0);
    expect(readFileSync(join(valid.payloadDir, 'app-release.apk.intoto.jsonl'), 'utf8')).toBe(
      bundleContent,
    );
    expect(readFileSync(githubOutputPath, 'utf8')).toBe(`bundle_sha256=${expectedBundleSha}\n`);
  });

  it('decodes ANDROID_KEYSTORE_BASE64 strictly with base64 --decode and rejects corrupted or URL-safe Base64 inputs', () => {
    const buildJob = workflow.jobs['build-release-apk'];
    const restoreStep = buildJob.steps.find((step) => step.name === 'Restore signing key');
    const cleanupStep = buildJob.steps.find((step) => step.name === 'Clean up signing files');

    expect(restoreStep?.run).toBeTruthy();
    expect(restoreStep.run).toContain('base64 --decode');
    expect(restoreStep.run).not.toContain('--ignore-garbage');
    expect(restoreStep.run).not.toMatch(/\bbase64\b[^\n]*(?:\s-i\b|\s-[A-Za-z]*i[A-Za-z]*\b)/);
    expect(cleanupStep?.if).toBe('always()');
    expect(cleanupStep?.run).toContain('shred -u');

    const runRestore = (keystoreBase64) => {
      const runnerTemp = createTempDir();
      const result = spawnSync('sh', ['-c', restoreStep.run], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          RUNNER_TEMP: runnerTemp,
          ANDROID_KEYSTORE_BASE64: keystoreBase64,
        },
      });
      return {
        ...result,
        keystorePath: join(runnerTemp, 'turnleaf-release.jks'),
      };
    };

    // Valid standard Base64 succeeds and writes 0600 keystore bytes
    const rawKeystore = Buffer.from([0xfe, 0xed, 0xfe, 0xed, 0x00, 0x00, 0x00, 0x02]);
    const validRun = runRestore(rawKeystore.toString('base64'));
    expect(validRun.status).toBe(0);
    expect(readFileSync(validRun.keystorePath)).toEqual(rawKeystore);
    expect(statSync(validRun.keystorePath).mode & 0o777).toBe(0o600);

    // Corrupted Base64 fails before Gradle runs
    const corruptedRun = runRestore('!!!not-valid-base64!!!');
    expect(corruptedRun.status).not.toBe(0);

    // URL-safe Base64 (- and _) fails strict base64 --decode
    const urlSafeBytes = Buffer.from([0xfb, 0xff, 0xbf, 0xfe]);
    const urlSafeBase64 = urlSafeBytes.toString('base64url');
    expect(urlSafeBase64).toMatch(/[-_]/);
    const urlSafeRun = runRestore(urlSafeBase64);
    expect(urlSafeRun.status).not.toBe(0);

    // Empty secret fails explicitly
    const emptyRun = runRestore('');
    expect(emptyRun.status).toBe(1);
    expect(emptyRun.stderr).toContain('Missing ANDROID_KEYSTORE_BASE64 secret');
  });
});
