import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { lstat, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import { REDACTED_DIAGNOSTIC_FILES } from './android-smoke.mjs';
import {
  auditAndroidReleaseWorkflow,
  isAndroidReleaseWorkflowPath,
} from './check-android-release-workflow.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultWorkflowsDir = join(projectRoot, '.github', 'workflows');

export const DIAGNOSTIC_ARTIFACT_ALLOWED_FILES = REDACTED_DIAGNOSTIC_FILES;

const ALLOWED_DIAGNOSTIC_SET = new Set(DIAGNOSTIC_ARTIFACT_ALLOWED_FILES);
const ACTION_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const LOWERCASE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const VERSION_COMMENT_PATTERN = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const FORBIDDEN_DIAGNOSTIC_ENV_KEYS = new Set([
  'ANDROID_DIAGNOSTICS_INCLUDE_SCREENSHOT',
  'ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE',
]);
const RAW_IMAGE_PATTERN = /(?:^|\/|\.)(?:screencap|png|jpe?g|webp)(?:$|\b)/i;
const CONTAINER_IMAGE_NAME_PATTERN = /^[A-Za-z0-9]+(?:[._:/-][A-Za-z0-9]+)*$/;
const SHA256_DIGEST_PATTERN = /^sha256:[0-9a-f]{64}$/;
const YAML_FILE_PATTERN = /\.(?:yml|yaml)$/;
const ACTION_MANIFEST_NAMES = new Set(['action.yml', 'action.yaml']);
const LOCAL_ACTION_MANIFESTS = ['action.yml', 'action.yaml', 'Dockerfile'];
const SCALAR_NODE_TYPES = new Set(['plain', 'quoteSingle', 'quoteDouble']);
const BLOCK_SCALAR_NODE_TYPES = new Set(['blockLiteral', 'blockFolded']);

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
    if (ACTION_MANIFEST_NAMES.has(manifestName)) {
      referencedManifests.push({
        filePath: logicalCandidate,
        realPath: realCandidate,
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
  if (SCALAR_NODE_TYPES.has(node.type) && typeof node.value === 'string') {
    return node.value;
  }
  return null;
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

export function auditWorkflowContent(content, filePath = '<workflow>', options = {}) {
  const { cwd = null, pinRegistry = new Map(), referencedManifests = null } = options;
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
      return;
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
      return;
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
      return;
    }

    if (existingPin.sha !== validation.sha || existingPin.version !== validation.version) {
      violations.push({
        filePath,
        line,
        reason: `external action "${validation.action}@${validation.sha} # ${validation.version}" mismatches "${existingPin.action}@${existingPin.sha} # ${existingPin.version}" at ${existingPin.filePath}:${existingPin.line}`,
      });
    }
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
    }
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
          auditUsesEntry(entry, aliasCtx, 'action', { seqItemNode, stepAliasNode });
        }
      }
    }
  }

  for (const documentNode of ast?.children ?? []) {
    const aliasCtx = buildDocumentAliasContext(documentNode, filePath, violations);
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

    for (const topEntry of topEntries) {
      if (topEntry.keyName === 'jobs') {
        const rawJobsNode = topEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawJobsNode) continue;
        const unwrappedJobs = unwrapNode(rawJobsNode, aliasCtx);
        if (unwrappedJobs.invalidAlias || !isMappingNode(unwrappedJobs.node)) continue;

        const jobsOriginLine =
          rawJobsNode.type === 'alias' ? getNodeLine(rawJobsNode) : topEntry.originLine;
        const jobEntries = collectMappingEntries(unwrappedJobs.node, aliasCtx, jobsOriginLine);

        for (const jobEntry of jobEntries) {
          const rawJobNode = jobEntry.valueWrapper?.children?.[0] ?? null;
          if (!rawJobNode) continue;
          const unwrappedJob = unwrapNode(rawJobNode, aliasCtx);
          if (unwrappedJob.invalidAlias || !isMappingNode(unwrappedJob.node)) continue;

          const jobOriginLine =
            rawJobNode.type === 'alias' ? getNodeLine(rawJobNode) : jobEntry.originLine;
          const jobFields = collectMappingEntries(unwrappedJob.node, aliasCtx, jobOriginLine);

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

        const runsOriginLine =
          rawRunsNode.type === 'alias' ? getNodeLine(rawRunsNode) : topEntry.originLine;
        const runsFields = collectMappingEntries(unwrappedRuns.node, aliasCtx, runsOriginLine);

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

function expandWorkflowVariables(pattern, variables = { 'runner.temp': '/tmp/runner' }) {
  return String(pattern ?? '').replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawKey) => {
    const key = rawKey.trim();
    return Object.prototype.hasOwnProperty.call(variables, key)
      ? String(variables[key])
      : '/tmp/expr';
  });
}

function normalizePosixPath(value) {
  const normalized = String(value ?? '')
    .replace(/\\/g, '/')
    .trim();
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function globToRegExp(pattern) {
  let regexSource = '^';
  for (let index = 0; index < pattern.length;) {
    if (pattern.slice(index, index + 4) === '/**/') {
      regexSource += '(?:/.*)?/';
      index += 4;
      continue;
    }
    if (index === 0 && pattern.slice(0, 3) === '**/') {
      regexSource += '(?:.+/)?';
      index += 3;
      continue;
    }
    if (index + 3 === pattern.length && pattern.slice(index, index + 3) === '/**') {
      regexSource += '(?:/.*)?';
      index += 3;
      continue;
    }
    if (pattern.slice(index, index + 2) === '**') {
      regexSource += '.*';
      index += 2;
      continue;
    }
    if (pattern[index] === '*') {
      regexSource += '[^/]*';
      index += 1;
      continue;
    }
    if (pattern[index] === '?') {
      regexSource += '[^/]';
      index += 1;
      continue;
    }
    regexSource += pattern[index].replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    index += 1;
  }
  regexSource += '$';
  return new RegExp(regexSource);
}

function matchesUploadPattern(candidatePath, normalizedPattern) {
  if (!normalizedPattern) return false;
  if (/[*?]/.test(normalizedPattern)) {
    return globToRegExp(normalizedPattern).test(candidatePath);
  }
  return candidatePath === normalizedPattern || candidatePath.startsWith(`${normalizedPattern}/`);
}

export function resolveUploadArtifactFiles(
  pathPatterns,
  candidateFiles,
  variables = { 'runner.temp': '/tmp/runner' },
) {
  const normalizedCandidates = candidateFiles.map((file) => normalizePosixPath(file));
  const selected = new Set();

  for (const rawPattern of pathPatterns) {
    const trimmed = String(rawPattern ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const negated = trimmed.startsWith('!');
    const body = negated ? trimmed.slice(1).trim() : trimmed;
    const expanded = normalizePosixPath(expandWorkflowVariables(body, variables));
    if (!expanded) continue;

    for (const candidate of normalizedCandidates) {
      if (!matchesUploadPattern(candidate, expanded)) continue;
      if (negated) {
        selected.delete(candidate);
      } else {
        selected.add(candidate);
      }
    }
  }

  return Array.from(selected).sort();
}

function readYamlStringScalar(node) {
  if (!node) return null;
  if (
    (SCALAR_NODE_TYPES.has(node.type) || BLOCK_SCALAR_NODE_TYPES.has(node.type)) &&
    typeof node.value === 'string'
  ) {
    return node.value;
  }
  return null;
}

function extractPathPatternsFromNode(rawPathNode, aliasCtx) {
  if (!rawPathNode) return [];
  const { node: resolvedPathNode, invalidAlias } = unwrapNode(rawPathNode, aliasCtx);
  if (invalidAlias || !resolvedPathNode) return [];

  const scalarValue = readYamlStringScalar(resolvedPathNode);
  if (scalarValue !== null) {
    return scalarValue
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => Boolean(line) && !line.startsWith('#'));
  }

  if (isSequenceNode(resolvedPathNode)) {
    const patterns = [];
    for (const item of resolvedPathNode.children ?? []) {
      const rawItem = item.children?.[0] ?? null;
      patterns.push(...extractPathPatternsFromNode(rawItem, aliasCtx));
    }
    return patterns;
  }

  return [];
}

function parseWorkflowDiagnosticsAst(content, filePath = '<workflow>') {
  let ast;
  try {
    ast = parsers.yaml.parse(content);
  } catch {
    return null;
  }

  const aliasViolations = [];
  const uploadSteps = [];
  const declaredDiagnosticDirs = new Set();
  const envViolations = [];

  function inspectEnvMapping(envEntry, aliasCtx) {
    const rawEnvNode = envEntry.valueWrapper?.children?.[0] ?? null;
    if (!rawEnvNode) return;
    const unwrappedEnv = unwrapNode(rawEnvNode, aliasCtx);
    if (unwrappedEnv.invalidAlias || !isMappingNode(unwrappedEnv.node)) return;

    const envOriginLine =
      rawEnvNode.type === 'alias'
        ? (envEntry.originLine ?? getNodeLine(rawEnvNode))
        : envEntry.originLine;
    const entries = collectMappingEntries(unwrappedEnv.node, aliasCtx, envOriginLine);

    for (const entry of entries) {
      const line = entry.originLine ?? getNodeLine(entry.keyWrapper, getNodeLine(entry.itemNode));
      if (FORBIDDEN_DIAGNOSTIC_ENV_KEYS.has(entry.keyName)) {
        envViolations.push({
          filePath,
          line,
          reason:
            'CI workflows must not enable ANDROID_DIAGNOSTICS_INCLUDE_SCREENSHOT or ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE',
        });
        continue;
      }

      if (entry.keyName === 'ANDROID_DIAGNOSTICS_DIR') {
        const rawVal = entry.valueWrapper?.children?.[0] ?? null;
        const unwrappedVal = unwrapNode(rawVal, aliasCtx);
        if (!unwrappedVal.invalidAlias) {
          const scalar = readYamlStringScalar(unwrappedVal.node);
          if (scalar !== null) {
            const dirValue = normalizePosixPath(expandWorkflowVariables(scalar.trim()));
            if (dirValue) declaredDiagnosticDirs.add(dirValue);
          }
        }
      }
    }
  }

  function inspectStepsSequence(stepsEntry, aliasCtx) {
    const rawStepsNode = stepsEntry.valueWrapper?.children?.[0] ?? null;
    if (!rawStepsNode) return;
    const unwrappedSteps = unwrapNode(rawStepsNode, aliasCtx);
    if (unwrappedSteps.invalidAlias || !isSequenceNode(unwrappedSteps.node)) return;

    const stepsOriginLine =
      rawStepsNode.type === 'alias'
        ? (stepsEntry.originLine ?? getNodeLine(rawStepsNode))
        : stepsEntry.originLine;

    for (const seqItemNode of unwrappedSteps.node.children ?? []) {
      const rawStepNode = seqItemNode.children?.[0] ?? null;
      if (!rawStepNode) continue;
      const stepOriginLine =
        rawStepNode.type === 'alias' ? getNodeLine(rawStepNode) : stepsOriginLine;
      const unwrappedStep = unwrapNode(rawStepNode, aliasCtx);
      if (unwrappedStep.invalidAlias || !isMappingNode(unwrappedStep.node)) continue;

      const stepEntries = collectMappingEntries(unwrappedStep.node, aliasCtx, stepOriginLine);
      let stepName = '';
      let usesEntry = null;
      let withEntry = null;

      for (const entry of stepEntries) {
        if (entry.keyName === 'env') {
          inspectEnvMapping(entry, aliasCtx);
        } else if (entry.keyName === 'name') {
          const rawName = entry.valueWrapper?.children?.[0] ?? null;
          const unwrappedName = unwrapNode(rawName, aliasCtx);
          if (!unwrappedName.invalidAlias) {
            const nameScalar = readYamlStringScalar(unwrappedName.node);
            if (nameScalar !== null) stepName = nameScalar.trim();
          }
        } else if (entry.keyName === 'uses') {
          usesEntry = entry;
        } else if (entry.keyName === 'with') {
          withEntry = entry;
        }
      }

      if (!usesEntry) continue;
      const rawUsesNode = usesEntry.valueWrapper?.children?.[0] ?? null;
      const unwrappedUses = unwrapNode(rawUsesNode, aliasCtx);
      if (unwrappedUses.invalidAlias) continue;
      const usesScalar = readYamlStringScalar(unwrappedUses.node);
      if (usesScalar === null) continue;

      const refPart = usesScalar.trim();
      const actionSlug = refPart.includes('@') ? refPart.slice(0, refPart.indexOf('@')) : refPart;
      if (actionSlug.toLowerCase() !== 'actions/upload-artifact') continue;

      const line =
        usesEntry.originLine ??
        getNodeLine(
          usesEntry.keyWrapper,
          getNodeLine(usesEntry.valueWrapper, getNodeLine(usesEntry.itemNode)),
        );
      let artifactName = '';
      let pathPatterns = [];

      if (withEntry) {
        const rawWithNode = withEntry.valueWrapper?.children?.[0] ?? null;
        const unwrappedWith = unwrapNode(rawWithNode, aliasCtx);
        if (!unwrappedWith.invalidAlias && isMappingNode(unwrappedWith.node)) {
          const withEntries = collectMappingEntries(unwrappedWith.node, aliasCtx, stepOriginLine);
          for (const wEntry of withEntries) {
            if (wEntry.keyName === 'name') {
              const rawArtifactName = wEntry.valueWrapper?.children?.[0] ?? null;
              const unwrappedArtifactName = unwrapNode(rawArtifactName, aliasCtx);
              if (!unwrappedArtifactName.invalidAlias) {
                const artifactScalar = readYamlStringScalar(unwrappedArtifactName.node);
                if (artifactScalar !== null) artifactName = artifactScalar.trim();
              }
            } else if (wEntry.keyName === 'path') {
              const rawPath = wEntry.valueWrapper?.children?.[0] ?? null;
              pathPatterns = extractPathPatternsFromNode(rawPath, aliasCtx);
            }
          }
        }
      }

      uploadSteps.push({
        filePath,
        line,
        stepName,
        artifactName,
        pathPatterns,
      });
    }
  }

  for (const documentNode of ast?.children ?? []) {
    const aliasCtx = buildDocumentAliasContext(documentNode, filePath, aliasViolations);
    const bodyNode = documentNode.children?.find((child) => child.type === 'documentBody');
    const rawRootContent = bodyNode?.children?.[0] ?? null;
    if (!rawRootContent) continue;

    const unwrappedRoot = unwrapNode(rawRootContent, aliasCtx);
    if (unwrappedRoot.invalidAlias || !isMappingNode(unwrappedRoot.node)) continue;

    const topEntries = collectMappingEntries(
      unwrappedRoot.node,
      aliasCtx,
      rawRootContent.type === 'alias' ? getNodeLine(rawRootContent) : null,
    );

    for (const topEntry of topEntries) {
      if (topEntry.keyName === 'env') {
        inspectEnvMapping(topEntry, aliasCtx);
      } else if (topEntry.keyName === 'jobs') {
        const rawJobsNode = topEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawJobsNode) continue;
        const unwrappedJobs = unwrapNode(rawJobsNode, aliasCtx);
        if (unwrappedJobs.invalidAlias || !isMappingNode(unwrappedJobs.node)) continue;

        const jobsOriginLine =
          rawJobsNode.type === 'alias' ? getNodeLine(rawJobsNode) : topEntry.originLine;
        const jobEntries = collectMappingEntries(unwrappedJobs.node, aliasCtx, jobsOriginLine);

        for (const jobEntry of jobEntries) {
          const rawJobNode = jobEntry.valueWrapper?.children?.[0] ?? null;
          if (!rawJobNode) continue;
          const unwrappedJob = unwrapNode(rawJobNode, aliasCtx);
          if (unwrappedJob.invalidAlias || !isMappingNode(unwrappedJob.node)) continue;

          const jobOriginLine =
            rawJobNode.type === 'alias' ? getNodeLine(rawJobNode) : jobEntry.originLine;
          const jobFields = collectMappingEntries(unwrappedJob.node, aliasCtx, jobOriginLine);

          for (const jobField of jobFields) {
            if (jobField.keyName === 'env') {
              inspectEnvMapping(jobField, aliasCtx);
            } else if (jobField.keyName === 'steps') {
              inspectStepsSequence(jobField, aliasCtx);
            }
          }
        }
      } else if (topEntry.keyName === 'runs') {
        const rawRunsNode = topEntry.valueWrapper?.children?.[0] ?? null;
        if (!rawRunsNode) continue;
        const unwrappedRuns = unwrapNode(rawRunsNode, aliasCtx);
        if (unwrappedRuns.invalidAlias || !isMappingNode(unwrappedRuns.node)) continue;

        const runsOriginLine =
          rawRunsNode.type === 'alias' ? getNodeLine(rawRunsNode) : topEntry.originLine;
        const runsFields = collectMappingEntries(unwrappedRuns.node, aliasCtx, runsOriginLine);

        for (const runsField of runsFields) {
          if (runsField.keyName === 'steps') {
            inspectStepsSequence(runsField, aliasCtx);
          }
        }
      }
    }
  }

  return { uploadSteps, declaredDiagnosticDirs, envViolations };
}

export function extractUploadArtifactSteps(content, filePath = '<workflow>') {
  return parseWorkflowDiagnosticsAst(content, filePath)?.uploadSteps ?? [];
}

export function auditDiagnosticArtifactUploads(content, filePath = '<workflow>') {
  const parsed = parseWorkflowDiagnosticsAst(content, filePath);
  if (!parsed) return [];

  const { uploadSteps, declaredDiagnosticDirs, envViolations } = parsed;
  const violations = [...envViolations];

  for (const step of uploadSteps) {
    const positivePatterns = step.pathPatterns.filter((entry) => !entry.startsWith('!'));

    for (const pattern of positivePatterns) {
      if (RAW_IMAGE_PATTERN.test(pattern)) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `upload-artifact step "${step.artifactName || step.stepName || 'unnamed'}" must not upload raw screenshot or image path "${pattern}"`,
        });
      }
    }

    const touchesDeclaredDiagDir = step.pathPatterns.some((pattern) => {
      const raw = pattern.startsWith('!') ? pattern.slice(1).trim() : pattern;
      const expanded = normalizePosixPath(expandWorkflowVariables(raw));
      for (const dir of declaredDiagnosticDirs) {
        if (expanded === dir || expanded.startsWith(`${dir}/`) || dir.startsWith(`${expanded}/`)) {
          return true;
        }
      }
      return false;
    });

    const isDiagnosticStep =
      touchesDeclaredDiagDir ||
      /diagnostics/i.test(step.artifactName) ||
      /diagnostics/i.test(step.stepName) ||
      step.pathPatterns.some((pattern) => /diagnostics/i.test(pattern));
    if (!isDiagnosticStep) continue;

    if (positivePatterns.length === 0) {
      violations.push({
        filePath: step.filePath,
        line: step.line,
        reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must specify an explicit allowlist of redacted files`,
      });
      continue;
    }

    const candidateDirs = new Set(declaredDiagnosticDirs);
    for (const pattern of positivePatterns) {
      const expanded = normalizePosixPath(expandWorkflowVariables(pattern));
      if (/[*?[\]]/.test(expanded)) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must not use wildcard pattern "${pattern}"`,
        });
        continue;
      }

      if (expanded.split('/').some((segment) => segment === '.' || segment === '..')) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must not contain path traversal segments in "${pattern}"`,
        });
        continue;
      }

      const fileName = posix.basename(expanded);
      if (!ALLOWED_DIAGNOSTIC_SET.has(fileName)) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must allowlist only [${DIAGNOSTIC_ARTIFACT_ALLOWED_FILES.join(', ')}], got "${pattern}"`,
        });
        continue;
      }

      candidateDirs.add(posix.dirname(expanded));
    }

    for (const dir of candidateDirs) {
      const probeCandidates = [
        ...DIAGNOSTIC_ARTIFACT_ALLOWED_FILES.map((name) => `${dir}/${name}`),
        `${dir}/screencap.png`,
        `${dir}/screenshots/screencap.png`,
        `${dir}/unredacted.txt`,
      ];
      const resolved = resolveUploadArtifactFiles(step.pathPatterns, probeCandidates);
      const disallowed = resolved.filter(
        (item) => !ALLOWED_DIAGNOSTIC_SET.has(posix.basename(item)),
      );
      if (disallowed.length > 0) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" matched non-allowlisted file(s): ${disallowed.join(', ')}`,
        });
      }
    }
  }

  return violations;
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
    } else if (entry.isFile() && ACTION_MANIFEST_NAMES.has(entry.name)) {
      const fileResolved = await resolveContainedEntry(fullPath, {
        resolvedCwd,
        realCwd,
        violations,
        label: 'action manifest',
      });
      if (fileResolved?.stats.isFile()) {
        collected.push({ filePath: fileResolved.filePath, realPath: fileResolved.realPath });
      }
    } else if (entry.isSymbolicLink()) {
      const symlinkResolved = await resolveContainedEntry(fullPath, {
        resolvedCwd,
        realCwd,
        violations,
        label: ACTION_MANIFEST_NAMES.has(entry.name) ? 'action manifest' : 'action path',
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
      } else if (symlinkResolved.stats.isFile() && ACTION_MANIFEST_NAMES.has(entry.name)) {
        collected.push({
          filePath: symlinkResolved.filePath,
          realPath: symlinkResolved.realPath,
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
    () => YAML_FILE_PATTERN.test(targetPath) || ACTION_MANIFEST_NAMES.has(basename(targetPath)),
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
    });
    totalChecked += result.checkedCount;
    violations.push(...result.violations, ...auditDiagnosticArtifactUploads(content, displayPath));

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
