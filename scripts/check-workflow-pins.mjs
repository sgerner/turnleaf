import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import {
  auditAndroidReleaseWorkflow,
  isAndroidReleaseWorkflowPath,
} from './check-android-release-workflow.mjs';
import {
  ANDROID_RELEASE_ENVIRONMENT_NAME,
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
  isMultilineScalar,
  isSequenceNode,
  normalizeGitHubExpression,
  readJobEnvironmentName,
  readScalarValue,
  splitTopLevelLogicalClauses,
  unwrapNode,
  unwrapOuterExpressionParens,
} from './workflow-yaml-ast.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultWorkflowsDir = join(projectRoot, '.github', 'workflows');

const ACTION_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const LOWERCASE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const VERSION_COMMENT_PATTERN = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const CONTAINER_IMAGE_NAME_PATTERN = /^[A-Za-z0-9]+(?:[._:/-][A-Za-z0-9]+)*$/;
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const YAML_FILE_PATTERN = /\.(?:yml|yaml)$/;
const ACTION_MANIFEST_NAMES = new Set(['action.yml', 'action.yaml']);
const LOCAL_ACTION_MANIFESTS = ['action.yml', 'action.yaml', 'Dockerfile'];
const LOCAL_ACTION_MANIFEST_SET = new Set(LOCAL_ACTION_MANIFESTS);
const DOCKERFILE_STAGE_ALIAS_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/;
const ANDROID_RELEASE_CONCURRENCY_JOBS = new Set([
  'build-release-apk',
  'attest-release-apk',
  'publish-github-release',
]);
const VALID_PERMISSION_SCOPES = new Set([
  'actions',
  'artifact-metadata',
  'attestations',
  'checks',
  'contents',
  'deployments',
  'discussions',
  'id-token',
  'issues',
  'models',
  'packages',
  'pages',
  'pull-requests',
  'repository-projects',
  'security-events',
  'statuses',
]);
const VALID_PERMISSION_LEVELS = new Set(['read', 'write', 'none']);
const REQUIRED_PR_ACTIVITY_TYPES = ['opened', 'synchronize', 'reopened', 'edited', 'closed'];
const REQUIRED_PR_ACTIVITY_TYPE_SET = new Set(REQUIRED_PR_ACTIVITY_TYPES);
const EXPECTED_PR_CONCURRENCY_GROUP =
  "${{ github.workflow }}-${{ (github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) && github.event.pull_request.number) || github.run_id }}";
const EXPECTED_PR_CANCEL_IN_PROGRESS =
  "${{ github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) }}";
const NVMRC_VERSION_PATTERN = /^v?(\d+(?:\.\d+(?:\.\d+)?)?)$/;
const ENV_ASSIGNMENT_PREFIX_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SHORT_FLAGS_PATTERN = /^-[A-Za-z]+$/;
const NODE_RUNTIME_COMMANDS = new Set(['node', 'npm', 'npx']);
const POSIX_SHELL_COMMANDS = new Set(['sh', 'bash', 'dash', 'zsh', 'ash', 'ksh']);
const COMMAND_WRAPPER_COMMANDS = new Set(['env', 'command', 'exec', 'nohup', 'time']);
const SHELL_PREFIX_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'do',
  'while',
  'until',
  '!',
  '{',
]);
const MAX_SHELL_NESTING_DEPTH = 8;
const MIN_DEPENDABOT_COOLDOWN_DAYS = 7;
const DEPENDABOT_GROUPED_ECOSYSTEMS = new Set(['npm', 'github-actions', 'gradle']);
const DEPENDABOT_COOLDOWN_SEMVER_KEYS = [
  'semver-major-days',
  'semver-minor-days',
  'semver-patch-days',
];

function getCommandBasename(token) {
  if (!token) {
    return '';
  }
  const slashIndex = token.lastIndexOf('/');
  return slashIndex === -1 ? token : token.slice(slashIndex + 1);
}

function parseNvmrcPin(rawContent) {
  const nonEmptyLines = String(rawContent ?? '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (nonEmptyLines.length !== 1) {
    return null;
  }
  const value = nonEmptyLines[0];
  return NVMRC_VERSION_PATTERN.test(value) ? value : null;
}

function readNvmrcPinFromDir(dir) {
  if (!dir) {
    return { exists: false, version: null, valid: true };
  }
  const nvmrcPath = join(dir, '.nvmrc');
  if (!existsSync(nvmrcPath)) {
    return { exists: false, version: null, valid: true };
  }
  try {
    const version = parseNvmrcPin(readFileSync(nvmrcPath, 'utf8'));
    return { exists: true, version, valid: version !== null };
  } catch {
    return { exists: true, version: null, valid: false };
  }
}

function stepInvokesNodeRuntime(scriptText, depth = 0) {
  if (depth > MAX_SHELL_NESTING_DEPTH) {
    return true;
  }
  if (typeof scriptText !== 'string' || !scriptText.trim()) {
    return false;
  }

  const len = scriptText.length;
  let i = 0;

  const consumeSingleQuoted = () => {
    i += 1;
    const start = i;
    while (i < len && scriptText[i] !== "'") {
      i += 1;
    }
    const content = scriptText.slice(start, i);
    if (i < len) {
      i += 1;
    }
    return content;
  };

  const consumeAnsiCQuoted = () => {
    i += 2; // skip $'
    let content = '';
    while (i < len && scriptText[i] !== "'") {
      if (scriptText[i] === '\\' && i + 1 < len) {
        const next = scriptText[i + 1];
        if (next === 'n') content += '\n';
        else if (next === 'r') content += '\r';
        else if (next === 't') content += '\t';
        else content += next;
        i += 2;
        continue;
      }
      content += scriptText[i];
      i += 1;
    }
    if (i < len) {
      i += 1;
    }
    return content;
  };

  const consumeDoubleQuoted = () => {
    i += 1;
    let content = '';
    while (i < len && scriptText[i] !== '"') {
      if (scriptText[i] === '\\' && i + 1 < len) {
        const next = scriptText[i + 1];
        if (next === '\n') {
          i += 2;
          continue;
        }
        if (next === '"' || next === '\\' || next === '$' || next === '`') {
          content += next;
        } else {
          content += `\\${next}`;
        }
        i += 2;
        continue;
      }
      if (scriptText[i] === '$' && scriptText[i + 1] === '(') {
        i += 2;
        if (scanCommandList(')')) {
          return { invokesNode: true, content };
        }
        continue;
      }
      if (scriptText[i] === '`') {
        i += 1;
        if (scanCommandList('`')) {
          return { invokesNode: true, content };
        }
        continue;
      }
      content += scriptText[i];
      i += 1;
    }
    if (i < len) {
      i += 1;
    }
    return { invokesNode: false, content };
  };

  const classifyCommand = (decoded) => {
    if (SHELL_PREFIX_KEYWORDS.has(decoded)) {
      return { phase: 'start', invokesNode: false };
    }
    const cmd = getCommandBasename(decoded);
    if (NODE_RUNTIME_COMMANDS.has(cmd)) {
      return { phase: 'args', invokesNode: true };
    }
    if (cmd === 'env') {
      return { phase: 'wrapper-env', invokesNode: false };
    }
    if (COMMAND_WRAPPER_COMMANDS.has(cmd)) {
      return { phase: 'wrapper-generic', invokesNode: false };
    }
    if (POSIX_SHELL_COMMANDS.has(cmd)) {
      return { phase: 'shell-args', invokesNode: false };
    }
    return { phase: 'args', invokesNode: false };
  };

  const scanCommandList = (stopChar) => {
    let commandPhase = 'start';
    let pendingShellCommandString = false;

    while (i < len) {
      const ch = scriptText[i];
      if (stopChar && ch === stopChar) {
        i += 1;
        return false;
      }
      if (ch === ' ' || ch === '\t' || ch === '\r') {
        i += 1;
        continue;
      }
      if (ch === '\\' && scriptText[i + 1] === '\n') {
        i += 2;
        continue;
      }
      if (ch === '\n' || ch === ';' || ch === '&' || ch === '|') {
        commandPhase = 'start';
        pendingShellCommandString = false;
        i += 1;
        continue;
      }
      if (ch === '#') {
        while (i < len && scriptText[i] !== '\n') {
          i += 1;
        }
        continue;
      }
      if (ch === '(') {
        i += 1;
        if (scanCommandList(')')) {
          return true;
        }
        commandPhase = 'args';
        pendingShellCommandString = false;
        continue;
      }
      if (ch === '$' && scriptText[i + 1] === '(') {
        i += 2;
        if (scanCommandList(')')) {
          return true;
        }
        commandPhase = 'args';
        pendingShellCommandString = false;
        continue;
      }
      if (ch === '`') {
        i += 1;
        if (scanCommandList('`')) {
          return true;
        }
        commandPhase = 'args';
        pendingShellCommandString = false;
        continue;
      }
      if (ch === ')') {
        i += 1;
        commandPhase = 'args';
        pendingShellCommandString = false;
        continue;
      }

      const tokenStart = i;
      let decoded = '';
      while (i < len) {
        const c = scriptText[i];
        if (
          c === ' ' ||
          c === '\t' ||
          c === '\r' ||
          c === '\n' ||
          c === ';' ||
          c === '&' ||
          c === '|' ||
          c === '(' ||
          c === ')' ||
          c === '`' ||
          (stopChar && c === stopChar)
        ) {
          break;
        }
        if (c === '\\' && i + 1 < len) {
          if (scriptText[i + 1] !== '\n') {
            decoded += scriptText[i + 1];
          }
          i += 2;
          continue;
        }
        if (c === '$' && scriptText[i + 1] === "'") {
          decoded += consumeAnsiCQuoted();
          continue;
        }
        if (c === "'") {
          decoded += consumeSingleQuoted();
          continue;
        }
        if (c === '"') {
          const dq = consumeDoubleQuoted();
          if (dq.invokesNode) {
            return true;
          }
          decoded += dq.content;
          continue;
        }
        if (c === '$' && scriptText[i + 1] === '(') {
          i += 2;
          if (scanCommandList(')')) {
            return true;
          }
          continue;
        }
        decoded += c;
        i += 1;
      }

      const rawToken = scriptText.slice(tokenStart, i);
      if (commandPhase === 'start') {
        if (!ENV_ASSIGNMENT_PREFIX_PATTERN.test(rawToken)) {
          const classified = classifyCommand(decoded);
          if (classified.invokesNode) {
            return true;
          }
          commandPhase = classified.phase;
          pendingShellCommandString = false;
        }
      } else if (commandPhase === 'wrapper-skip-arg') {
        commandPhase = 'wrapper-env';
      } else if (commandPhase === 'wrapper-env') {
        if (decoded === '--') {
          commandPhase = 'start';
        } else if (decoded === '-S') {
          commandPhase = 'shell-command-string';
        } else if (
          decoded === '-u' ||
          decoded === '-C' ||
          decoded === '--unset' ||
          decoded === '--chdir'
        ) {
          commandPhase = 'wrapper-skip-arg';
        } else if (
          !(decoded.startsWith('-') && decoded.length > 1) &&
          !ENV_ASSIGNMENT_PREFIX_PATTERN.test(rawToken)
        ) {
          const classified = classifyCommand(decoded);
          if (classified.invokesNode) {
            return true;
          }
          commandPhase = classified.phase;
          pendingShellCommandString = false;
        }
      } else if (commandPhase === 'wrapper-generic') {
        if (decoded === '--') {
          commandPhase = 'start';
        } else if (!(decoded.startsWith('-') && decoded.length > 1)) {
          const classified = classifyCommand(decoded);
          if (classified.invokesNode) {
            return true;
          }
          commandPhase = classified.phase;
          pendingShellCommandString = false;
        }
      } else if (commandPhase === 'shell-skip-option-arg') {
        commandPhase = pendingShellCommandString ? 'shell-command-string' : 'shell-args';
        pendingShellCommandString = false;
      } else if (commandPhase === 'shell-args') {
        if (decoded === '--') {
          commandPhase = 'args';
        } else if (decoded === '-o' || decoded === '+o') {
          commandPhase = 'shell-skip-option-arg';
        } else if (SHORT_FLAGS_PATTERN.test(decoded)) {
          const hasC = decoded.includes('c');
          const endsWithO = decoded.endsWith('o');
          if (hasC && endsWithO) {
            pendingShellCommandString = true;
            commandPhase = 'shell-skip-option-arg';
          } else if (hasC) {
            commandPhase = 'shell-command-string';
          } else if (endsWithO) {
            commandPhase = 'shell-skip-option-arg';
          }
        } else if (!(decoded.startsWith('--') || (decoded.startsWith('+') && decoded.length > 1))) {
          commandPhase = 'args';
        }
      } else if (commandPhase === 'shell-command-string') {
        if (stepInvokesNodeRuntime(decoded, depth + 1)) {
          return true;
        }
        commandPhase = 'args';
      }
    }
    return false;
  };

  return scanCommandList(null);
}

function hasClosedEventGuard(rawIfValue) {
  const normalized = normalizeGitHubExpression(rawIfValue);
  if (!normalized) return false;

  const orClauses = splitTopLevelLogicalClauses(normalized, '||');
  if (!orClauses || orClauses.length === 0) return false;

  return orClauses.every((orClause) => {
    const unwrappedOr = unwrapOuterExpressionParens(orClause);
    const andClauses = splitTopLevelLogicalClauses(unwrappedOr, '&&');
    if (!andClauses || andClauses.length === 0) return false;
    return andClauses.some((andClause) =>
      /^github\.event\.action\s*!=\s*(?:'closed'|"closed")$/.test(
        unwrapOuterExpressionParens(andClause),
      ),
    );
  });
}

