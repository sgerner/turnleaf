import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const releaseWorkflowPath = join(repoRoot, '.github', 'workflows', 'android-release.yml');

const CURRENT_SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4';
const NEWER_MASTER_SHA = 'ffffffffffffffffffffffffffffffffffffffff';

function stripInlineComment(rawValue) {
  const trimmed = rawValue.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const quote = trimmed[0];
    const endQuote = trimmed.indexOf(quote, 1);
    if (endQuote !== -1) {
      return trimmed.slice(1, endQuote);
    }
  }
  const commentMatch = /^(.*?)\s+#.*$/.exec(trimmed);
  const clean = commentMatch ? commentMatch[1].trim() : trimmed;
  if (clean === 'true') return true;
  if (clean === 'false') return false;
  return clean;
}

function parseWorkflowYaml(source) {
  const lines = source.split(/\r?\n/);
  const root = { topLevelKeys: [], jobs: {} };

  let index = 0;

  function readBlockScalar(baseIndent, folded) {
    const blockLines = [];
    let contentIndent = null;

    while (index < lines.length) {
      const nextLine = lines[index];
      const nextTrimmed = nextLine.trim();
      if (!nextTrimmed) {
        blockLines.push('');
        index += 1;
        continue;
      }
      const nextIndent = /^\s*/.exec(nextLine)[0].length;
      if (nextIndent <= baseIndent) {
        break;
      }
      if (contentIndent === null) {
        contentIndent = nextIndent;
      }
      blockLines.push(nextLine.slice(contentIndent));
      index += 1;
    }

    while (blockLines.length > 0 && blockLines.at(-1) === '') {
      blockLines.pop();
    }

    if (folded) {
      return blockLines.map((line) => line.trim()).join(' ');
    }
    return `${blockLines.join('\n')}\n`;
  }

  function parseScalarOrBlock(rawRemainder, baseIndent) {
    const trimmed = rawRemainder.trim();
    if (trimmed === '|' || trimmed === '|-') {
      return readBlockScalar(baseIndent, false);
    }
    if (trimmed === '>' || trimmed === '>-') {
      return readBlockScalar(baseIndent, true);
    }
    return stripInlineComment(trimmed);
  }

  function parseSimpleMap(parentIndent) {
    const map = {};
    while (index < lines.length) {
      const line = lines[index];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        index += 1;
        continue;
      }
      const indent = /^\s*/.exec(line)[0].length;
      if (indent <= parentIndent) {
        break;
      }
      const match = /^([A-Za-z0-9_.-]+):(.*)$/.exec(trimmed);
      if (!match) {
        index += 1;
        continue;
      }
      index += 1;
      map[match[1]] = parseScalarOrBlock(match[2], indent);
    }
    return map;
  }

  function parseSteps(stepsIndent) {
    const steps = [];
    while (index < lines.length) {
      const line = lines[index];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        index += 1;
        continue;
      }
      const indent = /^\s*/.exec(line)[0].length;
      if (indent <= stepsIndent) {
        break;
      }
      if (!trimmed.startsWith('- ')) {
        index += 1;
        continue;
      }

      const stepIndent = indent;
      const step = {};
      const firstField = /^-\s+([A-Za-z0-9_.-]+):(.*)$/.exec(trimmed);
      index += 1;
      if (firstField) {
        step[firstField[1]] = parseScalarOrBlock(firstField[2], stepIndent + 2);
      }

      while (index < lines.length) {
        const propLine = lines[index];
        const propTrimmed = propLine.trim();
        if (!propTrimmed || propTrimmed.startsWith('#')) {
          index += 1;
          continue;
        }
        const propIndent = /^\s*/.exec(propLine)[0].length;
        if (propIndent <= stepIndent) {
          break;
        }
        const propMatch = /^([A-Za-z0-9_.-]+):(.*)$/.exec(propTrimmed);
        if (!propMatch) {
          index += 1;
          continue;
        }
        const [, propKey, propRest] = propMatch;
        index += 1;
        if (!propRest.trim() && (propKey === 'env' || propKey === 'with')) {
          step[propKey] = parseSimpleMap(propIndent);
        } else {
          step[propKey] = parseScalarOrBlock(propRest, propIndent);
        }
      }

      steps.push(step);
    }
    return steps;
  }

  function parseJob(jobIndent) {
    const job = { steps: [] };
    while (index < lines.length) {
      const line = lines[index];
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) {
        index += 1;
        continue;
      }
      const indent = /^\s*/.exec(line)[0].length;
      if (indent <= jobIndent) {
        break;
      }
      const match = /^([A-Za-z0-9_.-]+):(.*)$/.exec(trimmed);
      if (!match) {
        index += 1;
        continue;
      }
      const [, key, rest] = match;
      index += 1;
      if (key === 'steps') {
        job.steps = parseSteps(indent);
      } else if (!rest.trim() && ['concurrency', 'permissions', 'env', 'outputs'].includes(key)) {
        job[key] = parseSimpleMap(indent);
      } else {
        job[key] = parseScalarOrBlock(rest, indent);
      }
    }
    return job;
  }

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) {
      index += 1;
      continue;
    }
    const indent = /^\s*/.exec(line)[0].length;
    if (indent !== 0) {
      index += 1;
      continue;
    }
    const match = /^([A-Za-z0-9_.-]+):(.*)$/.exec(trimmed);
    if (!match) {
      index += 1;
      continue;
    }
    const [, key, rest] = match;
    root.topLevelKeys.push(key);
    index += 1;

    if (key === 'jobs') {
      while (index < lines.length) {
        const jobLine = lines[index];
        const jobTrimmed = jobLine.trim();
        if (!jobTrimmed || jobTrimmed.startsWith('#')) {
          index += 1;
          continue;
        }
        const jobIndent = /^\s*/.exec(jobLine)[0].length;
        if (jobIndent === 0) {
          break;
        }
        const jobMatch = /^([A-Za-z0-9_.-]+):$/.exec(jobTrimmed);
        if (!jobMatch) {
          index += 1;
          continue;
        }
        index += 1;
        root.jobs[jobMatch[1]] = parseJob(jobIndent);
      }
    } else if (!rest.trim() && (key === 'permissions' || key === 'concurrency')) {
      root[key] = parseSimpleMap(0);
    } else if (rest.trim()) {
      root[key] = parseScalarOrBlock(rest, 0);
    }
  }

  return root;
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

    const result = spawnSync('sh', ['-c', script], {
      encoding: 'utf8',
      env: {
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
      },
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
      rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
  });

  it('removes root concurrency and isolates build-release-apk and publish-github-release concurrency groups', () => {
    expect(workflow.topLevelKeys).not.toContain('concurrency');
    expect(workflow.concurrency).toBeUndefined();
    expect(workflow.permissions).toEqual({ contents: 'read' });

    const buildJob = workflow.jobs['build-release-apk'];
    const publishJob = workflow.jobs['publish-github-release'];

    expect(buildJob.concurrency).toEqual({
      group: 'android-apk-release',
      'cancel-in-progress': false,
    });
    expect(publishJob.concurrency).toEqual({
      group: 'android-apk-release-publish',
      'cancel-in-progress': false,
    });
    expect(buildJob.permissions).toEqual({
      contents: 'read',
      'id-token': 'write',
      attestations: 'write',
    });
    expect(publishJob.permissions).toEqual({
      contents: 'write',
      attestations: 'read',
    });
  });

  it('scopes triggers and job eligibility to SemVer tag pushes and manual workflow_dispatch', () => {
    expect(workflowSource).toContain("tags:\n      - 'v[0-9]+.[0-9]+.[0-9]+'");
    expect(workflowSource).toContain('workflow_dispatch:');
    expect(workflowSource).not.toContain('workflow_run:');

    const buildIf = workflow.jobs['build-release-apk'].if;
    expect(buildIf).toContain("github.event_name == 'workflow_dispatch'");
    expect(buildIf).toContain("github.event_name == 'push'");
    expect(buildIf).toContain("github.ref_type == 'tag'");
    expect(buildIf).toContain("startsWith(github.ref, 'refs/tags/v')");

    const publishIf = workflow.jobs['publish-github-release'].if;
    expect(publishIf).toBe(
      "needs.build-release-apk.outputs.already_released != 'true' && needs.build-release-apk.result == 'success' && needs.build-release-apk.outputs.should_publish == 'true'",
    );
  });

  it('gates intermediate, signing, artifact, and publish steps on revision guard outputs while keeping signing cleanup always()', () => {
    const buildJob = workflow.jobs['build-release-apk'];
    const publishJob = workflow.jobs['publish-github-release'];

    expect(buildJob.outputs.should_publish).toBe(
      "${{ steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true' && steps.confirm_current_before_signing.outputs.is_current == 'true' }}",
    );

    const stepByName = new Map(buildJob.steps.map((step) => [step.name, step]));
    expect(stepByName.get('Confirm release revision is current master')?.id).toBe(
      'confirm_current_master',
    );
    expect(stepByName.get('Confirm release revision is current master')?.if).toBeUndefined();
    expect(stepByName.get('Check for existing release')?.if).toBe(
      "steps.confirm_current_master.outputs.is_current == 'true'",
    );

    for (const stepName of [
      'Set up Node.js',
      'Set up Java',
      'Set up Android SDK',
      'Install dependencies',
      'Derive release version',
      'Finalize release notes',
      'Run release quality gates',
      'Build debug APK for manual release journey',
      'Run Android lint for manual release',
      'Enable emulator hardware acceleration',
      'Cache Android AVD snapshot',
      'Create AVD and generate snapshot for caching',
      'Verify manually dispatched revision with reading journey',
      'Confirm release revision is current before signing',
    ]) {
      expect(
        stepByName.get(stepName)?.if,
        `Expected ${stepName} to require confirm_current_master`,
      ).toContain(
        "steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true'",
      );
    }

    for (const manualStep of [
      'Build debug APK for manual release journey',
      'Run Android lint for manual release',
      'Verify manually dispatched revision with reading journey',
    ]) {
      expect(stepByName.get(manualStep)?.if).toContain("github.event_name == 'workflow_dispatch'");
    }

    expect(stepByName.get('Confirm release revision is current before signing')?.id).toBe(
      'confirm_current_before_signing',
    );

    for (const postSignGuardStep of [
      'Restore signing key',
      'Build signed release APK',
      'Smoke-test signed release APK',
      'Stage release artifacts and notes',
      'Attest release APK build provenance',
      'Upload release artifacts',
    ]) {
      expect(
        stepByName.get(postSignGuardStep)?.if,
        `Expected ${postSignGuardStep} to require confirm_current_before_signing`,
      ).toBe(
        "steps.confirm_current_master.outputs.is_current == 'true' && steps.release_preflight.outputs.already_released != 'true' && steps.confirm_current_before_signing.outputs.is_current == 'true'",
      );
    }

    expect(stepByName.get('Clean up signing files')?.if).toBe('always()');

    const publishStepByName = new Map(publishJob.steps.map((step) => [step.name, step]));
    expect(publishStepByName.get('Confirm release revision is still current master')?.id).toBe(
      'confirm_current_before_publish',
    );
    expect(publishStepByName.get('Publish GitHub release')?.if).toBe(
      "steps.confirm_current_before_publish.outputs.is_current == 'true'",
    );
  });

  it('marks is_current=true and exits 0 across all three guards when TESTED_REVISION matches current master', () => {
    const guards = [
      workflow.jobs['build-release-apk'].steps.find((step) => step.id === 'confirm_current_master'),
      workflow.jobs['build-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_signing',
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
      workflow.jobs['publish-github-release'].steps.find(
        (step) => step.id === 'confirm_current_before_publish',
      ),
    ];

    for (const guard of guards) {
      const supersededTagRun = runGuardScript(guard.run, {
        currentMasterStdout: `${NEWER_MASTER_SHA}\n`,
        eventName: 'push',
        githubRef: 'refs/tags/v0.4.0',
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

  it('exits with code 1 on non-master manual dispatches, empty or malformed CURRENT_MASTER values, and GitHub API failures', () => {
    const guards = [
      workflow.jobs['build-release-apk'].steps.find((step) => step.id === 'confirm_current_master'),
      workflow.jobs['build-release-apk'].steps.find(
        (step) => step.id === 'confirm_current_before_signing',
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
});
