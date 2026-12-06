export const ALL_SCALAR_NODE_TYPES = new Set([
  'plain',
  'quoteSingle',
  'quoteDouble',
  'blockLiteral',
  'blockFolded',
]);
export const INLINE_SCALAR_NODE_TYPES = new Set(['plain', 'quoteSingle', 'quoteDouble']);
export const BLOCK_SCALAR_NODE_TYPES = new Set(['blockLiteral', 'blockFolded']);

export function getNodeLine(node, fallback = 1) {
  return node?.position?.start?.line ?? fallback;
}

export function isMappingNode(node) {
  return node?.type === 'mapping' || node?.type === 'flowMapping';
}

export function isSequenceNode(node) {
  return node?.type === 'sequence' || node?.type === 'flowSequence';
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
  if (INLINE_SCALAR_NODE_TYPES.has(node.type) && typeof node.value === 'string') {
    return node.value;
  }
  return null;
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
    if (!byKey.has(entry.keyName)) {
      byKey.set(entry.keyName, entry);
    }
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
