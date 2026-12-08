import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import ts from 'typescript';
import {
  ALL_SCALAR_NODE_TYPES,
  ANDROID_RELEASE_ENVIRONMENT_NAME,
  BLOCK_SCALAR_NODE_TYPES,
  INLINE_SCALAR_NODE_TYPES,
  auditDuplicateMappingKeys,
  auditJobTimeoutMinutes,
  buildAliasContext,
  collectMappingEntries,
  findAndroidSigningSecretRefs,
  getEntryLine,
  getEntryMap,
  getNodeLine,
  isMappingNode,
  isSequenceNode,
  parseBoundedTimeoutMinutes,
  readJobEnvironmentName,
  unwrapNode,
} from './workflow-yaml-ast.mjs';

const ANDROID_RELEASE_WORKFLOW_PATTERN = /(?:^|[\\/])android-release\.ya?ml$/;
const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PUBLISH_REQUIRED_ENTRYPOINT_SCRIPTS = [
  'scripts/github-release.mjs',
  'scripts/verify-release-apk.mjs',
];
const PUBLISH_REQUIRED_DATA_PATHS = ['.nvmrc', 'android/variables.gradle', 'package.json'];
const MAX_LOCAL_SPECIFIER_CACHE_ENTRIES = 256;
const localModuleSpecifierCache = new Map();

function normalizeRepoRelativePath(rawPath) {
  return String(rawPath ?? '')
    .trim()
    .replaceAll('\\', '/')
    .replace(/^(?:\.\/|\/)+/, '');
}

function getStaticStringValue(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text;
  }
  return null;
}

function extractLocalModuleSpecifiers(sourceText, relativeFilePath) {
  const cacheKey = `${relativeFilePath}\0${sourceText}`;
  const cached = localModuleSpecifierCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const scriptKind = relativeFilePath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(
    relativeFilePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const specifiers = [];

  function recordIfLocal(value) {
    if (typeof value === 'string' && value.startsWith('.')) {
      specifiers.push(value);
    }
  }

  function visit(node) {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier) {
      recordIfLocal(getStaticStringValue(node.moduleSpecifier));
    } else if (ts.isCallExpression(node) && node.arguments[0]) {
      const argText = getStaticStringValue(node.arguments[0]);
      if (argText !== null) {
        if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
          recordIfLocal(argText);
        } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
          recordIfLocal(argText);
        } else if (
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'resolve' &&
          ts.isIdentifier(node.expression.expression) &&
          node.expression.expression.text === 'require'
        ) {
          recordIfLocal(argText);
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  const frozenSpecifiers = Object.freeze(specifiers);
  if (localModuleSpecifierCache.size >= MAX_LOCAL_SPECIFIER_CACHE_ENTRIES) {
    const oldestKey = localModuleSpecifierCache.keys().next().value;
    if (oldestKey !== undefined) {
      localModuleSpecifierCache.delete(oldestKey);
    }
  }
  localModuleSpecifierCache.set(cacheKey, frozenSpecifiers);
  return frozenSpecifiers;
}

export function collectPublishSparseCheckoutClosure(
  repoRoot = DEFAULT_REPO_ROOT,
  publishSteps = [],
) {
  const entrypoints = new Set(PUBLISH_REQUIRED_ENTRYPOINT_SCRIPTS);
  for (const step of publishSteps) {
    if (!step.run) continue;
    for (const match of step.run.matchAll(/\bnode\s+(?:\.\/)?(scripts\/[A-Za-z0-9_.-]+\.mjs)\b/g)) {
      entrypoints.add(normalizeRepoRelativePath(match[1]));
    }
  }

  const visited = new Set();
  const requiredPaths = new Set(PUBLISH_REQUIRED_DATA_PATHS);
  const missingLocalFiles = [];
  const queue = Array.from(entrypoints);

  while (queue.length > 0) {
    const currentRel = queue.shift();
    if (!currentRel || visited.has(currentRel)) continue;
    visited.add(currentRel);
    requiredPaths.add(currentRel);

    const absPath = join(repoRoot, currentRel);
    if (!existsSync(absPath)) {
      missingLocalFiles.push(currentRel);
      continue;
    }

    const sourceText = readFileSync(absPath, 'utf8');
    for (const specifier of extractLocalModuleSpecifiers(sourceText, currentRel)) {
      const resolvedRel = relative(repoRoot, resolve(dirname(absPath), specifier)).replaceAll(
        '\\',
        '/',
      );
      if (!visited.has(resolvedRel)) {
        queue.push(resolvedRel);
      }
    }
  }

  return {
    requiredPaths: Array.from(requiredPaths).sort(),
    missingLocalFiles: missingLocalFiles.sort(),
  };
}

export function isAndroidReleaseWorkflowPath(filePath) {
  return typeof filePath === 'string' && ANDROID_RELEASE_WORKFLOW_PATTERN.test(filePath);
}

function readScalarValue(entry, aliasCtx) {
  const rawValueNode = entry?.valueWrapper?.children?.[0] ?? null;
  if (!rawValueNode) return null;
  const { node, invalidAlias } = unwrapNode(rawValueNode, aliasCtx);
  if (
    invalidAlias ||
    !node ||
    !ALL_SCALAR_NODE_TYPES.has(node.type) ||
    typeof node.value !== 'string'
  ) {
    return null;
  }
  return {
    value: node.value,
    node,
    rawValueNode,
    line: getEntryLine(entry, getNodeLine(node)),
  };
}

function readStringMap(entry, aliasCtx) {
  const rawNode = entry?.valueWrapper?.children?.[0] ?? null;
  if (!rawNode) return new Map();
  const { node, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (invalidAlias || !isMappingNode(node)) return new Map();

  const originLine = rawNode.type === 'alias' ? getEntryLine(entry) : (entry?.originLine ?? null);
  const result = new Map();
  for (const childEntry of collectMappingEntries(node, aliasCtx, originLine)) {
    const scalar = readScalarValue(childEntry, aliasCtx);
    if (scalar !== null) {
      result.set(childEntry.keyName, scalar.value.trim());
    } else {
      result.delete(childEntry.keyName);
    }
  }
  return result;
}

function readNeedsList(needsEntry, aliasCtx) {
  const rawNode = needsEntry?.valueWrapper?.children?.[0] ?? null;
  if (!rawNode) return [];
  const { node, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (invalidAlias || !node) return [];

  if (INLINE_SCALAR_NODE_TYPES.has(node.type) && typeof node.value === 'string') {
    const trimmed = node.value.trim();
    return trimmed ? [trimmed] : [];
  }

  if (isSequenceNode(node)) {
    const items = [];
    for (const seqItem of node.children ?? []) {
      const rawItem = seqItem.children?.[0] ?? null;
      const unwrapped = unwrapNode(rawItem, aliasCtx);
      if (
        !unwrapped.invalidAlias &&
        unwrapped.node &&
        INLINE_SCALAR_NODE_TYPES.has(unwrapped.node.type) &&
        typeof unwrapped.node.value === 'string'
      ) {
        const trimmed = unwrapped.node.value.trim();
        if (trimmed) items.push(trimmed);
      }
    }
    return items;
  }

  return [];
}

function readPermissionsInfo(permEntry, aliasCtx, fallbackLine = 1) {
  if (!permEntry) {
    return { present: false, isMapping: false, map: new Map(), line: fallbackLine };
  }
  const line = getEntryLine(permEntry, fallbackLine);
  const rawNode = permEntry.valueWrapper?.children?.[0] ?? null;
  if (!rawNode) {
    return { present: true, isMapping: false, map: new Map(), line };
  }
  const { node, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (invalidAlias || !isMappingNode(node)) {
    return { present: true, isMapping: false, map: new Map(), line };
  }
  return {
    present: true,
    isMapping: true,
    map: readStringMap(permEntry, aliasCtx),
    line,
  };
}

function normalizeGitHubExpression(rawExpression) {
  return rawExpression
    .replace(/^\$\{\{\s*/, '')
    .replace(/\s*\}\}$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitTopLevelOrClauses(expression) {
  const clauses = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;

  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && expression[i - 1] !== '\\') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === '|' && expression[i + 1] === '|' && depth === 0) {
      clauses.push(expression.slice(start, i).trim());
      start = i + 2;
      i += 1;
    }
  }

  if (depth !== 0 || inSingle || inDouble) return null;
  clauses.push(expression.slice(start).trim());
  return clauses.filter(Boolean);
}

function unwrapOuterParens(clause) {
  let current = clause.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let wrapsWhole = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle && current[i - 1] !== '\\') inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0 && i < current.length - 1) {
            wrapsWhole = false;
            break;
          }
        }
      }
    }
    if (!wrapsWhole) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function parseTriggers(onEntry, aliasCtx) {
  const triggers = new Set();
  const rawNode = onEntry?.valueWrapper?.children?.[0] ?? null;
  if (!rawNode) return triggers;
  const { node, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (invalidAlias || !node) return triggers;

  if (INLINE_SCALAR_NODE_TYPES.has(node.type) && typeof node.value === 'string') {
    triggers.add(node.value.trim());
    return triggers;
  }

  if (isSequenceNode(node)) {
    for (const seqItem of node.children ?? []) {
      const rawItem = seqItem.children?.[0] ?? null;
      const unwrappedItem = unwrapNode(rawItem, aliasCtx);
      if (
        !unwrappedItem.invalidAlias &&
        unwrappedItem.node &&
        INLINE_SCALAR_NODE_TYPES.has(unwrappedItem.node.type) &&
        typeof unwrappedItem.node.value === 'string'
      ) {
        triggers.add(unwrappedItem.node.value.trim());
      }
    }
    return triggers;
  }

  if (isMappingNode(node)) {
    for (const entry of collectMappingEntries(node, aliasCtx)) {
      triggers.add(entry.keyName);
    }
  }

  return triggers;
}

function parseConcurrency(concurrencyEntry, aliasCtx) {
  if (!concurrencyEntry) return null;
  const line = getEntryLine(concurrencyEntry);
  const rawNode = concurrencyEntry.valueWrapper?.children?.[0] ?? null;
  if (!rawNode) {
    return { line, group: '', cancelInProgress: null };
  }

  const { node, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (invalidAlias || !node) {
    return { line, group: '', cancelInProgress: null };
  }

  if (ALL_SCALAR_NODE_TYPES.has(node.type) && typeof node.value === 'string') {
    return { line, group: node.value.trim(), cancelInProgress: null };
  }

  if (isMappingNode(node)) {
    const originLine = rawNode.type === 'alias' ? line : (concurrencyEntry?.originLine ?? null);
    const byKey = getEntryMap(collectMappingEntries(node, aliasCtx, originLine));
    const groupScalar = readScalarValue(byKey.get('group'), aliasCtx);
    const cancelScalar = readScalarValue(byKey.get('cancel-in-progress'), aliasCtx);
    let cancelInProgress = null;
    if (cancelScalar !== null) {
      const trimmedCancel = cancelScalar.value.trim();
      cancelInProgress =
        cancelScalar.node.type === 'plain' &&
        (trimmedCancel === 'true' || trimmedCancel === 'false')
          ? trimmedCancel
          : `invalid:${trimmedCancel}`;
    }
    return {
      line,
      group: groupScalar ? groupScalar.value.trim() : '',
      cancelInProgress,
    };
  }

  return { line, group: '', cancelInProgress: null };
}

function parseSteps(stepsEntry, aliasCtx) {
  const rawStepsNode = stepsEntry?.valueWrapper?.children?.[0] ?? null;
  if (!rawStepsNode) return [];
  const { node: resolvedStepsNode, invalidAlias } = unwrapNode(rawStepsNode, aliasCtx);
  if (invalidAlias || !isSequenceNode(resolvedStepsNode)) return [];

  const stepsOriginLine =
    rawStepsNode.type === 'alias'
      ? getEntryLine(stepsEntry, getNodeLine(rawStepsNode))
      : (stepsEntry?.originLine ?? null);

  const parsedSteps = [];
  for (const seqItemNode of resolvedStepsNode.children ?? []) {
    const rawStepNode = seqItemNode.children?.[0] ?? null;
    if (!rawStepNode) continue;

    const stepOriginLine =
      rawStepNode.type === 'alias' ? getNodeLine(rawStepNode) : stepsOriginLine;
    const { node: resolvedStepNode, invalidAlias: invalidStepAlias } = unwrapNode(
      rawStepNode,
      aliasCtx,
    );
    if (invalidStepAlias || !isMappingNode(resolvedStepNode)) continue;

    const entries = collectMappingEntries(resolvedStepNode, aliasCtx, stepOriginLine);
    const byKey = getEntryMap(entries);
    const nameScalar = readScalarValue(byKey.get('name'), aliasCtx);
    const idScalar = readScalarValue(byKey.get('id'), aliasCtx);
    const usesScalar = readScalarValue(byKey.get('uses'), aliasCtx);
    const ifScalar = readScalarValue(byKey.get('if'), aliasCtx);
    const runScalar = readScalarValue(byKey.get('run'), aliasCtx);
    const envMap = readStringMap(byKey.get('env'), aliasCtx);
    const withMap = readStringMap(byKey.get('with'), aliasCtx);

    parsedSteps.push({
      line: stepOriginLine ?? getNodeLine(seqItemNode, getNodeLine(resolvedStepNode)),
      name: nameScalar ? nameScalar.value.trim() : '',
      id: idScalar ? idScalar.value.trim() : null,
      uses: usesScalar ? usesScalar.value.trim() : null,
      ifCondition: ifScalar ? normalizeGitHubExpression(ifScalar.value) : null,
      ifLine: ifScalar ? ifScalar.line : null,
      run: runScalar ? runScalar.value : null,
      runNode: runScalar ? runScalar.node : null,
      runLine: runScalar ? runScalar.line : null,
      env: envMap,
      with: withMap,
    });
  }

  return parsedSteps;
}

function extractShellCommands(step) {
  if (!step.run) return [];
  const isBlock = BLOCK_SCALAR_NODE_TYPES.has(step.runNode?.type);
  const baseLine = isBlock
    ? (step.runNode?.position?.start?.line ?? step.runLine ?? step.line) + 1
    : (step.runLine ?? step.line);

  if (!isBlock && !/[\r\n]/.test(step.run)) {
    return [{ line: baseLine, command: step.run.trim() }];
  }

  const lines = step.run.split(/\r?\n/);
  const commands = [];
  let pending = '';
  let pendingLine = baseLine;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!pending && trimmed.startsWith('#')) continue;

    if (!pending) {
      pendingLine = baseLine + i;
    }

    if (trimmed.endsWith('\\')) {
      pending += `${trimmed.slice(0, -1).trimEnd()} `;
    } else {
      pending += trimmed;
      commands.push({ line: pendingLine, command: pending.trim() });
      pending = '';
    }
  }

  if (pending) {
    commands.push({ line: pendingLine, command: pending.trim() });
  }

  return commands;
}

