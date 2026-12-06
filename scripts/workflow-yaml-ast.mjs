export const ALL_SCALAR_NODE_TYPES = new Set([
  'plain',
  'quoteSingle',
  'quoteDouble',
  'blockLiteral',
  'blockFolded',
]);
export const INLINE_SCALAR_NODE_TYPES = new Set(['plain', 'quoteSingle', 'quoteDouble']);
export const BLOCK_SCALAR_NODE_TYPES = new Set(['blockLiteral', 'blockFolded']);

export const MIN_JOB_TIMEOUT_MINUTES = 1;
export const MAX_JOB_TIMEOUT_MINUTES = 360;

export function getNodeLine(node, fallback = 1) {
  return node?.position?.start?.line ?? fallback;
}

export function isMappingNode(node) {
  return node?.type === 'mapping' || node?.type === 'flowMapping';
}

export function isSequenceNode(node) {
  return node?.type === 'sequence' || node?.type === 'flowSequence';
}

export function isMultilineScalar(node) {
  if (!node) return false;
  if (BLOCK_SCALAR_NODE_TYPES.has(node.type)) return true;
  if (!INLINE_SCALAR_NODE_TYPES.has(node.type)) return false;
  if (typeof node.value === 'string' && /[\r\n]/.test(node.value)) return true;
  const startLine = node.position?.start?.line;
  const endLine = node.position?.end?.line;
  return startLine !== undefined && endLine !== undefined && startLine !== endLine;
}

export function buildAliasContext(
  documentNode,
  filePath = '<workflow>',
  violations = [],
  reportUnresolvedAliases = true,
) {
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
        if (reportUnresolvedAliases) {
          violations.push({
            filePath,
            line: getNodeLine(node),
            reason: `unresolved YAML alias "*${node.value}"`,
          });
        }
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

export function unwrapNode(node, aliasCtx) {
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

export function getKeyName(mappingKeyNode, aliasCtx) {
  const rawKey = mappingKeyNode?.children?.[0] ?? null;
  if (!rawKey) return null;
  const { node, invalidAlias } = unwrapNode(rawKey, aliasCtx);
  if (invalidAlias || !node) return null;
  if (ALL_SCALAR_NODE_TYPES.has(node.type) && typeof node.value === 'string') {
    return node.value;
  }
  return null;
}

export function auditDuplicateMappingKeys(
  documentNode,
  aliasCtx,
  filePath = '<workflow>',
  violations = [],
) {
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
  return violations;
}

export function collectMappingEntries(
  mapNode,
  aliasCtx,
  originLine = null,
  visitedMaps = new Set(),
) {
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

export function getEntryMap(entries) {
  const byKey = new Map();
  for (const entry of entries) {
    byKey.set(entry.keyName, entry);
  }
  return byKey;
}

export function getEntryLine(entry, fallback = 1) {
  return (
    entry?.originLine ??
    getNodeLine(
      entry?.keyWrapper,
      getNodeLine(entry?.valueWrapper, getNodeLine(entry?.itemNode, fallback)),
    )
  );
}

export function parseBoundedTimeoutMinutes(
  entry,
  aliasCtx,
  { min = MIN_JOB_TIMEOUT_MINUTES, max = MAX_JOB_TIMEOUT_MINUTES, fallbackLine = 1 } = {},
) {
  if (!entry) {
    return { ok: false, missing: true, invalidAlias: false, minutes: null, line: null };
  }

  const line = getEntryLine(entry, fallbackLine);
  const rawNode = entry.valueWrapper?.children?.[0] ?? null;
  if (!rawNode || isMultilineScalar(rawNode)) {
    return { ok: false, missing: false, invalidAlias: false, minutes: null, line };
  }

  const { node: resolvedNode, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (invalidAlias) {
    return { ok: false, missing: false, invalidAlias: true, minutes: null, line };
  }

  if (
    !resolvedNode ||
    isMultilineScalar(resolvedNode) ||
    resolvedNode.type !== 'plain' ||
    typeof resolvedNode.value !== 'string'
  ) {
    return { ok: false, missing: false, invalidAlias: false, minutes: null, line };
  }

  const trimmed = resolvedNode.value.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    return { ok: false, missing: false, invalidAlias: false, minutes: null, line };
  }

  const minutes = Number(trimmed);
  if (!Number.isSafeInteger(minutes) || minutes < min || minutes > max) {
    return { ok: false, missing: false, invalidAlias: false, minutes, line };
  }

  return { ok: true, missing: false, invalidAlias: false, minutes, line };
}

export function auditJobTimeoutMinutes(
  jobEntry,
  jobFields,
  aliasCtx,
  filePath = '<workflow>',
  violations = [],
  {
    jobLine = getEntryLine(jobEntry),
    min = MIN_JOB_TIMEOUT_MINUTES,
    max = MAX_JOB_TIMEOUT_MINUTES,
    invalidReason = null,
  } = {},
) {
  const hasRunsOn = jobFields.some((candidate) => candidate.keyName === 'runs-on');
  if (!hasRunsOn) {
    return violations;
  }

  const timeoutEntries = jobFields.filter((candidate) => candidate.keyName === 'timeout-minutes');
  if (timeoutEntries.length === 0) {
    violations.push({
      filePath,
      line: jobLine,
      reason: `job "${jobEntry.keyName}" must set an explicit integer timeout-minutes between ${min} and ${max}`,
    });
    return violations;
  }

  const resolvedInvalidReason =
    invalidReason ??
    `job "${jobEntry.keyName}" timeout-minutes must be an integer between ${min} and ${max}`;

  for (const timeoutEntry of timeoutEntries) {
    const parsed = parseBoundedTimeoutMinutes(timeoutEntry, aliasCtx, {
      min,
      max,
      fallbackLine: jobLine,
    });
    if (parsed.invalidAlias) continue;
    if (!parsed.ok) {
      violations.push({
        filePath,
        line: parsed.line ?? getEntryLine(timeoutEntry, jobLine),
        reason: resolvedInvalidReason,
      });
    }
  }

  return violations;
}
