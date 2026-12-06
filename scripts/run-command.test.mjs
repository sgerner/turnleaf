import { EventEmitter } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import { describe, expect, it, vi } from 'vitest';
import { auditWorkflowContent } from './check-workflow-pins.mjs';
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

describe('workflow concurrency, timeout-minutes, and CodeQL retarget guards', () => {
  it('targets master with retarget-aware edited gating in codeql.yml', async () => {
    const codeqlYaml = await readFile(
      join(projectRoot, '.github', 'workflows', 'codeql.yml'),
      'utf8',
    );

    expect(codeqlYaml).not.toMatch(/^\s*-\s*main\s*$/m);
    expect(codeqlYaml).toMatch(
      /push:\s*\n\s*branches:\s*\n\s*-\s*master\s*\n\s*pull_request:\s*\n\s*branches:\s*\n\s*-\s*master\s*\n\s*types:\s*\n\s*-\s*opened\s*\n\s*-\s*synchronize\s*\n\s*-\s*reopened\s*\n\s*-\s*edited\s*\n\s*-\s*closed/,
    );
    expect(codeqlYaml).toContain('github.event.changes.base.ref.from');
    expect(codeqlYaml).toContain('timeout-minutes: 45');
    expect(codeqlYaml).toContain('language: javascript-typescript');
    expect(codeqlYaml).toContain('language: java-kotlin');
    expect(codeqlYaml).toContain('languages: swift');
    expect(codeqlYaml).toContain('category: /language:swift');

    expect(
      evaluateCodeqlEvent({
        eventName: 'pull_request',
        action: 'edited',
        prNumber: 249,
        baseRefFrom: 'feature/parent-stack',
      }),
    ).toEqual({
      group: 'CodeQL-249',
      cancelInProgress: true,
      shouldAnalyze: true,
    });

    expect(
      evaluateCodeqlEvent({
        eventName: 'pull_request',
        action: 'edited',
        prNumber: 249,
        baseRefFrom: undefined,
        runId: 7777,
      }),
    ).toEqual({
      group: 'CodeQL-7777',
      cancelInProgress: false,
      shouldAnalyze: false,
    });

    expect(
      evaluateCodeqlEvent({
        eventName: 'pull_request',
        action: 'closed',
        prNumber: 249,
      }),
    ).toEqual({
      group: 'CodeQL-249',
      cancelInProgress: true,
      shouldAnalyze: false,
    });

    for (const action of ['opened', 'synchronize', 'reopened']) {
      expect(
        evaluateCodeqlEvent({
          eventName: 'pull_request',
          action,
          prNumber: 249,
        }),
      ).toEqual({
        group: 'CodeQL-249',
        cancelInProgress: true,
        shouldAnalyze: true,
      });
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
    const workflowsDir = join(projectRoot, '.github', 'workflows');
    const [dirEntries, capacitorOpenSource] = await Promise.all([
      readdir(workflowsDir, { withFileTypes: true }),
      readFile(join(projectRoot, 'scripts', 'capacitor-open.mjs'), 'utf8'),
    ]);

    const workflowFiles = dirEntries
      .filter((entry) => entry.isFile() && /\.(?:yml|yaml)$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));

    expect(workflowFiles.length).toBeGreaterThanOrEqual(5);

    function getMappingChildren(mapNode) {
      if (!mapNode || (mapNode.type !== 'mapping' && mapNode.type !== 'flowMapping')) {
        return new Map();
      }
      const entries = new Map();
      for (const item of mapNode.children ?? []) {
        const keyNode = item.children?.[0]?.children?.[0] ?? null;
        const valNode = item.children?.[1]?.children?.[0] ?? null;
        if (keyNode && typeof keyNode.value === 'string') {
          expect(
            entries.has(keyNode.value),
            `unexpected duplicate YAML key "${keyNode.value}"`,
          ).toBe(false);
          entries.set(keyNode.value, valNode);
        }
      }
      return entries;
    }

    function extractTriggerNames(onNode) {
      if (!onNode) return new Set();
      if (typeof onNode.value === 'string') return new Set([onNode.value.trim()]);
      if (onNode.type === 'sequence' || onNode.type === 'flowSequence') {
        return new Set(
          (onNode.children ?? []).map((item) => item.children?.[0]?.value?.trim()).filter(Boolean),
        );
      }
      if (onNode.type === 'mapping' || onNode.type === 'flowMapping') {
        return new Set(getMappingChildren(onNode).keys());
      }
      return new Set();
    }

    function assertValidConcurrencyNode(concNode, label, { hasPullRequestTrigger }) {
      expect(concNode, `${label} must define concurrency`).toBeTruthy();
      expect(['mapping', 'flowMapping']).toContain(concNode.type);
      const concFields = getMappingChildren(concNode);
      const groupNode = concFields.get('group');
      const cancelNode = concFields.get('cancel-in-progress');

      expect(
        groupNode && typeof groupNode.value === 'string' && groupNode.value.trim().length > 0,
      ).toBe(true);
      expect(cancelNode && typeof cancelNode.value === 'string').toBe(true);

      const cancelVal = cancelNode.value.trim();
      if (hasPullRequestTrigger) {
        expect(groupNode.value).toContain('pull_request.number');
        expect(groupNode.value).toContain('github.run_id');
        expect(cancelVal).toMatch(
          /^\$\{\{[\s\S]*github\.event_name\s*==\s*'pull_request'[\s\S]*\}\}$/,
        );
      } else {
        const isBool =
          cancelNode.type === 'plain' && (cancelVal === 'true' || cancelVal === 'false');
        const isExpr = /^\$\{\{\s*\S[\s\S]*\}\}$/.test(cancelVal);
        expect(isBool || isExpr).toBe(true);
      }
    }

    const pinRegistry = new Map();
    let totalRunsOnJobs = 0;

    for (const fileName of workflowFiles) {
      const relPath = join('.github', 'workflows', fileName);
      const source = await readFile(join(workflowsDir, fileName), 'utf8');
      const audit = auditWorkflowContent(source, relPath, {
        cwd: projectRoot,
        pinRegistry,
      });
      expect(audit.violations, `${relPath} workflow audit violations`).toEqual([]);

      const ast = parsers.yaml.parse(source);
      expect(ast.children).toHaveLength(1);
      const bodyNode = ast.children[0].children.find((node) => node.type === 'documentBody');
      const rootNode = bodyNode?.children?.[0];
      const rootMap = getMappingChildren(rootNode);

      const triggers = extractTriggerNames(rootMap.get('on'));
      const hasPullRequestTrigger = triggers.has('pull_request');
      const rootConcurrency = rootMap.get('concurrency');

      if (hasPullRequestTrigger || rootConcurrency) {
        assertValidConcurrencyNode(rootConcurrency, `${relPath} root`, {
          hasPullRequestTrigger,
        });
      }

      const jobsNode = rootMap.get('jobs');
      const jobsMap = getMappingChildren(jobsNode);
      expect(jobsMap.size, `${relPath} must define at least one job`).toBeGreaterThan(0);

      for (const [jobId, jobNode] of jobsMap.entries()) {
        const jobFields = getMappingChildren(jobNode);
        const jobConcurrency = jobFields.get('concurrency');

        if (!rootConcurrency || jobConcurrency) {
          assertValidConcurrencyNode(jobConcurrency, `${relPath} job "${jobId}"`, {
            hasPullRequestTrigger: false,
          });
        }

        if (jobFields.has('runs-on')) {
          totalRunsOnJobs += 1;
          const timeoutNode = jobFields.get('timeout-minutes');
          expect(timeoutNode, `${relPath} job "${jobId}" must set timeout-minutes`).toBeTruthy();
          expect(timeoutNode.type).toBe('plain');
          expect(timeoutNode.value.trim()).toMatch(/^[1-9]\d*$/);
          const minutes = Number(timeoutNode.value.trim());
          expect(minutes).toBeGreaterThan(0);
          expect(minutes).toBeLessThan(360);
        }
      }
    }

    expect(totalRunsOnJobs).toBeGreaterThanOrEqual(13);

    expect(capacitorOpenSource).not.toContain('timeoutMs');
  });
});
