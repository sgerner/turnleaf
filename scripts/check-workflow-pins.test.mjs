import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import { describe, expect, it } from 'vitest';
import {
  auditWorkflowContent,
  checkWorkflowPins,
  deriveRepoRoot,
  formatPinViolations,
  runCli,
  validateContainerImage,
  validateUsesReference,
} from './check-workflow-pins.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = resolve(scriptDir, 'check-workflow-pins.mjs');
const workflowsDir = resolve(scriptDir, '..', '.github', 'workflows');

describe('workflow SHA pin verification', () => {
  it('passes on all repository workflows with 53 pinned uses steps', async () => {
    const result = await checkWorkflowPins();
    expect(result.ok).toBe(true);
    expect(result.workflowCount).toBe(5);
    expect(result.checkedCount).toBe(53);
    expect(result.violations).toEqual([]);
  });

  it('validates Gradle Wrapper before Gradle execution and wires two-workflow Gradle dependency submission', async () => {
    const [ciWorkflow, codeqlWorkflow, releaseWorkflow, submissionWorkflow, depReviewWorkflow] =
      await Promise.all([
        readFile(join(workflowsDir, 'ci.yml'), 'utf8'),
        readFile(join(workflowsDir, 'codeql.yml'), 'utf8'),
        readFile(join(workflowsDir, 'android-release.yml'), 'utf8'),
        readFile(join(workflowsDir, 'gradle-dependency-submission.yml'), 'utf8'),
        readFile(join(workflowsDir, 'dependency-review.yml'), 'utf8'),
      ]);

    const wrapperValidationPin =
      'gradle/actions/wrapper-validation@8da46b539cd8fe6ab27ca75128919a18d757604c # v6.4.1';
    const dependencySubmissionPin =
      'gradle/actions/dependency-submission@8da46b539cd8fe6ab27ca75128919a18d757604c # v6.4.1';

    expect(ciWorkflow).toContain(wrapperValidationPin);
    expect(codeqlWorkflow).toContain(wrapperValidationPin);
    expect(releaseWorkflow).toContain(wrapperValidationPin);

    expect(ciWorkflow.indexOf(wrapperValidationPin)).toBeLessThan(
      ciWorkflow.indexOf('run: npm run android:check'),
    );
    expect(ciWorkflow.indexOf('run: npm run android:check')).toBeLessThan(
      ciWorkflow.indexOf('run: npm run android:debug'),
    );
    expect(codeqlWorkflow.indexOf(wrapperValidationPin)).toBeLessThan(
      codeqlWorkflow.indexOf('run: ./gradlew :app:compileDebugJavaWithJavac --no-daemon'),
    );
    expect(releaseWorkflow.indexOf(wrapperValidationPin)).toBeLessThan(
      releaseWorkflow.indexOf('run: npm run android:debug'),
    );

    expect(ciWorkflow).toContain('permissions:\n  contents: read');
    expect(ciWorkflow).not.toContain('permissions:\n  actions: read');
    expect(codeqlWorkflow).toContain('permissions:\n  contents: read');
    expect(codeqlWorkflow).not.toContain('permissions:\n  actions: read');
    expect(ciWorkflow).toContain(dependencySubmissionPin);
    expect(ciWorkflow).toContain('dependency-graph: generate-and-upload');
    expect(ciWorkflow).toContain(
      "if: github.event_name == 'push' && github.ref == 'refs/heads/master'",
    );

    expect(submissionWorkflow).toContain('workflow_run:');
    expect(submissionWorkflow).toContain('- CI');
    const submitJobGuard =
      /submit-dependency-graph:\s*\n\s+if:\s*>-\s*\n([\s\S]*?)\n\s+runs-on:/.exec(
        submissionWorkflow,
      );
    expect(submitJobGuard?.[1].replace(/\s+/g, ' ').trim()).toBe(
      "github.event.workflow_run.conclusion == 'success' && github.event.workflow_run.event == 'push' && github.event.workflow_run.head_branch == 'master' && github.event.workflow_run.head_repository.full_name == github.repository && github.event.workflow_run.head_repository.id == github.repository_id",
    );
    expect(submissionWorkflow).toContain('actions: read');
    expect(submissionWorkflow).toContain('contents: write');
    expect(submissionWorkflow).toContain(dependencySubmissionPin);
    expect(submissionWorkflow).toContain('dependency-graph: download-and-submit');
    expect(submissionWorkflow).not.toContain('actions/checkout');

    expect(depReviewWorkflow).toContain('fail-on-severity: high');
    expect(depReviewWorkflow).toContain('retry-on-snapshot-warnings: true');
  });

  it('gates macos-latest jobs on iOS changes and skips closed pull_request runs without path filters', async () => {
    const [ciWorkflow, codeqlWorkflow] = await Promise.all([
      readFile(join(workflowsDir, 'ci.yml'), 'utf8'),
      readFile(join(workflowsDir, 'codeql.yml'), 'utf8'),
    ]);

    expect(ciWorkflow).not.toMatch(/^\s+paths\s*:/m);
    expect(codeqlWorkflow).not.toMatch(/^\s+paths\s*:/m);

    expect(ciWorkflow).toContain('- closed');
    expect(ciWorkflow).toContain('actions: read');
    expect(ciWorkflow).toContain('GITHUB_WORKFLOW_FILE: ci.yml');
    expect(ciWorkflow).toContain(
      "if: github.event.action != 'closed' && needs.web-and-android-checks.outputs.ios_changed == 'true'",
    );
    expect(ciWorkflow).toContain('run: npm run ios:check');
    expect(ciWorkflow).toContain('ci-gate:');
    expect(ciWorkflow).toContain("if: always() && github.event.action != 'closed'");

    expect(codeqlWorkflow).toContain('- closed');
    expect(codeqlWorkflow).toContain('name: analyze (swift)');
    expect(codeqlWorkflow).toContain("needs.detect-ios-changes.result == 'success'");
    expect(codeqlWorkflow).toContain(
      "(github.event_name != 'pull_request' || needs.detect-ios-changes.outputs.ios_changed == 'true')",
    );
    expect(codeqlWorkflow).toContain("TURNLEAF_REUSE_WEB_BUILD: 'true'");
    expect(codeqlWorkflow).toContain('dist/index.html');
    expect(codeqlWorkflow).toContain('category: /language:swift');
    expect(codeqlWorkflow).toContain('codeql-gate:');
    expect(codeqlWorkflow).toContain("if: always() && github.event.action != 'closed'");
  });

  it('executes codeql-gate shell logic deterministically across push, schedule, PR, and non-base edit events', async () => {
    const codeqlWorkflow = await readFile(join(workflowsDir, 'codeql.yml'), 'utf8');
    const ast = parsers.yaml.parse(codeqlWorkflow);
    const rootMap = ast.children[0].children.find((node) => node.type === 'documentBody')
      .children[0];
    const jobsMap = rootMap.children.find((item) => item.children[0].children[0].value === 'jobs')
      .children[1].children[0];
    const gateJob = jobsMap.children.find(
      (item) => item.children[0].children[0].value === 'codeql-gate',
    ).children[1].children[0];
    const stepsSeq = gateJob.children.find((item) => item.children[0].children[0].value === 'steps')
      .children[1].children[0];
    const runScript = stepsSeq.children[0].children[0].children.find(
      (item) => item.children[0].children[0].value === 'run',
    ).children[1].children[0].value;

    const execGateSync = (envOverrides) =>
      spawnSync('sh', ['-c', runScript], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_ACTION: 'synchronize',
          BASE_REF_FROM: '',
          DETECT_IOS_RESULT: 'success',
          ANALYZE_RESULT: 'success',
          ANALYZE_SWIFT_RESULT: 'skipped',
          IOS_CHANGED: 'false',
          ...envOverrides,
        },
      });

    // Non-iOS PR passes when analyze-swift skips
    expect(execGateSync({}).status).toBe(0);

    // iOS PR fails if analyze-swift skips or fails, passes when analyze-swift succeeds
    expect(execGateSync({ IOS_CHANGED: 'true', ANALYZE_SWIFT_RESULT: 'skipped' }).status).toBe(1);
    expect(execGateSync({ IOS_CHANGED: 'true', ANALYZE_SWIFT_RESULT: 'failure' }).status).toBe(1);
    expect(execGateSync({ IOS_CHANGED: 'true', ANALYZE_SWIFT_RESULT: 'success' }).status).toBe(0);

    // Upstream detect-ios-changes or analyze failures always fail codeql-gate
    expect(execGateSync({ DETECT_IOS_RESULT: 'failure' }).status).toBe(1);
    expect(execGateSync({ ANALYZE_RESULT: 'cancelled' }).status).toBe(1);

    // Default-branch push, schedule, and workflow_dispatch require analyze-swift=success even when ios_changed=false
    for (const eventName of ['push', 'schedule', 'workflow_dispatch']) {
      expect(
        execGateSync({
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_ACTION: '',
          IOS_CHANGED: 'false',
          ANALYZE_SWIFT_RESULT: 'skipped',
        }).status,
      ).toBe(1);
      expect(
        execGateSync({
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_ACTION: '',
          IOS_CHANGED: 'false',
          ANALYZE_SWIFT_RESULT: 'success',
        }).status,
      ).toBe(0);
    }

    // Non-base PR title/body edit preserves prior passing CodeQL status and fails closed otherwise
    let mockConclusion = 'success';
    const server = createServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          workflow_runs: [
            { id: 502, conclusion: 'skipped' },
            { id: 501, conclusion: mockConclusion },
          ],
        }),
      );
    });
    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    try {
      const { port } = server.address();
      const execGateAsync = (extraEnv) =>
        new Promise((resolveExit) => {
          const child = spawn('sh', ['-c', runScript], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              PATH: process.env.PATH,
              GITHUB_TOKEN: 'test-token',
              GITHUB_API_URL: `http://127.0.0.1:${port}`,
              GITHUB_REPOSITORY: 'sgerner/turnleaf',
              GITHUB_RUN_ID: '502',
              GITHUB_EVENT_NAME: 'pull_request',
              GITHUB_EVENT_ACTION: 'edited',
              BASE_REF_FROM: '',
              PULL_REQUEST_HEAD_SHA: '1111111111111111111111111111111111111111',
              DETECT_IOS_RESULT: 'skipped',
              ANALYZE_RESULT: 'skipped',
              ANALYZE_SWIFT_RESULT: 'skipped',
              IOS_CHANGED: '',
              ...extraEnv,
            },
          });
          child.once('close', (code) => resolveExit(code));
        });

      expect(await execGateAsync({})).toBe(0);
      mockConclusion = 'failure';
      expect(await execGateAsync({})).toBe(1);
    } finally {
      await new Promise((resolveClose) => server.close(resolveClose));
    }

    // Reproduces check_run 144730053002: non-base PR edit triggered while the synchronize
    // CodeQL run for head_sha is still in_progress (both without any completed runs and
    // when shadowed by an earlier gate-only edit run), plus fail-closed timeout handling.
    let analysisPolls = 0;
    let finalAnalysisConclusion = 'success';
    let includeGateOnlyRun = false;
    let neverComplete = false;
    const activeServer = createServer((req, res) => {
      const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (reqUrl.pathname.endsWith('/actions/runs/603/jobs')) {
        res.end(
          JSON.stringify({
            jobs: [
              { name: 'detect-ios-changes', status: 'completed', conclusion: 'skipped' },
              { name: 'analyze', status: 'completed', conclusion: 'skipped' },
              { name: 'analyze (swift)', status: 'completed', conclusion: 'skipped' },
              { name: 'codeql-gate', status: 'completed', conclusion: 'failure' },
            ],
          }),
        );
        return;
      }

      if (reqUrl.pathname.endsWith('/actions/runs/601/jobs')) {
        const done = !neverComplete && analysisPolls >= 2;
        res.end(
          JSON.stringify({
            jobs: [
              { name: 'detect-ios-changes', status: 'completed', conclusion: 'success' },
              {
                name: 'analyze (javascript-typescript, none)',
                status: 'completed',
                conclusion: 'success',
              },
              {
                name: 'analyze (swift)',
                status: done ? 'completed' : 'in_progress',
                conclusion: done ? finalAnalysisConclusion : null,
              },
            ],
          }),
        );
        return;
      }

      analysisPolls += 1;
      const done = !neverComplete && analysisPolls >= 2;
      const allRuns = [
        { id: 604, status: 'in_progress', conclusion: null },
        ...(includeGateOnlyRun ? [{ id: 603, status: 'completed', conclusion: 'failure' }] : []),
        {
          id: 601,
          status: done ? 'completed' : 'in_progress',
          conclusion: done ? finalAnalysisConclusion : null,
        },
      ];
      const statusFilter = reqUrl.searchParams.get('status');
      const filteredRuns = statusFilter
        ? allRuns.filter((run) => run.status === statusFilter)
        : allRuns;
      res.end(JSON.stringify({ workflow_runs: filteredRuns }));
    });
    await new Promise((resolveListen) => activeServer.listen(0, '127.0.0.1', resolveListen));
    try {
      const { port } = activeServer.address();
      const execPollingGate = (extraEnv = {}) =>
        new Promise((resolveExit) => {
          const child = spawn('sh', ['-c', runScript], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: {
              PATH: process.env.PATH,
              GITHUB_TOKEN: 'test-token',
              GITHUB_API_URL: `http://127.0.0.1:${port}`,
              GITHUB_REPOSITORY: 'sgerner/turnleaf',
              GITHUB_RUN_ID: '604',
              GITHUB_EVENT_NAME: 'pull_request',
              GITHUB_EVENT_ACTION: 'edited',
              BASE_REF_FROM: '',
              PULL_REQUEST_HEAD_SHA: '117257ce4e928fe0efc82e67e25ec793167c8227',
              DETECT_IOS_RESULT: 'skipped',
              ANALYZE_RESULT: 'skipped',
              ANALYZE_SWIFT_RESULT: 'skipped',
              IOS_CHANGED: '',
              CODEQL_GATE_POLL_MS: '20',
              CODEQL_GATE_MAX_WAIT_MS: '500',
              ...extraEnv,
            },
          });
          let stderr = '';
          child.stderr.on('data', (chunk) => {
            stderr += String(chunk);
          });
          child.once('close', (code) => resolveExit({ code, stderr }));
        });

      analysisPolls = 0;
      includeGateOnlyRun = false;
      neverComplete = false;
      finalAnalysisConclusion = 'success';
      const firstEditPass = await execPollingGate();
      expect(firstEditPass).toEqual({ code: 0, stderr: '' });
      expect(analysisPolls).toBeGreaterThanOrEqual(2);

      analysisPolls = 0;
      includeGateOnlyRun = true;
      finalAnalysisConclusion = 'success';
      const shadowedEditPass = await execPollingGate();
      expect(shadowedEditPass).toEqual({ code: 0, stderr: '' });
      expect(analysisPolls).toBeGreaterThanOrEqual(2);

      analysisPolls = 0;
      finalAnalysisConclusion = 'failure';
      const failResult = await execPollingGate();
      expect(failResult.code).toBe(1);
      expect(failResult.stderr).toContain('No prior passing CodeQL run found');

      analysisPolls = 0;
      neverComplete = true;
      const timeoutResult = await execPollingGate({ CODEQL_GATE_MAX_WAIT_MS: '45' });
      expect(timeoutResult.code).toBe(1);
      expect(timeoutResult.stderr).toContain('Timed out waiting for active CodeQL run 601');
    } finally {
      await new Promise((resolveClose) => activeServer.close(resolveClose));
    }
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
      '    permissions: {}',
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
      '    permissions: {}',
      '    steps:',
      '      - uses: actions/checkout@v7',
      '      - uses: actions/setup-node@main',
      '      - uses: actions/setup-java@D1374F8AC74474200D16EF8ECEE22C7AE7A51880 # v6.3.0',
      '      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9',
      '      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8',
    ].join('\n');

    const result = auditWorkflowContent(workflow, '.github/workflows/ci.yml');
    expect(result.checkedCount).toBe(5);
    expect(result.violations.map((item) => item.line)).toEqual([7, 8, 9, 10, 11]);
    expect(formatPinViolations(result.violations)).toContain('.github/workflows/ci.yml:7');
    expect(formatPinViolations(result.violations)).toContain('.github/workflows/ci.yml:8');
  });

  it('ignores uses strings inside YAML block scalars and comments while rejecting multiline uses', () => {
    const workflow = [
      'name: Block scalar check',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    permissions: {}',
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
        line: 12,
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

  it('parses flow mappings, flow sequences, quoted keys, anchors, merge keys, and reusable job uses', () => {
    const validVariants = [
      'x-pins:',
      '  checkout: &checkout_pin actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '  base-step: &base_step',
      '    "uses": "actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1" # v7.1.0',
      'jobs:',
      '  reusable:',
      '    permissions: {}',
      "    'uses': org/shared/.github/workflows/ci.yml@1111111111111111111111111111111111111111 # v1.2.0",
      '  build:',
      '    runs-on: ubuntu-latest',
      '    permissions: { contents: read }',
      '    steps: [',
      '      { uses: *checkout_pin, with: { persist-credentials: false } },',
      '      { "uses": "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9" }, # v6.1.0',
      '      {',
      '        "\\u0075ses": "actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9" # v7.0.2',
      '      },',
      '      *base_step,',
      '      { <<: *base_step, name: "Merged setup-node" }',
      '    ]',
    ].join('\n');

    const validResult = auditWorkflowContent(validVariants, '.github/workflows/variants.yml');
    expect(validResult.checkedCount).toBe(6);
    expect(validResult.violations).toEqual([]);

    const unpinnedVariants = [
      'x-bad: &bad_step',
      '  uses: actions/checkout@v7',
      'jobs:',
      '  call: { "uses": "org/shared/.github/workflows/ci.yml@main", permissions: {} }',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    permissions: {}',
      '    steps:',
      '      - { uses: "actions/setup-node@v7" }',
      '      - *bad_step',
    ].join('\n');

    const invalidResult = auditWorkflowContent(unpinnedVariants, '.github/workflows/bad-flow.yml');
    expect(invalidResult.checkedCount).toBe(3);
    expect(invalidResult.violations.map((item) => item.line)).toEqual([4, 9, 10]);
  });

  it('reports YAML syntax errors and unresolved or circular aliases with file and line numbers', () => {
    const malformedYaml = 'jobs:\n  build:\n    steps: [\n';
    const syntaxResult = auditWorkflowContent(malformedYaml, '.github/workflows/broken.yml');
    expect(syntaxResult.checkedCount).toBe(0);
    expect(syntaxResult.violations).toHaveLength(1);
    expect(syntaxResult.violations[0].filePath).toBe('.github/workflows/broken.yml');
    expect(syntaxResult.violations[0].line).toBe(4);
    expect(syntaxResult.violations[0].reason).toContain('YAML syntax error');

    const unresolvedAliases = [
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    permissions: {}',
      '    steps:',
      '      - uses: *missing_pin',
      '      - &self_cycle',
      '        <<: *self_cycle',
      '        run: echo "cycle"',
    ].join('\n');

    const aliasResult = auditWorkflowContent(unresolvedAliases, '.github/workflows/aliases.yml');
    expect(aliasResult.checkedCount).toBe(1);
    expect(aliasResult.violations).toEqual([
      {
        filePath: '.github/workflows/aliases.yml',
        line: 6,
        reason: 'unresolved YAML alias "*missing_pin"',
      },
      {
        filePath: '.github/workflows/aliases.yml',
        line: 8,
        reason: 'unresolved YAML alias "*self_cycle"',
      },
    ]);
  });

  it('requires @sha256:<64-hex> digests on job containers and service images', () => {
    const digestA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const digestB = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

    expect(validateContainerImage(`node:22-alpine@sha256:${digestA}`)).toEqual({
      ok: true,
      image: 'node:22-alpine',
      digest: `sha256:${digestA}`,
    });
    expect(validateContainerImage('node:22-alpine').ok).toBe(false);
    expect(validateContainerImage(`node:22-alpine@sha256:${digestA.toUpperCase()}`).ok).toBe(false);

    const pinnedContainers = [
      'jobs:',
      '  shorthand:',
      `    container: node:22-alpine@sha256:${digestA}`,
      '    runs-on: ubuntu-latest',
      '    permissions: {}',
      '    steps:',
      '      - run: node -v',
      '  mapped:',
      '    runs-on: ubuntu-latest',
      '    permissions: {}',
      '    container:',
      `      image: ghcr.io/org/runner:1.0@sha256:${digestA}`,
      '      options: --cpus 1',
      '    services:',
      '      redis:',
      `        image: redis:7@sha256:${digestB}`,
      '        ports: [6379:6379]',
      '    steps:',
      '      - run: echo ok',
    ].join('\n');

    const okResult = auditWorkflowContent(pinnedContainers, '.github/workflows/containers.yml');
    expect(okResult.checkedCount).toBe(3);
    expect(okResult.violations).toEqual([]);

    const mutableContainers = [
      'jobs:',
      '  bad-job:',
      '    runs-on: ubuntu-latest',
      '    permissions: {}',
      '    container: node:22-alpine',
      '    services:',
      '      redis:',
      '        image: redis:latest',
      '      postgres:',
      '        ports: [5432]',
      '      multiline:',
      '        image: >-',
      `          redis@sha256:${digestB}`,
      '    steps:',
      '      - run: npm test',
    ].join('\n');

    const badResult = auditWorkflowContent(
      mutableContainers,
      '.github/workflows/bad-containers.yml',
    );
    expect(badResult.checkedCount).toBe(4);
    expect(badResult.violations.map((item) => item.line)).toEqual([5, 8, 9, 12]);
  });

  it('rejects split CodeQL sub-action SHAs and mismatched version comments across steps and workflows', async () => {
    const splitCodeql = [
      'name: CodeQL',
      'jobs:',
      '  analyze:',
      '    runs-on: ubuntu-latest',
      '    permissions: { contents: read, security-events: write }',
      '    steps:',
      '      - uses: github/codeql-action/init@33d7b85da1a04171e211befe2c739303b9a4c066 # v4.39.4',
      '      - uses: github/codeql-action/analyze@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.5',
    ].join('\n');

    const splitResult = auditWorkflowContent(splitCodeql, '.github/workflows/codeql.yml');
    expect(splitResult.checkedCount).toBe(2);
    expect(splitResult.violations).toHaveLength(1);
    expect(splitResult.violations[0].line).toBe(8);
    expect(splitResult.violations[0].reason).toContain('mismatches');

    const mismatchedComment = [
      'jobs:',
      '  analyze:',
      '    runs-on: ubuntu-latest',
      '    permissions: { contents: read, security-events: write }',
      '    steps:',
      '      - uses: github/codeql-action/init@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.4',
      '      - uses: github/codeql-action/analyze@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.5',
    ].join('\n');

    const commentMismatchResult = auditWorkflowContent(
      mismatchedComment,
      '.github/workflows/codeql.yml',
    );
    expect(commentMismatchResult.violations).toHaveLength(1);
    expect(commentMismatchResult.violations[0].line).toBe(7);

    const tempRepo = await mkdtemp(join(tmpdir(), 'turnleaf-cross-workflow-'));
    try {
      const workflowsDir = join(tempRepo, '.github', 'workflows');
      await mkdir(workflowsDir, { recursive: true });
      await writeFile(
        join(workflowsDir, 'a.yml'),
        'jobs:\n  a:\n    runs-on: ubuntu-latest\n    permissions: { contents: read }\n    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with: { persist-credentials: false }\n',
      );
      await writeFile(
        join(workflowsDir, 'b.yml'),
        'jobs:\n  b:\n    runs-on: ubuntu-latest\n    permissions: { contents: read }\n    steps:\n      - uses: actions/checkout@1111111111111111111111111111111111111111 # v7.0.0\n        with: { persist-credentials: false }\n',
      );

      const crossResult = await checkWorkflowPins({ workflowsDir, cwd: tempRepo });
      expect(crossResult.ok).toBe(false);
      expect(crossResult.violations).toHaveLength(1);
      expect(crossResult.violations[0].filePath).toBe(join('.github', 'workflows', 'b.yml'));
      expect(crossResult.violations[0].line).toBe(6);
    } finally {
      await rm(tempRepo, { recursive: true, force: true });
    }
  });

  it('scans composite action manifests, validates local ./ targets on disk, and derives repo root from .github/workflows', async () => {
    const tempRepo = await mkdtemp(join(tmpdir(), 'turnleaf-composite-pins-'));
    try {
      const workflowsDir = join(tempRepo, '.github', 'workflows');
      const setupActionDir = join(tempRepo, '.github', 'actions', 'setup-env');
      const emptyDir = join(tempRepo, 'tools', 'empty');
      await mkdir(workflowsDir, { recursive: true });
      await mkdir(setupActionDir, { recursive: true });
      await mkdir(emptyDir, { recursive: true });

      expect(deriveRepoRoot(workflowsDir)).toBe(tempRepo);
      expect(deriveRepoRoot(join(workflowsDir, 'ci.yml'), true)).toBe(tempRepo);

      await writeFile(
        join(workflowsDir, 'reusable.yaml'),
        [
          'on:',
          '  workflow_call:',
          'jobs:',
          '  verify:',
          '    runs-on: ubuntu-latest',
          '    permissions: { contents: read }',
          '    steps:',
          '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
          '        with: { persist-credentials: false }',
        ].join('\n'),
      );

      await writeFile(
        join(setupActionDir, 'action.yml'),
        [
          'name: Setup Env',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
        ].join('\n'),
      );

      await writeFile(
        join(tempRepo, 'action.yaml'),
        [
          'name: Root Composite Action',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: ./.github/actions/setup-env',
        ].join('\n'),
      );

      await writeFile(
        join(workflowsDir, 'ci.yml'),
        [
          'jobs:',
          '  call-reusable:',
          '    permissions: {}',
          '    uses: ./.github/workflows/reusable.yaml',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    permissions: { contents: read }',
          '    steps:',
          '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
          '        with: { persist-credentials: false }',
          '      - uses: ./.github/actions/setup-env',
        ].join('\n'),
      );

      const cliPass = await runCli([workflowsDir]);
      expect(cliPass.ok).toBe(true);
      expect(cliPass.workflowCount).toBe(4);
      expect(cliPass.checkedCount).toBe(6);

      await writeFile(
        join(setupActionDir, 'action.yml'),
        [
          'name: Unpinned Composite',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: actions/setup-node@v7',
        ].join('\n'),
      );

      await writeFile(
        join(workflowsDir, 'ci.yml'),
        [
          'jobs:',
          '  missing-reusable:',
          '    permissions: {}',
          '    uses: ./.github/workflows/missing.yml',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    permissions: {}',
          '    steps:',
          '      - uses: ./../escape-outside',
          '      - uses: ./.github/actions/does-not-exist',
          '      - uses: ./tools/empty',
        ].join('\n'),
      );

      const failedResult = await checkWorkflowPins({ workflowsDir });
      expect(failedResult.ok).toBe(false);
      expect(failedResult.violations).toEqual([
        {
          filePath: join('.github', 'actions', 'setup-env', 'action.yml'),
          line: 5,
          reason:
            'external action "actions/setup-node@v7" must pin a lowercase 40-hex commit SHA instead of "v7"',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 4,
          reason:
            'local action path "./.github/workflows/missing.yml" does not exist in repository',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 9,
          reason: 'local action path "./../escape-outside" escapes repository root',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 10,
          reason:
            'local action path "./.github/actions/does-not-exist" does not exist in repository',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 11,
          reason: 'local action "./tools/empty" is missing action.yml, action.yaml, or Dockerfile',
        },
      ]);
    } finally {
      await rm(tempRepo, { recursive: true, force: true });
    }
  });

  it('resolves and audits contained symlinked action manifests while rejecting outside-root symlink targets', async () => {
    const tempRepo = await mkdtemp(join(tmpdir(), 'turnleaf-symlink-repo-'));
    const outsideDir = await mkdtemp(join(tmpdir(), 'turnleaf-symlink-outside-'));
    try {
      const workflowsDir = join(tempRepo, '.github', 'workflows');
      const linkedSetupDir = join(tempRepo, '.github', 'actions', 'linked-setup');
      const unreferencedEscapeDir = join(tempRepo, '.github', 'actions', 'unreferenced-escape');
      const localHelperDir = join(tempRepo, 'tools', 'linked-helper');
      const sharedDir = join(tempRepo, 'shared');

      await mkdir(workflowsDir, { recursive: true });
      await mkdir(linkedSetupDir, { recursive: true });
      await mkdir(unreferencedEscapeDir, { recursive: true });
      await mkdir(localHelperDir, { recursive: true });
      await mkdir(sharedDir, { recursive: true });

      const sharedSetupPath = join(sharedDir, 'composite-setup.yml');
      const sharedHelperPath = join(sharedDir, 'composite-helper.yaml');
      const outsideManifestPath = join(outsideDir, 'outside-action.yml');

      await writeFile(
        sharedSetupPath,
        [
          'name: Shared Setup',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1 # v7.1.0',
        ].join('\n'),
      );
      await writeFile(
        sharedHelperPath,
        [
          'name: Shared Helper',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0',
        ].join('\n'),
      );
      await writeFile(
        outsideManifestPath,
        [
          'name: Outside Action',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: actions/setup-node@v7',
        ].join('\n'),
      );

      await symlink(
        join('..', '..', '..', 'shared', 'composite-setup.yml'),
        join(linkedSetupDir, 'action.yml'),
      );
      await symlink(
        join('..', '..', 'shared', 'composite-helper.yaml'),
        join(localHelperDir, 'action.yaml'),
      );

      await writeFile(
        join(workflowsDir, 'ci.yml'),
        [
          'jobs:',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    permissions: { contents: read }',
          '    steps:',
          '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
          '        with: { persist-credentials: false }',
          '      - uses: ./.github/actions/linked-setup',
          '      - uses: ./tools/linked-helper',
        ].join('\n'),
      );

      const validLinkedResult = await checkWorkflowPins({ workflowsDir });
      expect(validLinkedResult.ok).toBe(true);
      expect(validLinkedResult.workflowCount).toBe(3);
      expect(validLinkedResult.checkedCount).toBe(5);
      expect(validLinkedResult.violations).toEqual([]);

      await writeFile(
        sharedSetupPath,
        [
          'name: Unpinned Shared Setup',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: actions/setup-node@v7',
        ].join('\n'),
      );
      await writeFile(
        sharedHelperPath,
        [
          'name: Unpinned Shared Helper',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - uses: actions/cache@main',
        ].join('\n'),
      );

      const unpinnedLinkedResult = await checkWorkflowPins({ workflowsDir });
      expect(unpinnedLinkedResult.ok).toBe(false);
      expect(unpinnedLinkedResult.violations).toEqual([
        {
          filePath: join('.github', 'actions', 'linked-setup', 'action.yml'),
          line: 5,
          reason:
            'external action "actions/setup-node@v7" must pin a lowercase 40-hex commit SHA instead of "v7"',
        },
        {
          filePath: join('tools', 'linked-helper', 'action.yaml'),
          line: 5,
          reason:
            'external action "actions/cache@main" must pin a lowercase 40-hex commit SHA instead of "main"',
        },
      ]);

      await unlink(join(linkedSetupDir, 'action.yml'));
      await unlink(join(localHelperDir, 'action.yaml'));
      await symlink(outsideManifestPath, join(linkedSetupDir, 'action.yml'));
      await symlink(outsideManifestPath, join(localHelperDir, 'action.yaml'));
      await symlink(outsideManifestPath, join(unreferencedEscapeDir, 'action.yaml'));

      const outsideTargetResult = await checkWorkflowPins({ workflowsDir });
      expect(outsideTargetResult.ok).toBe(false);
      expect(outsideTargetResult.violations).toEqual([
        {
          filePath: join('.github', 'actions', 'linked-setup', 'action.yml'),
          line: 1,
          reason: `symlinked action manifest "${join('.github', 'actions', 'linked-setup', 'action.yml')}" escapes repository root`,
        },
        {
          filePath: join('.github', 'actions', 'unreferenced-escape', 'action.yaml'),
          line: 1,
          reason: `symlinked action manifest "${join('.github', 'actions', 'unreferenced-escape', 'action.yaml')}" escapes repository root`,
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 8,
          reason:
            'local action "./.github/actions/linked-setup" manifest "action.yml" escapes repository root',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 9,
          reason:
            'local action "./tools/linked-helper" manifest "action.yaml" escapes repository root',
        },
      ]);
    } finally {
      await rm(tempRepo, { recursive: true, force: true });
      await rm(outsideDir, { recursive: true, force: true });
    }
  });

  it('enforces explicit job permissions, read-only workflow roots, and persist-credentials: false across all workflows', async () => {
    const workflowFiles = [
      'android-release.yml',
      'ci.yml',
      'codeql.yml',
      'dependency-review.yml',
      'gradle-dependency-submission.yml',
    ];
    let totalCheckouts = 0;

    for (const fileName of workflowFiles) {
      const content = await readFile(join(workflowsDir, fileName), 'utf8');
      const ast = parsers.yaml.parse(content);
      const rootMap = ast.children[0].children.find((node) => node.type === 'documentBody')
        .children[0];
      const rootPermsItem = rootMap.children.find(
        (item) => item.children[0].children[0].value === 'permissions',
      );
      expect(rootPermsItem, `${fileName} root permissions`).toBeTruthy();
      const rootPermEntries = rootPermsItem.children[1].children[0].children.map((entry) => [
        entry.children[0].children[0].value,
        entry.children[1].children[0].value,
      ]);
      expect(rootPermEntries, `${fileName} root permissions must be contents: read only`).toEqual([
        ['contents', 'read'],
      ]);

      const jobsMap = rootMap.children.find((item) => item.children[0].children[0].value === 'jobs')
        .children[1].children[0];
      for (const jobItem of jobsMap.children) {
        const jobId = jobItem.children[0].children[0].value;
        const jobNode = jobItem.children[1].children[0];
        const permField = jobNode.children.find(
          (field) => field.children[0].children[0].value === 'permissions',
        );
        expect(permField, `${fileName} job "${jobId}" must declare permissions`).toBeTruthy();
        if (fileName === 'ci.yml' && jobId === 'ci-gate') {
          expect(permField.children[1].children[0].children).toEqual([]);
        }
      }

      const checkoutMatches = content.match(/uses:\s*actions\/checkout@/g) ?? [];
      totalCheckouts += checkoutMatches.length;
    }
    expect(totalCheckouts).toBe(9);

    // Rejects write-all, read-all, root write scopes, root actions: read, omitted job permissions, and persisted credentials
    const badSecurityYaml = [
      'permissions:',
      '  contents: read',
      '  security-events: write',
      '  actions: read',
      'jobs:',
      '  missing-perms:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '  broad-perms:',
      '    runs-on: ubuntu-latest',
      '    permissions: write-all',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with:',
      '          persist-credentials: true',
      '  read-all-job:',
      '    runs-on: ubuntu-latest',
      '    permissions: read-all',
      '    steps:',
      '      - run: echo ok',
    ].join('\n');

    const badSecurityResult = auditWorkflowContent(badSecurityYaml, '.github/workflows/ci.yml');
    expect(badSecurityResult.violations).toEqual([
      {
        filePath: '.github/workflows/ci.yml',
        line: 3,
        reason:
          'workflow root permissions must not grant write scope "security-events: write"; scope write permissions to the specific job',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 4,
        reason:
          'workflow root permissions must not grant "actions: read"; scope actions: read to the specific job',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 6,
        reason: 'job "missing-perms" must declare an explicit permissions block',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 9,
        reason: 'actions/checkout step must set with.persist-credentials: false',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 12,
        reason:
          'job "broad-perms" permissions must not use "write-all"; declare explicit least-privilege scopes',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 16,
        reason: 'actions/checkout persist-credentials must be false',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 19,
        reason:
          'job "read-all-job" permissions must not use "read-all"; declare explicit least-privilege scopes',
      },
    ]);

    // Mutating real workflows in a temp copy to use write-all, omit job permissions, or drop persist-credentials: false fails CLI
    const tempDir = await mkdtemp(join(tmpdir(), 'turnleaf-perm-mutations-'));
    try {
      const ciOriginal = await readFile(join(workflowsDir, 'ci.yml'), 'utf8');

      await writeFile(
        join(tempDir, 'write-all.yml'),
        ciOriginal.replace('permissions:\n  contents: read', 'permissions: write-all'),
      );
      const writeAllCli = spawnSync(
        process.execPath,
        [scriptPath, join(tempDir, 'write-all.yml')],
        {
          encoding: 'utf8',
        },
      );
      expect(writeAllCli.status).toBe(1);
      expect(writeAllCli.stderr).toContain('write-all');

      await writeFile(
        join(tempDir, 'missing-job-perms.yml'),
        ciOriginal.replace('    permissions: {}\n', ''),
      );
      const missingPermsCli = spawnSync(
        process.execPath,
        [scriptPath, join(tempDir, 'missing-job-perms.yml')],
        { encoding: 'utf8' },
      );
      expect(missingPermsCli.status).toBe(1);
      expect(missingPermsCli.stderr).toContain(
        'job "ci-gate" must declare an explicit permissions block',
      );

      await writeFile(
        join(tempDir, 'persisted-creds.yml'),
        ciOriginal.replace('          persist-credentials: false\n', ''),
      );
      const persistedCredsCli = spawnSync(
        process.execPath,
        [scriptPath, join(tempDir, 'persisted-creds.yml')],
        { encoding: 'utf8' },
      );
      expect(persistedCredsCli.status).toBe(1);
      expect(persistedCredsCli.stderr).toContain('persist-credentials: false');
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('groups github-actions Dependabot updates so multi-step action suites update atomically', async () => {
    const dependabotPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '.github',
      'dependabot.yml',
    );
    const raw = await readFile(dependabotPath, 'utf8');
    const ast = parsers.yaml.parse(raw);
    expect(ast.children).toHaveLength(1);
    expect(raw).toMatch(
      /package-ecosystem:\s*github-actions[\s\S]*?groups:\s*\n\s+github-actions:\s*\n\s+patterns:\s*\['\*'\]/,
    );
  });
  it('keeps the Linux manifest preflight and grouped npm updates', async () => {
    const codeqlWorkflow = await readFile(join(workflowsDir, 'codeql.yml'), 'utf8');
    const dependabotPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '.github',
      'dependabot.yml',
    );
    const dependabot = await readFile(dependabotPath, 'utf8');
    expect(codeqlWorkflow).toContain(
      "if: github.event_name != 'pull_request' || steps.ios_changes.outputs.ios_changed == 'true'",
    );
    expect(codeqlWorkflow).toContain('node scripts/ios-sync.mjs --check --manifests-only');
    expect(codeqlWorkflow).toContain('npm run ios:check');
    for (const groupName of [
      'capacitor',
      'capacitor-plugins',
      'svelte',
      'eslint',
      'tailwindcss',
      'vite',
      'skeleton',
    ]) {
      expect(dependabot).toMatch(new RegExp(`^\\s{6}${groupName}:$`, 'm'));
    }
    expect(dependabot).toMatch(
      /capacitor-plugins:\s*\n\s+patterns:[\s\S]*?exclude-patterns:\s*\n\s+-\s*'@capacitor\/core'\s*\n\s+-\s*'@capacitor\/cli'\s*\n\s+-\s*'@capacitor\/android'\s*\n\s+-\s*'@capacitor\/ios'/,
    );
  });
});
