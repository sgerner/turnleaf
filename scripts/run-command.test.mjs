import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { runCommand } from './run-command.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function evaluateCodeqlEvent({
  workflow = 'CodeQL',
  eventName,
  action = undefined,
  prNumber = undefined,
  baseRefFrom = undefined,
  runId = 9001,
}) {
  const nonBaseEdited = action === 'edited' && !baseRefFrom;
  const groupSuffix = (eventName === 'pull_request' && !nonBaseEdited && prNumber) || runId;
  const group = `${workflow}-${groupSuffix}`;
  const cancelInProgress = eventName === 'pull_request' && !nonBaseEdited;
  const shouldAnalyze = action !== 'closed' && (eventName !== 'pull_request' || !nonBaseEdited);

  return { group, cancelInProgress, shouldAnalyze };
}

describe('runCommand', () => {
  it('resolves on exit code 0 and keeps timeoutMs optional', async () => {
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    });

    await expect(
      runCommand('cap', ['open', 'android'], {
        cwd: '/repo',
        label: 'Capacitor open',
        spawnImpl,
      }),
    ).resolves.toBeUndefined();

    expect(spawnImpl).toHaveBeenCalledWith('cap', ['open', 'android'], {
      cwd: '/repo',
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  });

  it('clears the timeout timer when the child exits cleanly before timeoutMs', async () => {
    const killSpy = vi.fn();
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = killSpy;
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    });

    await expect(
      runCommand('npm', ['run', 'build'], {
        label: 'npm run build',
        spawnImpl,
        timeoutMs: 60_000,
      }),
    ).resolves.toBeUndefined();

    expect(killSpy).not.toHaveBeenCalled();
  });

  it('preserves exit codes and terminating signals when failing before timeoutMs', async () => {
    const exitSpawn = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => child.emit('exit', 3, null));
      return child;
    });

    await expect(
      runCommand('./gradlew', ['assembleDebug'], {
        label: './gradlew assembleDebug',
        spawnImpl: exitSpawn,
        timeoutMs: 60_000,
      }),
    ).rejects.toMatchObject({
      message: './gradlew assembleDebug exited with code 3',
      exitCode: 3,
    });

    const signalSpawn = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => child.emit('exit', null, 'SIGINT'));
      return child;
    });

    await expect(
      runCommand('./gradlew', ['assembleDebug'], {
        label: './gradlew assembleDebug',
        spawnImpl: signalSpawn,
        timeoutMs: 60_000,
      }),
    ).rejects.toMatchObject({
      message: './gradlew assembleDebug terminated by SIGINT',
      exitCode: 1,
    });
  });

  it('rejects non-positive or non-finite timeoutMs values without spawning', async () => {
    const spawnImpl = vi.fn();

    for (const invalidTimeout of [0, -25, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
      await expect(
        runCommand('npm', ['audit'], {
          label: 'npm audit',
          spawnImpl,
          timeoutMs: invalidTimeout,
        }),
      ).rejects.toThrow(RangeError);
    }

    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('sends SIGTERM when timeoutMs elapses and rejects with ETIMEDOUT', async () => {
    const killSignals = [];
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn((signal) => {
        killSignals.push(signal);
        queueMicrotask(() => child.emit('exit', null, signal));
      });
      return child;
    });

    await expect(
      runCommand('npm', ['audit'], {
        label: 'npm audit production dependencies',
        spawnImpl,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({
      message: 'npm audit production dependencies timed out after 20ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });

    expect(killSignals).toEqual(['SIGTERM']);
  });

  it('escalates to SIGKILL after killGraceMs when a hung child ignores SIGTERM', async () => {
    const killSignals = [];
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn((signal) => {
        killSignals.push(signal);
        if (signal === 'SIGKILL') {
          queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
        }
      });
      return child;
    });

    await expect(
      runCommand('./gradlew', ['assembleDebug'], {
        label: './gradlew assembleDebug',
        spawnImpl,
        timeoutMs: 20,
        killGraceMs: 20,
      }),
    ).rejects.toMatchObject({
      message: './gradlew assembleDebug timed out after 20ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });

    expect(killSignals).toEqual(['SIGTERM', 'SIGKILL']);

    await expect(
      runCommand(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
        {
          label: 'hung node child',
          timeoutMs: 40,
          killGraceMs: 40,
        },
      ),
    ).rejects.toMatchObject({
      message: 'hung node child timed out after 40ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });
  });
});

describe('workflow concurrency, timeout-minutes, and PR retarget/edit guards', () => {
  it('aligns retarget-aware edited and closed PR gating across ci.yml, codeql.yml, and dependency-review.yml', async () => {
    const [ciYaml, codeqlYaml, depReviewYaml] = await Promise.all([
      readFile(join(projectRoot, '.github', 'workflows', 'ci.yml'), 'utf8'),
      readFile(join(projectRoot, '.github', 'workflows', 'codeql.yml'), 'utf8'),
      readFile(join(projectRoot, '.github', 'workflows', 'dependency-review.yml'), 'utf8'),
    ]);

    expect(codeqlYaml).not.toMatch(/^\s*-\s*main\s*$/m);
    expect(codeqlYaml).toMatch(
      /push:\s*\n\s*branches:\s*\n\s*-\s*master\s*\n\s*pull_request:\s*\n\s*branches:\s*\n\s*-\s*master\s*\n\s*types:\s*\n\s*-\s*opened\s*\n\s*-\s*synchronize\s*\n\s*-\s*reopened\s*\n\s*-\s*edited\s*\n\s*-\s*closed/,
    );
    expect(ciYaml).toMatch(
      /pull_request:\s*\n\s*types:\s*\n\s*-\s*opened\s*\n\s*-\s*synchronize\s*\n\s*-\s*reopened\s*\n\s*-\s*edited\s*\n\s*-\s*closed/,
    );
    expect(depReviewYaml).toMatch(
      /pull_request:\s*\n\s*types:\s*\n\s*-\s*opened\s*\n\s*-\s*synchronize\s*\n\s*-\s*reopened\s*\n\s*-\s*edited\s*\n\s*-\s*closed/,
    );

    const expectedConcurrencyGroup =
      "group: ${{ github.workflow }}-${{ (github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) && github.event.pull_request.number) || github.run_id }}";
    const expectedCancelInProgress =
      "cancel-in-progress: ${{ github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) }}";

    for (const prWorkflowYaml of [ciYaml, codeqlYaml, depReviewYaml]) {
      expect(prWorkflowYaml).toContain(expectedConcurrencyGroup);
      expect(prWorkflowYaml).toContain(expectedCancelInProgress);
      expect(prWorkflowYaml).toContain('github.event.changes.base.ref.from');
    }

    expect(codeqlYaml).toContain('timeout-minutes: 45');
    expect(codeqlYaml).toContain('language: javascript-typescript');
    expect(codeqlYaml).toContain('language: java-kotlin');
    expect(codeqlYaml).toContain('languages: swift');
    expect(codeqlYaml).toContain('category: /language:swift');

    for (const workflow of ['CodeQL', 'CI', 'Dependency Review']) {
      expect(
        evaluateCodeqlEvent({
          workflow,
          eventName: 'pull_request',
          action: 'edited',
          prNumber: 249,
          baseRefFrom: 'feature/parent-stack',
        }),
      ).toEqual({
        group: `${workflow}-249`,
        cancelInProgress: true,
        shouldAnalyze: true,
      });

      expect(
        evaluateCodeqlEvent({
          workflow,
          eventName: 'pull_request',
          action: 'edited',
          prNumber: 249,
          baseRefFrom: undefined,
          runId: 7777,
        }),
      ).toEqual({
        group: `${workflow}-7777`,
        cancelInProgress: false,
        shouldAnalyze: false,
      });

      expect(
        evaluateCodeqlEvent({
          workflow,
          eventName: 'pull_request',
          action: 'closed',
          prNumber: 249,
        }),
      ).toEqual({
        group: `${workflow}-249`,
        cancelInProgress: true,
        shouldAnalyze: false,
      });

      for (const action of ['opened', 'synchronize', 'reopened']) {
        expect(
          evaluateCodeqlEvent({
            workflow,
            eventName: 'pull_request',
            action,
            prNumber: 249,
          }),
        ).toEqual({
          group: `${workflow}-249`,
          cancelInProgress: true,
          shouldAnalyze: true,
        });
      }
    }

    for (const eventName of ['push', 'schedule', 'workflow_dispatch']) {
      expect(evaluateCodeqlEvent({ eventName, runId: 8888 })).toEqual({
        group: 'CodeQL-8888',
        cancelInProgress: false,
        shouldAnalyze: true,
      });
    }
  });

  it('sets PR concurrency and bounded timeout-minutes across all workflow jobs while keeping capacitor-open unbounded', async () => {
    const [
      ciYaml,
      depReviewYaml,
      gradleSubmissionYaml,
      codeqlYaml,
      releaseYaml,
      capacitorOpenSource,
    ] = await Promise.all([
      readFile(join(projectRoot, '.github', 'workflows', 'ci.yml'), 'utf8'),
      readFile(join(projectRoot, '.github', 'workflows', 'dependency-review.yml'), 'utf8'),
      readFile(
        join(projectRoot, '.github', 'workflows', 'gradle-dependency-submission.yml'),
        'utf8',
      ),
      readFile(join(projectRoot, '.github', 'workflows', 'codeql.yml'), 'utf8'),
      readFile(join(projectRoot, '.github', 'workflows', 'android-release.yml'), 'utf8'),
      readFile(join(projectRoot, 'scripts', 'capacitor-open.mjs'), 'utf8'),
    ]);

    expect(depReviewYaml).toContain('scan-dependencies:');
    expect(depReviewYaml).toContain('dependency-review:');
    expect(depReviewYaml).toContain('timeout-minutes: 10');
    expect(depReviewYaml).toContain('timeout-minutes: 15');

    expect(gradleSubmissionYaml).toContain(
      'group: ${{ github.workflow }}-${{ github.event.workflow_run.id || github.run_id }}',
    );

    expect(ciYaml).toMatch(
      /web-and-android-checks:\s*\n\s*if:\s*>-\s*\n\s*github\.event\.action\s*!=\s*'closed'\s*&&\s*\n\s*!\(github\.event\.action\s*==\s*'edited'\s*&&\s*!github\.event\.changes\.base\.ref\.from\)\s*\n\s*runs-on:\s*ubuntu-latest\s*\n\s*timeout-minutes:\s*25/,
    );

    const expectedJobTimeouts = [
      [ciYaml, 4, [25, 25, 25, 60]],
      [depReviewYaml, 2, [10, 15]],
      [gradleSubmissionYaml, 1, [5]],
      [codeqlYaml, 4, [5, 45, 45, 55]],
      [releaseYaml, 3, [35, 10, 10]],
    ];

    for (const [yaml, jobCount, expectedTimeouts] of expectedJobTimeouts) {
      const runsOnCount = Array.from(yaml.matchAll(/^\s{4}runs-on:/gm)).length;
      const timeouts = Array.from(yaml.matchAll(/^\s{4}timeout-minutes:\s*(\d+)\s*$/gm), (match) =>
        Number(match[1]),
      );
      expect(runsOnCount).toBe(jobCount);
      expect(timeouts).toEqual(expectedTimeouts);
      expect(timeouts.every((minutes) => minutes > 0 && minutes < 360)).toBe(true);
    }

    expect(capacitorOpenSource).not.toContain('timeoutMs');
  });
});