function parseUsesRemainder(rawRemainder) {
  const trimmed = rawRemainder.trim();
  if (!trimmed || trimmed.startsWith('|') || trimmed.startsWith('>')) {
    return { refPart: '', commentPart: null };
  }

  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const quote = trimmed[0];
    const closingIndex = trimmed.indexOf(quote, 1);
    if (closingIndex === -1) {
      return { refPart: trimmed, commentPart: null, malformedQuote: true };
    }

    const refPart = trimmed.slice(1, closingIndex).trim();
    const afterQuote = trimmed.slice(closingIndex + 1).trim();
    if (!afterQuote) {
      return { refPart, commentPart: null };
    }
    if (!afterQuote.startsWith('#')) {
      return { refPart: trimmed, commentPart: null, malformedQuote: true };
    }
    return { refPart, commentPart: afterQuote.slice(1).trim() };
  }

  const commentMatch = /^(.*?)\s+#(.*)$/.exec(trimmed);
  if (commentMatch) {
    return {
      refPart: commentMatch[1].trim(),
      commentPart: commentMatch[2].trim(),
    };
  }

  return { refPart: trimmed, commentPart: null };
}

function isEscapingLocalPath(refPart, baseDir = '/__turnleaf_repo_root__') {
  if (refPart.includes('\\')) {
    return true;
  }
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(resolvedBase, refPart);
  const rel = relative(resolvedBase, resolvedTarget);
  return !rel || rel.startsWith('..') || isAbsolute(rel);
}

function validateParsedUsesValue(refPart, commentPart) {
  if (!refPart || /[\r\n]/.test(refPart)) {
    return { ok: false, reason: 'empty or multiline uses reference is not allowed' };
  }

  if (/\s/.test(refPart)) {
    return { ok: false, reason: `unexpected whitespace in uses reference "${refPart}"` };
  }

  if (refPart.startsWith('./')) {
    if (refPart.length <= 2 || refPart.includes('@')) {
      return { ok: false, reason: `invalid local action path "${refPart}"` };
    }
    if (isEscapingLocalPath(refPart)) {
      return { ok: false, reason: `local action path "${refPart}" escapes repository root` };
    }
    return { ok: true, local: true, refPart };
  }

  if (refPart === '..' || refPart.startsWith('../')) {
    return { ok: false, reason: `local action path "${refPart}" escapes repository root` };
  }

  if (refPart.startsWith('docker://')) {
    return {
      ok: false,
      reason: `container action "${refPart}" is not pinned to a repository commit SHA`,
    };
  }

  const atIndex = refPart.indexOf('@');
  if (atIndex <= 0 || refPart.indexOf('@', atIndex + 1) !== -1) {
    return {
      ok: false,
      reason: `external action "${refPart}" must specify <owner>/<repo>@<40-char lowercase commit sha> # vX.Y.Z`,
    };
  }

  const actionSlug = refPart.slice(0, atIndex);
  const ref = refPart.slice(atIndex + 1);
  const segments = actionSlug.split('/');

  if (
    !ACTION_SLUG_PATTERN.test(actionSlug) ||
    segments.some((segment) => segment === '.' || segment === '..')
  ) {
    return { ok: false, reason: `invalid external action path "${actionSlug}"` };
  }

  if (!LOWERCASE_SHA_PATTERN.test(ref)) {
    return {
      ok: false,
      reason: `external action "${refPart}" must pin a lowercase 40-hex commit SHA instead of "${ref}"`,
    };
  }

  if (!commentPart || !VERSION_COMMENT_PATTERN.test(commentPart)) {
    return {
      ok: false,
      reason: `external action "${refPart}" must include a "# vX.Y.Z" version comment`,
    };
  }

  return {
    ok: true,
    local: false,
    action: actionSlug,
    sha: ref,
    version: commentPart,
  };
}

export function validateUsesReference(rawRemainder) {
  const { refPart, commentPart, malformedQuote } = parseUsesRemainder(rawRemainder);

  if (malformedQuote) {
    return { ok: false, reason: 'malformed quoted uses reference' };
  }

  return validateParsedUsesValue(refPart, commentPart);
}

export function validateContainerImage(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.trim() || /[\r\n]/.test(rawValue)) {
    return { ok: false, reason: 'empty or multiline container image reference is not allowed' };
  }

  const imageRef = rawValue.trim();
  if (/\s/.test(imageRef)) {
    return { ok: false, reason: `unexpected whitespace in container image "${imageRef}"` };
  }

  const atIndex = imageRef.indexOf('@');
  if (atIndex <= 0 || imageRef.indexOf('@', atIndex + 1) !== -1) {
    return {
      ok: false,
      reason: `container image "${imageRef}" must pin an immutable @sha256:<64-hex> digest`,
    };
  }

  const imageName = imageRef.slice(0, atIndex);
  const digest = imageRef.slice(atIndex + 1);
  if (!CONTAINER_IMAGE_NAME_PATTERN.test(imageName) || !SHA256_DIGEST_PATTERN.test(digest)) {
    return {
      ok: false,
      reason: `container image "${imageRef}" must pin an immutable @sha256:<64-hex> digest`,
    };
  }

  return {
    ok: true,
    image: imageName,
    digest,
  };
}

function lstatExistsSync(targetPath) {
  try {
    lstatSync(targetPath);
    return true;
  } catch {
    return false;
  }
}

function isRealPathContainedInRoot(realRoot, realCandidate, { allowRoot = false } = {}) {
  const rel = relative(realRoot, realCandidate);
  if (!rel) return allowRoot;
  return !rel.startsWith('..') && !isAbsolute(rel);
}

function toDisplayPath(resolvedCwd, targetPath) {
  const relativePath = relative(resolvedCwd, targetPath);
  return relativePath && !relativePath.startsWith('..') && !isAbsolute(relativePath)
    ? relativePath
    : basename(targetPath);
}

function isEscapingBrokenSymlinkTarget(logicalPath, rawLink, resolvedCwd, realCwd) {
  const lexicalTarget = resolve(dirname(logicalPath), rawLink);
  return (
    !isRealPathContainedInRoot(resolvedCwd, lexicalTarget) &&
    !isRealPathContainedInRoot(realCwd, lexicalTarget)
  );
}

function validateLocalTargetOnDisk(refPart, cwd, kind) {
  const resolvedCwd = resolve(cwd);
  if (isEscapingLocalPath(refPart, resolvedCwd)) {
    return { ok: false, reason: `local action path "${refPart}" escapes repository root` };
  }

  let realCwd;
  try {
    realCwd = realpathSync(resolvedCwd);
  } catch {
    return { ok: false, reason: `local action path "${refPart}" does not exist in repository` };
  }

  const resolvedTarget = resolve(resolvedCwd, refPart);
  let targetLstat;
  try {
    targetLstat = lstatSync(resolvedTarget);
  } catch {
    return { ok: false, reason: `local action path "${refPart}" does not exist in repository` };
  }

  let realTarget;
  try {
    realTarget = realpathSync(resolvedTarget);
  } catch {
    if (targetLstat.isSymbolicLink()) {
      try {
        const rawLink = readlinkSync(resolvedTarget);
        if (isEscapingBrokenSymlinkTarget(resolvedTarget, rawLink, resolvedCwd, realCwd)) {
          return { ok: false, reason: `local action path "${refPart}" escapes repository root` };
        }
      } catch {
        // Fall through to missing target error.
      }
    }
    return { ok: false, reason: `local action path "${refPart}" does not exist in repository` };
  }

  if (!isRealPathContainedInRoot(realCwd, realTarget)) {
    return { ok: false, reason: `local action path "${refPart}" escapes repository root` };
  }

  const targetStats = statSync(realTarget);
  if (kind === 'reusable-workflow') {
    if (!targetStats.isFile() || !YAML_FILE_PATTERN.test(resolvedTarget)) {
      return {
        ok: false,
        reason: `local reusable workflow "${refPart}" must point to an existing .yml or .yaml file`,
      };
    }
    return {
      ok: true,
      referencedManifests: [{ filePath: resolvedTarget, realPath: realTarget }],
    };
  }

  if (!targetStats.isDirectory()) {
    return {
      ok: false,
      reason: `local action "${refPart}" must point to an existing action directory`,
    };
  }

  const referencedManifests = [];
  let hasActionManifest = false;

  for (const manifestName of LOCAL_ACTION_MANIFESTS) {
    const logicalCandidate = join(resolvedTarget, manifestName);
    let candidateLstat;
    try {
      candidateLstat = lstatSync(logicalCandidate);
    } catch {
      continue;
    }

    let realCandidate;
    try {
      realCandidate = realpathSync(logicalCandidate);
    } catch {
      if (candidateLstat.isSymbolicLink()) {
        try {
          const rawLink = readlinkSync(logicalCandidate);
          if (isEscapingBrokenSymlinkTarget(logicalCandidate, rawLink, resolvedCwd, realCwd)) {
            return {
              ok: false,
              reason: `local action "${refPart}" manifest "${manifestName}" escapes repository root`,
            };
          }
        } catch {
          // Fall through to missing target error.
        }
        return {
          ok: false,
          reason: `local action "${refPart}" manifest "${manifestName}" symlink target does not exist in repository`,
        };
      }
      continue;
    }

    if (!isRealPathContainedInRoot(realCwd, realCandidate)) {
      return {
        ok: false,
        reason: `local action "${refPart}" manifest "${manifestName}" escapes repository root`,
      };
    }

    let candidateStats;
    try {
      candidateStats = statSync(realCandidate);
    } catch {
      return {
        ok: false,
        reason: `local action "${refPart}" manifest "${manifestName}" does not exist in repository`,
      };
    }

    if (!candidateStats.isFile()) {
      return {
        ok: false,
        reason: `local action "${refPart}" manifest "${manifestName}" must be a file`,
      };
    }

    hasActionManifest = true;
    if (LOCAL_ACTION_MANIFEST_SET.has(manifestName)) {
      referencedManifests.push({
        filePath: logicalCandidate,
        realPath: realCandidate,
        kind: manifestName === 'Dockerfile' ? 'dockerfile' : 'yaml',
      });
    }
  }

  if (!hasActionManifest) {
    return {
      ok: false,
      reason: `local action "${refPart}" is missing action.yml, action.yaml, or Dockerfile`,
    };
  }

  return { ok: true, referencedManifests };
}

function validateDockerActionImageOnDisk(imagePath, actionFilePath, cwd) {
  const resolvedCwd = resolve(cwd);
  let realCwd;
  try {
    realCwd = realpathSync(resolvedCwd);
  } catch {
    return { ok: false, reason: `docker action image "${imagePath}" does not exist in repository` };
  }

  const logicalActionPath = isAbsolute(actionFilePath)
    ? resolve(actionFilePath)
    : resolve(resolvedCwd, actionFilePath);
  const resolvedTarget = resolve(dirname(logicalActionPath), imagePath);

  if (!isRealPathContainedInRoot(resolvedCwd, resolvedTarget)) {
    return { ok: false, reason: `docker action image "${imagePath}" escapes repository root` };
  }

  let targetLstat;
  try {
    targetLstat = lstatSync(resolvedTarget);
  } catch {
    return { ok: false, reason: `docker action image "${imagePath}" does not exist in repository` };
  }

  let realTarget;
  try {
    realTarget = realpathSync(resolvedTarget);
  } catch {
    if (targetLstat.isSymbolicLink()) {
      try {
        const rawLink = readlinkSync(resolvedTarget);
        if (isEscapingBrokenSymlinkTarget(resolvedTarget, rawLink, resolvedCwd, realCwd)) {
          return {
            ok: false,
            reason: `docker action image "${imagePath}" escapes repository root`,
          };
        }
      } catch {
        // Fall through to missing target error.
      }
      return {
        ok: false,
        reason: `docker action image "${imagePath}" symlink target does not exist in repository`,
      };
    }
    return { ok: false, reason: `docker action image "${imagePath}" does not exist in repository` };
  }

  if (!isRealPathContainedInRoot(realCwd, realTarget)) {
    return { ok: false, reason: `docker action image "${imagePath}" escapes repository root` };
  }

  let targetStats;
  try {
    targetStats = statSync(realTarget);
  } catch {
    return { ok: false, reason: `docker action image "${imagePath}" does not exist in repository` };
  }

  if (!targetStats.isFile()) {
    return {
      ok: false,
      reason: `docker action image "${imagePath}" must point to an existing Dockerfile file`,
    };
  }

  return {
    ok: true,
    manifest: {
      filePath: resolvedTarget,
      realPath: realTarget,
      kind: 'dockerfile',
    },
  };
}

function extractTrailingComment(
  entry,
  aliasCtx,
  { seqItemNode = null, stepAliasNode = null } = {},
) {
  const rawValueNode = entry.valueWrapper?.children?.[0] ?? null;
  const candidates = [
    rawValueNode?.trailingComment?.value,
    entry.valueWrapper?.trailingComment?.value,
    entry.itemNode?.trailingComment?.value,
  ];

  if (entry.mapNode?.type === 'flowMapping') {
    candidates.push(entry.mapNode.trailingComment?.value);
  }

  if (seqItemNode && (entry.mapNode?.type === 'flowMapping' || rawValueNode?.type === 'alias')) {
    candidates.push(seqItemNode.trailingComment?.value);
  }

  if (stepAliasNode) {
    candidates.push(stepAliasNode.trailingComment?.value);
  }

  if (rawValueNode?.type === 'alias') {
    let cur = rawValueNode;
    const seen = new Set();
    while (cur?.type === 'alias' && !seen.has(cur) && !aliasCtx.invalidAliases.has(cur)) {
      seen.add(cur);
      cur = aliasCtx.resolvedAliases.get(cur) ?? null;
      if (cur?.trailingComment?.value !== undefined && cur?.trailingComment?.value !== null) {
        candidates.push(cur.trailingComment.value);
      }
    }
  }

  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      return candidate.trim();
    }
  }

  return null;
}

