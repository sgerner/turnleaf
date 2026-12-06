import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import {
  auditAndroidReleaseWorkflow,
  isAndroidReleaseWorkflowPath,
} from './check-android-release-workflow.mjs';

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
const SCALAR_NODE_TYPES = new Set(['plain', 'quoteSingle', 'quoteDouble']);
const BLOCK_SCALAR_NODE_TYPES = new Set(['blockLiteral', 'blockFolded']);
const ALL_SCALAR_NODE_TYPES = new Set([...SCALAR_NODE_TYPES, ...BLOCK_SCALAR_NODE_TYPES]);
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

function getNodeLine(node, fallback = 1) {
  return node?.position?.start?.line ?? fallback;
}

function isMultilineScalar(node) {
  if (!node) return false;
  if (BLOCK_SCALAR_NODE_TYPES.has(node.type)) return true;
  if (!SCALAR_NODE_TYPES.has(node.type)) return false;
  if (typeof node.value === 'string' && /[\r\n]/.test(node.value)) return true;
  const startLine = node.position?.start?.line;
  const endLine = node.position?.end?.line;
  return startLine !== undefined && endLine !== undefined && startLine !== endLine;
}

function buildDocumentAliasContext(documentNode, filePath, violations) {
  const anchors = [];
  const resolvedAliases = new Map();
  const invalidAliases = new Set();

  function walk(node) {
    if (!node || typeof node !== 'object') return;

    if (node.anchor?.value) {
      const anchorStart = node.anchor.position?.start?.offset ?? node.position?.start?.offset ?? 0;
      const nodeEnd = node.position?.end?.offset ?? anchorStart;
      anchors.push({
        name: node.anchor.value,
        startOffset: anchorStart,
        endOffset: nodeEnd,
        node,
      });
    }

    if (node.type === 'alias') {
      const aliasOffset = node.position?.start?.offset ?? 0;
      let matched = null;
      for (let index = anchors.length - 1; index >= 0; index -= 1) {
        const candidate = anchors[index];
        if (candidate.name === node.value && candidate.endOffset <= aliasOffset) {
          matched = candidate;
          break;
        }
      }

      if (!matched) {
        invalidAliases.add(node);
        violations.push({
          filePath,
          line: getNodeLine(node),
          reason: `unresolved YAML alias "*${node.value}"`,
        });
      } else {
        resolvedAliases.set(node, matched.node);
      }
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }

  walk(documentNode);

  return { resolvedAliases, invalidAliases };
}

function unwrapNode(node, aliasCtx) {
  let current = node;
  const visited = new Set();

  while (current?.type === 'alias') {
    if (aliasCtx.invalidAliases.has(current) || visited.has(current)) {
      return { node: null, invalidAlias: true };
    }
    visited.add(current);
    current = aliasCtx.resolvedAliases.get(current) ?? null;
  }

  return { node: current ?? null, invalidAlias: false };
}

function getKeyName(mappingKeyNode, aliasCtx) {
  const rawKey = mappingKeyNode?.children?.[0] ?? null;
  if (!rawKey) return null;
  const { node, invalidAlias } = unwrapNode(rawKey, aliasCtx);
  if (invalidAlias || !node) return null;
  if (ALL_SCALAR_NODE_TYPES.has(node.type) && typeof node.value === 'string') {
    return node.value;
  }
  return null;
}

function auditDuplicateMappingKeys(documentNode, aliasCtx, filePath, violations) {
  function walk(node) {
    if (!node || typeof node !== 'object') return;

    if (isMappingNode(node)) {
      const seenKeys = new Set();
      let seenPlainMergeKey = false;

      for (const itemNode of node.children ?? []) {
        const keyWrapper = itemNode.children?.[0] ?? null;
        const rawKey = keyWrapper?.children?.[0] ?? null;
        const keyLine = getNodeLine(keyWrapper, getNodeLine(itemNode));

        if (rawKey?.type === 'plain' && rawKey.value === '<<') {
          if (seenPlainMergeKey) {
            violations.push({
              filePath,
              line: keyLine,
              reason: 'duplicate YAML key "<<"',
            });
          }
          seenPlainMergeKey = true;
          continue;
        }

        const keyName = getKeyName(keyWrapper, aliasCtx);
        if (keyName === null) continue;

        if (seenKeys.has(keyName)) {
          violations.push({
            filePath,
            line: keyLine,
            reason: `duplicate YAML key "${keyName}"`,
          });
        } else {
          seenKeys.add(keyName);
        }
      }
    }

    if (Array.isArray(node.children)) {
      for (const child of node.children) {
        walk(child);
      }
    }
  }

  walk(documentNode);
}

function isMappingNode(node) {
  return node?.type === 'mapping' || node?.type === 'flowMapping';
}

function isSequenceNode(node) {
  return node?.type === 'sequence' || node?.type === 'flowSequence';
}

function collectMappingEntries(mapNode, aliasCtx, originLine = null, visitedMaps = new Set()) {
  if (!isMappingNode(mapNode) || visitedMaps.has(mapNode)) {
    return [];
  }
  visitedMaps.add(mapNode);

  const ownEntries = [];
  const ownKeyNames = new Set();
  const mergeSources = [];

  for (const itemNode of mapNode.children ?? []) {
    const keyWrapper = itemNode.children?.[0] ?? null;
    const valueWrapper = itemNode.children?.[1] ?? null;
    const rawKey = keyWrapper?.children?.[0] ?? null;

    if (rawKey?.type === 'plain' && rawKey.value === '<<') {
      const rawMergeVal = valueWrapper?.children?.[0] ?? null;
      const mergeLine = originLine ?? getNodeLine(keyWrapper, getNodeLine(itemNode));
      const unwrappedMerge = unwrapNode(rawMergeVal, aliasCtx);
      if (!unwrappedMerge.invalidAlias && unwrappedMerge.node) {
        if (isMappingNode(unwrappedMerge.node)) {
          mergeSources.push({ map: unwrappedMerge.node, line: mergeLine });
        } else if (isSequenceNode(unwrappedMerge.node)) {
          for (const seqItem of unwrappedMerge.node.children ?? []) {
            const rawItem = seqItem.children?.[0] ?? null;
            const unwrappedItem = unwrapNode(rawItem, aliasCtx);
            if (!unwrappedItem.invalidAlias && isMappingNode(unwrappedItem.node)) {
              mergeSources.push({ map: unwrappedItem.node, line: mergeLine });
            }
          }
        }
      }
      continue;
    }

    const keyName = getKeyName(keyWrapper, aliasCtx);
    if (keyName === null) continue;

    ownKeyNames.add(keyName);
    ownEntries.push({
      keyName,
      keyWrapper,
      valueWrapper,
      itemNode,
      mapNode,
      originLine,
    });
  }

  const mergedEntries = [];
  const mergedKeyNames = new Set(ownKeyNames);
  for (const source of mergeSources) {
    const nested = collectMappingEntries(source.map, aliasCtx, source.line, new Set(visitedMaps));
    for (const entry of nested) {
      if (!mergedKeyNames.has(entry.keyName)) {
        mergedKeyNames.add(entry.keyName);
        mergedEntries.push(entry);
      }
    }
  }

  return [...ownEntries, ...mergedEntries];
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
  } = options;
  if (dockerfile || isDockerfilePath(filePath)) {
    return auditDockerfileContent(content, filePath, { pinRegistry });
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
    const line =
      entry.originLine ??
      getNodeLine(entry.keyWrapper, getNodeLine(entry.valueWrapper, getNodeLine(entry.itemNode)));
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
      !SCALAR_NODE_TYPES.has(resolvedValueNode.type) ||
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

    if (!SCALAR_NODE_TYPES.has(resolvedNode.type) || typeof resolvedNode.value !== 'string') {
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
    const line =
      containerEntry.originLine ??
      getNodeLine(containerEntry.keyWrapper, getNodeLine(containerEntry.itemNode));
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
        const imageLine =
          imageEntry.originLine ??
          getNodeLine(imageEntry.keyWrapper, getNodeLine(imageEntry.itemNode, line));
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
    const servicesLine =
      servicesEntry.originLine ??
      getNodeLine(servicesEntry.keyWrapper, getNodeLine(servicesEntry.itemNode));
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
      const serviceLine =
        serviceEntry.originLine ??
        getNodeLine(serviceEntry.keyWrapper, getNodeLine(serviceEntry.itemNode, servicesLine));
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
          const imageLine =
            imageEntry.originLine ??
            getNodeLine(imageEntry.keyWrapper, getNodeLine(imageEntry.itemNode, serviceLine));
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
      !SCALAR_NODE_TYPES.has(resolvedValueNode.type) ||
      typeof resolvedValueNode.value !== 'string'
    ) {
      return false;
    }
    return /^actions\/checkout(?:@|\/|$)/i.test(resolvedValueNode.value.trim());
  }

  function auditCheckoutPersistCredentials(stepEntries, usesEntry, aliasCtx) {
    const usesLine =
      usesEntry.originLine ??
      getNodeLine(
        usesEntry.keyWrapper,
        getNodeLine(usesEntry.valueWrapper, getNodeLine(usesEntry.itemNode)),
      );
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
      const withLine =
        withEntry.originLine ??
        getNodeLine(withEntry.keyWrapper, getNodeLine(withEntry.itemNode, usesLine));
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
        const persistLine =
          persistEntry.originLine ??
          getNodeLine(persistEntry.keyWrapper, getNodeLine(persistEntry.itemNode, withLine));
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
          !SCALAR_NODE_TYPES.has(resolvedPersist.type) ||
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
    const permLine =
      permissionsEntry.originLine ??
      getNodeLine(permissionsEntry.keyWrapper, getNodeLine(permissionsEntry.itemNode));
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

    if (SCALAR_NODE_TYPES.has(resolvedPerm.type) && typeof resolvedPerm.value === 'string') {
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
      const scopeLine =
        scopeEntry.originLine ??
        getNodeLine(scopeEntry.keyWrapper, getNodeLine(scopeEntry.itemNode, permLine));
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
        !SCALAR_NODE_TYPES.has(resolvedLevel.type) ||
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
    const concLine =
      concurrencyEntry.originLine ??
      getNodeLine(concurrencyEntry.keyWrapper, getNodeLine(concurrencyEntry.itemNode));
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
        const fieldLine =
          field.originLine ?? getNodeLine(field.keyWrapper, getNodeLine(field.itemNode, concLine));
        violations.push({
          filePath,
          line: fieldLine,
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
        const groupLine =
          groupEntry.originLine ??
          getNodeLine(groupEntry.keyWrapper, getNodeLine(groupEntry.itemNode, concLine));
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
          !SCALAR_NODE_TYPES.has(resolvedGroup.type) ||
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
        const cancelLine =
          cancelEntry.originLine ??
          getNodeLine(cancelEntry.keyWrapper, getNodeLine(cancelEntry.itemNode, concLine));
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
          !SCALAR_NODE_TYPES.has(resolvedCancel.type) ||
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

  function auditJobTimeoutMinutes(jobEntry, jobFields, jobLine, aliasCtx) {
    const hasRunsOn = jobFields.some((candidate) => candidate.keyName === 'runs-on');
    if (!hasRunsOn) {
      return;
    }

    const timeoutEntries = jobFields.filter((candidate) => candidate.keyName === 'timeout-minutes');
    if (timeoutEntries.length === 0) {
      violations.push({
        filePath,
        line: jobLine,
        reason: `job "${jobEntry.keyName}" must set an explicit integer timeout-minutes between 1 and 360`,
      });
      return;
    }

    for (const timeoutEntry of timeoutEntries) {
      const timeoutLine =
        timeoutEntry.originLine ??
        getNodeLine(timeoutEntry.keyWrapper, getNodeLine(timeoutEntry.itemNode, jobLine));
      const rawTimeoutNode = timeoutEntry.valueWrapper?.children?.[0] ?? null;
      if (!rawTimeoutNode || isMultilineScalar(rawTimeoutNode)) {
        violations.push({
          filePath,
          line: timeoutLine,
          reason: `job "${jobEntry.keyName}" timeout-minutes must be an integer between 1 and 360`,
        });
        continue;
      }

      const unwrappedTimeout = unwrapNode(rawTimeoutNode, aliasCtx);
      if (unwrappedTimeout.invalidAlias) continue;
      const resolvedTimeout = unwrappedTimeout.node;

      if (
        !resolvedTimeout ||
        isMultilineScalar(resolvedTimeout) ||
        resolvedTimeout.type !== 'plain' ||
        typeof resolvedTimeout.value !== 'string'
      ) {
        violations.push({
          filePath,
          line: timeoutLine,
          reason: `job "${jobEntry.keyName}" timeout-minutes must be an integer between 1 and 360`,
        });
        continue;
      }

      const trimmedTimeout = resolvedTimeout.value.trim();
      if (!/^[1-9]\d*$/.test(trimmedTimeout)) {
        violations.push({
          filePath,
          line: timeoutLine,
          reason: `job "${jobEntry.keyName}" timeout-minutes must be an integer between 1 and 360`,
        });
        continue;
      }

      const minutes = Number(trimmedTimeout);
      if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > 360) {
        violations.push({
          filePath,
          line: timeoutLine,
          reason: `job "${jobEntry.keyName}" timeout-minutes must be an integer between 1 and 360`,
        });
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
        SCALAR_NODE_TYPES.has(unwrappedUsing.node.type) &&
        typeof unwrappedUsing.node.value === 'string' &&
        unwrappedUsing.node.value.trim() === 'docker'
      ) {
        isDockerAction = true;
        dockerUsingLine =
          usingEntry.originLine ??
          getNodeLine(usingEntry.keyWrapper, getNodeLine(usingEntry.itemNode, runsLine));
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
      const imageLine =
        imageEntry.originLine ??
        getNodeLine(imageEntry.keyWrapper, getNodeLine(imageEntry.itemNode, dockerUsingLine));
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

      if (!SCALAR_NODE_TYPES.has(resolvedImage.type) || typeof resolvedImage.value !== 'string') {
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

  function auditStepsSequence(stepsEntry, aliasCtx) {
    const rawStepsNode = stepsEntry.valueWrapper?.children?.[0] ?? null;
    if (!rawStepsNode) return;

    const { node: resolvedStepsNode, invalidAlias } = unwrapNode(rawStepsNode, aliasCtx);
    if (invalidAlias || !isSequenceNode(resolvedStepsNode)) return;

    const stepsOriginLine =
      rawStepsNode.type === 'alias'
        ? (stepsEntry.originLine ?? getNodeLine(rawStepsNode))
        : stepsEntry.originLine;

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
          }
        }
      }
    }
  }

  for (const documentNode of ast?.children ?? []) {
    const aliasCtx = buildDocumentAliasContext(documentNode, filePath, violations);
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

    if (!isActionManifest && !hasRootConcurrency && !hasTopJobs && !isReleaseWorkflow) {
      violations.push({
        filePath,
        line: getNodeLine(rootMap),
        reason: 'workflow must declare concurrency at workflow root or on every job',
      });
    }

    for (const topEntry of topEntries) {
      if (topEntry.keyName === 'permissions') {
        auditPermissionsEntry(topEntry, aliasCtx, { isRoot: true });
      } else if (topEntry.keyName === 'concurrency' && !isActionManifest) {
        auditConcurrencyEntry(topEntry, aliasCtx, {
          isRoot: true,
          deferStandardChecks: isReleaseWorkflow,
        });
      } else if (topEntry.keyName === 'jobs') {
        const rawJobsNode = topEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawJobsNode) continue;
        const unwrappedJobs = unwrapNode(rawJobsNode, aliasCtx);
        if (unwrappedJobs.invalidAlias || !isMappingNode(unwrappedJobs.node)) {
          if (!isActionManifest && !hasRootConcurrency && !isReleaseWorkflow) {
            violations.push({
              filePath,
              line: getNodeLine(topEntry.keyWrapper, getNodeLine(topEntry.itemNode)),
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
          !isReleaseWorkflow
        ) {
          violations.push({
            filePath,
            line: getNodeLine(topEntry.keyWrapper, getNodeLine(topEntry.itemNode)),
            reason: 'workflow must declare concurrency at workflow root or on every job',
          });
        }

        for (const jobEntry of jobEntries) {
          const rawJobNode = jobEntry.valueWrapper?.children?.[0] ?? null;
          if (!rawJobNode) continue;
          const unwrappedJob = unwrapNode(rawJobNode, aliasCtx);
          if (unwrappedJob.invalidAlias || !isMappingNode(unwrappedJob.node)) continue;

          const jobLine =
            jobEntry.originLine ?? getNodeLine(jobEntry.keyWrapper, getNodeLine(jobEntry.itemNode));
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
            if (jobConcurrencyFields.length === 0 && !hasRootConcurrency && !deferJobConcurrency) {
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

          auditJobTimeoutMinutes(jobEntry, jobFields, jobLine, aliasCtx);

          for (const jobField of jobFields) {
            if (jobField.keyName === 'uses') {
              auditUsesEntry(jobField, aliasCtx, 'reusable-workflow');
            } else if (jobField.keyName === 'container') {
              auditJobContainerEntry(jobField, aliasCtx);
            } else if (jobField.keyName === 'services') {
              auditJobServicesEntry(jobField, aliasCtx);
            } else if (jobField.keyName === 'steps') {
              auditStepsSequence(jobField, aliasCtx);
            }
          }
        }
      } else if (topEntry.keyName === 'runs') {
        const rawRunsNode = topEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawRunsNode) continue;
        const unwrappedRuns = unwrapNode(rawRunsNode, aliasCtx);
        if (unwrappedRuns.invalidAlias || !isMappingNode(unwrappedRuns.node)) continue;

        const runsLine =
          topEntry.originLine ?? getNodeLine(topEntry.keyWrapper, getNodeLine(topEntry.itemNode));
        const runsOriginLine =
          rawRunsNode.type === 'alias' ? getNodeLine(rawRunsNode) : topEntry.originLine;
        const runsFields = collectMappingEntries(unwrappedRuns.node, aliasCtx, runsOriginLine);

        auditDockerActionRuns(runsFields, aliasCtx, runsLine);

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
      ...auditAndroidReleaseWorkflow(content, filePath, { ast, skipAliasDiagnostics: true }),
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

  async function discoverDirectoryEntries(targetDir) {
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