function hasDisallowedBase64IgnoreGarbageFlag(command) {
  const segments = command.split(/(?:&&|\|\||[|;()])/);
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    const base64Index = tokens.findIndex((token) => /(?:^|\/)base64$/.test(token));
    if (base64Index === -1) continue;
    for (let index = base64Index + 1; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (token === '--') break;
      if (/^[<>]/.test(token)) break;
      if (
        token === '--ignore-garbage' ||
        token.startsWith('--ignore-garbage=') ||
        /^-[A-Za-z]*i[A-Za-z]*$/.test(token)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isEarlyMasterRevisionCheckStep(step, jobEnv) {
  if (!step.run) return false;
  if (/\b(?:node|npm|npx|gradlew)\b/.test(step.run) || /\.\/scripts\//.test(step.run)) {
    return false;
  }

  const queriesMasterRef =
    /gh\s+api\b[^\n]*repos\/\$\{?GITHUB_REPOSITORY\}?\/git\/ref\/heads\/master\b/.test(step.run);
  const comparesTestedRevision =
    /(?:\$CURRENT_MASTER|\$\{CURRENT_MASTER\})"?\s*!=\s*"?(?:\$TESTED_REVISION|\$\{TESTED_REVISION\})|(?:\$TESTED_REVISION|\$\{TESTED_REVISION\})"?\s*!=\s*"?(?:\$CURRENT_MASTER|\$\{CURRENT_MASTER\})/.test(
      step.run,
    );
  const stepTestedRevision = step.env.get('TESTED_REVISION');
  const hasTestedRevisionBinding =
    stepTestedRevision !== undefined
      ? Boolean(stepTestedRevision)
      : Boolean(jobEnv.get('TESTED_REVISION'));

  return queriesMasterRef && comparesTestedRevision && hasTestedRevisionBinding;
}

export function auditAndroidReleaseWorkflow(content, filePath = '<workflow>', options = {}) {
  const {
    ast: providedAst = null,
    aliasContext: providedAliasContext = null,
    skipAliasDiagnostics = false,
    repoRoot = DEFAULT_REPO_ROOT,
  } = options;
  const violations = [];

  let ast = providedAst;
  if (!ast) {
    try {
      ast = parsers.yaml.parse(content);
    } catch (error) {
      const line = error?.loc?.start?.line ?? error?.position?.start?.line ?? 1;
      const message = error instanceof Error ? error.message : String(error);
      return [
        {
          filePath,
          line,
          reason: `YAML syntax error: ${message}`,
        },
      ];
    }
  }

  const documentNode = ast?.children?.[0] ?? null;
  if (!documentNode) {
    return [
      {
        filePath,
        line: 1,
        reason: 'android-release.yml must define a valid YAML document',
      },
    ];
  }

  const aliasCtx =
    providedAst && providedAliasContext
      ? providedAliasContext
      : buildAliasContext(
          documentNode,
          filePath,
          violations,
          !skipAliasDiagnostics && !providedAst,
        );
  if (!skipAliasDiagnostics) {
    auditDuplicateMappingKeys(documentNode, aliasCtx, filePath, violations);
  }
  const bodyNode = documentNode.children?.find((child) => child.type === 'documentBody');
  const rawRootContent = bodyNode?.children?.[0] ?? null;
  const { node: rootMap, invalidAlias: invalidRootAlias } = unwrapNode(rawRootContent, aliasCtx);
  if (invalidRootAlias || !isMappingNode(rootMap)) {
    violations.push({
      filePath,
      line: 1,
      reason: 'android-release.yml root must be a YAML mapping',
    });
    return violations;
  }

  const rootEntries = collectMappingEntries(
    rootMap,
    aliasCtx,
    rawRootContent?.type === 'alias' ? getNodeLine(rawRootContent) : null,
  );
  const rootByKey = getEntryMap(rootEntries);

  const triggers = parseTriggers(rootByKey.get('on'), aliasCtx);
  const hasWorkflowDispatch = triggers.has('workflow_dispatch');
  const hasWorkflowRun = triggers.has('workflow_run');
  const hasPushTrigger = triggers.has('push');

  const jobsEntry = rootByKey.get('jobs');
  const rawJobsNode = jobsEntry?.valueWrapper?.children?.[0] ?? null;
  const unwrappedJobs = unwrapNode(rawJobsNode, aliasCtx);
  if (!jobsEntry || unwrappedJobs.invalidAlias || !isMappingNode(unwrappedJobs.node)) {
    violations.push({
      filePath,
      line: getEntryLine(jobsEntry, 1),
      reason: 'android-release.yml must define the build-release-apk job',
    });
    return violations;
  }

  const jobsOriginLine =
    rawJobsNode?.type === 'alias' ? getNodeLine(rawJobsNode) : jobsEntry.originLine;
  const jobEntries = collectMappingEntries(unwrappedJobs.node, aliasCtx, jobsOriginLine);
  const jobsByKey = getEntryMap(jobEntries);

  if (!skipAliasDiagnostics) {
    const rootEnvEntry = rootByKey.get('env');
    if (rootEnvEntry) {
      for (const secretRef of findAndroidSigningSecretRefs(
        rootEnvEntry.valueWrapper?.children?.[0] ?? null,
        aliasCtx,
        getEntryLine(rootEnvEntry, 1),
      )) {
        violations.push({
          filePath,
          line: secretRef.line,
          reason: `workflow-level env must not reference Android release signing secret "${secretRef.secretName}"; restrict signing secrets to build-release-apk in android-release.yml`,
        });
      }
    }

    for (const jobEntry of jobEntries) {
      const rawJobNode = jobEntry.valueWrapper?.children?.[0] ?? null;
      const unwrappedJob = unwrapNode(rawJobNode, aliasCtx);
      if (!rawJobNode || unwrappedJob.invalidAlias || !isMappingNode(unwrappedJob.node)) continue;

      const jobLine = getEntryLine(jobEntry);
      const jobOriginLine =
        rawJobNode.type === 'alias' ? getNodeLine(rawJobNode) : jobEntry.originLine;
      const jobFieldEntries = collectMappingEntries(unwrappedJob.node, aliasCtx, jobOriginLine);

      if (jobEntry.keyName !== 'attest-release-apk') {
        auditJobTimeoutMinutes(jobEntry, jobFieldEntries, aliasCtx, filePath, violations, {
          jobLine,
          invalidReason: `job "${jobEntry.keyName}" must set an explicit integer timeout-minutes between 1 and 360`,
        });
      }

      if (jobEntry.keyName !== 'build-release-apk') {
        const jobEnvInfo = readJobEnvironmentName(
          jobFieldEntries.find((candidate) => candidate.keyName === 'environment'),
          aliasCtx,
          jobLine,
        );
        if (jobEnvInfo.name === ANDROID_RELEASE_ENVIRONMENT_NAME) {
          violations.push({
            filePath,
            line: jobEnvInfo.line,
            reason: `job "${jobEntry.keyName}" must not target environment "${ANDROID_RELEASE_ENVIRONMENT_NAME}"; restrict the ${ANDROID_RELEASE_ENVIRONMENT_NAME} environment to build-release-apk in android-release.yml`,
          });
        }

        for (const secretRef of findAndroidSigningSecretRefs(rawJobNode, aliasCtx, jobOriginLine)) {
          violations.push({
            filePath,
            line: secretRef.line,
            reason: `job "${jobEntry.keyName}" must not reference Android release signing secret "${secretRef.secretName}"; restrict signing secrets to build-release-apk in android-release.yml`,
          });
        }
      }
    }
  }

  const buildJobEntry = jobsByKey.get('build-release-apk');
  const rawBuildJobNode = buildJobEntry?.valueWrapper?.children?.[0] ?? null;
  const unwrappedBuildJob = unwrapNode(rawBuildJobNode, aliasCtx);
  if (!buildJobEntry || unwrappedBuildJob.invalidAlias || !isMappingNode(unwrappedBuildJob.node)) {
    violations.push({
      filePath,
      line: getEntryLine(buildJobEntry, 1),
      reason: 'android-release.yml must define the build-release-apk job',
    });
    return violations;
  }

  const buildJobLine = getEntryLine(buildJobEntry);
  const buildJobOriginLine =
    rawBuildJobNode?.type === 'alias' ? getNodeLine(rawBuildJobNode) : buildJobEntry.originLine;
  const buildJobFields = getEntryMap(
    collectMappingEntries(unwrappedBuildJob.node, aliasCtx, buildJobOriginLine),
  );

  const buildIfScalar = readScalarValue(buildJobFields.get('if'), aliasCtx);
  if (!buildIfScalar || !buildIfScalar.value.trim()) {
    violations.push({
      filePath,
      line: buildJobLine,
      reason: 'build-release-apk must define a job-level if guard',
    });
  } else {
    const normalizedExpr = normalizeGitHubExpression(buildIfScalar.value);
    const rawClauses = splitTopLevelOrClauses(normalizedExpr);

    if (!rawClauses || rawClauses.length === 0) {
      violations.push({
        filePath,
        line: buildIfScalar.line,
        reason: 'build-release-apk job-level if guard has unbalanced parentheses or quotes',
      });
    } else {
      let sawDispatchGuard = false;
      let sawWorkflowRunGuard = false;
      let sawPushTagGuard = false;

      for (const rawClause of rawClauses) {
        const clause = unwrapOuterParens(rawClause);
        const innerOr = splitTopLevelOrClauses(clause);
        if (!innerOr || innerOr.length !== 1) {
          violations.push({
            filePath,
            line: buildIfScalar.line,
            reason: `build-release-apk if clause "${rawClause}" must not contain unguarded nested || branches`,
          });
          continue;
        }

        if (clause.includes('workflow_dispatch')) {
          sawDispatchGuard = true;
          const hasEventCheck = /github\.event_name\s*==\s*'workflow_dispatch'/.test(clause);
          const hasMasterRef = /github\.ref\s*==\s*'refs\/heads\/master'/.test(clause);
          if (!hasEventCheck || !hasMasterRef) {
            violations.push({
              filePath,
              line: buildIfScalar.line,
              reason:
                "build-release-apk workflow_dispatch guard must require github.ref == 'refs/heads/master'",
            });
          }
        } else if (clause.includes('workflow_run')) {
          sawWorkflowRunGuard = true;
          const hasMasterRef = /github\.ref\s*==\s*'refs\/heads\/master'/.test(clause);
          const hasHeadShaMatch =
            /github\.sha\s*==\s*github\.event\.workflow_run\.head_sha/.test(clause) ||
            /github\.event\.workflow_run\.head_sha\s*==\s*github\.sha/.test(clause);
          if (!hasMasterRef || !hasHeadShaMatch) {
            violations.push({
              filePath,
              line: buildIfScalar.line,
              reason:
                "build-release-apk workflow_run guard must require github.ref == 'refs/heads/master' and github.sha == github.event.workflow_run.head_sha",
            });
          }
        } else if (clause.includes("'tag'") || clause.includes("'push'")) {
          sawPushTagGuard = true;
          const hasPushEvent = /github\.event_name\s*==\s*'push'/.test(clause);
          const hasTagRefType = /github\.ref_type\s*==\s*'tag'/.test(clause);
          const hasSemverPrefix = /startsWith\(\s*github\.ref\s*,\s*'refs\/tags\/v'\s*\)/.test(
            clause,
          );
          if (!hasPushEvent || !hasTagRefType || !hasSemverPrefix) {
            violations.push({
              filePath,
              line: buildIfScalar.line,
              reason:
                "build-release-apk tag guard must require github.event_name == 'push', github.ref_type == 'tag', and startsWith(github.ref, 'refs/tags/v')",
            });
          }
        } else {
          violations.push({
            filePath,
            line: buildIfScalar.line,
            reason: `build-release-apk has unguarded job-level if condition "${rawClause}"`,
          });
        }
      }

      if (hasWorkflowDispatch && !sawDispatchGuard) {
        violations.push({
          filePath,
          line: buildIfScalar.line,
          reason:
            "build-release-apk must guard workflow_dispatch with github.ref == 'refs/heads/master'",
        });
      }
      if (hasWorkflowRun && !sawWorkflowRunGuard) {
        violations.push({
          filePath,
          line: buildIfScalar.line,
          reason:
            "build-release-apk must guard workflow_run with github.ref == 'refs/heads/master' and github.sha == github.event.workflow_run.head_sha",
        });
      }
      if (hasPushTrigger && !sawPushTagGuard) {
        violations.push({
          filePath,
          line: buildIfScalar.line,
          reason:
            "build-release-apk must guard push triggers with github.event_name == 'push', github.ref_type == 'tag', and startsWith(github.ref, 'refs/tags/v')",
        });
      }
    }
  }

  const buildEnvironment = readJobEnvironmentName(
    buildJobFields.get('environment'),
    aliasCtx,
    buildJobLine,
  );
  if (buildEnvironment.name !== ANDROID_RELEASE_ENVIRONMENT_NAME) {
    violations.push({
      filePath,
      line: buildEnvironment.line,
      reason: `build-release-apk must declare environment: ${ANDROID_RELEASE_ENVIRONMENT_NAME}`,
    });
  }

  const buildPerms = readPermissionsInfo(buildJobFields.get('permissions'), aliasCtx, buildJobLine);
  if (!buildPerms.present || !buildPerms.isMapping) {
    if (!skipAliasDiagnostics) {
      violations.push({
        filePath,
        line: buildPerms.line,
        reason: 'build-release-apk must declare read-only permissions with contents: read only',
      });
    }
  } else if (buildPerms.map.size !== 1 || buildPerms.map.get('contents') !== 'read') {
    violations.push({
      filePath,
      line: buildPerms.line,
      reason: 'build-release-apk must declare read-only permissions with contents: read only',
    });
  }

  const buildEnv = readStringMap(buildJobFields.get('env'), aliasCtx);
  const buildOutputs = readStringMap(buildJobFields.get('outputs'), aliasCtx);
  const buildSteps = parseSteps(buildJobFields.get('steps'), aliasCtx);
  const earlyMasterIndex = buildSteps.findIndex((step) =>
    isEarlyMasterRevisionCheckStep(step, buildEnv),
  );
  const firstRepoToolingIndex = buildSteps.findIndex(
    (step, index) => index !== earlyMasterIndex && Boolean(step.run || step.uses?.startsWith('./')),
  );

  if (
    earlyMasterIndex === -1 ||
    (firstRepoToolingIndex !== -1 && earlyMasterIndex > firstRepoToolingIndex)
  ) {
    violations.push({
      filePath,
      line: firstRepoToolingIndex !== -1 ? buildSteps[firstRepoToolingIndex].line : buildJobLine,
      reason:
        'build-release-apk must confirm TESTED_REVISION matches refs/heads/master before running repository tooling',
    });
  } else {
    const earlyMasterStep = buildSteps[earlyMasterIndex];
    if (earlyMasterStep.ifCondition !== null) {
      violations.push({
        filePath,
        line: earlyMasterStep.ifLine ?? earlyMasterStep.line,
        reason:
          'Confirm release revision is current master must run unconditionally across tag and manual release events before repository tooling',
      });
    }

    const usesSkipOutput = /\bis_current=false\b/.test(earlyMasterStep.run ?? '');
    if (usesSkipOutput) {
      const nextToolingStep =
        firstRepoToolingIndex !== -1 ? buildSteps[firstRepoToolingIndex] : null;
      const expectedSkipGuard = earlyMasterStep.id
        ? new RegExp(`steps\\.${earlyMasterStep.id}\\.outputs\\.is_current\\s*==\\s*'true'`)
        : null;
      if (
        !expectedSkipGuard ||
        (nextToolingStep && !expectedSkipGuard.test(nextToolingStep.ifCondition ?? ''))
      ) {
        violations.push({
          filePath,
          line: nextToolingStep?.line ?? earlyMasterStep.line,
          reason:
            "repository tooling steps after a clean-skip master check must guard execution on steps.<id>.outputs.is_current == 'true'",
        });
      }
    } else if (!/\bexit\s+1\b/.test(earlyMasterStep.run ?? '')) {
      violations.push({
        filePath,
        line: earlyMasterStep.runLine ?? earlyMasterStep.line,
        reason:
          'Confirm release revision is current master must exit 1 when TESTED_REVISION does not match CURRENT_MASTER',
      });
    }
  }

  const buildSetupNodeIndex = buildSteps.findIndex((step) =>
    Boolean(step.uses && /^actions\/setup-node(?:@|\/|$)/i.test(step.uses)),
  );
  const buildPreflightIndex = buildSteps.findIndex((step) =>
    Boolean(
      step.run && /\bnode\s+(?:\.\/)?scripts\/github-release\.mjs\s+preflight\b/.test(step.run),
    ),
  );
  const firstBuildNodeStepIndex = buildSteps.findIndex((step) =>
    Boolean(
      (step.run && /\b(?:node|npm|npx)\b/.test(step.run)) ||
      (step.with.get('script') && /\b(?:node|npm|npx)\b/.test(step.with.get('script'))),
    ),
  );

  if (firstBuildNodeStepIndex !== -1 || buildPreflightIndex !== -1 || buildSetupNodeIndex !== -1) {
    if (
      buildSetupNodeIndex === -1 ||
      (earlyMasterIndex !== -1 && buildSetupNodeIndex <= earlyMasterIndex) ||
      (buildPreflightIndex !== -1 && buildSetupNodeIndex >= buildPreflightIndex) ||
      (firstBuildNodeStepIndex !== -1 && buildSetupNodeIndex > firstBuildNodeStepIndex)
    ) {
      violations.push({
        filePath,
        line:
          buildSetupNodeIndex !== -1
            ? buildSteps[buildSetupNodeIndex].line
            : firstBuildNodeStepIndex !== -1
              ? buildSteps[firstBuildNodeStepIndex].line
              : buildJobLine,
        reason:
          'build-release-apk must run actions/setup-node after confirm_current_master and before github-release.mjs preflight or any node/npm/npx step',
      });
    } else {
      const buildSetupNodeStep = buildSteps[buildSetupNodeIndex];
      if (
        buildSetupNodeStep.with.get('node-version-file') !== '.nvmrc' ||
        buildSetupNodeStep.with.has('node-version')
      ) {
        violations.push({
          filePath,
          line: buildSetupNodeStep.line,
          reason:
            'actions/setup-node in build-release-apk must set with.node-version-file: .nvmrc instead of hardcoded with.node-version',
        });
      }
      const earlyMasterUsesSkipOutput =
        earlyMasterIndex !== -1 &&
        /\bis_current=false\b/.test(buildSteps[earlyMasterIndex].run ?? '');
      if (earlyMasterUsesSkipOutput) {
        const setupOrClauses = buildSetupNodeStep.ifCondition
          ? splitTopLevelOrClauses(buildSetupNodeStep.ifCondition)
          : null;
        if (
          !buildSetupNodeStep.ifCondition ||
          !setupOrClauses ||
          setupOrClauses.length !== 1 ||
          /\balways\s*\(\s*\)/.test(buildSetupNodeStep.ifCondition) ||
          !/steps\.confirm_current_master\.outputs\.is_current\s*==\s*'true'/.test(
            buildSetupNodeStep.ifCondition,
          ) ||
          /already_released/.test(buildSetupNodeStep.ifCondition)
        ) {
          violations.push({
            filePath,
            line: buildSetupNodeStep.ifLine ?? buildSetupNodeStep.line,
            reason:
              "actions/setup-node in build-release-apk must guard execution on steps.confirm_current_master.outputs.is_current == 'true'",
          });
        }
      }
    }
  }

  for (const step of buildSteps) {
    if (step.uses?.startsWith('actions/attest-build-provenance@')) {
      violations.push({
        filePath,
        line: step.line,
        reason:
          'build-release-apk must not run actions/attest-build-provenance; isolate provenance signing in attest-release-apk',
      });
    }
    if (
      step.uses?.startsWith('actions/upload-artifact@') &&
      step.with.get('name') === 'turnleaf-release'
    ) {
      violations.push({
        filePath,
        line: step.line,
        reason:
          'build-release-apk must upload turnleaf-release-staged rather than turnleaf-release directly',
      });
    }
    for (const { line, command } of extractShellCommands(step)) {
      if (hasDisallowedBase64IgnoreGarbageFlag(command)) {
        violations.push({
          filePath,
          line,
          reason:
            'build-release-apk must decode signing inputs strictly with base64 --decode without --ignore-garbage or -i',
        });
      }
    }
  }

  const stagedUploadStep = buildSteps.find(
    (step) =>
      step.uses?.startsWith('actions/upload-artifact@') &&
      step.with.get('name') === 'turnleaf-release-staged' &&
      step.with.get('path') === 'release-payload',
  );
  if (!stagedUploadStep) {
    violations.push({
      filePath,
      line: buildJobLine,
      reason: 'build-release-apk must upload release-payload as artifact turnleaf-release-staged',
    });
  } else {
    if (stagedUploadStep.with.get('retention-days') !== '1') {
      violations.push({
        filePath,
        line: stagedUploadStep.line,
        reason: 'turnleaf-release-staged upload must set retention-days: 1',
      });
    }
    if (!stagedUploadStep.ifCondition) {
      violations.push({
        filePath,
        line: stagedUploadStep.line,
        reason:
          'Upload staged release artifacts in build-release-apk must define a step-level if guard',
      });
    }
  }

  const attestJobEntry = jobsByKey.get('attest-release-apk');
  const rawAttestJobNode = attestJobEntry?.valueWrapper?.children?.[0] ?? null;
  const unwrappedAttestJob = unwrapNode(rawAttestJobNode, aliasCtx);
  if (
    !attestJobEntry ||
    unwrappedAttestJob.invalidAlias ||
    !isMappingNode(unwrappedAttestJob.node)
  ) {
    violations.push({
      filePath,
      line: getEntryLine(attestJobEntry, 1),
      reason: 'android-release.yml must define the attest-release-apk job',
    });
    return violations;
  }

  const attestJobLine = getEntryLine(attestJobEntry);
  const attestJobOriginLine =
    rawAttestJobNode?.type === 'alias' ? getNodeLine(rawAttestJobNode) : attestJobEntry.originLine;
  const attestJobFields = getEntryMap(
    collectMappingEntries(unwrappedAttestJob.node, aliasCtx, attestJobOriginLine),
  );

  const attestNeeds = readNeedsList(attestJobFields.get('needs'), aliasCtx);
  if (!attestNeeds.includes('build-release-apk')) {
    violations.push({
      filePath,
      line: getEntryLine(attestJobFields.get('needs'), attestJobLine),
      reason: 'attest-release-apk must declare needs: build-release-apk',
    });
  }

  const attestTimeoutEntry = attestJobFields.get('timeout-minutes');
  const attestTimeout = parseBoundedTimeoutMinutes(attestTimeoutEntry, aliasCtx, {
    fallbackLine: attestJobLine,
  });
  if (!attestTimeout.ok || attestTimeout.minutes !== 10) {
    const hasRunsOn = attestJobFields.has('runs-on');
    if (!attestTimeout.invalidAlias && (!skipAliasDiagnostics || !hasRunsOn || attestTimeout.ok)) {
      violations.push({
        filePath,
        line: attestTimeout.line ?? getEntryLine(attestTimeoutEntry, attestJobLine),
        reason: 'attest-release-apk must set timeout-minutes: 10',
      });
    }
  }

  const attestPerms = readPermissionsInfo(
    attestJobFields.get('permissions'),
    aliasCtx,
    attestJobLine,
  );
  if (!attestPerms.present || !attestPerms.isMapping) {
    if (!skipAliasDiagnostics) {
      violations.push({
        filePath,
        line: attestPerms.line,
        reason:
          'attest-release-apk must declare permissions with contents: read, id-token: write, and attestations: write only',
      });
    }
  } else if (
    attestPerms.map.size !== 3 ||
    attestPerms.map.get('contents') !== 'read' ||
    attestPerms.map.get('id-token') !== 'write' ||
    attestPerms.map.get('attestations') !== 'write'
  ) {
    violations.push({
      filePath,
      line: attestPerms.line,
      reason:
        'attest-release-apk must declare permissions with contents: read, id-token: write, and attestations: write only',
    });
  }

  const attestIfScalar = readScalarValue(attestJobFields.get('if'), aliasCtx);
  if (!attestIfScalar || !attestIfScalar.value.trim()) {
    violations.push({
      filePath,
      line: attestJobLine,
      reason:
        "attest-release-apk must guard job execution with needs.build-release-apk.outputs.already_released != 'true'",
    });
  } else {
    const normalizedAttestIf = normalizeGitHubExpression(attestIfScalar.value);
    const attestOrClauses = splitTopLevelOrClauses(normalizedAttestIf);
    const requiresShouldPublish = buildOutputs.has('should_publish')
      ? /needs\.build-release-apk\.outputs\.should_publish\s*==\s*'true'/.test(normalizedAttestIf)
      : true;
    if (
      !attestOrClauses ||
      attestOrClauses.length !== 1 ||
      !/needs\.build-release-apk\.outputs\.already_released\s*!=\s*'true'/.test(
        normalizedAttestIf,
      ) ||
      !requiresShouldPublish
    ) {
      violations.push({
        filePath,
        line: attestIfScalar.line,
        reason:
          "attest-release-apk if guard must require needs.build-release-apk.outputs.already_released != 'true' (and should_publish == 'true' when exported) without unguarded || branches",
      });
    }
  }

  const attestEnv = readStringMap(attestJobFields.get('env'), aliasCtx);
  const attestOutputs = readStringMap(attestJobFields.get('outputs'), aliasCtx);
  const attestSteps = parseSteps(attestJobFields.get('steps'), aliasCtx);

  for (const step of attestSteps) {
    if (step.uses) {
      const allowedUses =
        step.uses.startsWith('actions/download-artifact@') ||
        step.uses.startsWith('actions/attest-build-provenance@') ||
        step.uses.startsWith('actions/upload-artifact@');
      if (!allowedUses) {
        violations.push({
          filePath,
          line: step.line,
          reason: `attest-release-apk must remain checkout-free and isolated from build actions (disallowed uses "${step.uses}")`,
        });
      }
    }
    if (
      step.run &&
      (/(?:^|[;&|(\s`])(?:git|node|npm|npx|gradle|gradlew|emulator|adb)(?:\s|$)/.test(step.run) ||
        /\b(?:\.\/)?(?:gradlew|scripts\/)/.test(step.run))
    ) {
      violations.push({
        filePath,
        line: step.runLine ?? step.line,
        reason:
          'attest-release-apk must not execute git, node, npm, Gradle, emulator, or repository script commands',
      });
    }
  }

  const attestIndex = attestSteps.findIndex((step) =>
    step.uses?.startsWith('actions/attest-build-provenance@'),
  );
  const uploadIndex = attestSteps.findIndex(
    (step) =>
      step.uses?.startsWith('actions/upload-artifact@') &&
      step.with.get('name') === 'turnleaf-release' &&
      step.with.get('path') === 'release-payload',
  );

  if (attestIndex === -1) {
    violations.push({
      filePath,
      line: attestJobLine,
      reason: 'attest-release-apk must run actions/attest-build-provenance',
    });
  } else {
    const attestStep = attestSteps[attestIndex];
    if (attestStep.with.get('subject-path') !== 'release-payload/app-release.apk') {
      violations.push({
        filePath,
        line: attestStep.line,
        reason:
          'actions/attest-build-provenance in attest-release-apk must target subject-path: release-payload/app-release.apk',
      });
    }

    const preAttestSteps = attestSteps.slice(0, attestIndex);
    const hasDownloadStaged = preAttestSteps.some(
      (step) =>
        step.uses?.startsWith('actions/download-artifact@') &&
        step.with.get('name') === 'turnleaf-release-staged' &&
        step.with.get('path') === 'release-payload',
    );
    if (!hasDownloadStaged) {
      violations.push({
        filePath,
        line: attestStep.line,
        reason:
          'attest-release-apk must download turnleaf-release-staged into release-payload before actions/attest-build-provenance',
      });
    }

    const verifiesApkSha = preAttestSteps.some((step) => {
      const envValues = [...step.env.values(), ...attestEnv.values()];
      return (
        envValues.some((val) => val.includes('needs.build-release-apk.outputs.apk_sha256')) &&
        Boolean(step.run && /sha256sum\b[\s\S]*app-release\.apk/.test(step.run))
      );
    });
    const verifiesNotesSha = preAttestSteps.some((step) => {
      const envValues = [...step.env.values(), ...attestEnv.values()];
      return (
        envValues.some((val) => val.includes('needs.build-release-apk.outputs.notes_sha256')) &&
        Boolean(step.run && /sha256sum\b[\s\S]*turnleaf-release-notes\.md/.test(step.run))
      );
    });
    const verifiesTestedRevision = preAttestSteps.some((step) => {
      const envValues = [...step.env.values(), ...attestEnv.values()];
      return (
        envValues.some((val) => val.includes('needs.build-release-apk.outputs.tested_revision')) &&
        Boolean(step.run?.includes('release-payload/tested-revision.txt'))
      );
    });

    if (!verifiesApkSha || !verifiesNotesSha || !verifiesTestedRevision) {
      violations.push({
        filePath,
        line: attestStep.line,
        reason:
          'attest-release-apk must verify apk_sha256, notes_sha256, and release-payload/tested-revision.txt before actions/attest-build-provenance',
      });
    }

    const preAttestMasterStep = preAttestSteps.find((step) => {
      const revBinding = step.env.get('TESTED_REVISION') ?? attestEnv.get('TESTED_REVISION') ?? '';
      return (
        isEarlyMasterRevisionCheckStep(step, attestEnv) &&
        revBinding.includes('needs.build-release-apk.outputs.tested_revision')
      );
    });

    if (!preAttestMasterStep) {
      violations.push({
        filePath,
        line: attestStep.line,
        reason:
          'attest-release-apk must confirm CURRENT_MASTER matches needs.build-release-apk.outputs.tested_revision before actions/attest-build-provenance',
      });
    } else if (/\bis_current=false\b/.test(preAttestMasterStep.run ?? '')) {
      const expectedMasterGuard = preAttestMasterStep.id
        ? new RegExp(`steps\\.${preAttestMasterStep.id}\\.outputs\\.is_current\\s*==\\s*'true'`)
        : null;
      if (!expectedMasterGuard || !expectedMasterGuard.test(attestStep.ifCondition ?? '')) {
        violations.push({
          filePath,
          line: attestStep.ifLine ?? attestStep.line,
          reason:
            "Attest release APK build provenance must guard execution on steps.<id>.outputs.is_current == 'true' after a clean-skip master check",
        });
      }
    } else if (!/\bexit\s+1\b/.test(preAttestMasterStep.run ?? '')) {
      violations.push({
        filePath,
        line: preAttestMasterStep.runLine ?? preAttestMasterStep.line,
        reason:
          'Confirm release revision is current before attestation must exit 1 when TESTED_REVISION does not match CURRENT_MASTER',
      });
    }

    if (!attestStep.id) {
      violations.push({
        filePath,
        line: attestStep.line,
        reason:
          'actions/attest-build-provenance step must set an id so outputs.bundle-path can be staged',
      });
    } else {
      const bundleOutputExpr = `steps.${attestStep.id}.outputs.bundle-path`;
      const endSearch = uploadIndex === -1 ? attestSteps.length : uploadIndex;
      const stageBundleStep =
        uploadIndex !== -1 && uploadIndex > attestIndex
          ? attestSteps.slice(attestIndex + 1, endSearch).find((step) => {
              const referencesBundleOutput =
                [...step.env.values()].some((val) => val.includes(bundleOutputExpr)) ||
                Boolean(step.run?.includes(bundleOutputExpr));
              const copiesBundle = Boolean(
                step.run &&
                /\b(?:cp|install)\b[^\n]*release-payload\/app-release\.apk\.intoto\.jsonl/.test(
                  step.run,
                ),
              );
              return referencesBundleOutput && copiesBundle;
            })
          : null;

      if (!stageBundleStep) {
        violations.push({
          filePath,
          line: attestStep.line,
          reason: `attest-release-apk must copy ${bundleOutputExpr} to release-payload/app-release.apk.intoto.jsonl before uploading release-payload`,
        });
      } else {
        const uploadStep = attestSteps[uploadIndex];
        if (uploadStep.with.get('retention-days') !== '1') {
          violations.push({
            filePath,
            line: uploadStep.line,
            reason: 'turnleaf-release upload in attest-release-apk must set retention-days: 1',
          });
        }
        if (
          !stageBundleStep.ifCondition ||
          stageBundleStep.ifCondition !== attestStep.ifCondition ||
          !uploadStep?.ifCondition ||
          stageBundleStep.ifCondition !== uploadStep.ifCondition
        ) {
          violations.push({
            filePath,
            line: stageBundleStep.ifLine ?? stageBundleStep.line,
            reason:
              'Stage provenance attestation bundle must use the exact same step if guard as Attest release APK build provenance and Upload release artifacts',
          });
        }

        const bundleShaOutput = attestOutputs.get('bundle_sha256') ?? '';
        if (
          !stageBundleStep.id ||
          !bundleShaOutput.includes(`steps.${stageBundleStep.id}.outputs.bundle_sha256`)
        ) {
          violations.push({
            filePath,
            line: stageBundleStep.line,
            reason:
              'attest-release-apk must export bundle_sha256 from the Stage provenance attestation bundle step',
          });
        }
      }
    }
  }

  const publishJobEntry = jobsByKey.get('publish-github-release');
  const rawPublishJobNode = publishJobEntry?.valueWrapper?.children?.[0] ?? null;
  const unwrappedPublishJob = unwrapNode(rawPublishJobNode, aliasCtx);
  if (
    !publishJobEntry ||
    unwrappedPublishJob.invalidAlias ||
    !isMappingNode(unwrappedPublishJob.node)
  ) {
    violations.push({
      filePath,
      line: getEntryLine(publishJobEntry, 1),
      reason: 'android-release.yml must define the publish-github-release job',
    });
    return violations;
  }

  const publishJobLine = getEntryLine(publishJobEntry);
  const publishJobOriginLine =
    rawPublishJobNode?.type === 'alias'
      ? getNodeLine(rawPublishJobNode)
      : publishJobEntry.originLine;
  const publishJobFields = getEntryMap(
    collectMappingEntries(unwrappedPublishJob.node, aliasCtx, publishJobOriginLine),
  );

  const publishNeeds = readNeedsList(publishJobFields.get('needs'), aliasCtx);
  if (!publishNeeds.includes('build-release-apk') || !publishNeeds.includes('attest-release-apk')) {
    violations.push({
      filePath,
      line: getEntryLine(publishJobFields.get('needs'), publishJobLine),
      reason: 'publish-github-release must declare needs: [build-release-apk, attest-release-apk]',
    });
  }

  // Concurrency reconciliation across root concurrency (#384) and per-job concurrency (#385).
  const rootConcurrency = parseConcurrency(rootByKey.get('concurrency'), aliasCtx);
  const buildConcurrency = parseConcurrency(buildJobFields.get('concurrency'), aliasCtx);
  const attestConcurrency = parseConcurrency(attestJobFields.get('concurrency'), aliasCtx);
  const publishConcurrency = parseConcurrency(publishJobFields.get('concurrency'), aliasCtx);

  if (rootConcurrency) {
    if (
      !rootConcurrency.group ||
      rootConcurrency.cancelInProgress !== 'false' ||
      buildConcurrency?.cancelInProgress === 'true' ||
      attestConcurrency?.cancelInProgress === 'true' ||
      publishConcurrency?.cancelInProgress === 'true'
    ) {
      violations.push({
        filePath,
        line: rootConcurrency.line,
        reason:
          'android-release.yml concurrency must specify a group with cancel-in-progress: false',
      });
    }
  } else if (
    !buildConcurrency?.group ||
    buildConcurrency.cancelInProgress !== 'false' ||
    !attestConcurrency?.group ||
    attestConcurrency.cancelInProgress !== 'false' ||
    !publishConcurrency?.group ||
    publishConcurrency.cancelInProgress !== 'false'
  ) {
    violations.push({
      filePath,
      line:
        buildConcurrency?.line ??
        attestConcurrency?.line ??
        publishConcurrency?.line ??
        buildJobLine,
      reason:
        'when workflow-root concurrency is omitted, build-release-apk, attest-release-apk, and publish-github-release must define job-level concurrency with cancel-in-progress: false',
    });
  }

  const publishIfScalar = readScalarValue(publishJobFields.get('if'), aliasCtx);
  if (!publishIfScalar || !publishIfScalar.value.trim()) {
    violations.push({
      filePath,
      line: publishJobLine,
      reason:
        "publish-github-release must guard job execution with needs.build-release-apk.outputs.already_released != 'true'",
    });
  } else {
    const normalizedPublishIf = normalizeGitHubExpression(publishIfScalar.value);
    const publishOrClauses = splitTopLevelOrClauses(normalizedPublishIf);
    const requiresAttestPublish = attestOutputs.has('should_publish')
      ? /needs\.attest-release-apk\.outputs\.should_publish\s*==\s*'true'/.test(normalizedPublishIf)
      : true;
    if (
      !publishOrClauses ||
      publishOrClauses.length !== 1 ||
      !/needs\.build-release-apk\.outputs\.already_released\s*!=\s*'true'/.test(
        normalizedPublishIf,
      ) ||
      !requiresAttestPublish
    ) {
      violations.push({
        filePath,
        line: publishIfScalar.line,
        reason:
          "publish-github-release if guard must require needs.build-release-apk.outputs.already_released != 'true' (and needs.attest-release-apk.outputs.should_publish == 'true' when exported) without unguarded || branches",
      });
    }
  }

  const publishPerms = readPermissionsInfo(
    publishJobFields.get('permissions'),
    aliasCtx,
    publishJobLine,
  );
  if (!publishPerms.present || !publishPerms.isMapping) {
    if (!skipAliasDiagnostics) {
      violations.push({
        filePath,
        line: publishPerms.line,
        reason:
          'publish-github-release must declare permissions with contents: write and attestations: read only',
      });
    }
  } else if (
    publishPerms.map.size !== 2 ||
    publishPerms.map.get('contents') !== 'write' ||
    publishPerms.map.get('attestations') !== 'read'
  ) {
    violations.push({
      filePath,
      line: publishPerms.line,
      reason:
        'publish-github-release must declare permissions with contents: write and attestations: read only',
    });
  }

  const publishEnv = readStringMap(publishJobFields.get('env'), aliasCtx);
  const publishSteps = parseSteps(publishJobFields.get('steps'), aliasCtx);
  const verifySteps = publishSteps.filter((step) => step.run?.includes('gh attestation verify'));
  const firstVerifyIndex =
    verifySteps.length > 0 ? publishSteps.indexOf(verifySteps[0]) : publishSteps.length;
  const lastVerifyIndex = verifySteps.length > 0 ? publishSteps.indexOf(verifySteps.at(-1)) : -1;

  const checkoutSteps = publishSteps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => Boolean(step.uses && /^actions\/checkout(?:@|\/|$)/i.test(step.uses)));
  const firstPublishScriptIndex = publishSteps.findIndex((step) =>
    Boolean(
      step.run &&
      (/\b(?:node|npm|npx)\b/.test(step.run) || /(?:^|\s)(?:\.\/)?scripts\//.test(step.run)),
    ),
  );

  if (
    checkoutSteps.length === 0 ||
    checkoutSteps[0].index >= firstVerifyIndex ||
    (firstPublishScriptIndex !== -1 && checkoutSteps[0].index > firstPublishScriptIndex)
  ) {
    violations.push({
      filePath,
      line: checkoutSteps[0]?.step.line ?? publishJobLine,
      reason:
        'publish-github-release must run actions/checkout pinned to ref: ${{ needs.build-release-apk.outputs.tested_revision }} before repository scripts and attestation verification',
    });
  } else {
    const { requiredPaths, missingLocalFiles } = collectPublishSparseCheckoutClosure(
      repoRoot,
      publishSteps,
    );
    for (const { step } of checkoutSteps) {
      const checkoutRef = step.with.get('ref') ?? '';
      if (
        step.ifCondition !== null ||
        !/^\$\{\{\s*needs\.build-release-apk\.outputs\.tested_revision\s*\}\}$/.test(checkoutRef)
      ) {
        violations.push({
          filePath,
          line: step.ifLine ?? step.line,
          reason:
            'actions/checkout in publish-github-release must run unconditionally and pin ref to ${{ needs.build-release-apk.outputs.tested_revision }}',
        });
      }
      const sparseConeMode = step.with.get('sparse-checkout-cone-mode');
      if (sparseConeMode !== 'false') {
        violations.push({
          filePath,
          line: step.line,
          reason:
            'actions/checkout in publish-github-release must set sparse-checkout-cone-mode: false',
        });
      }

      const rawSparseCheckout = step.with.get('sparse-checkout') ?? '';
      const sparsePaths = new Set(
        rawSparseCheckout
          .split(/\r?\n/)
          .map((entry) => normalizeRepoRelativePath(entry))
          .filter(Boolean),
      );
      if (sparsePaths.size === 0) {
        violations.push({
          filePath,
          line: step.line,
          reason:
            'actions/checkout in publish-github-release must declare a non-empty sparse-checkout list covering the release verification and publish closure',
        });
      } else {
        const missingFromSparse = requiredPaths.filter((reqPath) => !sparsePaths.has(reqPath));
        if (missingFromSparse.length === 1 && missingFromSparse[0] === '.nvmrc') {
          violations.push({
            filePath,
            line: step.line,
            reason:
              'actions/checkout sparse-checkout in publish-github-release must include .nvmrc',
          });
        } else if (missingFromSparse.length > 0) {
          violations.push({
            filePath,
            line: step.line,
            reason: `actions/checkout sparse-checkout in publish-github-release is missing required closure path(s): ${missingFromSparse.join(', ')}`,
          });
        }
        if (missingLocalFiles.length > 0) {
          violations.push({
            filePath,
            line: step.line,
            reason: `publish-github-release sparse-checkout closure references missing local file(s): ${missingLocalFiles.join(', ')}`,
          });
        }
      }
    }
  }

  const publishSetupNodeIndex = publishSteps.findIndex((step) =>
    Boolean(step.uses && /^actions\/setup-node(?:@|\/|$)/i.test(step.uses)),
  );
  if (
    publishSetupNodeIndex === -1 ||
    (checkoutSteps.length > 0 && publishSetupNodeIndex <= checkoutSteps[0].index) ||
    (firstPublishScriptIndex !== -1 && publishSetupNodeIndex > firstPublishScriptIndex) ||
    publishSetupNodeIndex >= firstVerifyIndex
  ) {
    violations.push({
      filePath,
      line:
        publishSetupNodeIndex !== -1
          ? publishSteps[publishSetupNodeIndex].line
          : firstPublishScriptIndex !== -1
            ? publishSteps[firstPublishScriptIndex].line
            : publishJobLine,
      reason:
        'publish-github-release must run actions/setup-node after actions/checkout and before verify-release-apk.mjs or any node/npm/npx step',
    });
  } else {
    const publishSetupNodeStep = publishSteps[publishSetupNodeIndex];
    if (publishSetupNodeStep.ifCondition !== null) {
      violations.push({
        filePath,
        line: publishSetupNodeStep.ifLine ?? publishSetupNodeStep.line,
        reason: 'actions/setup-node in publish-github-release must run unconditionally',
      });
    }
    if (
      publishSetupNodeStep.with.get('node-version-file') !== '.nvmrc' ||
      publishSetupNodeStep.with.has('node-version')
    ) {
      violations.push({
        filePath,
        line: publishSetupNodeStep.line,
        reason:
          'actions/setup-node in publish-github-release must set with.node-version-file: .nvmrc instead of hardcoded with.node-version',
      });
    }
    if (publishSetupNodeStep.with.has('cache')) {
      violations.push({
        filePath,
        line: publishSetupNodeStep.line,
        reason:
          'actions/setup-node in publish-github-release must omit cache because sparse-checkout excludes package-lock.json',
      });
    }
  }

  const downloadSteps = publishSteps
    .map((step, index) => ({ step, index }))
    .filter(({ step }) => Boolean(step.uses?.startsWith('actions/download-artifact@')));
  const validDownloadEntry = downloadSteps.find(
    ({ step, index }) =>
      index < firstVerifyIndex &&
      step.ifCondition === null &&
      step.with.get('name') === 'turnleaf-release' &&
      step.with.get('path') === 'release-payload',
  );
  const hasInvalidDownloadStep = downloadSteps.some(
    ({ step }) =>
      step.with.get('name') !== 'turnleaf-release' || step.with.get('path') !== 'release-payload',
  );

  if (!validDownloadEntry || hasInvalidDownloadStep) {
    violations.push({
      filePath,
      line: downloadSteps[0]?.step.line ?? publishJobLine,
      reason:
        'publish-github-release must download artifact turnleaf-release into release-payload before provenance verification',
    });
  }

  const minProvenanceStepIndex = validDownloadEntry ? validDownloadEntry.index + 1 : 0;
  const preVerifySteps = publishSteps.slice(minProvenanceStepIndex, firstVerifyIndex);

  const verifiesBundleDigest = preVerifySteps.some((step) => {
    const expectedBundleEnv =
      step.env.get('EXPECTED_BUNDLE_SHA256') ?? publishEnv.get('EXPECTED_BUNDLE_SHA256') ?? '';
    return (
      step.ifCondition === null &&
      /^\$\{\{\s*needs\.attest-release-apk\.outputs\.bundle_sha256\s*\}\}$/.test(
        expectedBundleEnv,
      ) &&
      Boolean(step.run?.includes('release-payload/app-release.apk.intoto.jsonl'))
    );
  });
  if (!verifiesBundleDigest) {
    violations.push({
      filePath,
      line: publishJobLine,
      reason:
        'publish-github-release must verify EXPECTED_BUNDLE_SHA256 from needs.attest-release-apk.outputs.bundle_sha256 against release-payload/app-release.apk.intoto.jsonl before gh attestation verify',
    });
  }

  const verifiesApkDigest = preVerifySteps.some((step) => {
    const expectedApkEnv =
      step.env.get('EXPECTED_APK_SHA256') ?? publishEnv.get('EXPECTED_APK_SHA256') ?? '';
    return (
      step.ifCondition === null &&
      /^\$\{\{\s*needs\.build-release-apk\.outputs\.apk_sha256\s*\}\}$/.test(expectedApkEnv) &&
      Boolean(
        step.run?.includes('release-payload/app-release.apk') &&
        /\bEXPECTED_APK_SHA256\b/.test(step.run),
      )
    );
  });
  const verifiesNotesDigest = preVerifySteps.some((step) => {
    const expectedNotesEnv =
      step.env.get('EXPECTED_NOTES_SHA256') ?? publishEnv.get('EXPECTED_NOTES_SHA256') ?? '';
    return (
      step.ifCondition === null &&
      /^\$\{\{\s*needs\.build-release-apk\.outputs\.notes_sha256\s*\}\}$/.test(expectedNotesEnv) &&
      Boolean(
        step.run &&
        /sha256sum\b[\s\S]*turnleaf-release-notes\.md/.test(step.run) &&
        /\bEXPECTED_NOTES_SHA256\b/.test(step.run),
      )
    );
  });
  const expectedCertPin = '062acb01b22c972bdfe81f224131eb0ea186c1493d046f6dff1ae64f77903e6c';
  const verifiesApkCertificate = preVerifySteps.some((step) => {
    if (step.ifCondition !== null || !step.run) return false;
    const stepIndex = publishSteps.indexOf(step);
    if (checkoutSteps.length > 0 && stepIndex < checkoutSteps[0].index) return false;
    return extractShellCommands(step).some(
      ({ command }) =>
        /\b(?:node\s+(?:\.\/)?scripts\/verify-release-apk\.mjs|npm\s+run\s+android:verify-release)\b/.test(
          command,
        ) &&
        /release-payload\/app-release\.apk\b/.test(command) &&
        new RegExp(`--cert-sha256(?:=|\\s+)["']?${expectedCertPin}["']?(?:\\s|$)`).test(command) &&
        !/--allow-any-cert\b/.test(command),
    );
  });

  if (!verifiesApkDigest || !verifiesNotesDigest || !verifiesApkCertificate) {
    violations.push({
      filePath,
      line: preVerifySteps[0]?.line ?? publishJobLine,
      reason: `publish-github-release must verify EXPECTED_APK_SHA256, EXPECTED_NOTES_SHA256, and verify-release-apk.mjs --cert-sha256 ${expectedCertPin} before gh attestation verify`,
    });
  }

  for (const step of publishSteps) {
    if (
      step.run &&
      /\bgh\s+release\s+(?:create|upload|edit|delete|delete-asset)\b/.test(step.run)
    ) {
      violations.push({
        filePath,
        line: step.runLine ?? step.line,
        reason:
          'publish-github-release must manage GitHub releases via scripts/github-release.mjs publish rather than raw gh release commands',
      });
    }
  }

  const publishReleaseIndex = publishSteps.findIndex((step) =>
    Boolean(
      step.run && /\bnode\s+(?:\.\/)?scripts\/github-release\.mjs\s+publish\b/.test(step.run),
    ),
  );

  if (publishReleaseIndex === -1 || publishReleaseIndex <= lastVerifyIndex) {
    violations.push({
      filePath,
      line: publishReleaseIndex !== -1 ? publishSteps[publishReleaseIndex].line : publishJobLine,
      reason:
        'publish-github-release must run node scripts/github-release.mjs publish after gh attestation verify',
    });
  } else {
    const publishReleaseStep = publishSteps[publishReleaseIndex];
    const prePublishMasterStep = publishSteps
      .slice(lastVerifyIndex + 1, publishReleaseIndex)
      .find((step) => {
        const revBinding =
          step.env.get('TESTED_REVISION') ?? publishEnv.get('TESTED_REVISION') ?? '';
        return (
          step.id === 'confirm_current_before_publish' &&
          step.ifCondition === null &&
          isEarlyMasterRevisionCheckStep(step, publishEnv) &&
          revBinding.includes('needs.build-release-apk.outputs.tested_revision')
        );
      });

    if (
      !prePublishMasterStep ||
      !/\bis_current=false\b/.test(prePublishMasterStep.run ?? '') ||
      !/\bis_current=true\b/.test(prePublishMasterStep.run ?? '')
    ) {
      violations.push({
        filePath,
        line: prePublishMasterStep?.line ?? publishReleaseStep.line,
        reason:
          'publish-github-release must run confirm_current_before_publish to verify CURRENT_MASTER matches needs.build-release-apk.outputs.tested_revision before github-release.mjs publish',
      });
    } else {
      const confirmIndex = publishSteps.indexOf(prePublishMasterStep);
      for (const gatedStep of publishSteps.slice(confirmIndex + 1)) {
        const gatedOrClauses = gatedStep.ifCondition
          ? splitTopLevelOrClauses(gatedStep.ifCondition)
          : null;
        if (
          !gatedStep.ifCondition ||
          !gatedOrClauses ||
          gatedOrClauses.length !== 1 ||
          /\balways\s*\(\s*\)/.test(gatedStep.ifCondition) ||
          !/steps\.confirm_current_before_publish\.outputs\.is_current\s*==\s*'true'/.test(
            gatedStep.ifCondition,
          )
        ) {
          violations.push({
            filePath,
            line: gatedStep.ifLine ?? gatedStep.line,
            reason:
              "Publish GitHub release must guard execution on steps.confirm_current_before_publish.outputs.is_current == 'true'",
          });
        }
      }
    }

    const publishTestedRevision =
      publishReleaseStep.env.get('TESTED_REVISION') ?? publishEnv.get('TESTED_REVISION') ?? '';
    const publishExpectedApk =
      publishReleaseStep.env.get('EXPECTED_APK_SHA256') ??
      publishEnv.get('EXPECTED_APK_SHA256') ??
      '';
    const publishExpectedBundle =
      publishReleaseStep.env.get('EXPECTED_BUNDLE_SHA256') ??
      publishEnv.get('EXPECTED_BUNDLE_SHA256') ??
      '';
    const publishExpectedNotes =
      publishReleaseStep.env.get('EXPECTED_NOTES_SHA256') ??
      publishEnv.get('EXPECTED_NOTES_SHA256') ??
      '';

    if (
      !/^\$\{\{\s*needs\.build-release-apk\.outputs\.tested_revision\s*\}\}$/.test(
        publishTestedRevision,
      ) ||
      !/^\$\{\{\s*needs\.build-release-apk\.outputs\.apk_sha256\s*\}\}$/.test(publishExpectedApk) ||
      !/^\$\{\{\s*needs\.attest-release-apk\.outputs\.bundle_sha256\s*\}\}$/.test(
        publishExpectedBundle,
      ) ||
      !/^\$\{\{\s*needs\.build-release-apk\.outputs\.notes_sha256\s*\}\}$/.test(
        publishExpectedNotes,
      )
    ) {
      violations.push({
        filePath,
        line: publishReleaseStep.line,
        reason:
          'Publish GitHub release step must pass TESTED_REVISION, EXPECTED_APK_SHA256, EXPECTED_BUNDLE_SHA256, and EXPECTED_NOTES_SHA256 from build-release-apk and attest-release-apk outputs',
      });
    }
  }

  if (verifySteps.length === 0) {
    violations.push({
      filePath,
      line: publishJobLine,
      reason: 'publish-github-release must run gh attestation verify',
    });
    return violations;
  }

  if (hasPushTrigger) {
    const verifyRun = verifySteps[0].run ?? '';
    const tagBranch =
      /\belif\s+\[\s*"\$GITHUB_EVENT_NAME"\s*=\s*"push"\s*\]\s*&&\s*\[\s*"\$GITHUB_REF_TYPE"\s*=\s*"tag"\s*\];\s*then([\s\S]*?)\n\s*else\b/.exec(
        verifyRun,
      )?.[1] ?? '';
    const hasTagSourceAndSigner =
      /SOURCE_REF="refs\/tags\/\$\{RELEASE_TAG\}"/.test(tagBranch) &&
      /SIGNER_WORKFLOW="\$\{GITHUB_REPOSITORY\}\/\.github\/workflows\/android-release\.yml@\$\{SOURCE_REF\}"/.test(
        tagBranch,
      );

    if (!hasTagSourceAndSigner) {
      violations.push({
        filePath,
        line: verifySteps[0].line,
        reason:
          'Tag attestation verification must bind SOURCE_REF to refs/tags/${RELEASE_TAG} and pin SIGNER_WORKFLOW to the release workflow at that same ref',
      });
    }
  }

  let hasOnlineVerify = false;
  let hasBundleVerify = false;

  for (const step of verifySteps) {
    const testedRevisionEnv = step.env.get('TESTED_REVISION') ?? '';
    const hasTestedRevisionEnv =
      /^\$\{\{\s*needs\.build-release-apk\.outputs\.tested_revision\s*\}\}$/.test(
        testedRevisionEnv,
      );
    if (!hasTestedRevisionEnv) {
      violations.push({
        filePath,
        line: step.line,
        reason:
          'Verify APK provenance attestation step must pass TESTED_REVISION from needs.build-release-apk.outputs.tested_revision',
      });
    }

    const runSource = step.run ?? '';
    const definesMasterWorkflowPin =
      /\.github\/workflows\/android-release\.yml@refs\/heads\/master\b/.test(runSource);
    const hasUnpinnedWorkflowAssignment = /\.github\/workflows\/android-release\.yml["'\s]*$/m.test(
      runSource,
    );

    const commands = extractShellCommands(step);
    for (const { line, command } of commands) {
      if (!/\bgh\s+attestation\s+verify\b/.test(command)) continue;

      const isBundleCall = /--bundle(?:=|\s+)/.test(command);
      if (isBundleCall) {
        if (/release-payload\/app-release\.apk\.intoto\.jsonl/.test(command)) {
          hasBundleVerify = true;
        } else {
          violations.push({
            filePath,
            line,
            reason:
              'local-bundle gh attestation verify --bundle call must target release-payload/app-release.apk.intoto.jsonl',
          });
        }
      } else {
        hasOnlineVerify = true;
      }

      const signerMatch = /--signer-workflow(?:=|\s+)("[^"]+"|'[^']+'|\S+)/.exec(command);
      const signerValue = signerMatch ? signerMatch[1].replace(/^['"]|['"]$/g, '') : '';
      const hasDirectPinnedRef =
        /\.github\/workflows\/android-release\.yml@(?:refs\/heads\/master|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)$/.test(
          signerValue,
        );
      const hasVarPinnedRef =
        /^\$\{?SIGNER_WORKFLOW\}?$/.test(signerValue) &&
        definesMasterWorkflowPin &&
        !hasUnpinnedWorkflowAssignment;

      if (!signerMatch || (!hasDirectPinnedRef && !hasVarPinnedRef)) {
        violations.push({
          filePath,
          line,
          reason:
            'gh attestation verify must pin --signer-workflow to .github/workflows/android-release.yml@refs/heads/master (and verified release refs)',
        });
      } else if (hasDirectPinnedRef && !definesMasterWorkflowPin) {
        violations.push({
          filePath,
          line,
          reason:
            'Verify APK provenance attestation must pin @refs/heads/master for master release verification',
        });
      }

      const sourceRefMatch = /--source-ref(?:=|\s+)("[^"]+"|'[^']+'|\S+)/.exec(command);
      const sourceRefValue = sourceRefMatch ? sourceRefMatch[1].replace(/^['"]|['"]$/g, '') : '';
      const validSourceRef =
        sourceRefValue === 'refs/heads/master' ||
        (/^\$\{?SOURCE_REF\}?$/.test(sourceRefValue) &&
          /SOURCE_REF=["']?refs\/heads\/master["']?/.test(runSource));

      if (!validSourceRef) {
        violations.push({
          filePath,
          line,
          reason:
            'gh attestation verify must pin --source-ref to refs/heads/master (or verified SOURCE_REF)',
        });
      }

      const sourceDigestMatch = /--source-digest(?:=|\s+)("[^"]+"|'[^']+'|\S+)/.exec(command);
      const sourceDigestValue = sourceDigestMatch
        ? sourceDigestMatch[1].replace(/^['"]|['"]$/g, '')
        : '';
      if (!/^\$\{?TESTED_REVISION\}?$/.test(sourceDigestValue)) {
        violations.push({
          filePath,
          line,
          reason: 'gh attestation verify must pin --source-digest to $TESTED_REVISION',
        });
      }

      if (!/--deny-self-hosted-runners\b/.test(command)) {
        violations.push({
          filePath,
          line,
          reason: 'gh attestation verify must pass --deny-self-hosted-runners',
        });
      }
    }
  }

  if (!hasOnlineVerify) {
    violations.push({
      filePath,
      line: verifySteps[0].line,
      reason: 'publish-github-release must run online gh attestation verify against GitHub API',
    });
  }

  if (!hasBundleVerify) {
    violations.push({
      filePath,
      line: verifySteps[0].line,
      reason:
        'publish-github-release must run local-bundle gh attestation verify --bundle against release-payload/app-release.apk.intoto.jsonl',
    });
  }

  return violations;
}