function getActionRepoKey(actionSlug) {
  return actionSlug.split('/').slice(0, 2).join('/').toLowerCase();
}

function getContainerRepoKey(imageName) {
  const lastSlash = imageName.lastIndexOf('/');
  const tagColon = imageName.indexOf(':', lastSlash + 1);
  const repo = tagColon === -1 ? imageName : imageName.slice(0, tagColon);
  return `container:${repo.toLowerCase()}`;
}

function registerContainerImagePin(pinRegistry, violations, filePath, line, validation) {
  const imageKey = getContainerRepoKey(validation.image);
  const existingPin = pinRegistry.get(imageKey);
  if (!existingPin) {
    pinRegistry.set(imageKey, {
      filePath,
      line,
      image: validation.image,
      digest: validation.digest,
    });
    return;
  }

  if (
    existingPin.digest !== validation.digest ||
    existingPin.image.toLowerCase() !== validation.image.toLowerCase()
  ) {
    violations.push({
      filePath,
      line,
      reason: `container image "${validation.image}@${validation.digest}" mismatches "${existingPin.image}@${existingPin.digest}" at ${existingPin.filePath}:${existingPin.line}`,
    });
  }
}

function isDockerfilePath(filePath) {
  if (typeof filePath !== 'string' || YAML_FILE_PATTERN.test(filePath)) {
    return false;
  }
  const name = basename(filePath);
  return name === 'Dockerfile' || /^Dockerfile\.[^\\/]+$/i.test(name);
}

