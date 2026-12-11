import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import { describe, expect, it } from 'vitest';
import {
  auditDependabotConfig,
  auditDockerfileContent,
  auditWorkflowContent,
  checkWorkflowPins,
  deriveRepoRoot,
  formatPinViolations,
  runCli,
  validateContainerImage,
  validateUsesReference,
} from './check-workflow-pins.mjs';
import {
  auditDuplicateMappingKeys,
  auditJobTimeoutMinutes,
  buildAliasContext,
  collectMappingEntries,
  getEntryMap,
  MAX_JOB_TIMEOUT_MINUTES,
  MIN_JOB_TIMEOUT_MINUTES,
  normalizeGitHubExpression,
  parseBoundedTimeoutMinutes,
  readScalarValue,
  splitTopLevelLogicalClauses,
  unwrapOuterExpressionParens,
} from './workflow-yaml-ast.mjs';

const scriptDir = dirname(fileURLToPath(import.meta.url));
const scriptPath = resolve(scriptDir, 'check-workflow-pins.mjs');
const workflowsDir = resolve(scriptDir, '..', '.github', 'workflows');

describe('workflow SHA pin verification', () => {
  it('passes on all repository workflows with 64 pinned uses steps', async () => {
    const result = await checkWorkflowPins();
    expect(result.ok).toBe(true);
    expect(result.workflowCount).toBe(5);
    expect(result.checkedCount).toBe(64);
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

    expect(ciWorkflow).toContain('run: npm run android:verify');
    expect(ciWorkflow.indexOf(wrapperValidationPin)).toBeLessThan(
      ciWorkflow.indexOf('run: npm run android:verify'),
    );
    const codeqlAndroidCheckStep = 'run: npm run android:check -- --no-daemon';
    const codeqlInitStep = '- name: Initialize CodeQL';
    const codeqlCompileJavaStep = 'run: ./gradlew :app:compileDebugJavaWithJavac --no-daemon';
    expect(codeqlWorkflow).toContain(codeqlAndroidCheckStep);
    expect(codeqlWorkflow.indexOf(wrapperValidationPin)).toBeLessThan(
      codeqlWorkflow.indexOf(codeqlAndroidCheckStep),
    );
    expect(codeqlWorkflow.indexOf(codeqlAndroidCheckStep)).toBeLessThan(
      codeqlWorkflow.indexOf(codeqlInitStep),
    );
    expect(codeqlWorkflow.indexOf(codeqlInitStep)).toBeLessThan(
      codeqlWorkflow.indexOf(codeqlCompileJavaStep),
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

  it('gates macos-latest jobs on iOS changes and skips closed and non-base edited pull_request runs without path filters', async () => {
    const [ciWorkflow, codeqlWorkflow, depReviewWorkflow] = await Promise.all([
      readFile(join(workflowsDir, 'ci.yml'), 'utf8'),
      readFile(join(workflowsDir, 'codeql.yml'), 'utf8'),
      readFile(join(workflowsDir, 'dependency-review.yml'), 'utf8'),
    ]);

    expect(ciWorkflow).not.toMatch(/^\s+paths\s*:/m);
    expect(codeqlWorkflow).not.toMatch(/^\s+paths\s*:/m);
    expect(depReviewWorkflow).not.toMatch(/^\s+paths\s*:/m);

    expect(ciWorkflow).toContain('- edited');
    expect(ciWorkflow).toContain('- closed');
    expect(ciWorkflow).toContain('actions: read');
    expect(ciWorkflow).toContain('GITHUB_WORKFLOW_FILE: ci.yml');
    expect(ciWorkflow).toContain(
      "!(github.event.action == 'edited' && !github.event.changes.base.ref.from)",
    );
    expect(ciWorkflow).toContain("needs.web-checks.result == 'success'");
    expect(ciWorkflow).toContain("needs.web-checks.outputs.ios_changed == 'true'");
    expect(ciWorkflow).toContain("needs.android-checks.result == 'success'");
    expect(ciWorkflow).toContain('run: npm run ios:check');
    expect(ciWorkflow).toContain('ci-gate:');
    expect(ciWorkflow).toContain("if: always() && github.event.action != 'closed'");

    const webChecksSection = ciWorkflow.slice(
      ciWorkflow.indexOf('  web-checks:'),
      ciWorkflow.indexOf('  ios-manifest-check:'),
    );
    expect(webChecksSection).not.toContain('actions/setup-java');
    expect(webChecksSection).not.toContain('gradle/actions/wrapper-validation');
    expect(webChecksSection).not.toContain('android-actions/setup-android');
    expect(webChecksSection.indexOf('run: npm ci')).toBeLessThan(
      webChecksSection.indexOf('run: npm run verify'),
    );

    const iosManifestSection = ciWorkflow.slice(
      ciWorkflow.indexOf('  ios-manifest-check:'),
      ciWorkflow.indexOf('  android-checks:'),
    );
    expect(iosManifestSection).toContain('needs: web-checks');

    const androidChecksSection = ciWorkflow.slice(
      ciWorkflow.indexOf('  android-checks:'),
      ciWorkflow.indexOf('  ios-simulator-build:'),
    );
    expect(androidChecksSection).toContain('needs: web-checks');

    const iosSimulatorSection = ciWorkflow.slice(
      ciWorkflow.indexOf('  ios-simulator-build:'),
      ciWorkflow.indexOf('  android-emulator-smoke:'),
    );
    expect(iosSimulatorSection).toContain('needs: web-checks');

    const androidSmokeSection = ciWorkflow.slice(
      ciWorkflow.indexOf('  android-emulator-smoke:'),
      ciWorkflow.indexOf('  ci-gate:'),
    );
    expect(androidSmokeSection).toContain('needs: android-checks');
    expect(androidSmokeSection).toContain('name: android-debug-apk');

    expect(codeqlWorkflow).toContain('- edited');
    expect(codeqlWorkflow).toContain('- closed');
    expect(codeqlWorkflow).toContain('name: analyze (swift)');
    expect(codeqlWorkflow).toContain("needs.detect-ios-changes.result == 'success'");
    expect(codeqlWorkflow).toContain(
      "(github.event_name != 'pull_request' || needs.detect-ios-changes.outputs.ios_changed == 'true')",
    );
    expect(codeqlWorkflow).toContain("TURNLEAF_REUSE_WEB_BUILD: 'true'");
    expect(codeqlWorkflow).toContain('dist/index.html');
    expect(codeqlWorkflow).toContain('run: node scripts/ios-sync.mjs --cache-keys');
    expect(codeqlWorkflow).not.toContain('--spm-only');
    expect(codeqlWorkflow).toContain('path: ios/App/DerivedData/Build/Intermediates.noindex');
    expect(codeqlWorkflow).toContain(
      'key: ios-intermediates-${{ runner.os }}-${{ runner.arch }}-${{ steps.ios-cache-keys.outputs.xcode_key }}-${{ steps.ios-cache-keys.outputs.spm_key }}-${{ steps.ios-cache-keys.outputs.intermediates_key }}',
    );
    const swiftJobSection = codeqlWorkflow.slice(codeqlWorkflow.indexOf('analyze-swift:'));
    expect(swiftJobSection).toContain('ios/App/DerivedData/Build/Intermediates.noindex/App.build');
    expect(swiftJobSection).toContain(
      'ios/App/DerivedData/Build/Intermediates.noindex/CapApp-SPM.build',
    );
    expect(swiftJobSection).toContain(
      'ios/App/DerivedData/Build/Products/Debug-iphonesimulator/App.app',
    );
    expect(swiftJobSection).toContain(
      "find ios/App/App ios/App/CapApp-SPM/Sources -name '*.swift' -exec touch {} +",
    );
    expect(
      swiftJobSection.indexOf('ios/App/DerivedData/Build/Intermediates.noindex/App.build'),
    ).toBeLessThan(swiftJobSection.indexOf('- name: Initialize CodeQL'));
    expect(
      swiftJobSection.indexOf(
        "find ios/App/App ios/App/CapApp-SPM/Sources -name '*.swift' -exec touch {} +",
      ),
    ).toBeLessThan(swiftJobSection.indexOf('- name: Initialize CodeQL'));
    expect(codeqlWorkflow).toContain('category: /language:swift');
    expect(codeqlWorkflow).toContain('codeql-gate:');
    expect(codeqlWorkflow).toContain("if: always() && github.event.action != 'closed'");

    expect(depReviewWorkflow).toContain('- edited');
    expect(depReviewWorkflow).toContain('- closed');
    expect(depReviewWorkflow).toContain('scan-dependencies:');
    expect(depReviewWorkflow).toContain('dependency-review:');
    expect(depReviewWorkflow).toContain("if: always() && github.event.action != 'closed'");
  });

  it('executes codeql-gate, ci-gate, and dependency-review gate logic deterministically across push, schedule, PR, retarget, and non-base edit polling', async () => {
    const extractGateScript = async (workflowFile, gateJobId) => {
      const workflowContent = await readFile(join(workflowsDir, workflowFile), 'utf8');
      const ast = parsers.yaml.parse(workflowContent);
      const rootMap = ast.children[0].children.find((node) => node.type === 'documentBody')
        .children[0];
      const jobsMap = rootMap.children.find((item) => item.children[0].children[0].value === 'jobs')
        .children[1].children[0];
      const gateJob = jobsMap.children.find(
        (item) => item.children[0].children[0].value === gateJobId,
      ).children[1].children[0];
      const stepsSeq = gateJob.children.find(
        (item) => item.children[0].children[0].value === 'steps',
      ).children[1].children[0];
      const runStep = stepsSeq.children.find((stepItem) =>
        stepItem.children[0].children.some((item) => item.children[0].children[0].value === 'run'),
      );
      return runStep.children[0].children.find(
        (item) => item.children[0].children[0].value === 'run',
      ).children[1].children[0].value;
    };

    const [codeqlRunScript, ciRunScript, depReviewRunScript] = await Promise.all([
      extractGateScript('codeql.yml', 'codeql-gate'),
      extractGateScript('ci.yml', 'ci-gate'),
      extractGateScript('dependency-review.yml', 'dependency-review'),
    ]);

    const execCodeqlSync = (envOverrides) =>
      spawnSync('sh', ['-c', codeqlRunScript], {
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

    // Non-iOS PR passes when analyze-swift skips; retarget edited (BASE_REF_FROM set) checks direct results
    expect(execCodeqlSync({}).status).toBe(0);
    expect(
      execCodeqlSync({
        GITHUB_EVENT_ACTION: 'edited',
        BASE_REF_FROM: 'feature/parent-stack',
        IOS_CHANGED: 'true',
        ANALYZE_SWIFT_RESULT: 'success',
      }).status,
    ).toBe(0);
    expect(
      execCodeqlSync({
        GITHUB_EVENT_ACTION: 'edited',
        BASE_REF_FROM: 'feature/parent-stack',
        IOS_CHANGED: 'true',
        ANALYZE_SWIFT_RESULT: 'skipped',
      }).status,
    ).toBe(1);

    // iOS PR fails if analyze-swift skips or fails, passes when analyze-swift succeeds
    expect(execCodeqlSync({ IOS_CHANGED: 'true', ANALYZE_SWIFT_RESULT: 'skipped' }).status).toBe(1);
    expect(execCodeqlSync({ IOS_CHANGED: 'true', ANALYZE_SWIFT_RESULT: 'failure' }).status).toBe(1);
    expect(execCodeqlSync({ IOS_CHANGED: 'true', ANALYZE_SWIFT_RESULT: 'success' }).status).toBe(0);

    // Upstream detect-ios-changes or analyze failures always fail codeql-gate
    expect(execCodeqlSync({ DETECT_IOS_RESULT: 'failure' }).status).toBe(1);
    expect(execCodeqlSync({ ANALYZE_RESULT: 'cancelled' }).status).toBe(1);

    // Default-branch push, schedule, and workflow_dispatch require analyze-swift=success even when ios_changed=false
    for (const eventName of ['push', 'schedule', 'workflow_dispatch']) {
      expect(
        execCodeqlSync({
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_ACTION: '',
          IOS_CHANGED: 'false',
          ANALYZE_SWIFT_RESULT: 'skipped',
        }).status,
      ).toBe(1);
      expect(
        execCodeqlSync({
          GITHUB_EVENT_NAME: eventName,
          GITHUB_EVENT_ACTION: '',
          IOS_CHANGED: 'false',
          ANALYZE_SWIFT_RESULT: 'success',
        }).status,
      ).toBe(0);
    }

    const execCiSync = (envOverrides) =>
      spawnSync('sh', ['-c', ciRunScript], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_ACTION: 'synchronize',
          BASE_REF_FROM: '',
          WEB_CHECKS_RESULT: 'success',
          IOS_MANIFEST_RESULT: 'success',
          ANDROID_CHECKS_RESULT: 'success',
          ANDROID_SMOKE_RESULT: 'success',
          IOS_SIMULATOR_RESULT: 'skipped',
          IOS_CHANGED: 'false',
          ...envOverrides,
        },
      });

    expect(execCiSync({}).status).toBe(0);
    expect(execCiSync({ IOS_CHANGED: 'true', IOS_SIMULATOR_RESULT: 'skipped' }).status).toBe(1);
    expect(execCiSync({ IOS_CHANGED: 'true', IOS_SIMULATOR_RESULT: 'success' }).status).toBe(0);
    expect(execCiSync({ WEB_CHECKS_RESULT: 'failure' }).status).toBe(1);
    expect(execCiSync({ IOS_MANIFEST_RESULT: 'failure' }).status).toBe(1);
    expect(execCiSync({ ANDROID_CHECKS_RESULT: 'failure' }).status).toBe(1);
    expect(execCiSync({ ANDROID_SMOKE_RESULT: 'cancelled' }).status).toBe(1);
    expect(
      execCiSync({
        GITHUB_EVENT_ACTION: 'edited',
        BASE_REF_FROM: 'feature/parent-stack',
        IOS_CHANGED: 'true',
        IOS_SIMULATOR_RESULT: 'success',
      }).status,
    ).toBe(0);

    const execDepReviewSync = (envOverrides) =>
      spawnSync('sh', ['-c', depReviewRunScript], {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          GITHUB_EVENT_NAME: 'pull_request',
          GITHUB_EVENT_ACTION: 'synchronize',
          BASE_REF_FROM: '',
          SCAN_RESULT: 'success',
          ...envOverrides,
        },
      });

    expect(execDepReviewSync({}).status).toBe(0);
    expect(execDepReviewSync({ SCAN_RESULT: 'failure' }).status).toBe(1);
    expect(execDepReviewSync({ SCAN_RESULT: 'skipped' }).status).toBe(1);
    expect(
      execDepReviewSync({
        GITHUB_EVENT_ACTION: 'edited',
        BASE_REF_FROM: 'feature/parent-stack',
        SCAN_RESULT: 'success',
      }).status,
    ).toBe(0);

    const gateSpecs = [
      {
        workflowFile: 'codeql.yml',
        gateName: 'codeql-gate',
        label: 'CodeQL',
        script: codeqlRunScript,
        pollEnvKey: 'CODEQL_GATE_POLL_MS',
        maxWaitEnvKey: 'CODEQL_GATE_MAX_WAIT_MS',
        skippedEnv: {
          DETECT_IOS_RESULT: 'skipped',
          ANALYZE_RESULT: 'skipped',
          ANALYZE_SWIFT_RESULT: 'skipped',
          IOS_CHANGED: '',
        },
        upstreamJobs: ['detect-ios-changes', 'analyze', 'analyze (swift)'],
      },
      {
        workflowFile: 'ci.yml',
        gateName: 'ci-gate',
        label: 'CI',
        script: ciRunScript,
        pollEnvKey: 'CI_GATE_POLL_MS',
        maxWaitEnvKey: 'CI_GATE_MAX_WAIT_MS',
        skippedEnv: {
          WEB_CHECKS_RESULT: 'skipped',
          IOS_MANIFEST_RESULT: 'skipped',
          ANDROID_CHECKS_RESULT: 'skipped',
          ANDROID_SMOKE_RESULT: 'skipped',
          IOS_SIMULATOR_RESULT: 'skipped',
          IOS_CHANGED: '',
        },
        upstreamJobs: [
          'web-checks',
          'ios-manifest-check',
          'android-checks',
          'ios-simulator-build',
          'android-emulator-smoke',
        ],
      },
      {
        workflowFile: 'dependency-review.yml',
        gateName: 'dependency-review',
        label: 'Dependency Review',
        script: depReviewRunScript,
        pollEnvKey: 'DEPENDENCY_REVIEW_GATE_POLL_MS',
        maxWaitEnvKey: 'DEPENDENCY_REVIEW_GATE_MAX_WAIT_MS',
        skippedEnv: {
          SCAN_RESULT: 'skipped',
        },
        upstreamJobs: ['scan-dependencies'],
      },
    ];

    for (const spec of gateSpecs) {
      let runsPolls = 0;
      let finalConclusion = 'success';
      let includeFailedGateOnlyRun = false;
      let includePassedGateOnlyRun = false;
      let neverComplete = false;
      let runsHttpStatus = 200;
      let jobsHttpStatus = 200;
      const observedRunUrls = [];

      const activeServer = createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

        if (reqUrl.pathname.endsWith('/jobs')) {
          if (jobsHttpStatus !== 200) {
            res.writeHead(jobsHttpStatus, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: 'jobs error' }));
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          if (
            reqUrl.pathname.endsWith('/actions/runs/603/jobs') ||
            reqUrl.pathname.endsWith('/actions/runs/605/jobs')
          ) {
            const gateConclusion = reqUrl.pathname.endsWith('/actions/runs/605/jobs')
              ? 'success'
              : 'failure';
            res.end(
              JSON.stringify({
                jobs: [
                  ...spec.upstreamJobs.map((name) => ({
                    name,
                    status: 'completed',
                    conclusion: 'skipped',
                  })),
                  { name: spec.gateName, status: 'completed', conclusion: gateConclusion },
                ],
              }),
            );
            return;
          }

          const done = !neverComplete && runsPolls >= 2;
          res.end(
            JSON.stringify({
              jobs: spec.upstreamJobs.map((name, idx) => ({
                name,
                status: idx === 0 && !done ? 'in_progress' : 'completed',
                conclusion: idx === 0 && !done ? null : finalConclusion,
              })),
            }),
          );
          return;
        }

        observedRunUrls.push(reqUrl.pathname + reqUrl.search);
        if (runsHttpStatus !== 200) {
          res.writeHead(runsHttpStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ message: 'runs error' }));
          return;
        }

        runsPolls += 1;
        const done = !neverComplete && runsPolls >= 2;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            workflow_runs: [
              { id: 606, status: 'in_progress', conclusion: null },
              { id: 604, status: 'completed', conclusion: 'skipped' },
              ...(includePassedGateOnlyRun
                ? [{ id: 605, status: 'completed', conclusion: 'success' }]
                : []),
              ...(includeFailedGateOnlyRun
                ? [{ id: 603, status: 'completed', conclusion: 'failure' }]
                : []),
              {
                id: 601,
                status: done ? 'completed' : 'in_progress',
                conclusion: done ? finalConclusion : null,
              },
            ],
          }),
        );
      });

      await new Promise((resolveListen) => activeServer.listen(0, '127.0.0.1', resolveListen));
      try {
        const { port } = activeServer.address();
        const execPollingGate = (extraEnv = {}) =>
          new Promise((resolveExit) => {
            const child = spawn('sh', ['-c', spec.script], {
              stdio: ['ignore', 'pipe', 'pipe'],
              env: {
                PATH: process.env.PATH,
                GITHUB_TOKEN: 'test-token',
                GITHUB_API_URL: `http://127.0.0.1:${port}`,
                GITHUB_REPOSITORY: 'sgerner/turnleaf',
                GITHUB_RUN_ID: '606',
                GITHUB_EVENT_NAME: 'pull_request',
                GITHUB_EVENT_ACTION: 'edited',
                BASE_REF_FROM: '',
                PULL_REQUEST_HEAD_SHA: '117257ce4e928fe0efc82e67e25ec793167c8227',
                [spec.pollEnvKey]: '15',
                [spec.maxWaitEnvKey]: '500',
                ...spec.skippedEnv,
                ...extraEnv,
              },
            });
            let stderr = '';
            child.stderr.on('data', (chunk) => {
              stderr += String(chunk);
            });
            child.once('close', (code) => resolveExit({ code, stderr }));
          });

        // 1. Active in_progress run polls until completion without status=completed query param
        runsPolls = 0;
        includeFailedGateOnlyRun = false;
        includePassedGateOnlyRun = false;
        neverComplete = false;
        runsHttpStatus = 200;
        jobsHttpStatus = 200;
        finalConclusion = 'success';
        const activePass = await execPollingGate();
        expect(activePass).toEqual({ code: 0, stderr: '' });
        expect(runsPolls).toBeGreaterThanOrEqual(2);
        expect(observedRunUrls[0]).toContain(`/actions/workflows/${spec.workflowFile}/runs?`);
        expect(observedRunUrls[0]).not.toContain('status=completed');

        // 2. Prior failed gate-only edit run never shadows active passing real run
        runsPolls = 0;
        includeFailedGateOnlyRun = true;
        includePassedGateOnlyRun = false;
        finalConclusion = 'success';
        const shadowedByFailedGate = await execPollingGate();
        expect(shadowedByFailedGate).toEqual({ code: 0, stderr: '' });
        expect(runsPolls).toBeGreaterThanOrEqual(2);

        // 3. Prior passed gate-only edit run never masks a failing real/retarget run
        runsPolls = 0;
        includeFailedGateOnlyRun = false;
        includePassedGateOnlyRun = true;
        finalConclusion = 'failure';
        const shadowedByPassedGate = await execPollingGate();
        expect(shadowedByPassedGate.code).toBe(1);
        expect(shadowedByPassedGate.stderr).toContain(`No prior passing ${spec.label} run found`);

        // 4. Fails closed when deadline expires on stuck active run
        runsPolls = 0;
        includePassedGateOnlyRun = false;
        neverComplete = true;
        const timeoutResult = await execPollingGate({ [spec.maxWaitEnvKey]: '35' });
        expect(timeoutResult.code).toBe(1);
        expect(timeoutResult.stderr).toContain(
          `Timed out waiting for active ${spec.label} run 601`,
        );

        // 5. Fails closed when /runs or /jobs API lookup returns HTTP 5xx
        neverComplete = false;
        runsHttpStatus = 503;
        const runsApiError = await execPollingGate();
        expect(runsApiError.code).toBe(1);
        expect(runsApiError.stderr).toContain(`${spec.label} history lookup returned HTTP 503`);

        runsHttpStatus = 200;
        jobsHttpStatus = 502;
        const jobsApiError = await execPollingGate();
        expect(jobsApiError.code).toBe(1);
        expect(jobsApiError.stderr).toContain(
          `${spec.label} jobs lookup for run 601 returned HTTP 502`,
        );
      } finally {
        await new Promise((resolveClose) => activeServer.close(resolveClose));
      }
    }
  }, 20_000);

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
      'concurrency: { group: local-check, cancel-in-progress: false }',
      'jobs:',
      '  local-check:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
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
      'concurrency: { group: ci, cancel-in-progress: true }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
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
    expect(result.violations.map((item) => item.line)).toEqual([9, 10, 11, 12, 13]);
    expect(formatPinViolations(result.violations)).toContain('.github/workflows/ci.yml:9');
    expect(formatPinViolations(result.violations)).toContain('.github/workflows/ci.yml:10');
  });

  it('ignores uses strings inside YAML block scalars and comments while rejecting multiline uses', () => {
    const workflow = [
      'name: Block scalar check',
      'concurrency: { group: scalar, cancel-in-progress: false }',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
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
        line: 14,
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
      'concurrency: { group: variants, cancel-in-progress: true }',
      'jobs:',
      '  reusable:',
      '    permissions: {}',
      "    'uses': org/shared/.github/workflows/ci.yml@1111111111111111111111111111111111111111 # v1.2.0",
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 15',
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
      'concurrency: { group: bad-flow, cancel-in-progress: false }',
      'jobs:',
      '  call: { "uses": "org/shared/.github/workflows/ci.yml@main", permissions: {} }',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: {}',
      '    steps:',
      '      - { uses: "actions/setup-node@v7" }',
      '      - *bad_step',
    ].join('\n');

    const invalidResult = auditWorkflowContent(unpinnedVariants, '.github/workflows/bad-flow.yml');
    expect(invalidResult.checkedCount).toBe(3);
    expect(invalidResult.violations.map((item) => item.line)).toEqual([5, 11, 12]);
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
      'concurrency: { group: aliases, cancel-in-progress: false }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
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
        line: 8,
        reason: 'unresolved YAML alias "*missing_pin"',
      },
      {
        filePath: '.github/workflows/aliases.yml',
        line: 10,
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
      'concurrency: { group: containers, cancel-in-progress: false }',
      'jobs:',
      '  shorthand:',
      `    container: node:22-alpine@sha256:${digestA}`,
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: {}',
      '    steps:',
      '      - run: node -v',
      '  mapped:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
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
      'concurrency: { group: bad-containers, cancel-in-progress: false }',
      'jobs:',
      '  bad-job:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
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
    expect(badResult.violations.map((item) => item.line)).toEqual([7, 10, 11, 14]);
  });

  it('rejects split CodeQL sub-action SHAs and mismatched version comments across steps and workflows', async () => {
    const splitCodeql = [
      'name: CodeQL',
      'concurrency: { group: codeql, cancel-in-progress: false }',
      'jobs:',
      '  analyze:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 45',
      '    permissions: { contents: read, security-events: write }',
      '    steps:',
      '      - uses: github/codeql-action/init@33d7b85da1a04171e211befe2c739303b9a4c066 # v4.39.4',
      '      - uses: github/codeql-action/analyze@915412ff23e8b7659517e607487dbeae018f2934 # v4.39.5',
    ].join('\n');

    const splitResult = auditWorkflowContent(splitCodeql, '.github/workflows/codeql.yml');
    expect(splitResult.checkedCount).toBe(2);
    expect(splitResult.violations).toHaveLength(1);
    expect(splitResult.violations[0].line).toBe(10);
    expect(splitResult.violations[0].reason).toContain('mismatches');

    const mismatchedComment = [
      'concurrency: { group: codeql, cancel-in-progress: false }',
      'jobs:',
      '  analyze:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 45',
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
    expect(commentMismatchResult.violations[0].line).toBe(9);

    const tempRepo = await mkdtemp(join(tmpdir(), 'turnleaf-cross-workflow-'));
    try {
      const workflowsDir = join(tempRepo, '.github', 'workflows');
      await mkdir(workflowsDir, { recursive: true });
      await writeFile(
        join(workflowsDir, 'a.yml'),
        'concurrency: { group: a, cancel-in-progress: false }\njobs:\n  a:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    permissions: { contents: read }\n    steps:\n      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n        with: { persist-credentials: false }\n',
      );
      await writeFile(
        join(workflowsDir, 'b.yml'),
        'concurrency: { group: b, cancel-in-progress: false }\njobs:\n  b:\n    runs-on: ubuntu-latest\n    timeout-minutes: 10\n    permissions: { contents: read }\n    steps:\n      - uses: actions/checkout@1111111111111111111111111111111111111111 # v7.0.0\n        with: { persist-credentials: false }\n',
      );

      const crossResult = await checkWorkflowPins({ workflowsDir, cwd: tempRepo });
      expect(crossResult.ok).toBe(false);
      expect(crossResult.violations).toHaveLength(1);
      expect(crossResult.violations[0].filePath).toBe(join('.github', 'workflows', 'b.yml'));
      expect(crossResult.violations[0].line).toBe(8);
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
          'concurrency: { group: reusable, cancel-in-progress: false }',
          'jobs:',
          '  verify:',
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 10',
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
          'concurrency: { group: ci, cancel-in-progress: false }',
          'jobs:',
          '  call-reusable:',
          '    permissions: {}',
          '    uses: ./.github/workflows/reusable.yaml',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 10',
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
          'concurrency: { group: ci, cancel-in-progress: false }',
          'jobs:',
          '  missing-reusable:',
          '    permissions: {}',
          '    uses: ./.github/workflows/missing.yml',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 10',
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
          line: 5,
          reason:
            'local action path "./.github/workflows/missing.yml" does not exist in repository',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 11,
          reason: 'local action path "./../escape-outside" escapes repository root',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 12,
          reason:
            'local action path "./.github/actions/does-not-exist" does not exist in repository',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 13,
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
          'concurrency: { group: ci, cancel-in-progress: false }',
          'jobs:',
          '  build:',
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 10',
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
          line: 10,
          reason:
            'local action "./.github/actions/linked-setup" manifest "action.yml" escapes repository root',
        },
        {
          filePath: join('.github', 'workflows', 'ci.yml'),
          line: 11,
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
        const jobPermEntries = permField.children[1].children[0].children.map((entry) => [
          entry.children[0].children[0].value,
          entry.children[1].children[0].value,
        ]);
        if (
          (fileName === 'ci.yml' && jobId === 'ci-gate') ||
          (fileName === 'codeql.yml' && jobId === 'codeql-gate') ||
          (fileName === 'dependency-review.yml' && jobId === 'dependency-review')
        ) {
          expect(
            jobPermEntries,
            `${fileName} gate "${jobId}" must grant actions: read only`,
          ).toEqual([['actions', 'read']]);
          const stepsField = jobNode.children.find(
            (field) => field.children[0].children[0].value === 'steps',
          );
          const stepUses = (stepsField.children[1].children[0].children ?? [])
            .map((stepItem) =>
              stepItem.children[0].children.find(
                (stepField) => stepField.children[0].children[0].value === 'uses',
              ),
            )
            .filter(Boolean)
            .map((usesItem) => usesItem.children[1].children[0].value);
          expect(
            stepUses.filter((uses) => /^actions\/checkout(?:@|\/|$)/i.test(uses)),
            `${fileName} gate "${jobId}" must remain checkout-free`,
          ).toEqual([]);
          expect(
            stepUses,
            `${fileName} gate "${jobId}" must only use pinned actions/setup-node`,
          ).toEqual([expect.stringMatching(/^actions\/setup-node@[0-9a-f]{40}$/)]);
        }
        if (fileName === 'dependency-review.yml' && jobId === 'scan-dependencies') {
          expect(jobPermEntries).toEqual([['contents', 'read']]);
        }
      }

      const checkoutMatches = content.match(/uses:\s*actions\/checkout@/g) ?? [];
      totalCheckouts += checkoutMatches.length;
    }
    expect(totalCheckouts).toBe(11);

    // Rejects write-all, read-all, root write scopes, root actions: read, omitted job permissions, and persisted credentials
    const badSecurityYaml = [
      'concurrency: { group: ci, cancel-in-progress: true }',
      'permissions:',
      '  contents: read',
      '  security-events: write',
      '  actions: read',
      'jobs:',
      '  missing-perms:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '  broad-perms:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: write-all',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with:',
      '          persist-credentials: true',
      '  read-all-job:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: read-all',
      '    steps:',
      '      - run: echo ok',
    ].join('\n');

    const badSecurityResult = auditWorkflowContent(badSecurityYaml, '.github/workflows/ci.yml');
    expect(badSecurityResult.violations).toEqual([
      {
        filePath: '.github/workflows/ci.yml',
        line: 4,
        reason:
          'workflow root permissions must not grant write scope "security-events: write"; scope write permissions to the specific job',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 5,
        reason:
          'workflow root permissions must not grant "actions: read"; scope actions: read to the specific job',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 7,
        reason: 'job "missing-perms" must declare an explicit permissions block',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 11,
        reason: 'actions/checkout step must set with.persist-credentials: false',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 15,
        reason:
          'job "broad-perms" permissions must not use "write-all"; declare explicit least-privilege scopes',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 19,
        reason: 'actions/checkout persist-credentials must be false',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 23,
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
        ciOriginal.replace(
          /(\n {2}ci-gate:[\s\S]*?)\n {4}permissions:\n {6}actions: read\n/,
          '$1\n',
        ),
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

  it('enforces PR trigger parity, edit-aware concurrency, and closed guards across pull_request workflows', () => {
    const validPrWorkflow = [
      'name: PR Guard Check',
      'on:',
      '  pull_request:',
      '    types:',
      '      - opened',
      '      - synchronize',
      '      - reopened',
      '      - edited',
      '      - closed',
      'concurrency:',
      "  group: ${{ github.workflow }}-${{ (github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) && github.event.pull_request.number) || github.run_id }}",
      "  cancel-in-progress: ${{ github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) }}",
      'permissions:',
      '  contents: read',
      'jobs:',
      '  scan:',
      '    if: >-',
      "      github.event.action != 'closed' &&",
      "      !(github.event.action == 'edited' && !github.event.changes.base.ref.from)",
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions:',
      '      contents: read',
      '    steps:',
      '      - run: echo ok',
      '  gate:',
      '    needs: scan',
      "    if: always() && github.event.action != 'closed'",
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions:',
      '      actions: read',
      '    steps:',
      '      - run: echo gate',
    ].join('\n');

    expect(auditWorkflowContent(validPrWorkflow, '.github/workflows/pr.yml').violations).toEqual(
      [],
    );

    const barePrWorkflow = [
      'on:',
      '  pull_request:',
      'concurrency:',
      '  group: ${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}',
      "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
      'permissions:',
      '  contents: read',
      'jobs:',
      '  unconditional-job:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: {}',
      '    steps:',
      '      - run: echo ok',
      '  or-bypass-gate:',
      "    if: always() || github.event.action != 'closed'",
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: {}',
      '    steps:',
      '      - run: echo bypass',
    ].join('\n');

    const barePrResult = auditWorkflowContent(
      barePrWorkflow,
      '.github/workflows/dependency-review.yml',
    );
    expect(barePrResult.violations.map((v) => v.reason)).toEqual([
      'pull_request trigger must declare explicit activity types: opened, synchronize, reopened, edited, closed',
      expect.stringContaining('concurrency.group must isolate non-base edited runs'),
      expect.stringContaining('concurrency.cancel-in-progress must preserve active runs'),
      'job "unconditional-job" in pull_request workflow must guard against closed events with "github.event.action != \'closed\'"',
      'job "or-bypass-gate" in pull_request workflow must guard against closed events with "github.event.action != \'closed\'"',
    ]);

    const missingEditedAndClosedTypes = validPrWorkflow
      .replace('      - edited\n', '')
      .replace('      - closed\n', '');
    const missingTypesResult = auditWorkflowContent(
      missingEditedAndClosedTypes,
      '.github/workflows/ci.yml',
    );
    expect(missingTypesResult.violations).toEqual([
      {
        filePath: '.github/workflows/ci.yml',
        line: 4,
        reason:
          'pull_request.types must match [opened, synchronize, reopened, edited, closed] (missing: edited, closed)',
      },
    ]);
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

  it('validates 7-day Dependabot cooldowns across all ecosystems and grouped Gradle updates', async () => {
    const dependabotPath = resolve(
      dirname(fileURLToPath(import.meta.url)),
      '..',
      '.github',
      'dependabot.yml',
    );
    const raw = await readFile(dependabotPath, 'utf8');
    expect(auditDependabotConfig(raw, '.github/dependabot.yml')).toEqual({
      checkedCount: 4,
      violations: [],
    });
    expect(raw).toMatch(
      /package-ecosystem:\s*gradle[\s\S]*?cooldown:\s*\n\s+default-days:\s*7[\s\S]*?groups:\s*\n\s+gradle:\s*\n\s+patterns:\s*\['\*'\]/,
    );

    const missingCooldownYaml = [
      'version: 2',
      'updates:',
      '  - package-ecosystem: npm',
      '    directory: /',
      '    groups:',
      '      all:',
      "        patterns: ['*']",
      '  - package-ecosystem: swift',
      '    directory: /ios/App',
      '    cooldown:',
      '      default-days: 6',
    ].join('\n');

    expect(auditDependabotConfig(missingCooldownYaml, '.github/dependabot.yml').violations).toEqual(
      [
        {
          filePath: '.github/dependabot.yml',
          line: 3,
          reason: 'Dependabot "npm" update entry must configure cooldown.default-days >= 7',
        },
        {
          filePath: '.github/dependabot.yml',
          line: 11,
          reason: 'Dependabot "swift" update entry cooldown.default-days must be an integer >= 7',
        },
      ],
    );

    const missingGradleGroupYaml = [
      'version: 2',
      'updates:',
      '  - package-ecosystem: gradle',
      '    directory: /android',
      '    cooldown:',
      '      default-days: 7',
      '  - package-ecosystem: github-actions',
      '    directory: /',
      '    cooldown:',
      '      default-days: 7',
      '    groups: {}',
    ].join('\n');

    expect(
      auditDependabotConfig(missingGradleGroupYaml, '.github/dependabot.yml').violations,
    ).toEqual([
      {
        filePath: '.github/dependabot.yml',
        line: 3,
        reason: 'Dependabot "gradle" update entry must define a non-empty groups mapping',
      },
      {
        filePath: '.github/dependabot.yml',
        line: 11,
        reason:
          'Dependabot "github-actions" update entry groups must define at least one update group',
      },
    ]);

    const nonWildcardGradleGroupYaml = [
      'version: 2',
      'updates:',
      '  - package-ecosystem: gradle',
      '    directory: /android',
      '    cooldown:',
      '      default-days: 7',
      '    groups:',
      '      androidx:',
      "        patterns: ['androidx.*']",
    ].join('\n');

    expect(
      auditDependabotConfig(nonWildcardGradleGroupYaml, '.github/dependabot.yml').violations,
    ).toEqual([
      {
        filePath: '.github/dependabot.yml',
        line: 7,
        reason:
          'Dependabot "gradle" groups must include a wildcard "*" pattern to consolidate weekly updates',
      },
    ]);

    const tempRepo = await mkdtemp(join(tmpdir(), 'turnleaf-dependabot-check-'));
    try {
      const tempWorkflowsDir = join(tempRepo, '.github', 'workflows');
      await mkdir(tempWorkflowsDir, { recursive: true });
      await writeFile(
        join(tempWorkflowsDir, 'ci.yml'),
        [
          'name: Temp CI',
          'on: workflow_dispatch',
          'concurrency:',
          '  group: temp-ci',
          '  cancel-in-progress: false',
          'permissions:',
          '  contents: read',
          'jobs:',
          '  test:',
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 10',
          '    permissions:',
          '      contents: read',
          '    steps:',
          '      - run: echo ok',
        ].join('\n'),
      );
      await writeFile(join(tempRepo, '.github', 'dependabot.yml'), missingGradleGroupYaml);

      const failedResult = await checkWorkflowPins({
        workflowsDir: tempWorkflowsDir,
        cwd: tempRepo,
      });
      expect(failedResult.ok).toBe(false);
      expect(failedResult.violations).toEqual([
        {
          filePath: '.github/dependabot.yml',
          line: 3,
          reason: 'Dependabot "gradle" update entry must define a non-empty groups mapping',
        },
        {
          filePath: '.github/dependabot.yml',
          line: 11,
          reason:
            'Dependabot "github-actions" update entry groups must define at least one update group',
        },
      ]);

      await writeFile(join(tempRepo, '.github', 'dependabot.yml'), raw);
      const passedResult = await checkWorkflowPins({
        workflowsDir: tempWorkflowsDir,
        cwd: tempRepo,
      });
      expect(passedResult.ok).toBe(true);
      expect(passedResult.violations).toEqual([]);
    } finally {
      await rm(tempRepo, { recursive: true, force: true });
    }
  });

  it('rejects duplicate YAML keys across mappings and flow mappings while preserving plain << anchor overrides', () => {
    const validAnchorOverride = [
      'x-defaults: &job_defaults',
      '  runs-on: ubuntu-latest',
      '  timeout-minutes: 10',
      '  permissions: { contents: read }',
      'concurrency: { group: overrides, cancel-in-progress: false }',
      'jobs:',
      '  build:',
      '    <<: *job_defaults',
      "    '<<': explicit-quoted-key",
      '    timeout-minutes: 25',
      '    steps:',
      '      - run: echo ok',
    ].join('\n');

    expect(auditWorkflowContent(validAnchorOverride, '.github/workflows/override.yml')).toEqual({
      checkedCount: 0,
      violations: [],
    });

    const duplicateKeysYaml = [
      'concurrency: { group: dup, cancel-in-progress: false }',
      'x-meta: { alpha: 1, "alpha": 2, \'<<\': 3, "<<": 4 }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with:',
      '          persist-credentials: false',
      '          "\\u0070ersist-credentials": true',
    ].join('\n');

    const dupResult = auditWorkflowContent(duplicateKeysYaml, '.github/workflows/dup.yml');
    expect(dupResult.violations).toEqual([
      {
        filePath: '.github/workflows/dup.yml',
        line: 2,
        reason: 'duplicate YAML key "alpha"',
      },
      {
        filePath: '.github/workflows/dup.yml',
        line: 2,
        reason: 'duplicate YAML key "<<"',
      },
      {
        filePath: '.github/workflows/dup.yml',
        line: 12,
        reason: 'duplicate YAML key "persist-credentials"',
      },
      {
        filePath: '.github/workflows/dup.yml',
        line: 12,
        reason: 'actions/checkout persist-credentials must be false',
      },
    ]);
  });

  it('audits Docker action runs.image, local Dockerfiles, multi-stage FROM aliases/scratch, and pinRegistry container digest alignment', async () => {
    const digestNodeA = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const digestNodeB = 'fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210';
    const digestAlpine = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';

    expect(
      auditWorkflowContent(
        [
          'name: Valid Docker Image Action',
          'runs:',
          '  using: docker',
          `  image: docker://alpine:3.20@sha256:${digestAlpine}`,
        ].join('\n'),
        '.github/actions/docker-inline/action.yml',
      ),
    ).toEqual({
      checkedCount: 1,
      violations: [],
    });

    expect(
      auditWorkflowContent(
        ['name: Missing Image Docker Action', 'runs:', '  using: docker'].join('\n'),
        '.github/actions/docker-missing/action.yml',
      ).violations,
    ).toEqual([
      {
        filePath: '.github/actions/docker-missing/action.yml',
        line: 3,
        reason: 'docker action runs mapping must specify runs.image',
      },
    ]);

    expect(
      auditWorkflowContent(
        [
          'name: Unpinned Docker Image Action',
          'runs:',
          '  using: docker',
          '  image: docker://alpine:3.20',
        ].join('\n'),
        '.github/actions/docker-unpinned/action.yml',
      ).violations,
    ).toEqual([
      {
        filePath: '.github/actions/docker-unpinned/action.yml',
        line: 4,
        reason: 'container image "alpine:3.20" must pin an immutable @sha256:<64-hex> digest',
      },
    ]);

    const multiStageDockerfile = [
      '# syntax=docker/dockerfile:1',
      `FROM --platform=linux/amd64 node:22-alpine@sha256:${digestNodeA} AS builder`,
      'RUN echo "building"',
      'FROM builder AS verifier',
      'FROM scratch',
      'COPY --from=verifier /bin/echo /echo',
    ].join('\n');
    expect(auditDockerfileContent(multiStageDockerfile, 'Dockerfile')).toEqual({
      checkedCount: 3,
      violations: [],
    });

    const badDockerfile = ['FROM forward_stage', 'FROM alpine:3.20 AS forward_stage'].join('\n');
    expect(
      auditDockerfileContent(badDockerfile, 'Dockerfile').violations.map((v) => v.line),
    ).toEqual([1, 2]);

    const tempRepo = await mkdtemp(join(tmpdir(), 'turnleaf-docker-actions-'));
    try {
      const workflowsDir = join(tempRepo, '.github', 'workflows');
      const dockerActionDir = join(tempRepo, '.github', 'actions', 'docker-helper');
      const dockerfileOnlyDir = join(tempRepo, 'tools', 'raw-docker');

      await mkdir(workflowsDir, { recursive: true });
      await mkdir(dockerActionDir, { recursive: true });
      await mkdir(dockerfileOnlyDir, { recursive: true });

      await writeFile(
        join(dockerActionDir, 'action.yml'),
        ['name: Docker Helper', 'runs:', '  using: docker', '  image: Dockerfile'].join('\n'),
      );
      await writeFile(
        join(dockerActionDir, 'Dockerfile'),
        [`FROM node:22-alpine@sha256:${digestNodeA} AS build`, 'FROM build', 'FROM scratch'].join(
          '\n',
        ),
      );
      await writeFile(
        join(dockerfileOnlyDir, 'Dockerfile'),
        `FROM alpine:3.20@sha256:${digestAlpine}\n`,
      );
      await writeFile(
        join(workflowsDir, 'ci.yml'),
        [
          'concurrency: { group: ci, cancel-in-progress: false }',
          'jobs:',
          '  test:',
          `    container: node:22-alpine@sha256:${digestNodeA}`,
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 15',
          '    permissions: { contents: read }',
          '    steps:',
          '      - uses: ./.github/actions/docker-helper',
          '      - uses: ./tools/raw-docker',
        ].join('\n'),
      );

      const alignedResult = await checkWorkflowPins({ workflowsDir, cwd: tempRepo });
      expect(alignedResult.ok).toBe(true);
      expect(alignedResult.workflowCount).toBe(4);
      expect(alignedResult.checkedCount).toBe(8);
      expect(alignedResult.violations).toEqual([]);

      await writeFile(
        join(dockerfileOnlyDir, 'Dockerfile'),
        `FROM node:22-alpine@sha256:${digestNodeB}\n`,
      );

      const driftedDigestResult = await checkWorkflowPins({ workflowsDir, cwd: tempRepo });
      expect(driftedDigestResult.ok).toBe(false);
      expect(driftedDigestResult.violations).toEqual([
        {
          filePath: join('tools', 'raw-docker', 'Dockerfile'),
          line: 1,
          reason: `container image "node:22-alpine@sha256:${digestNodeB}" mismatches "node:22-alpine@sha256:${digestNodeA}" at ${join('.github', 'actions', 'docker-helper', 'Dockerfile')}:1`,
        },
      ]);
    } finally {
      await rm(tempRepo, { recursive: true, force: true });
    }
  });

  it('enforces workflow/job concurrency and integer timeout-minutes (1..360) on runs-on jobs while skipping concurrency on action.yml', () => {
    const perJobConcurrencyAndReusable = [
      'jobs:',
      '  delegate:',
      '    concurrency:',
      '      group: delegate-${{ github.run_id }}',
      "      cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
      '    permissions: {}',
      '    uses: ./.github/workflows/reusable.yml',
      '  min-timeout:',
      '    concurrency: { group: min, cancel-in-progress: true }',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 1',
      '    permissions: {}',
      '    steps:',
      '      - run: echo min',
      '  max-timeout:',
      '    concurrency: { group: max, cancel-in-progress: false }',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 360',
      '    permissions: {}',
      '    steps:',
      '      - run: echo max',
    ].join('\n');

    expect(
      auditWorkflowContent(perJobConcurrencyAndReusable, '.github/workflows/bounds.yml').violations,
    ).toEqual([]);

    expect(
      auditWorkflowContent(
        [
          'name: Composite Action Without Concurrency',
          'runs:',
          '  using: composite',
          '  steps:',
          '    - run: echo hi',
          '      shell: bash',
        ].join('\n'),
        'action.yml',
      ).violations,
    ).toEqual([]);

    const invalidConcurrencyAndTimeouts = [
      'concurrency: shorthand-group-only',
      'jobs:',
      '  zero-timeout:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 0',
      '    permissions: {}',
      '    steps:',
      '      - run: echo zero',
      '  over-max-timeout:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 361',
      '    permissions: {}',
      '    steps:',
      '      - run: echo over',
      '  string-timeout:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: "10"',
      '    permissions: {}',
      '    steps:',
      '      - run: echo str',
      '  missing-timeout:',
      '    concurrency: { group: "", cancel-in-progress: "false" }',
      '    runs-on: ubuntu-latest',
      '    permissions: {}',
      '    steps:',
      '      - run: echo missing',
    ].join('\n');

    const invalidResult = auditWorkflowContent(
      invalidConcurrencyAndTimeouts,
      '.github/workflows/invalid-guards.yml',
    );
    expect(invalidResult.violations).toEqual([
      {
        filePath: '.github/workflows/invalid-guards.yml',
        line: 1,
        reason:
          'workflow root concurrency must be an explicit mapping with group and cancel-in-progress',
      },
      {
        filePath: '.github/workflows/invalid-guards.yml',
        line: 5,
        reason: 'job "zero-timeout" timeout-minutes must be an integer between 1 and 360',
      },
      {
        filePath: '.github/workflows/invalid-guards.yml',
        line: 11,
        reason: 'job "over-max-timeout" timeout-minutes must be an integer between 1 and 360',
      },
      {
        filePath: '.github/workflows/invalid-guards.yml',
        line: 17,
        reason: 'job "string-timeout" timeout-minutes must be an integer between 1 and 360',
      },
      {
        filePath: '.github/workflows/invalid-guards.yml',
        line: 22,
        reason: 'job "missing-timeout" concurrency group must be a non-empty single-line string',
      },
      {
        filePath: '.github/workflows/invalid-guards.yml',
        line: 22,
        reason:
          'job "missing-timeout" concurrency cancel-in-progress must be a boolean or ${{ ... }} expression',
      },
      {
        filePath: '.github/workflows/invalid-guards.yml',
        line: 21,
        reason:
          'job "missing-timeout" must set an explicit integer timeout-minutes between 1 and 360',
      },
    ]);
  });

  it('preserves flowMapping trailing comments, rejects block scalars in inline-only fields, and reuses primary aliasContext for android-release.yml', async () => {
    const flowMapCommentsYaml = [
      'concurrency: { group: flow-ci, cancel-in-progress: false }',
      'jobs:',
      '  reusable-flow: { uses: "org/shared/.github/workflows/ci.yml@1111111111111111111111111111111111111111", permissions: {} } # v1.2.0',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      '      - { uses: "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1", with: { persist-credentials: false } } # v7.0.1',
      '      - { uses: "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9" }',
    ].join('\n');

    const flowResult = auditWorkflowContent(flowMapCommentsYaml, '.github/workflows/flow-map.yml');
    expect(flowResult.checkedCount).toBe(3);
    expect(flowResult.violations).toEqual([
      {
        filePath: '.github/workflows/flow-map.yml',
        line: 10,
        reason:
          'external action "actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9" must include a "# vX.Y.Z" version comment',
      },
    ]);

    const blockScalarBypassYaml = [
      'concurrency: { group: block-scalars, cancel-in-progress: false }',
      'permissions: |-',
      '  contents: read',
      'jobs:',
      '  bad-scalars:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions:',
      '      contents: >-',
      '        read',
      '    container: |-',
      '      node:22-alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      '    steps:',
      '      - uses: |-',
      '          actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with:',
      '          persist-credentials: >-',
      '            false',
    ].join('\n');

    const blockScalarResult = auditWorkflowContent(
      blockScalarBypassYaml,
      '.github/workflows/block-scalars.yml',
    );
    expect(blockScalarResult.checkedCount).toBe(3);
    expect(blockScalarResult.violations).toEqual([
      {
        filePath: '.github/workflows/block-scalars.yml',
        line: 2,
        reason:
          'workflow root permissions must be an explicit mapping (or {} for zero permissions)',
      },
      {
        filePath: '.github/workflows/block-scalars.yml',
        line: 9,
        reason: 'permission "contents" in job "bad-scalars" must specify read, write, or none',
      },
      {
        filePath: '.github/workflows/block-scalars.yml',
        line: 11,
        reason: 'empty or multiline container image reference is not allowed',
      },
      {
        filePath: '.github/workflows/block-scalars.yml',
        line: 14,
        reason: 'empty or multiline uses reference is not allowed',
      },
      {
        filePath: '.github/workflows/block-scalars.yml',
        line: 18,
        reason: 'actions/checkout persist-credentials must be false',
      },
    ]);

    const validRelease = await readFile(join(workflowsDir, 'android-release.yml'), 'utf8');
    const anchoredRelease = validRelease.replace(
      'permissions:\n  contents: read\n',
      'x-root-perms: &root_perms\n  contents: read\npermissions: *root_perms\n',
    );
    const multiDocRelease = `${anchoredRelease}\n---\npermissions:\n  contents: read\n`;
    const multiDocResult = auditWorkflowContent(
      multiDocRelease,
      '.github/workflows/android-release.yml',
    );
    expect(multiDocResult.violations).toEqual([]);

    const unresolvedRelease = validRelease.replace(
      '    permissions:\n      contents: read\n',
      '    permissions: *missing_perms\n',
    );
    const unresolvedReleaseResult = auditWorkflowContent(
      unresolvedRelease,
      '.github/workflows/android-release.yml',
    );
    expect(
      unresolvedReleaseResult.violations.filter((violation) =>
        violation.reason.includes('unresolved YAML alias "*missing_perms"'),
      ),
    ).toHaveLength(1);
  });

  it('exposes shared duplicate-key and bounded timeout helpers in workflow-yaml-ast.mjs', () => {
    expect(MIN_JOB_TIMEOUT_MINUTES).toBe(1);
    expect(MAX_JOB_TIMEOUT_MINUTES).toBe(360);

    const ast = parsers.yaml.parse(
      [
        'x-timeout: &valid_timeout 25',
        'jobs:',
        '  anchored:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: *valid_timeout',
        '  block-timeout:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: |-',
        '      10',
        '  duplicate:',
        '    runs-on: ubuntu-latest',
        '    timeout-minutes: 15',
        '    "timeout-minutes": 0',
      ].join('\n'),
    );
    const documentNode = ast.children[0];
    const aliasCtx = buildAliasContext(documentNode, 'shared-helpers.yml', [], false);
    const dupViolations = auditDuplicateMappingKeys(documentNode, aliasCtx, 'shared-helpers.yml');
    expect(dupViolations).toEqual([
      {
        filePath: 'shared-helpers.yml',
        line: 13,
        reason: 'duplicate YAML key "timeout-minutes"',
      },
    ]);

    const bodyNode = documentNode.children.find((node) => node.type === 'documentBody');
    const rootEntries = getEntryMap(collectMappingEntries(bodyNode.children[0], aliasCtx));
    const jobsNode = rootEntries.get('jobs').valueWrapper.children[0];
    const jobEntries = collectMappingEntries(jobsNode, aliasCtx);

    const anchoredJob = jobEntries.find((entry) => entry.keyName === 'anchored');
    const anchoredFields = collectMappingEntries(anchoredJob.valueWrapper.children[0], aliasCtx);
    expect(
      parseBoundedTimeoutMinutes(getEntryMap(anchoredFields).get('timeout-minutes'), aliasCtx),
    ).toEqual({
      ok: true,
      missing: false,
      invalidAlias: false,
      minutes: 25,
      line: 5,
    });

    const timeoutViolations = [];
    for (const jobEntry of jobEntries) {
      const fields = collectMappingEntries(jobEntry.valueWrapper.children[0], aliasCtx);
      auditJobTimeoutMinutes(jobEntry, fields, aliasCtx, 'shared-helpers.yml', timeoutViolations);
    }
    expect(timeoutViolations).toEqual([
      {
        filePath: 'shared-helpers.yml',
        line: 8,
        reason: 'job "block-timeout" timeout-minutes must be an integer between 1 and 360',
      },
      {
        filePath: 'shared-helpers.yml',
        line: 13,
        reason: 'job "duplicate" timeout-minutes must be an integer between 1 and 360',
      },
    ]);
  });

  it('enforces .nvmrc Node.js runtime alignment, setup-node ordering, and gate node-version parity', async () => {
    // 1. Checked-out job running node before actions/setup-node fails with file and line diagnostics
    const unpinnedBeforeSetup = [
      'concurrency: { group: ci, cancel-in-progress: false }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with: { persist-credentials: false }',
      '      - run: node scripts/detect-ios-changes.mjs',
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with:',
      '          node-version-file: .nvmrc',
    ].join('\n');
    const beforeSetupResult = auditWorkflowContent(
      unpinnedBeforeSetup,
      '.github/workflows/ci.yml',
      {
        nvmrcVersion: '22',
      },
    );
    expect(beforeSetupResult.violations).toEqual([
      {
        filePath: '.github/workflows/ci.yml',
        line: 10,
        reason:
          'step in job "build" invokes node, npm, or npx before actions/setup-node configures the Node.js runtime',
      },
    ]);

    // 2. Checked-out job hardcoding node-version instead of node-version-file: .nvmrc fails
    const hardcodedNode = [
      'concurrency: { group: ci, cancel-in-progress: false }',
      'jobs:',
      '  build:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      '      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1',
      '        with: { persist-credentials: false }',
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with:',
      '          node-version: 22',
      '      - run: npm ci',
    ].join('\n');
    const hardcodedResult = auditWorkflowContent(hardcodedNode, '.github/workflows/ci.yml', {
      nvmrcVersion: '22',
    });
    expect(hardcodedResult.violations).toEqual([
      {
        filePath: '.github/workflows/ci.yml',
        line: 12,
        reason:
          'actions/setup-node in checked-out job "build" must use with.node-version-file: .nvmrc instead of hardcoded with.node-version',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 10,
        reason:
          'actions/setup-node in checked-out job "build" must set with.node-version-file: .nvmrc',
      },
    ]);

    // 3. Checkout-free gate job drifting from .nvmrc fails with exact line number
    const driftedGate = [
      'concurrency: { group: ci, cancel-in-progress: false }',
      'jobs:',
      '  ci-gate:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { actions: read }',
      '    steps:',
      '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
      '        with:',
      "          node-version: '20'",
      '      - run: node -e "console.log(process.version)"',
    ].join('\n');
    const driftedGateResult = auditWorkflowContent(driftedGate, '.github/workflows/ci.yml', {
      nvmrcVersion: '22',
    });
    expect(driftedGateResult.violations).toEqual([
      {
        filePath: '.github/workflows/ci.yml',
        line: 10,
        reason:
          'actions/setup-node in checkout-free job "ci-gate" must pin with.node-version to "22" from .nvmrc (got "20")',
      },
    ]);

    // 4. Temp repo with .nvmrc catches gate drift via checkWorkflowPins()
    const tempRepo = await mkdtemp(join(tmpdir(), 'turnleaf-nvmrc-pins-'));
    try {
      const tempWorkflowsDir = join(tempRepo, '.github', 'workflows');
      await mkdir(tempWorkflowsDir, { recursive: true });
      await writeFile(join(tempRepo, '.nvmrc'), '24\n');
      await writeFile(
        join(tempWorkflowsDir, 'gate.yml'),
        [
          'concurrency: { group: gate, cancel-in-progress: false }',
          'jobs:',
          '  gate:',
          '    runs-on: ubuntu-latest',
          '    timeout-minutes: 10',
          '    permissions: { actions: read }',
          '    steps:',
          '      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0',
          '        with:',
          "          node-version: '22'",
          '      - run: node -v',
        ].join('\n'),
      );
      const repoResult = await checkWorkflowPins({ workflowsDir: tempWorkflowsDir, cwd: tempRepo });
      expect(repoResult.ok).toBe(false);
      expect(repoResult.violations).toEqual([
        {
          filePath: '.github/workflows/gate.yml',
          line: 10,
          reason:
            'actions/setup-node in checkout-free job "gate" must pin with.node-version to "24" from .nvmrc (got "22")',
        },
      ]);
    } finally {
      await rm(tempRepo, { recursive: true, force: true });
    }
  });

  it('scans env-prefixed and quoted shell commands in linear time without regex backtracking', () => {
    const redosWitness = `A=${'"" A='.repeat(500)}echo ok`;
    const safeWorkflow = [
      'concurrency: { group: ci, cancel-in-progress: false }',
      'jobs:',
      '  safe:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      '      - run: |',
      `          ${redosWitness}`,
      '          echo "$(echo ok)" # node should be ignored in comments',
      "          echo '$(node -v)'",
      '          echo node',
    ].join('\n');

    const start = performance.now();
    const safeResult = auditWorkflowContent(safeWorkflow, '.github/workflows/ci.yml', {
      nvmrcVersion: '22',
    });
    const elapsedMs = performance.now() - start;
    expect(safeResult.violations).toEqual([]);
    expect(elapsedMs).toBeLessThan(1000);

    const envAndSubshellWorkflow = [
      'concurrency: { group: ci, cancel-in-progress: false }',
      'jobs:',
      '  env-node:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      '      - run: FOO="a b" BAR=\'\' node scripts/test.mjs',
      '      - run: echo "$(npm --version)"',
    ].join('\n');

    const detectedResult = auditWorkflowContent(
      envAndSubshellWorkflow,
      '.github/workflows/ci.yml',
      {
        nvmrcVersion: '22',
      },
    );
    expect(detectedResult.violations).toEqual([
      {
        filePath: '.github/workflows/ci.yml',
        line: 8,
        reason:
          'step in job "env-node" invokes node, npm, or npx before actions/setup-node configures the Node.js runtime',
      },
      {
        filePath: '.github/workflows/ci.yml',
        line: 9,
        reason:
          'step in job "env-node" invokes node, npm, or npx before actions/setup-node configures the Node.js runtime',
      },
    ]);
  });

  it('catches quoted sh -c and bash -c Node invocations before actions/setup-node without false positives', () => {
    const safeShellCWorkflow = [
      'concurrency: { group: ci, cancel-in-progress: false }',
      'jobs:',
      '  safe-shell-c:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      "      - run: sh -c 'echo ok'",
      '      - run: bash -euo pipefail -c "echo node"',
      '      - run: echo "bash -c \'node -v\'"',
      "      - run: /usr/bin/env bash -lc 'true && echo npm'",
    ].join('\n');

    expect(
      auditWorkflowContent(safeShellCWorkflow, '.github/workflows/ci.yml', {
        nvmrcVersion: '22',
      }).violations,
    ).toEqual([]);

    const shellCNodeWorkflow = [
      'concurrency: { group: ci, cancel-in-progress: false }',
      'jobs:',
      '  shell-c-node:',
      '    runs-on: ubuntu-latest',
      '    timeout-minutes: 10',
      '    permissions: { contents: read }',
      '    steps:',
      "      - run: sh -c 'node scripts/test.mjs'",
      '      - run: bash -c "npm ci"',
      '      - run: /bin/sh -ec \'FOO="a b" npx vitest\'',
      '      - run: bash -euo pipefail -c "echo ok && node -v"',
      '      - run: /usr/bin/env bash -lc "sh -c \'node -v\'"',
      "      - run: bash -c $'echo ok\\nnode -v'",
      "      - run: if sh -c 'node -v'; then echo ok; fi",
    ].join('\n');

    const expectedReason =
      'step in job "shell-c-node" invokes node, npm, or npx before actions/setup-node configures the Node.js runtime';
    expect(
      auditWorkflowContent(shellCNodeWorkflow, '.github/workflows/ci.yml', {
        nvmrcVersion: '22',
      }).violations,
    ).toEqual([
      { filePath: '.github/workflows/ci.yml', line: 8, reason: expectedReason },
      { filePath: '.github/workflows/ci.yml', line: 9, reason: expectedReason },
      { filePath: '.github/workflows/ci.yml', line: 10, reason: expectedReason },
      { filePath: '.github/workflows/ci.yml', line: 11, reason: expectedReason },
      { filePath: '.github/workflows/ci.yml', line: 12, reason: expectedReason },
      { filePath: '.github/workflows/ci.yml', line: 13, reason: expectedReason },
      { filePath: '.github/workflows/ci.yml', line: 14, reason: expectedReason },
    ]);
  });

  it('exposes shared scalar and expression parsing helpers in workflow-yaml-ast.mjs', () => {
    const ast = parsers.yaml.parse(
      [
        'x-guard: &shared_guard "${{ github.event.action != \'closed\' }}"',
        'plain: hello-world',
        "single: 'a || b'",
        'double: "x && y"',
        'block: |-',
        '  line-one',
        '  line-two',
        'aliased: *shared_guard',
        'missing_alias: *unresolved_guard',
        'nested_map:',
        '  child: value',
        'nested_seq:',
        '  - item',
      ].join('\n'),
    );
    const documentNode = ast.children[0];
    const aliasCtx = buildAliasContext(documentNode, 'scalar-helpers.yml', [], false);
    const bodyNode = documentNode.children.find((node) => node.type === 'documentBody');
    const rootEntries = getEntryMap(collectMappingEntries(bodyNode.children[0], aliasCtx));

    const plainScalar = readScalarValue(rootEntries.get('plain'), aliasCtx);
    expect(plainScalar?.value).toBe('hello-world');
    expect(plainScalar?.line).toBe(2);
    expect(plainScalar?.node.type).toBe('plain');
    expect(plainScalar?.rawValueNode).toBe(plainScalar?.node);

    expect(readScalarValue(rootEntries.get('single'), aliasCtx)?.value).toBe('a || b');
    expect(readScalarValue(rootEntries.get('double'), aliasCtx)?.value).toBe('x && y');
    expect(readScalarValue(rootEntries.get('block'), aliasCtx)?.value).toBe('line-one\nline-two');

    const aliasedScalar = readScalarValue(rootEntries.get('aliased'), aliasCtx);
    expect(aliasedScalar?.value).toBe("${{ github.event.action != 'closed' }}");
    expect(aliasedScalar?.line).toBe(8);
    expect(aliasedScalar?.rawValueNode.type).toBe('alias');
    expect(aliasedScalar?.node.type).toBe('quoteDouble');

    expect(readScalarValue(rootEntries.get('missing_alias'), aliasCtx)).toBeNull();
    expect(readScalarValue(rootEntries.get('nested_map'), aliasCtx)).toBeNull();
    expect(readScalarValue(rootEntries.get('nested_seq'), aliasCtx)).toBeNull();
    expect(readScalarValue(undefined, aliasCtx)).toBeNull();

    expect(
      normalizeGitHubExpression("${{   github.event.action   !=   'closed' \n && true  }}"),
    ).toBe("github.event.action != 'closed' && true");
    expect(normalizeGitHubExpression('  a   ||   b  ')).toBe('a || b');

    expect(
      splitTopLevelLogicalClauses(
        '(a || b) || \'c || d\' || "e \\"||\\" f" || (g && (h || i))',
        '||',
      ),
    ).toEqual(['(a || b)', "'c || d'", '"e \\"||\\" f"', '(g && (h || i))']);
    expect(
      splitTopLevelLogicalClauses("github.event_name == 'pull_request' && (a && b)", '&&'),
    ).toEqual(["github.event_name == 'pull_request'", '(a && b)']);
    expect(splitTopLevelLogicalClauses('(a || b', '||')).toBeNull();
    expect(splitTopLevelLogicalClauses('a) || (b', '||')).toBeNull();
    expect(splitTopLevelLogicalClauses("a || 'unterminated", '||')).toBeNull();
    expect(splitTopLevelLogicalClauses('a || "unterminated \\"', '||')).toBeNull();

    expect(unwrapOuterExpressionParens("((github.event.action != 'closed'))")).toBe(
      "github.event.action != 'closed'",
    );
    expect(unwrapOuterExpressionParens('(a) || (b)')).toBe('(a) || (b)');
    expect(unwrapOuterExpressionParens('("(a)" || \'(b)\')')).toBe('"(a)" || \'(b)\'');
    expect(unwrapOuterExpressionParens('("escaped \\")\\" quote")')).toBe(
      '"escaped \\")\\" quote"',
    );
  });
});