function isSingleGitHubExpression(value) {
  if (!value.startsWith('${{') || !value.endsWith('}}')) {
    return false;
  }
  const inner = value.slice(3, -2).trim();
  if (!inner) {
    return false;
  }
  let inSingleQuote = false;
  for (let i = 0; i < inner.length; i += 1) {
    if (inner[i] === "'") {
      if (inSingleQuote && inner[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingleQuote = !inSingleQuote;
      continue;
    }
    if (!inSingleQuote && inner[i] === '}' && inner[i + 1] === '}') {
      return false;
    }
  }
  return !inSingleQuote;
}

export function auditDockerfileContent(content, filePath = '<Dockerfile>', options = {}) {
  const { pinRegistry = new Map() } = options;
  const violations = [];
  let checkedCount = 0;

  const rawLines = String(content).split(/\r?\n/);
  let escapeChar = '\\';
  let inDirectives = true;
  const instructions = [];
  let pendingText = '';
  let pendingLine = 1;

  for (let index = 0; index < rawLines.length; index += 1) {
    const rawLine = rawLines[index];
    const trimmed = rawLine.trim();

    if (inDirectives && pendingText === '') {
      if (trimmed.startsWith('#')) {
        const directiveMatch = /^#\s*([A-Za-z][A-Za-z0-9_-]*)\s*=\s*(.+?)\s*$/.exec(trimmed);
        if (directiveMatch) {
          if (
            directiveMatch[1].toLowerCase() === 'escape' &&
            (directiveMatch[2] === '\\' || directiveMatch[2] === '`')
          ) {
            escapeChar = directiveMatch[2];
          }
          continue;
        }
      }
      inDirectives = false;
    }

    if (trimmed.startsWith('#')) {
      continue;
    }

    if (!trimmed) {
      if (pendingText !== '') {
        instructions.push({ line: pendingLine, text: pendingText.trim() });
        pendingText = '';
      }
      continue;
    }

    if (pendingText === '') {
      pendingLine = index + 1;
    }

    const rightTrimmed = rawLine.trimEnd();
    if (rightTrimmed.endsWith(escapeChar)) {
      pendingText += `${rightTrimmed.slice(0, -1).trimEnd()} `;
    } else {
      pendingText += rightTrimmed;
      instructions.push({ line: pendingLine, text: pendingText.trim() });
      pendingText = '';
    }
  }

  if (pendingText !== '') {
    instructions.push({ line: pendingLine, text: pendingText.trim() });
  }

  const stageAliases = new Set();
  let sawFrom = false;

  for (const instruction of instructions) {
    const fromMatch = /^FROM(?:\s+(.*))?$/i.exec(instruction.text);
    if (!fromMatch) {
      continue;
    }

    sawFrom = true;
    checkedCount += 1;
    const rest = (fromMatch[1] ?? '').trim();
    const tokens = rest ? rest.split(/\s+/) : [];

    let tokenIndex = 0;
    let invalidFlag = false;
    while (tokenIndex < tokens.length && tokens[tokenIndex].startsWith('--')) {
      const flag = tokens[tokenIndex];
      const eqIndex = flag.indexOf('=');
      if (eqIndex <= 2 || eqIndex === flag.length - 1) {
        invalidFlag = true;
        break;
      }
      tokenIndex += 1;
    }

    if (invalidFlag || tokenIndex >= tokens.length) {
      violations.push({
        filePath,
        line: instruction.line,
        reason: 'Dockerfile FROM instruction must specify a base image pinned to @sha256:<64-hex>',
      });
      continue;
    }

    const imageRef = tokens[tokenIndex];
    const trailing = tokens.slice(tokenIndex + 1);
    let stageAlias = null;
    let stageAliasRaw = null;

    if (trailing.length > 0) {
      if (
        trailing.length !== 2 ||
        !/^as$/i.test(trailing[0]) ||
        !DOCKERFILE_STAGE_ALIAS_PATTERN.test(trailing[1])
      ) {
        violations.push({
          filePath,
          line: instruction.line,
          reason: `invalid Dockerfile FROM stage syntax "${instruction.text}"`,
        });
        continue;
      }
      stageAliasRaw = trailing[1];
      stageAlias = stageAliasRaw.toLowerCase();
    }

    const isScratch = imageRef === 'scratch';
    const isPriorStageAlias = stageAliases.has(imageRef.toLowerCase());

    if (!isScratch && !isPriorStageAlias) {
      const validation = validateContainerImage(imageRef);
      if (!validation.ok) {
        violations.push({
          filePath,
          line: instruction.line,
          reason: validation.reason,
        });
      } else {
        registerContainerImagePin(pinRegistry, violations, filePath, instruction.line, validation);
      }
    }

    if (stageAlias !== null) {
      if (stageAliases.has(stageAlias)) {
        violations.push({
          filePath,
          line: instruction.line,
          reason: `duplicate Dockerfile stage alias "${stageAliasRaw}"`,
        });
      }
      stageAliases.add(stageAlias);
    }
  }

  if (!sawFrom) {
    checkedCount += 1;
    violations.push({
      filePath,
      line: 1,
      reason: 'Dockerfile must declare at least one FROM instruction',
    });
  }

  return { checkedCount, violations };
}

export function auditWorkflowContent(content, filePath = '<workflow>', options = {}) {
  const {
    cwd = null,
    pinRegistry = new Map(),
    referencedManifests = null,
    dockerfile = false,
    nvmrcVersion = undefined,
  } = options;
  if (dockerfile || isDockerfilePath(filePath)) {
    return auditDockerfileContent(content, filePath, { pinRegistry });
  }

  let expectedNodeVersion = null;
  if (typeof nvmrcVersion === 'string' && nvmrcVersion.trim() !== '') {
    expectedNodeVersion = nvmrcVersion.trim();
  } else if (nvmrcVersion === undefined && cwd) {
    const nvmrcInfo = readNvmrcPinFromDir(cwd);
    if (nvmrcInfo.exists && nvmrcInfo.valid) {
      expectedNodeVersion = nvmrcInfo.version;
    }
  }

  const violations = [];
  let checkedCount = 0;

  let ast;
  try {
    ast = parsers.yaml.parse(content);
  } catch (error) {
    const line = error?.loc?.start?.line ?? error?.position?.start?.line ?? 1;
    const message = error instanceof Error ? error.message : String(error);
    return {
      checkedCount: 0,
      violations: [
        {
          filePath,
          line,
          reason: `YAML syntax error: ${message}`,
        },
      ],
    };
  }

  function auditUsesEntry(entry, aliasCtx, kind, commentOptions = {}) {
    checkedCount += 1;
    const line = getEntryLine(entry);
    const rawValueNode = entry.valueWrapper?.children?.[0] ?? null;

    if (!rawValueNode || isMultilineScalar(rawValueNode)) {
      violations.push({
        filePath,
        line,
        reason: 'empty or multiline uses reference is not allowed',
      });
      return;
    }

    const { node: resolvedValueNode, invalidAlias } = unwrapNode(rawValueNode, aliasCtx);
    if (invalidAlias) {
      return;
    }

    if (!resolvedValueNode || isMultilineScalar(resolvedValueNode)) {
      violations.push({
        filePath,
        line,
        reason: 'empty or multiline uses reference is not allowed',
      });
      return;
    }

    if (
      !INLINE_SCALAR_NODE_TYPES.has(resolvedValueNode.type) ||
      typeof resolvedValueNode.value !== 'string'
    ) {
      violations.push({
        filePath,
        line,
        reason: 'uses reference must be a single-line string scalar',
      });
      return;
    }

    const refPart = resolvedValueNode.value.trim();
    const commentPart = extractTrailingComment(entry, aliasCtx, commentOptions);
    const validation = validateParsedUsesValue(refPart, commentPart);

    if (!validation.ok) {
      violations.push({
        filePath,
        line,
        reason: validation.reason,
      });
      return false;
    }

    if (validation.local) {
      if (cwd) {
        const diskCheck = validateLocalTargetOnDisk(validation.refPart, cwd, kind);
        if (!diskCheck.ok) {
          violations.push({
            filePath,
            line,
            reason: diskCheck.reason,
          });
        } else if (Array.isArray(referencedManifests) && diskCheck.referencedManifests) {
          referencedManifests.push(...diskCheck.referencedManifests);
        }
      }
      return true;
    }

    const repoKey = getActionRepoKey(validation.action);
    const existingPin = pinRegistry.get(repoKey);
    if (!existingPin) {
      pinRegistry.set(repoKey, {
        filePath,
        line,
        action: validation.action,
        sha: validation.sha,
        version: validation.version,
      });
      return true;
    }

    if (existingPin.sha !== validation.sha || existingPin.version !== validation.version) {
      violations.push({
        filePath,
        line,
        reason: `external action "${validation.action}@${validation.sha} # ${validation.version}" mismatches "${existingPin.action}@${existingPin.sha} # ${existingPin.version}" at ${existingPin.filePath}:${existingPin.line}`,
      });
    }
    return true;
  }

  function auditContainerScalarNode(rawNode, resolvedNode, line) {
    if (
      !rawNode ||
      isMultilineScalar(rawNode) ||
      !resolvedNode ||
      isMultilineScalar(resolvedNode)
    ) {
      violations.push({
        filePath,
        line,
        reason: 'empty or multiline container image reference is not allowed',
      });
      return;
    }

    if (
      !INLINE_SCALAR_NODE_TYPES.has(resolvedNode.type) ||
      typeof resolvedNode.value !== 'string'
    ) {
      violations.push({
        filePath,
        line,
        reason: 'container image reference must be a single-line string scalar',
      });
      return;
    }

    const validation = validateContainerImage(resolvedNode.value);
    if (!validation.ok) {
      violations.push({
        filePath,
        line,
        reason: validation.reason,
      });
      return;
    }

    registerContainerImagePin(pinRegistry, violations, filePath, line, validation);
  }

  function auditJobContainerEntry(containerEntry, aliasCtx) {
    const line = getEntryLine(containerEntry);
    const rawNode = containerEntry.valueWrapper?.children?.[0] ?? null;

    if (!rawNode || isMultilineScalar(rawNode)) {
      checkedCount += 1;
      violations.push({
        filePath,
        line,
        reason: 'empty or multiline container image reference is not allowed',
      });
      return;
    }

    const { node: resolvedNode, invalidAlias } = unwrapNode(rawNode, aliasCtx);
    if (invalidAlias) {
      checkedCount += 1;
      return;
    }

    if (isMappingNode(resolvedNode)) {
      const containerEntries = collectMappingEntries(
        resolvedNode,
        aliasCtx,
        rawNode.type === 'alias' ? line : null,
      );
      const imageEntries = containerEntries.filter((entry) => entry.keyName === 'image');
      if (imageEntries.length === 0) {
        checkedCount += 1;
        violations.push({
          filePath,
          line,
          reason: 'job container mapping must specify an image pinned to @sha256:<64-hex>',
        });
        return;
      }

      for (const imageEntry of imageEntries) {
        checkedCount += 1;
        const imageLine = getEntryLine(imageEntry, line);
        const rawImageNode = imageEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawImageNode || isMultilineScalar(rawImageNode)) {
          violations.push({
            filePath,
            line: imageLine,
            reason: 'empty or multiline container image reference is not allowed',
          });
          continue;
        }
        const unwrappedImage = unwrapNode(rawImageNode, aliasCtx);
        if (unwrappedImage.invalidAlias) continue;
        auditContainerScalarNode(rawImageNode, unwrappedImage.node, imageLine);
      }
      return;
    }

    checkedCount += 1;
    auditContainerScalarNode(rawNode, resolvedNode, line);
  }

  function auditJobServicesEntry(servicesEntry, aliasCtx) {
    const servicesLine = getEntryLine(servicesEntry);
    const rawServicesNode = servicesEntry.valueWrapper?.children?.[0] ?? null;
    if (!rawServicesNode) return;

    const { node: resolvedServicesNode, invalidAlias } = unwrapNode(rawServicesNode, aliasCtx);
    if (invalidAlias || !isMappingNode(resolvedServicesNode)) return;

    const serviceItems = collectMappingEntries(
      resolvedServicesNode,
      aliasCtx,
      rawServicesNode.type === 'alias' ? servicesLine : null,
    );

    for (const serviceEntry of serviceItems) {
      const serviceLine = getEntryLine(serviceEntry, servicesLine);
      const rawServiceVal = serviceEntry.valueWrapper?.children?.[0] ?? null;

      if (!rawServiceVal || isMultilineScalar(rawServiceVal)) {
        checkedCount += 1;
        violations.push({
          filePath,
          line: serviceLine,
          reason: `service "${serviceEntry.keyName}" must specify an image pinned to @sha256:<64-hex>`,
        });
        continue;
      }

      const unwrappedService = unwrapNode(rawServiceVal, aliasCtx);
      if (unwrappedService.invalidAlias) {
        checkedCount += 1;
        continue;
      }

      if (isMappingNode(unwrappedService.node)) {
        const fieldEntries = collectMappingEntries(
          unwrappedService.node,
          aliasCtx,
          rawServiceVal.type === 'alias' ? serviceLine : null,
        );
        const imageEntries = fieldEntries.filter((entry) => entry.keyName === 'image');
        if (imageEntries.length === 0) {
          checkedCount += 1;
          violations.push({
            filePath,
            line: serviceLine,
            reason: `service "${serviceEntry.keyName}" must specify an image pinned to @sha256:<64-hex>`,
          });
          continue;
        }

        for (const imageEntry of imageEntries) {
          checkedCount += 1;
          const imageLine = getEntryLine(imageEntry, serviceLine);
          const rawImageNode = imageEntry.valueWrapper?.children?.[0] ?? null;
          if (!rawImageNode || isMultilineScalar(rawImageNode)) {
            violations.push({
              filePath,
              line: imageLine,
              reason: 'empty or multiline container image reference is not allowed',
            });
            continue;
          }
          const unwrappedImage = unwrapNode(rawImageNode, aliasCtx);
          if (unwrappedImage.invalidAlias) continue;
          auditContainerScalarNode(rawImageNode, unwrappedImage.node, imageLine);
        }
        continue;
      }

      checkedCount += 1;
      auditContainerScalarNode(rawServiceVal, unwrappedService.node, serviceLine);
    }
  }

  function isActionsCheckoutUses(entry, aliasCtx) {
    const rawValueNode = entry.valueWrapper?.children?.[0] ?? null;
    if (!rawValueNode || isMultilineScalar(rawValueNode)) return false;
    const { node: resolvedValueNode, invalidAlias } = unwrapNode(rawValueNode, aliasCtx);
    if (invalidAlias || !resolvedValueNode || isMultilineScalar(resolvedValueNode)) return false;
    if (
      !INLINE_SCALAR_NODE_TYPES.has(resolvedValueNode.type) ||
      typeof resolvedValueNode.value !== 'string'
    ) {
      return false;
    }
    return /^actions\/checkout(?:@|\/|$)/i.test(resolvedValueNode.value.trim());
  }

  function isActionsSetupNodeUses(entry, aliasCtx) {
    const rawValueNode = entry.valueWrapper?.children?.[0] ?? null;
    if (!rawValueNode || isMultilineScalar(rawValueNode)) return false;
    const { node: resolvedValueNode, invalidAlias } = unwrapNode(rawValueNode, aliasCtx);
    if (invalidAlias || !resolvedValueNode || isMultilineScalar(resolvedValueNode)) return false;
    if (
      !INLINE_SCALAR_NODE_TYPES.has(resolvedValueNode.type) ||
      typeof resolvedValueNode.value !== 'string'
    ) {
      return false;
    }
    return /^actions\/setup-node(?:@|\/|$)/i.test(resolvedValueNode.value.trim());
  }

  function readStepWithEntries(stepEntries, aliasCtx) {
    const withMap = new Map();
    for (const withEntry of stepEntries) {
      if (withEntry.keyName !== 'with') continue;
      const rawWithNode = withEntry.valueWrapper?.children?.[0] ?? null;
      if (!rawWithNode) continue;
      const unwrappedWith = unwrapNode(rawWithNode, aliasCtx);
      if (unwrappedWith.invalidAlias || !isMappingNode(unwrappedWith.node)) continue;
      const withLine = getEntryLine(withEntry);
      const withOriginLine = rawWithNode.type === 'alias' ? withLine : withEntry.originLine;
      for (const field of collectMappingEntries(unwrappedWith.node, aliasCtx, withOriginLine)) {
        const scalar = readScalarValue(field, aliasCtx);
        withMap.set(field.keyName, {
          value: scalar?.value ?? null,
          line: scalar?.line ?? getEntryLine(field, withLine),
        });
      }
    }
    return withMap;
  }

  function auditSetupNodeStep(stepEntries, usesEntry, aliasCtx, { jobId, hasCheckout }) {
    const usesLine = getEntryLine(usesEntry);
    const withMap = readStepWithEntries(stepEntries, aliasCtx);
    const nodeVersionFile = withMap.get('node-version-file') ?? null;
    const nodeVersion = withMap.get('node-version') ?? null;

    if (hasCheckout) {
      if (nodeVersion) {
        violations.push({
          filePath,
          line: nodeVersion.line,
          reason: `actions/setup-node in checked-out job "${jobId}" must use with.node-version-file: .nvmrc instead of hardcoded with.node-version`,
        });
      }
      if (!nodeVersionFile || (nodeVersionFile.value ?? '').trim() !== '.nvmrc') {
        violations.push({
          filePath,
          line: nodeVersionFile?.line ?? usesLine,
          reason: `actions/setup-node in checked-out job "${jobId}" must set with.node-version-file: .nvmrc`,
        });
      }
      return;
    }

    if (nodeVersionFile) {
      violations.push({
        filePath,
        line: nodeVersionFile.line,
        reason: `actions/setup-node in checkout-free job "${jobId}" must pin with.node-version to "${expectedNodeVersion}" from .nvmrc instead of node-version-file`,
      });
      return;
    }

    const pinnedVersion = (nodeVersion?.value ?? '').trim();
    if (!nodeVersion || pinnedVersion !== expectedNodeVersion) {
      violations.push({
        filePath,
        line: nodeVersion?.line ?? usesLine,
        reason: `actions/setup-node in checkout-free job "${jobId}" must pin with.node-version to "${expectedNodeVersion}" from .nvmrc (got "${pinnedVersion || 'missing'}")`,
      });
    }
  }

  function auditCheckoutPersistCredentials(stepEntries, usesEntry, aliasCtx) {
    const usesLine = getEntryLine(usesEntry);
    const stepWithEntries = stepEntries.filter((candidate) => candidate.keyName === 'with');
    if (stepWithEntries.length === 0) {
      violations.push({
        filePath,
        line: usesLine,
        reason: 'actions/checkout step must set with.persist-credentials: false',
      });
      return;
    }

    for (const withEntry of stepWithEntries) {
      const withLine = getEntryLine(withEntry, usesLine);
      const rawWithNode = withEntry.valueWrapper?.children?.[0] ?? null;
      if (!rawWithNode) {
        violations.push({
          filePath,
          line: withLine,
          reason: 'actions/checkout step must set with.persist-credentials: false',
        });
        continue;
      }

      const unwrappedWith = unwrapNode(rawWithNode, aliasCtx);
      if (unwrappedWith.invalidAlias) continue;
      if (!isMappingNode(unwrappedWith.node)) {
        violations.push({
          filePath,
          line: withLine,
          reason: 'actions/checkout step must set with.persist-credentials: false',
        });
        continue;
      }

      const withOriginLine = rawWithNode.type === 'alias' ? withLine : withEntry.originLine;
      const withEntries = collectMappingEntries(unwrappedWith.node, aliasCtx, withOriginLine);
      const persistEntries = withEntries.filter(
        (candidate) => candidate.keyName === 'persist-credentials',
      );
      if (persistEntries.length === 0) {
        violations.push({
          filePath,
          line: withLine,
          reason: 'actions/checkout step must set with.persist-credentials: false',
        });
        continue;
      }

      for (const persistEntry of persistEntries) {
        const persistLine = getEntryLine(persistEntry, withLine);
        const rawPersistNode = persistEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawPersistNode || isMultilineScalar(rawPersistNode)) {
          violations.push({
            filePath,
            line: persistLine,
            reason: 'actions/checkout persist-credentials must be false',
          });
          continue;
        }

        const unwrappedPersist = unwrapNode(rawPersistNode, aliasCtx);
        if (unwrappedPersist.invalidAlias) continue;
        const resolvedPersist = unwrappedPersist.node;
        if (
          !resolvedPersist ||
          isMultilineScalar(resolvedPersist) ||
          !INLINE_SCALAR_NODE_TYPES.has(resolvedPersist.type) ||
          typeof resolvedPersist.value !== 'string' ||
          resolvedPersist.value.trim() !== 'false'
        ) {
          violations.push({
            filePath,
            line: persistLine,
            reason: 'actions/checkout persist-credentials must be false',
          });
        }
      }
    }
  }

  function auditPermissionsEntry(
    permissionsEntry,
    aliasCtx,
    { isRoot = false, jobId = null } = {},
  ) {
    const targetLabel = isRoot ? 'workflow root' : `job "${jobId}"`;
    const permLine = getEntryLine(permissionsEntry);
    const rawPermNode = permissionsEntry.valueWrapper?.children?.[0] ?? null;

    if (!rawPermNode || isMultilineScalar(rawPermNode)) {
      violations.push({
        filePath,
        line: permLine,
        reason: `${targetLabel} permissions must be an explicit mapping (or {} for zero permissions)`,
      });
      return;
    }

    const unwrappedPerm = unwrapNode(rawPermNode, aliasCtx);
    if (unwrappedPerm.invalidAlias) return;
    const resolvedPerm = unwrappedPerm.node;

    if (!resolvedPerm || isMultilineScalar(resolvedPerm)) {
      violations.push({
        filePath,
        line: permLine,
        reason: `${targetLabel} permissions must be an explicit mapping (or {} for zero permissions)`,
      });
      return;
    }

    if (INLINE_SCALAR_NODE_TYPES.has(resolvedPerm.type) && typeof resolvedPerm.value === 'string') {
      const scalarVal = resolvedPerm.value.trim();
      if (scalarVal === 'write-all' || scalarVal === 'read-all') {
        violations.push({
          filePath,
          line: permLine,
          reason: `${targetLabel} permissions must not use "${scalarVal}"; declare explicit least-privilege scopes`,
        });
      } else {
        violations.push({
          filePath,
          line: permLine,
          reason: `${targetLabel} permissions must be an explicit mapping (got "${scalarVal}")`,
        });
      }
      return;
    }

    if (!isMappingNode(resolvedPerm)) {
      violations.push({
        filePath,
        line: permLine,
        reason: `${targetLabel} permissions must be an explicit mapping`,
      });
      return;
    }

    const mapOriginLine = rawPermNode.type === 'alias' ? permLine : permissionsEntry.originLine;
    const scopeEntries = collectMappingEntries(resolvedPerm, aliasCtx, mapOriginLine);

    for (const scopeEntry of scopeEntries) {
      const scopeLine = getEntryLine(scopeEntry, permLine);
      if (!VALID_PERMISSION_SCOPES.has(scopeEntry.keyName)) {
        violations.push({
          filePath,
          line: scopeLine,
          reason: `unknown permission scope "${scopeEntry.keyName}" in ${targetLabel} permissions`,
        });
        continue;
      }

      const rawLevelNode = scopeEntry.valueWrapper?.children?.[0] ?? null;
      if (!rawLevelNode || isMultilineScalar(rawLevelNode)) {
        violations.push({
          filePath,
          line: scopeLine,
          reason: `permission "${scopeEntry.keyName}" in ${targetLabel} must specify read, write, or none`,
        });
        continue;
      }

      const unwrappedLevel = unwrapNode(rawLevelNode, aliasCtx);
      if (unwrappedLevel.invalidAlias) continue;
      const resolvedLevel = unwrappedLevel.node;
      if (
        !resolvedLevel ||
        isMultilineScalar(resolvedLevel) ||
        !INLINE_SCALAR_NODE_TYPES.has(resolvedLevel.type) ||
        typeof resolvedLevel.value !== 'string'
      ) {
        violations.push({
          filePath,
          line: scopeLine,
          reason: `permission "${scopeEntry.keyName}" in ${targetLabel} must specify read, write, or none`,
        });
        continue;
      }

      const level = resolvedLevel.value.trim();
      if (!VALID_PERMISSION_LEVELS.has(level)) {
        violations.push({
          filePath,
          line: scopeLine,
          reason: `permission "${scopeEntry.keyName}" in ${targetLabel} has invalid access "${level}" (expected read, write, or none)`,
        });
        continue;
      }

      if (isRoot) {
        if (level === 'write') {
          violations.push({
            filePath,
            line: scopeLine,
            reason: `workflow root permissions must not grant write scope "${scopeEntry.keyName}: write"; scope write permissions to the specific job`,
          });
        } else if (scopeEntry.keyName === 'actions' && level === 'read') {
          violations.push({
            filePath,
            line: scopeLine,
            reason:
              'workflow root permissions must not grant "actions: read"; scope actions: read to the specific job',
          });
        }
      }
    }
  }

  function auditConcurrencyEntry(
    concurrencyEntry,
    aliasCtx,
    { isRoot = false, jobId = null, deferStandardChecks = false } = {},
  ) {
    const targetLabel = isRoot ? 'workflow root' : `job "${jobId}"`;
    const concLine = getEntryLine(concurrencyEntry);
    const rawConcNode = concurrencyEntry.valueWrapper?.children?.[0] ?? null;

    if (!rawConcNode || isMultilineScalar(rawConcNode)) {
      if (!deferStandardChecks) {
        violations.push({
          filePath,
          line: concLine,
          reason: `${targetLabel} concurrency must be an explicit mapping with group and cancel-in-progress`,
        });
      }
      return;
    }

    const unwrappedConc = unwrapNode(rawConcNode, aliasCtx);
    if (unwrappedConc.invalidAlias) return;
    const resolvedConc = unwrappedConc.node;

    if (!resolvedConc || isMultilineScalar(resolvedConc) || !isMappingNode(resolvedConc)) {
      if (!deferStandardChecks) {
        violations.push({
          filePath,
          line: concLine,
          reason: `${targetLabel} concurrency must be an explicit mapping with group and cancel-in-progress`,
        });
      }
      return;
    }

    const mapOriginLine = rawConcNode.type === 'alias' ? concLine : concurrencyEntry.originLine;
    const fieldEntries = collectMappingEntries(resolvedConc, aliasCtx, mapOriginLine);

    for (const field of fieldEntries) {
      if (field.keyName !== 'group' && field.keyName !== 'cancel-in-progress') {
        violations.push({
          filePath,
          line: getEntryLine(field, concLine),
          reason: `unknown key "${field.keyName}" in ${targetLabel} concurrency`,
        });
      }
    }

    if (deferStandardChecks) {
      return;
    }

    const groupEntries = fieldEntries.filter((candidate) => candidate.keyName === 'group');
    if (groupEntries.length === 0) {
      violations.push({
        filePath,
        line: concLine,
        reason: `${targetLabel} concurrency must specify a non-empty group`,
      });
    } else {
      for (const groupEntry of groupEntries) {
        const groupLine = getEntryLine(groupEntry, concLine);
        const rawGroupNode = groupEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawGroupNode || isMultilineScalar(rawGroupNode)) {
          violations.push({
            filePath,
            line: groupLine,
            reason: `${targetLabel} concurrency group must be a non-empty single-line string`,
          });
          continue;
        }
        const unwrappedGroup = unwrapNode(rawGroupNode, aliasCtx);
        if (unwrappedGroup.invalidAlias) continue;
        const resolvedGroup = unwrappedGroup.node;
        if (
          !resolvedGroup ||
          isMultilineScalar(resolvedGroup) ||
          !INLINE_SCALAR_NODE_TYPES.has(resolvedGroup.type) ||
          typeof resolvedGroup.value !== 'string' ||
          !resolvedGroup.value.trim()
        ) {
          violations.push({
            filePath,
            line: groupLine,
            reason: `${targetLabel} concurrency group must be a non-empty single-line string`,
          });
        }
      }
    }

    const cancelEntries = fieldEntries.filter(
      (candidate) => candidate.keyName === 'cancel-in-progress',
    );
    if (cancelEntries.length === 0) {
      violations.push({
        filePath,
        line: concLine,
        reason: `${targetLabel} concurrency must specify cancel-in-progress as a boolean or \${{ ... }} expression`,
      });
    } else {
      for (const cancelEntry of cancelEntries) {
        const cancelLine = getEntryLine(cancelEntry, concLine);
        const rawCancelNode = cancelEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawCancelNode || isMultilineScalar(rawCancelNode)) {
          violations.push({
            filePath,
            line: cancelLine,
            reason: `${targetLabel} concurrency cancel-in-progress must be a boolean or \${{ ... }} expression`,
          });
          continue;
        }
        const unwrappedCancel = unwrapNode(rawCancelNode, aliasCtx);
        if (unwrappedCancel.invalidAlias) continue;
        const resolvedCancel = unwrappedCancel.node;
        if (
          !resolvedCancel ||
          isMultilineScalar(resolvedCancel) ||
          !INLINE_SCALAR_NODE_TYPES.has(resolvedCancel.type) ||
          typeof resolvedCancel.value !== 'string'
        ) {
          violations.push({
            filePath,
            line: cancelLine,
            reason: `${targetLabel} concurrency cancel-in-progress must be a boolean or \${{ ... }} expression`,
          });
          continue;
        }
        const trimmedCancel = resolvedCancel.value.trim();
        const isBoolean =
          resolvedCancel.type === 'plain' &&
          (trimmedCancel === 'true' || trimmedCancel === 'false');
        const isExpression = isSingleGitHubExpression(trimmedCancel);
        if (!isBoolean && !isExpression) {
          violations.push({
            filePath,
            line: cancelLine,
            reason: `${targetLabel} concurrency cancel-in-progress must be a boolean or \${{ ... }} expression`,
          });
        }
      }
    }
  }

  function auditDockerActionRuns(runsFields, aliasCtx, runsLine) {
    const usingEntries = runsFields.filter((candidate) => candidate.keyName === 'using');
    let isDockerAction = false;
    let dockerUsingLine = runsLine;

    for (const usingEntry of usingEntries) {
      const rawUsingNode = usingEntry.valueWrapper?.children?.[0] ?? null;
      if (!rawUsingNode || isMultilineScalar(rawUsingNode)) continue;
      const unwrappedUsing = unwrapNode(rawUsingNode, aliasCtx);
      if (unwrappedUsing.invalidAlias || !unwrappedUsing.node) continue;
      if (
        INLINE_SCALAR_NODE_TYPES.has(unwrappedUsing.node.type) &&
        typeof unwrappedUsing.node.value === 'string' &&
        unwrappedUsing.node.value.trim() === 'docker'
      ) {
        isDockerAction = true;
        dockerUsingLine = getEntryLine(usingEntry, runsLine);
      }
    }

    if (!isDockerAction) {
      return;
    }

    const imageEntries = runsFields.filter((candidate) => candidate.keyName === 'image');
    if (imageEntries.length === 0) {
      checkedCount += 1;
      violations.push({
        filePath,
        line: dockerUsingLine,
        reason: 'docker action runs mapping must specify runs.image',
      });
      return;
    }

    for (const imageEntry of imageEntries) {
      checkedCount += 1;
      const imageLine = getEntryLine(imageEntry, dockerUsingLine);
      const rawImageNode = imageEntry.valueWrapper?.children?.[0] ?? null;
      if (!rawImageNode || isMultilineScalar(rawImageNode)) {
        violations.push({
          filePath,
          line: imageLine,
          reason: 'empty or multiline container image reference is not allowed',
        });
        continue;
      }

      const unwrappedImage = unwrapNode(rawImageNode, aliasCtx);
      if (unwrappedImage.invalidAlias) continue;
      const resolvedImage = unwrappedImage.node;
      if (!resolvedImage || isMultilineScalar(resolvedImage)) {
        violations.push({
          filePath,
          line: imageLine,
          reason: 'empty or multiline container image reference is not allowed',
        });
        continue;
      }

      if (
        !INLINE_SCALAR_NODE_TYPES.has(resolvedImage.type) ||
        typeof resolvedImage.value !== 'string'
      ) {
        violations.push({
          filePath,
          line: imageLine,
          reason: 'container image reference must be a single-line string scalar',
        });
        continue;
      }

      const imageValue = resolvedImage.value.trim();
      if (!imageValue) {
        violations.push({
          filePath,
          line: imageLine,
          reason: 'empty or multiline container image reference is not allowed',
        });
        continue;
      }

      if (/\s/.test(imageValue)) {
        violations.push({
          filePath,
          line: imageLine,
          reason: `unexpected whitespace in docker action image "${imageValue}"`,
        });
        continue;
      }

      if (imageValue.startsWith('docker://')) {
        const containerSpec = imageValue.slice('docker://'.length);
        const validation = validateContainerImage(containerSpec);
        if (!validation.ok) {
          violations.push({
            filePath,
            line: imageLine,
            reason: validation.reason,
          });
        } else {
          registerContainerImagePin(pinRegistry, violations, filePath, imageLine, validation);
        }
        continue;
      }

      if (imageValue.includes('\\') || imageValue.startsWith('/')) {
        violations.push({
          filePath,
          line: imageLine,
          reason: `docker action image "${imageValue}" must be a relative Dockerfile path or docker://<image>@sha256:<64-hex>`,
        });
        continue;
      }

      if (imageValue.includes('@') || imageValue.includes(':')) {
        violations.push({
          filePath,
          line: imageLine,
          reason: `docker action image "${imageValue}" must use docker://<image>@sha256:<64-hex> for container images or a local Dockerfile path`,
        });
        continue;
      }

      const virtualRoot = '/__turnleaf_repo_root__';
      const virtualActionPath = isAbsolute(filePath)
        ? join(virtualRoot, basename(filePath))
        : resolve(virtualRoot, filePath);
      if (
        !isRealPathContainedInRoot(virtualRoot, resolve(dirname(virtualActionPath), imageValue))
      ) {
        violations.push({
          filePath,
          line: imageLine,
          reason: `docker action image "${imageValue}" escapes repository root`,
        });
        continue;
      }

      if (cwd) {
        const diskCheck = validateDockerActionImageOnDisk(imageValue, filePath, cwd);
        if (!diskCheck.ok) {
          violations.push({
            filePath,
            line: imageLine,
            reason: diskCheck.reason,
          });
        } else if (Array.isArray(referencedManifests) && diskCheck.manifest) {
          referencedManifests.push(diskCheck.manifest);
        }
      }
    }
  }

  function auditStepsSequence(
    stepsEntry,
    aliasCtx,
    { isWorkflowJob = false, jobId = null, hasContainer = false } = {},
  ) {
    const rawStepsNode = stepsEntry.valueWrapper?.children?.[0] ?? null;
    if (!rawStepsNode) return;

    const { node: resolvedStepsNode, invalidAlias } = unwrapNode(rawStepsNode, aliasCtx);
    if (invalidAlias || !isSequenceNode(resolvedStepsNode)) return;

    const stepsOriginLine =
      rawStepsNode.type === 'alias'
        ? (stepsEntry.originLine ?? getNodeLine(rawStepsNode))
        : stepsEntry.originLine;

    let hasCheckout = false;
    let hasSetupNode = false;

    for (const seqItemNode of resolvedStepsNode.children ?? []) {
      const rawStepNode = seqItemNode.children?.[0] ?? null;
      if (!rawStepNode) continue;

      const stepAliasNode = rawStepNode.type === 'alias' ? rawStepNode : null;
      const stepOriginLine = stepAliasNode ? getNodeLine(stepAliasNode) : stepsOriginLine;
      const { node: resolvedStepNode, invalidAlias: invalidStepAlias } = unwrapNode(
        rawStepNode,
        aliasCtx,
      );
      if (invalidStepAlias || !isMappingNode(resolvedStepNode)) continue;

      const stepEntries = collectMappingEntries(resolvedStepNode, aliasCtx, stepOriginLine);
      for (const entry of stepEntries) {
        if (entry.keyName === 'uses') {
          const usesValid = auditUsesEntry(entry, aliasCtx, 'action', {
            seqItemNode,
            stepAliasNode,
          });
          if (usesValid && isActionsCheckoutUses(entry, aliasCtx)) {
            auditCheckoutPersistCredentials(stepEntries, entry, aliasCtx);
            hasCheckout = true;
          } else if (usesValid && isActionsSetupNodeUses(entry, aliasCtx)) {
            if (isWorkflowJob && expectedNodeVersion !== null) {
              auditSetupNodeStep(stepEntries, entry, aliasCtx, { jobId, hasCheckout });
            }
            hasSetupNode = true;
          }
        }
      }

      if (isWorkflowJob && !hasContainer && expectedNodeVersion !== null && !hasSetupNode) {
        const runEntry = stepEntries.find((candidate) => candidate.keyName === 'run');
        const runScalar = readScalarValue(runEntry, aliasCtx);
        if (runScalar && stepInvokesNodeRuntime(runScalar.value)) {
          violations.push({
            filePath,
            line: runScalar.line,
            reason: `step in job "${jobId}" invokes node, npm, or npx before actions/setup-node configures the Node.js runtime`,
          });
        } else {
          const withMap = readStepWithEntries(stepEntries, aliasCtx);
          const scriptEntry = withMap.get('script');
          if (scriptEntry?.value && stepInvokesNodeRuntime(scriptEntry.value)) {
            violations.push({
              filePath,
              line: scriptEntry.line,
              reason: `step in job "${jobId}" invokes node, npm, or npx before actions/setup-node configures the Node.js runtime`,
            });
          }
        }
      }
    }
  }

  let primaryAliasContext = null;

  for (const [docIndex, documentNode] of (ast?.children ?? []).entries()) {
    const aliasCtx = buildAliasContext(documentNode, filePath, violations);
    if (docIndex === 0) {
      primaryAliasContext = aliasCtx;
    }
    auditDuplicateMappingKeys(documentNode, aliasCtx, filePath, violations);

    const bodyNode = documentNode.children?.find((child) => child.type === 'documentBody');
    const rawRootContent = bodyNode?.children?.[0] ?? null;
    if (!rawRootContent) continue;

    const { node: rootMap, invalidAlias } = unwrapNode(rawRootContent, aliasCtx);
    if (invalidAlias || !isMappingNode(rootMap)) continue;

    const topEntries = collectMappingEntries(
      rootMap,
      aliasCtx,
      rawRootContent.type === 'alias' ? getNodeLine(rawRootContent) : null,
    );

    const hasTopRuns = topEntries.some((entry) => entry.keyName === 'runs');
    const hasTopJobs = topEntries.some((entry) => entry.keyName === 'jobs');
    const isActionManifest =
      ACTION_MANIFEST_NAMES.has(basename(filePath)) || (hasTopRuns && !hasTopJobs);
    const isReleaseWorkflow = isAndroidReleaseWorkflowPath(filePath);
    const rootConcurrencyEntries = topEntries.filter((entry) => entry.keyName === 'concurrency');
    const hasRootConcurrency = rootConcurrencyEntries.length > 0;

    const onEntry = topEntries.find((candidate) => candidate.keyName === 'on');
    let isPullRequestWorkflow = false;
    let prTriggerFallbackLine = 1;

    if (onEntry) {
      const onLine =
        onEntry.originLine ??
        getNodeLine(
          onEntry.keyWrapper,
          getNodeLine(onEntry.valueWrapper, getNodeLine(onEntry.itemNode)),
        );
      prTriggerFallbackLine = onLine;
      const rawOnNode = onEntry.valueWrapper?.children?.[0] ?? null;
      if (rawOnNode) {
        const unwrappedOn = unwrapNode(rawOnNode, aliasCtx);
        if (!unwrappedOn.invalidAlias && unwrappedOn.node) {
          const resolvedOn = unwrappedOn.node;
          if (
            INLINE_SCALAR_NODE_TYPES.has(resolvedOn.type) &&
            typeof resolvedOn.value === 'string'
          ) {
            if (resolvedOn.value.trim() === 'pull_request') {
              isPullRequestWorkflow = true;
              violations.push({
                filePath,
                line: onLine,
                reason: `pull_request trigger must declare explicit activity types: ${REQUIRED_PR_ACTIVITY_TYPES.join(', ')}`,
              });
            }
          } else if (isSequenceNode(resolvedOn)) {
            for (const seqItem of resolvedOn.children ?? []) {
              const rawItem = seqItem.children?.[0] ?? null;
              const unwrappedItem = unwrapNode(rawItem, aliasCtx);
              if (
                !unwrappedItem.invalidAlias &&
                unwrappedItem.node &&
                INLINE_SCALAR_NODE_TYPES.has(unwrappedItem.node.type) &&
                typeof unwrappedItem.node.value === 'string' &&
                unwrappedItem.node.value.trim() === 'pull_request'
              ) {
                isPullRequestWorkflow = true;
                violations.push({
                  filePath,
                  line: getNodeLine(rawItem, onLine),
                  reason: `pull_request trigger must declare explicit activity types: ${REQUIRED_PR_ACTIVITY_TYPES.join(', ')}`,
                });
              }
            }
          } else if (isMappingNode(resolvedOn)) {
            const onOriginLine = rawOnNode.type === 'alias' ? onLine : onEntry.originLine;
            const onFields = collectMappingEntries(resolvedOn, aliasCtx, onOriginLine);
            const prEntry = onFields.find((candidate) => candidate.keyName === 'pull_request');
            if (prEntry) {
              isPullRequestWorkflow = true;
              const prLine =
                prEntry.originLine ??
                getNodeLine(
                  prEntry.keyWrapper,
                  getNodeLine(prEntry.valueWrapper, getNodeLine(prEntry.itemNode, onLine)),
                );
              prTriggerFallbackLine = prLine;
              const rawPrNode = prEntry.valueWrapper?.children?.[0] ?? null;
              if (!rawPrNode) {
                violations.push({
                  filePath,
                  line: prLine,
                  reason: `pull_request trigger must declare explicit activity types: ${REQUIRED_PR_ACTIVITY_TYPES.join(', ')}`,
                });
              } else {
                const unwrappedPr = unwrapNode(rawPrNode, aliasCtx);
                if (!unwrappedPr.invalidAlias) {
                  if (!isMappingNode(unwrappedPr.node)) {
                    violations.push({
                      filePath,
                      line: prLine,
                      reason: `pull_request trigger must declare explicit activity types: ${REQUIRED_PR_ACTIVITY_TYPES.join(', ')}`,
                    });
                  } else {
                    const prOriginLine = rawPrNode.type === 'alias' ? prLine : prEntry.originLine;
                    const prFields = collectMappingEntries(
                      unwrappedPr.node,
                      aliasCtx,
                      prOriginLine,
                    );
                    const typesEntry = prFields.find((candidate) => candidate.keyName === 'types');
                    if (!typesEntry) {
                      violations.push({
                        filePath,
                        line: prLine,
                        reason: `pull_request trigger must declare explicit activity types: ${REQUIRED_PR_ACTIVITY_TYPES.join(', ')}`,
                      });
                    } else {
                      const typesLine =
                        typesEntry.originLine ??
                        getNodeLine(
                          typesEntry.keyWrapper,
                          getNodeLine(
                            typesEntry.valueWrapper,
                            getNodeLine(typesEntry.itemNode, prLine),
                          ),
                        );
                      const rawTypesNode = typesEntry.valueWrapper?.children?.[0] ?? null;
                      const unwrappedTypes = unwrapNode(rawTypesNode, aliasCtx);
                      if (!unwrappedTypes.invalidAlias) {
                        if (!isSequenceNode(unwrappedTypes.node)) {
                          violations.push({
                            filePath,
                            line: typesLine,
                            reason: `pull_request.types must be a sequence matching [${REQUIRED_PR_ACTIVITY_TYPES.join(', ')}]`,
                          });
                        } else {
                          const declaredTypes = [];
                          let hasNonScalarType = false;
                          for (const typeSeqItem of unwrappedTypes.node.children ?? []) {
                            const rawTypeItem = typeSeqItem.children?.[0] ?? null;
                            const unwrappedTypeItem = unwrapNode(rawTypeItem, aliasCtx);
                            if (unwrappedTypeItem.invalidAlias) continue;
                            if (
                              !unwrappedTypeItem.node ||
                              !INLINE_SCALAR_NODE_TYPES.has(unwrappedTypeItem.node.type) ||
                              typeof unwrappedTypeItem.node.value !== 'string'
                            ) {
                              hasNonScalarType = true;
                              continue;
                            }
                            declaredTypes.push(unwrappedTypeItem.node.value.trim());
                          }
                          const declaredSet = new Set(declaredTypes);
                          const missingTypes = REQUIRED_PR_ACTIVITY_TYPES.filter(
                            (requiredType) => !declaredSet.has(requiredType),
                          );
                          const unexpectedTypes = declaredTypes.filter(
                            (declaredType) => !REQUIRED_PR_ACTIVITY_TYPE_SET.has(declaredType),
                          );
                          if (
                            hasNonScalarType ||
                            missingTypes.length > 0 ||
                            unexpectedTypes.length > 0 ||
                            declaredSet.size !== declaredTypes.length
                          ) {
                            const suffix =
                              missingTypes.length > 0
                                ? ` (missing: ${missingTypes.join(', ')})`
                                : unexpectedTypes.length > 0
                                  ? ` (unexpected: ${unexpectedTypes.join(', ')})`
                                  : '';
                            violations.push({
                              filePath,
                              line: typesLine,
                              reason: `pull_request.types must match [${REQUIRED_PR_ACTIVITY_TYPES.join(', ')}]${suffix}`,
                            });
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }

    if (isPullRequestWorkflow) {
      const concurrencyEntry = topEntries.find((candidate) => candidate.keyName === 'concurrency');
      if (!concurrencyEntry) {
        violations.push({
          filePath,
          line: prTriggerFallbackLine,
          reason: 'pull_request workflow must declare an edit-aware top-level concurrency mapping',
        });
      } else {
        const concurrencyLine =
          concurrencyEntry.originLine ??
          getNodeLine(
            concurrencyEntry.keyWrapper,
            getNodeLine(concurrencyEntry.valueWrapper, getNodeLine(concurrencyEntry.itemNode)),
          );
        const rawConcurrencyNode = concurrencyEntry.valueWrapper?.children?.[0] ?? null;
        const unwrappedConcurrency = unwrapNode(rawConcurrencyNode, aliasCtx);
        if (!unwrappedConcurrency.invalidAlias) {
          if (!isMappingNode(unwrappedConcurrency.node)) {
            violations.push({
              filePath,
              line: concurrencyLine,
              reason:
                'pull_request workflow must declare an edit-aware top-level concurrency mapping',
            });
          } else {
            const concurrencyOriginLine =
              rawConcurrencyNode?.type === 'alias' ? concurrencyLine : concurrencyEntry.originLine;
            const concurrencyFields = collectMappingEntries(
              unwrappedConcurrency.node,
              aliasCtx,
              concurrencyOriginLine,
            );
            const groupEntry = concurrencyFields.find((candidate) => candidate.keyName === 'group');
            const cancelEntry = concurrencyFields.find(
              (candidate) => candidate.keyName === 'cancel-in-progress',
            );
            const groupScalar = readScalarValue(groupEntry, aliasCtx);
            const normalizedGroup = groupScalar?.value.replace(/\s+/g, ' ').trim() ?? '';
            if (normalizedGroup !== EXPECTED_PR_CONCURRENCY_GROUP) {
              violations.push({
                filePath,
                line: groupScalar?.line ?? concurrencyLine,
                reason: `pull_request workflow concurrency.group must isolate non-base edited runs to github.run_id using "${EXPECTED_PR_CONCURRENCY_GROUP}"`,
              });
            }
            const cancelScalar = readScalarValue(cancelEntry, aliasCtx);
            const normalizedCancel = cancelScalar?.value.replace(/\s+/g, ' ').trim() ?? '';
            if (normalizedCancel !== EXPECTED_PR_CANCEL_IN_PROGRESS) {
              violations.push({
                filePath,
                line: cancelScalar?.line ?? concurrencyLine,
                reason: `pull_request workflow concurrency.cancel-in-progress must preserve active runs on non-base edits using "${EXPECTED_PR_CANCEL_IN_PROGRESS}"`,
              });
            }
          }
        }
      }
    }

    if (
      !isActionManifest &&
      !hasRootConcurrency &&
      !hasTopJobs &&
      !isReleaseWorkflow &&
      !isPullRequestWorkflow
    ) {
      violations.push({
        filePath,
        line: getNodeLine(rootMap),
        reason: 'workflow must declare concurrency at workflow root or on every job',
      });
    }

    for (const topEntry of topEntries) {
      if (topEntry.keyName === 'permissions') {
        auditPermissionsEntry(topEntry, aliasCtx, { isRoot: true });
      } else if (topEntry.keyName === 'env' && !isActionManifest) {
        const rawEnvNode = topEntry.valueWrapper?.children?.[0] ?? null;
        for (const secretRef of findAndroidSigningSecretRefs(
          rawEnvNode,
          aliasCtx,
          getEntryLine(topEntry),
        )) {
          violations.push({
            filePath,
            line: secretRef.line,
            reason: `workflow-level env must not reference Android release signing secret "${secretRef.secretName}"; restrict signing secrets to build-release-apk in android-release.yml`,
          });
        }
      } else if (topEntry.keyName === 'concurrency' && !isActionManifest) {
        auditConcurrencyEntry(topEntry, aliasCtx, {
          isRoot: true,
          deferStandardChecks: isReleaseWorkflow || isPullRequestWorkflow,
        });
      } else if (topEntry.keyName === 'jobs') {
        const rawJobsNode = topEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawJobsNode) continue;
        const unwrappedJobs = unwrapNode(rawJobsNode, aliasCtx);
        if (unwrappedJobs.invalidAlias || !isMappingNode(unwrappedJobs.node)) {
          if (
            !isActionManifest &&
            !hasRootConcurrency &&
            !isReleaseWorkflow &&
            !isPullRequestWorkflow
          ) {
            violations.push({
              filePath,
              line: getEntryLine(topEntry),
              reason: 'workflow must declare concurrency at workflow root or on every job',
            });
          }
          continue;
        }

        const jobsOriginLine =
          rawJobsNode.type === 'alias' ? getNodeLine(rawJobsNode) : topEntry.originLine;
        const jobEntries = collectMappingEntries(unwrappedJobs.node, aliasCtx, jobsOriginLine);

        if (
          jobEntries.length === 0 &&
          !isActionManifest &&
          !hasRootConcurrency &&
          !isReleaseWorkflow &&
          !isPullRequestWorkflow
        ) {
          violations.push({
            filePath,
            line: getEntryLine(topEntry),
            reason: 'workflow must declare concurrency at workflow root or on every job',
          });
        }

        for (const jobEntry of jobEntries) {
          const rawJobNode = jobEntry.valueWrapper?.children?.[0] ?? null;
          if (!rawJobNode) continue;
          const unwrappedJob = unwrapNode(rawJobNode, aliasCtx);
          if (unwrappedJob.invalidAlias || !isMappingNode(unwrappedJob.node)) continue;

          const jobLine = getEntryLine(jobEntry);
          const jobOriginLine =
            rawJobNode.type === 'alias' ? getNodeLine(rawJobNode) : jobEntry.originLine;
          const jobFields = collectMappingEntries(unwrappedJob.node, aliasCtx, jobOriginLine);

          const jobPermissionFields = jobFields.filter(
            (candidate) => candidate.keyName === 'permissions',
          );
          if (jobPermissionFields.length === 0) {
            violations.push({
              filePath,
              line: jobLine,
              reason: `job "${jobEntry.keyName}" must declare an explicit permissions block`,
            });
          } else {
            for (const jobPermField of jobPermissionFields) {
              auditPermissionsEntry(jobPermField, aliasCtx, {
                isRoot: false,
                jobId: jobEntry.keyName,
              });
            }
          }

          if (!isActionManifest) {
            const jobConcurrencyFields = jobFields.filter(
              (candidate) => candidate.keyName === 'concurrency',
            );
            const deferJobConcurrency =
              isReleaseWorkflow && ANDROID_RELEASE_CONCURRENCY_JOBS.has(jobEntry.keyName);
            if (
              jobConcurrencyFields.length === 0 &&
              !hasRootConcurrency &&
              !deferJobConcurrency &&
              !isPullRequestWorkflow
            ) {
              violations.push({
                filePath,
                line: jobLine,
                reason: `job "${jobEntry.keyName}" must declare concurrency (or set workflow-level concurrency)`,
              });
            } else {
              for (const jobConcField of jobConcurrencyFields) {
                auditConcurrencyEntry(jobConcField, aliasCtx, {
                  isRoot: false,
                  jobId: jobEntry.keyName,
                  deferStandardChecks: deferJobConcurrency,
                });
              }
            }
          }

          if (isPullRequestWorkflow) {
            const jobIfEntry = jobFields.find((candidate) => candidate.keyName === 'if');
            const jobIfScalar = readScalarValue(jobIfEntry, aliasCtx);
            if (!jobIfScalar || !hasClosedEventGuard(jobIfScalar.value)) {
              violations.push({
                filePath,
                line: jobIfScalar?.line ?? jobLine,
                reason: `job "${jobEntry.keyName}" in pull_request workflow must guard against closed events with "github.event.action != 'closed'"`,
              });
            }
          }

          auditJobTimeoutMinutes(jobEntry, jobFields, aliasCtx, filePath, violations, { jobLine });

          const isAllowedSigningJob = isReleaseWorkflow && jobEntry.keyName === 'build-release-apk';
          if (!isAllowedSigningJob) {
            const jobEnvInfo = readJobEnvironmentName(
              jobFields.find((candidate) => candidate.keyName === 'environment'),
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

            for (const secretRef of findAndroidSigningSecretRefs(
              rawJobNode,
              aliasCtx,
              jobOriginLine,
            )) {
              violations.push({
                filePath,
                line: secretRef.line,
                reason: `job "${jobEntry.keyName}" must not reference Android release signing secret "${secretRef.secretName}"; restrict signing secrets to build-release-apk in android-release.yml`,
              });
            }
          }

          const hasContainer = jobFields.some((candidate) => candidate.keyName === 'container');
          for (const jobField of jobFields) {
            if (jobField.keyName === 'uses') {
              auditUsesEntry(jobField, aliasCtx, 'reusable-workflow');
            } else if (jobField.keyName === 'container') {
              auditJobContainerEntry(jobField, aliasCtx);
            } else if (jobField.keyName === 'services') {
              auditJobServicesEntry(jobField, aliasCtx);
            } else if (jobField.keyName === 'steps') {
              auditStepsSequence(jobField, aliasCtx, {
                isWorkflowJob: true,
                jobId: jobEntry.keyName,
                hasContainer,
              });
            }
          }
        }
      } else if (topEntry.keyName === 'runs') {
        const rawRunsNode = topEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawRunsNode) continue;
        const unwrappedRuns = unwrapNode(rawRunsNode, aliasCtx);
        if (unwrappedRuns.invalidAlias || !isMappingNode(unwrappedRuns.node)) continue;

        const runsLine = getEntryLine(topEntry);
        const runsOriginLine =
          rawRunsNode.type === 'alias' ? getNodeLine(rawRunsNode) : topEntry.originLine;
        const runsFields = collectMappingEntries(unwrappedRuns.node, aliasCtx, runsOriginLine);

        auditDockerActionRuns(runsFields, aliasCtx, runsLine);

        for (const secretRef of findAndroidSigningSecretRefs(rawRunsNode, aliasCtx, runsLine)) {
          violations.push({
            filePath,
            line: secretRef.line,
            reason: `action manifest must not reference Android release signing secret "${secretRef.secretName}"; restrict signing secrets to build-release-apk in android-release.yml`,
          });
        }

        for (const runsField of runsFields) {
          if (runsField.keyName === 'steps') {
            auditStepsSequence(runsField, aliasCtx);
          }
        }
      }
    }
  }

  if (isAndroidReleaseWorkflowPath(filePath)) {
    violations.push(
      ...auditAndroidReleaseWorkflow(content, filePath, {
        ast,
        aliasContext: primaryAliasContext,
        skipAliasDiagnostics: true,
      }),
    );
  }

  return { checkedCount, violations };
}

export function deriveRepoRoot(targetPath, isFile = false) {
  const resolvedTarget = resolve(targetPath);
  const startDir = isFile ? dirname(resolvedTarget) : resolvedTarget;
  const parts = startDir.split(sep);
  const dotGithubIndex = parts.lastIndexOf('.github');
  if (dotGithubIndex > 0) {
    return parts.slice(0, dotGithubIndex).join(sep) || sep;
  }
  return startDir;
}

async function resolveContainedEntry(
  entryPath,
  { resolvedCwd, realCwd, violations, label, allowRoot = false },
) {
  let entryLstat;
  try {
    entryLstat = await lstat(entryPath);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }

  const displayPath = toDisplayPath(resolvedCwd, entryPath);
  const enforceContainment =
    entryLstat.isSymbolicLink() ||
    isRealPathContainedInRoot(resolvedCwd, resolve(entryPath), { allowRoot: true });

  let realEntry;
  try {
    realEntry = await realpath(entryPath);
  } catch (error) {
    if (entryLstat.isSymbolicLink()) {
      let reason = `symlinked ${label} "${displayPath}" does not exist in repository`;
      try {
        const rawLink = await readlink(entryPath);
        if (isEscapingBrokenSymlinkTarget(entryPath, rawLink, resolvedCwd, realCwd)) {
          reason = `symlinked ${label} "${displayPath}" escapes repository root`;
        }
      } catch {
        // Keep missing symlink target reason.
      }
      violations.push({
        filePath: displayPath,
        line: 1,
        reason,
      });
      return null;
    }
    if (error?.code === 'ENOENT') return null;
    throw error;
  }

  if (enforceContainment && !isRealPathContainedInRoot(realCwd, realEntry, { allowRoot })) {
    violations.push({
      filePath: displayPath,
      line: 1,
      reason: `symlinked ${label} "${displayPath}" escapes repository root`,
    });
    return null;
  }

  const entryStats = await stat(realEntry);
  return {
    filePath: resolve(entryPath),
    realPath: realEntry,
    stats: entryStats,
    isSymlink: entryLstat.isSymbolicLink(),
  };
}

async function collectActionManifestsRecursively(
  dirPath,
  { resolvedCwd, realCwd, violations, visitedRealDirs = new Set() },
) {
  const dirResolved = await resolveContainedEntry(dirPath, {
    resolvedCwd,
    realCwd,
    violations,
    label: 'action directory',
    allowRoot: true,
  });
  if (!dirResolved || !dirResolved.stats.isDirectory()) return [];
  if (visitedRealDirs.has(dirResolved.realPath)) return [];
  visitedRealDirs.add(dirResolved.realPath);

  const collected = [];
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    const fullPath = join(dirPath, entry.name);
    if (entry.isDirectory()) {
      collected.push(
        ...(await collectActionManifestsRecursively(fullPath, {
          resolvedCwd,
          realCwd,
          violations,
          visitedRealDirs,
        })),
      );
    } else if (entry.isFile() && LOCAL_ACTION_MANIFEST_SET.has(entry.name)) {
      const fileResolved = await resolveContainedEntry(fullPath, {
        resolvedCwd,
        realCwd,
        violations,
        label: 'action manifest',
      });
      if (fileResolved?.stats.isFile()) {
        collected.push({
          filePath: fileResolved.filePath,
          realPath: fileResolved.realPath,
          kind: entry.name === 'Dockerfile' ? 'dockerfile' : 'yaml',
        });
      }
    } else if (entry.isSymbolicLink()) {
      const symlinkResolved = await resolveContainedEntry(fullPath, {
        resolvedCwd,
        realCwd,
        violations,
        label: LOCAL_ACTION_MANIFEST_SET.has(entry.name) ? 'action manifest' : 'action path',
      });
      if (!symlinkResolved) continue;
      if (symlinkResolved.stats.isDirectory()) {
        collected.push(
          ...(await collectActionManifestsRecursively(fullPath, {
            resolvedCwd,
            realCwd,
            violations,
            visitedRealDirs,
          })),
        );
      } else if (symlinkResolved.stats.isFile() && LOCAL_ACTION_MANIFEST_SET.has(entry.name)) {
        collected.push({
          filePath: symlinkResolved.filePath,
          realPath: symlinkResolved.realPath,
          kind: entry.name === 'Dockerfile' ? 'dockerfile' : 'yaml',
        });
      }
    }
  }
  return collected;
}

async function collectYamlFilesInDir(dirPath, { resolvedCwd, realCwd, violations }) {
  const dirResolved = await resolveContainedEntry(dirPath, {
    resolvedCwd,
    realCwd,
    violations,
    label: 'workflows directory',
    allowRoot: true,
  });
  if (!dirResolved || !dirResolved.stats.isDirectory()) return [];

  const collected = [];
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((left, right) =>
    left.name.localeCompare(right.name),
  );
  for (const entry of entries) {
    if (!YAML_FILE_PATTERN.test(entry.name)) continue;
    if (!entry.isFile() && !entry.isSymbolicLink()) continue;
    const fullPath = join(dirPath, entry.name);
    const fileResolved = await resolveContainedEntry(fullPath, {
      resolvedCwd,
      realCwd,
      violations,
      label: 'workflow',
    });
    if (fileResolved?.stats.isFile()) {
      collected.push({ filePath: fileResolved.filePath, realPath: fileResolved.realPath });
    }
  }
  return collected;
}

async function isLikelyFileTarget(targetPath) {
  const targetLstat = await lstat(targetPath);
  if (targetLstat.isFile()) return true;
  if (!targetLstat.isSymbolicLink()) return false;
  return stat(targetPath).then(
    (stats) => stats.isFile(),
    () =>
      YAML_FILE_PATTERN.test(targetPath) ||
      LOCAL_ACTION_MANIFEST_SET.has(basename(targetPath)) ||
      isDockerfilePath(targetPath),
  );
}

function parseDependabotCooldownDays(entry, aliasCtx, fallbackLine = 1) {
  const line = getEntryLine(entry, fallbackLine);
  const rawNode = entry?.valueWrapper?.children?.[0] ?? null;
  if (!rawNode || isMultilineScalar(rawNode)) {
    return { ok: false, invalidAlias: false, days: null, line };
  }

  const { node: resolvedNode, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (invalidAlias) {
    return { ok: false, invalidAlias: true, days: null, line };
  }

  if (
    !resolvedNode ||
    isMultilineScalar(resolvedNode) ||
    resolvedNode.type !== 'plain' ||
    typeof resolvedNode.value !== 'string'
  ) {
    return { ok: false, invalidAlias: false, days: null, line };
  }

  const trimmed = resolvedNode.value.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, invalidAlias: false, days: null, line };
  }

  const days = Number(trimmed);
  if (!Number.isSafeInteger(days) || days < MIN_DEPENDABOT_COOLDOWN_DAYS) {
    return { ok: false, invalidAlias: false, days, line };
  }

  return { ok: true, invalidAlias: false, days, line };
}

function groupHasWildcardPattern(groupEntry, aliasCtx) {
  const rawGroupNode = groupEntry?.valueWrapper?.children?.[0] ?? null;
  if (!rawGroupNode) return false;
  const { node: groupNode, invalidAlias } = unwrapNode(rawGroupNode, aliasCtx);
  if (invalidAlias || !isMappingNode(groupNode)) return false;

  const groupMap = getEntryMap(collectMappingEntries(groupNode, aliasCtx));
  const patternsEntry = groupMap.get('patterns');
  const rawPatternsNode = patternsEntry?.valueWrapper?.children?.[0] ?? null;
  if (!rawPatternsNode) return false;
  const { node: patternsNode, invalidAlias: invalidPatternsAlias } = unwrapNode(
    rawPatternsNode,
    aliasCtx,
  );
  if (invalidPatternsAlias || !isSequenceNode(patternsNode)) return false;

  for (const seqItem of patternsNode.children ?? []) {
    const rawItem = seqItem.children?.[0] ?? null;
    if (!rawItem) continue;
    const { node: itemNode, invalidAlias: invalidItemAlias } = unwrapNode(rawItem, aliasCtx);
    if (
      !invalidItemAlias &&
      itemNode &&
      INLINE_SCALAR_NODE_TYPES.has(itemNode.type) &&
      typeof itemNode.value === 'string' &&
      itemNode.value.trim() === '*'
    ) {
      return true;
    }
  }

  return false;
}

export function auditDependabotConfig(content, filePath = '.github/dependabot.yml') {
  const violations = [];
  let ast;
  try {
    ast = parsers.yaml.parse(content);
  } catch (error) {
    const line = error?.loc?.start?.line ?? error?.position?.start?.line ?? 1;
    const message = error instanceof Error ? error.message : String(error);
    return {
      checkedCount: 0,
      violations: [
        {
          filePath,
          line,
          reason: `YAML syntax error: ${message}`,
        },
      ],
    };
  }

  const documents = ast?.children ?? [];
  if (documents.length !== 1) {
    return {
      checkedCount: 0,
      violations: [
        {
          filePath,
          line: 1,
          reason: 'Dependabot config must contain a single YAML document',
        },
      ],
    };
  }

  const documentNode = documents[0];
  const aliasCtx = buildAliasContext(documentNode, filePath, violations);
  auditDuplicateMappingKeys(documentNode, aliasCtx, filePath, violations);

  const bodyNode = documentNode.children?.find((child) => child.type === 'documentBody');
  const rawRootContent = bodyNode?.children?.[0] ?? null;
  const { node: rootMap, invalidAlias: invalidRootAlias } = unwrapNode(rawRootContent, aliasCtx);
  if (invalidRootAlias) {
    return { checkedCount: 0, violations };
  }
  if (!isMappingNode(rootMap)) {
    violations.push({
      filePath,
      line: getNodeLine(rawRootContent ?? documentNode, 1),
      reason: 'Dependabot config must define a top-level YAML mapping',
    });
    return { checkedCount: 0, violations };
  }

  const rootEntries = getEntryMap(collectMappingEntries(rootMap, aliasCtx));
  const updatesEntry = rootEntries.get('updates');
  if (!updatesEntry) {
    violations.push({
      filePath,
      line: getNodeLine(rootMap, 1),
      reason: 'Dependabot config must define a non-empty updates list',
    });
    return { checkedCount: 0, violations };
  }

  const rawUpdatesNode = updatesEntry.valueWrapper?.children?.[0] ?? null;
  const { node: updatesNode, invalidAlias: invalidUpdatesAlias } = unwrapNode(
    rawUpdatesNode,
    aliasCtx,
  );
  if (invalidUpdatesAlias) {
    return { checkedCount: 0, violations };
  }
  if (!isSequenceNode(updatesNode) || (updatesNode.children?.length ?? 0) === 0) {
    violations.push({
      filePath,
      line: getEntryLine(updatesEntry),
      reason: 'Dependabot config must define a non-empty updates list',
    });
    return { checkedCount: 0, violations };
  }

  let checkedCount = 0;

  for (const seqItem of updatesNode.children ?? []) {
    checkedCount += 1;
    const rawEntryNode = seqItem.children?.[0] ?? null;
    const { node: entryNode, invalidAlias: invalidEntryAlias } = unwrapNode(rawEntryNode, aliasCtx);
    const entryLine = getNodeLine(entryNode ?? seqItem);
    if (invalidEntryAlias) continue;

    if (!isMappingNode(entryNode)) {
      violations.push({
        filePath,
        line: entryLine,
        reason: 'Dependabot updates entry must be a YAML mapping',
      });
      continue;
    }

    const entryMap = getEntryMap(collectMappingEntries(entryNode, aliasCtx));
    const ecosystemScalar = readScalarValue(entryMap.get('package-ecosystem'), aliasCtx);
    const ecosystem = ecosystemScalar?.value?.trim() || null;
    const ecosystemLabel = ecosystem
      ? `Dependabot "${ecosystem}" update entry`
      : 'Dependabot update entry';

    if (!ecosystem) {
      violations.push({
        filePath,
        line: entryLine,
        reason: 'Dependabot update entry must specify package-ecosystem',
      });
    }

    const cooldownEntry = entryMap.get('cooldown');
    if (!cooldownEntry) {
      violations.push({
        filePath,
        line: entryLine,
        reason: `${ecosystemLabel} must configure cooldown.default-days >= ${MIN_DEPENDABOT_COOLDOWN_DAYS}`,
      });
    } else {
      const cooldownLine = getEntryLine(cooldownEntry, entryLine);
      const rawCooldownNode = cooldownEntry.valueWrapper?.children?.[0] ?? null;
      const { node: cooldownNode, invalidAlias: invalidCooldownAlias } = unwrapNode(
        rawCooldownNode,
        aliasCtx,
      );
      if (!invalidCooldownAlias) {
        if (!isMappingNode(cooldownNode)) {
          violations.push({
            filePath,
            line: cooldownLine,
            reason: `${ecosystemLabel} cooldown must be a YAML mapping with default-days >= ${MIN_DEPENDABOT_COOLDOWN_DAYS}`,
          });
        } else {
          const cooldownMap = getEntryMap(collectMappingEntries(cooldownNode, aliasCtx));
          const defaultDaysEntry = cooldownMap.get('default-days');
          if (!defaultDaysEntry) {
            violations.push({
              filePath,
              line: cooldownLine,
              reason: `${ecosystemLabel} cooldown must set default-days >= ${MIN_DEPENDABOT_COOLDOWN_DAYS}`,
            });
          } else {
            const parsedDays = parseDependabotCooldownDays(
              defaultDaysEntry,
              aliasCtx,
              cooldownLine,
            );
            if (!parsedDays.ok && !parsedDays.invalidAlias) {
              violations.push({
                filePath,
                line: parsedDays.line,
                reason: `${ecosystemLabel} cooldown.default-days must be an integer >= ${MIN_DEPENDABOT_COOLDOWN_DAYS}`,
              });
            }
          }

          for (const semverKey of DEPENDABOT_COOLDOWN_SEMVER_KEYS) {
            const semverEntry = cooldownMap.get(semverKey);
            if (!semverEntry) continue;
            const parsedSemverDays = parseDependabotCooldownDays(
              semverEntry,
              aliasCtx,
              cooldownLine,
            );
            if (!parsedSemverDays.ok && !parsedSemverDays.invalidAlias) {
              violations.push({
                filePath,
                line: parsedSemverDays.line,
                reason: `${ecosystemLabel} cooldown.${semverKey} must be an integer >= ${MIN_DEPENDABOT_COOLDOWN_DAYS}`,
              });
            }
          }
        }
      }
    }

    if (ecosystem && DEPENDABOT_GROUPED_ECOSYSTEMS.has(ecosystem)) {
      const groupsEntry = entryMap.get('groups');
      if (!groupsEntry) {
        violations.push({
          filePath,
          line: entryLine,
          reason: `${ecosystemLabel} must define a non-empty groups mapping`,
        });
      } else {
        const groupsLine = getEntryLine(groupsEntry, entryLine);
        const rawGroupsNode = groupsEntry.valueWrapper?.children?.[0] ?? null;
        const { node: groupsNode, invalidAlias: invalidGroupsAlias } = unwrapNode(
          rawGroupsNode,
          aliasCtx,
        );
        if (!invalidGroupsAlias) {
          if (!isMappingNode(groupsNode)) {
            violations.push({
              filePath,
              line: groupsLine,
              reason: `${ecosystemLabel} groups must be a non-empty YAML mapping`,
            });
          } else {
            const groupEntries = collectMappingEntries(groupsNode, aliasCtx);
            if (groupEntries.length === 0) {
              violations.push({
                filePath,
                line: groupsLine,
                reason: `${ecosystemLabel} groups must define at least one update group`,
              });
            } else if (
              ecosystem === 'gradle' &&
              !groupEntries.some((groupEntry) => groupHasWildcardPattern(groupEntry, aliasCtx))
            ) {
              violations.push({
                filePath,
                line: groupsLine,
                reason:
                  'Dependabot "gradle" groups must include a wildcard "*" pattern to consolidate weekly updates',
              });
            }
          }
        }
      }
    }
  }

  return { checkedCount, violations };
}

export async function checkWorkflowPins({ workflowsDir, cwd } = {}) {
  let resolvedWorkflowsDir;
  let resolvedCwd;
  const workflowsDirExplicit = workflowsDir !== undefined;

  if (!workflowsDirExplicit && cwd === undefined) {
    resolvedWorkflowsDir = defaultWorkflowsDir;
    resolvedCwd = projectRoot;
  } else if (!workflowsDirExplicit) {
    resolvedCwd = resolve(cwd);
    resolvedWorkflowsDir = join(resolvedCwd, '.github', 'workflows');
  } else if (cwd === undefined) {
    resolvedWorkflowsDir = resolve(workflowsDir);
    const isFileTarget = await isLikelyFileTarget(resolvedWorkflowsDir);
    resolvedCwd = deriveRepoRoot(resolvedWorkflowsDir, isFileTarget);
  } else {
    resolvedWorkflowsDir = resolve(workflowsDir);
    resolvedCwd = resolve(cwd);
  }

  let realCwd = resolvedCwd;
  try {
    realCwd = await realpath(resolvedCwd);
  } catch {
    realCwd = resolvedCwd;
  }

  const workflowsDirExists = lstatExistsSync(resolvedWorkflowsDir);
  if (!workflowsDirExists && workflowsDirExplicit) {
    await lstat(resolvedWorkflowsDir);
  }

  const violations = [];
  const discoveredEntries = [];
  let auditedDirectory = false;

  async function discoverDirectoryEntries(targetDir) {
    auditedDirectory = true;
    const repoWorkflowsDir = join(resolvedCwd, '.github', 'workflows');
    const repoActionsDir = join(resolvedCwd, '.github', 'actions');

    if (
      targetDir === resolvedCwd &&
      (lstatExistsSync(repoWorkflowsDir) || lstatExistsSync(repoActionsDir))
    ) {
      discoveredEntries.push(
        ...(await collectYamlFilesInDir(repoWorkflowsDir, {
          resolvedCwd,
          realCwd,
          violations,
        })),
      );
    } else {
      discoveredEntries.push(
        ...(await collectYamlFilesInDir(targetDir, {
          resolvedCwd,
          realCwd,
          violations,
        })),
      );
    }

    discoveredEntries.push(
      ...(await collectActionManifestsRecursively(repoActionsDir, {
        resolvedCwd,
        realCwd,
        violations,
      })),
    );

    for (const rootManifestName of ACTION_MANIFEST_NAMES) {
      const rootManifestPath = join(resolvedCwd, rootManifestName);
      const resolvedRootManifest = await resolveContainedEntry(rootManifestPath, {
        resolvedCwd,
        realCwd,
        violations,
        label: 'action manifest',
      });
      if (resolvedRootManifest?.stats.isFile()) {
        discoveredEntries.push({
          filePath: resolvedRootManifest.filePath,
          realPath: resolvedRootManifest.realPath,
        });
      }
    }
  }

  if (workflowsDirExists) {
    const targetLstat = await lstat(resolvedWorkflowsDir);
    if (targetLstat.isFile() || targetLstat.isSymbolicLink()) {
      const resolvedTarget = await resolveContainedEntry(resolvedWorkflowsDir, {
        resolvedCwd,
        realCwd,
        violations,
        label: 'workflow',
        allowRoot: !targetLstat.isFile(),
      });
      if (resolvedTarget?.stats.isFile()) {
        discoveredEntries.push({
          filePath: resolvedTarget.filePath,
          realPath: resolvedTarget.realPath,
          kind: isDockerfilePath(resolvedTarget.filePath) ? 'dockerfile' : 'yaml',
        });
      } else if (resolvedTarget?.stats.isDirectory()) {
        await discoverDirectoryEntries(resolvedWorkflowsDir);
      }
    } else if (targetLstat.isDirectory()) {
      await discoverDirectoryEntries(resolvedWorkflowsDir);
    }
  }

  discoveredEntries.sort((left, right) =>
    relative(resolvedCwd, left.filePath).localeCompare(relative(resolvedCwd, right.filePath)),
  );

  const workflowQueue = [];
  const queuedRealPaths = new Set();
  for (const entry of discoveredEntries) {
    if (!queuedRealPaths.has(entry.realPath)) {
      queuedRealPaths.add(entry.realPath);
      workflowQueue.push(entry);
    }
  }

  if (workflowQueue.length === 0 && violations.length === 0) {
    throw new Error(`No workflow files (*.yml, *.yaml) found in ${resolvedWorkflowsDir}`);
  }

  let totalChecked = 0;
  const pinRegistry = new Map();
  const nvmrcInfo = readNvmrcPinFromDir(resolvedCwd);
  if (nvmrcInfo.exists && !nvmrcInfo.valid) {
    violations.push({
      filePath: '.nvmrc',
      line: 1,
      reason: '.nvmrc must pin a valid single-line Node.js version',
    });
  }
  const resolvedNvmrcVersion = nvmrcInfo.exists && nvmrcInfo.valid ? nvmrcInfo.version : null;

  for (let index = 0; index < workflowQueue.length; index += 1) {
    const current = workflowQueue[index];
    const displayPath = toDisplayPath(resolvedCwd, current.filePath);
    const content = await readFile(current.realPath, 'utf8');
    const referencedManifests = [];
    const result = auditWorkflowContent(content, displayPath, {
      cwd: resolvedCwd,
      pinRegistry,
      referencedManifests,
      dockerfile: current.kind === 'dockerfile',
      nvmrcVersion: resolvedNvmrcVersion,
    });
    totalChecked += result.checkedCount;
    violations.push(...result.violations);

    for (const refManifest of referencedManifests) {
      if (!queuedRealPaths.has(refManifest.realPath)) {
        queuedRealPaths.add(refManifest.realPath);
        workflowQueue.push(refManifest);
      }
    }
  }

  if (auditedDirectory) {
    const dependabotPath = join(resolvedCwd, '.github', 'dependabot.yml');
    if (lstatExistsSync(dependabotPath)) {
      const resolvedDependabot = await resolveContainedEntry(dependabotPath, {
        resolvedCwd,
        realCwd,
        violations,
        label: 'Dependabot config',
      });
      if (resolvedDependabot?.stats.isFile()) {
        const dependabotDisplayPath = toDisplayPath(resolvedCwd, resolvedDependabot.filePath);
        const dependabotContent = await readFile(resolvedDependabot.realPath, 'utf8');
        const dependabotResult = auditDependabotConfig(dependabotContent, dependabotDisplayPath);
        violations.push(...dependabotResult.violations);
      }
    } else if (!workflowsDirExplicit && cwd === undefined) {
      violations.push({
        filePath: '.github/dependabot.yml',
        line: 1,
        reason: 'missing .github/dependabot.yml configuration',
      });
    }
  }

  return {
    ok: violations.length === 0,
    workflowCount: workflowQueue.length,
    checkedCount: totalChecked,
    violations,
  };
}

export function formatPinViolations(violations) {
  return [
    'Unpinned or invalid GitHub Actions workflow references detected:',
    ...violations.map(
      (violation) => `  - ${violation.filePath}:${violation.line}: ${violation.reason}`,
    ),
  ].join('\n');
}

export async function runCli(argv = process.argv.slice(2)) {
  const rawTarget = argv[0] === '--workflows-dir' ? argv[1] : argv[0];
  const targetPath = rawTarget ? resolve(rawTarget) : defaultWorkflowsDir;
  const isFileTarget = await isLikelyFileTarget(targetPath);
  const cwd = rawTarget ? deriveRepoRoot(targetPath, isFileTarget) : projectRoot;
  const result = await checkWorkflowPins({ workflowsDir: targetPath, cwd });

  if (!result.ok) {
    throw new Error(formatPinViolations(result.violations));
  }

  console.log(
    `Verified ${result.checkedCount} workflow uses step(s) across ${result.workflowCount} workflow file(s).`,
  );
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
