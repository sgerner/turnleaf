export interface KavitaXPathTarget {
  spineIndex: number;
  contentXPath: string;
}

interface KavitaXPathMatch {
  fragment: number;
  content: string;
}

function matchKavitaXPath(xpath: string): KavitaXPathMatch | null {
  const match = xpath.match(/^\/{1,2}body\/DocFragment\[(\d+)]\/body(?<content>\/.*)?$/i);
  if (!match?.[1]) return null;
  return {
    fragment: Number(match[1]),
    content: match.groups?.content ?? '',
  };
}

const CFI_STEP_PATTERN = /^(\d+)(?:\[.*\])?$/;

export function parseCfiSpineIndex(cfi: string | null | undefined): number | null {
  const trimmed = cfi?.trim() ?? '';
  if (!trimmed.startsWith('epubcfi(/') || !trimmed.endsWith(')')) return null;
  const inner = trimmed.slice(8, -1);
  const bangIndex = inner.indexOf('!');
  if (bangIndex <= 0) return null;
  const base = inner.slice(0, bangIndex);
  if (!base.startsWith('/')) return null;
  const steps = base.slice(1).split('/');
  if (steps.length !== 2) return null;
  const spineStepMatch = CFI_STEP_PATTERN.exec(steps[0] ?? '');
  const itemStepMatch = CFI_STEP_PATTERN.exec(steps[1] ?? '');
  if (!spineStepMatch?.[1] || !itemStepMatch?.[1]) return null;
  const spineStep = Number(spineStepMatch[1]);
  const itemStep = Number(itemStepMatch[1]);
  if (
    !Number.isSafeInteger(spineStep) ||
    !Number.isSafeInteger(itemStep) ||
    spineStep < 2 ||
    spineStep % 2 !== 0 ||
    itemStep < 2 ||
    itemStep % 2 !== 0
  ) {
    return null;
  }
  return itemStep / 2 - 1;
}

export function parseKavitaXPath(xpath: string): KavitaXPathTarget | null {
  const match = matchKavitaXPath(xpath);
  if (!match || !Number.isInteger(match.fragment) || match.fragment < 1) return null;
  const content = match.content.replace(/\/+$/, '');
  return {
    spineIndex: match.fragment - 1,
    contentXPath: `/html/body${content}`,
  };
}

export function deriveLocatorSpineIndex(
  xpath: string | null | undefined,
  cfi: string | null | undefined,
): number | undefined {
  const trimmedXPath = xpath?.trim();
  if (trimmedXPath) {
    const parsed = parseKavitaXPath(trimmedXPath);
    if (parsed) return parsed.spineIndex;
  }
  const trimmedCfi = cfi?.trim();
  if (trimmedCfi) {
    const cfiSpineIndex = parseCfiSpineIndex(trimmedCfi);
    if (cfiSpineIndex !== null) return cfiSpineIndex;
  }
  return undefined;
}

export function kavitaXPathSteps(xpath: string): { tag: string; index: number }[] | null {
  const match = matchKavitaXPath(xpath);
  if (!match || match.fragment < 1) return null;
  const steps = [{ tag: 'DocFragment', index: match.fragment }];
  for (const part of match.content.split('/').filter(Boolean)) {
    const step = part.match(/^([A-Za-z0-9:_-]+)\[(\d+)]$/);
    if (!step?.[1] || !step[2] || Number(step[2]) < 1) return null;
    steps.push({ tag: step[1].toLowerCase(), index: Number(step[2]) });
  }
  return steps;
}

export function toKavitaXPath(contentXPath: string, spineIndex: number): string | null {
  if (!Number.isInteger(spineIndex) || spineIndex < 0) return null;
  const content = contentXPath
    .replace(/^\/?html(?:\[1])?\/body(?:\[1])?/i, '')
    .replace(/^\/?body(?:\[1])?/i, '');
  return `//body/DocFragment[${spineIndex + 1}]/body${content.startsWith('/') ? content : `/${content}`}`;
}

export function descopeKavitaXPath(xpath: string | null | undefined): string | null {
  const trimmed = xpath?.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const match = matchKavitaXPath(trimmed);
  if (!match) return trimmed;
  const content = match.content.replace(/\/+$/, '');
  return `//body${content}`;
}

// Kavita Web sends the spine index separately from a chapter-scoped body locator.
export function scopeKavitaXPath(
  xpath: string | null | undefined,
  pageNum: number | null | undefined,
  totalPages: number,
): string | null {
  if (!xpath) return null;
  if (matchKavitaXPath(xpath.trim())) return xpath;
  if (totalPages <= 0 || pageNum == null || !Number.isSafeInteger(pageNum) || pageNum < 0) {
    return xpath;
  }
  const spineIndex = totalPages === 1 && pageNum === 1 ? 0 : pageNum;
  if (spineIndex >= totalPages) {
    return xpath;
  }
  const body = xpath.trim().match(/^\/{1,2}(?:html(?:\[1\])?\/)?body(?:\[1\])?(?<content>\/.*)?$/i);
  if (!body) return xpath;
  const tail = (body.groups?.content ?? '').replace(/\/text\(\)(?:\[1\])?(?:\.\d+)?$/i, '');
  const steps: string[] = [];
  for (const part of tail.split('/').slice(1)) {
    const match = part.match(/^([A-Za-z0-9:_-]+)(?:\[([1-9]\d*)\])?$/);
    if (!match || !Number.isSafeInteger(Number(match[2] ?? 1))) return xpath;
    steps.push(`${match[1]}[${match[2] ?? 1}]`);
  }
  return toKavitaXPath(`/html/body${steps.length > 0 ? '/' + steps.join('/') : ''}`, spineIndex);
}

export function resolveContentXPath(document: Document, xpath: string): Element | null {
  const parts = xpath
    .replace(/^\/html(?:\[1])?\/body(?:\[1])?/i, '')
    .split('/')
    .filter(Boolean);
  let current: Element | null =
    [...document.documentElement.children].find((element) => element.localName === 'body') ?? null;
  if (!current) return null;

  for (const part of parts) {
    const match = part.match(/^([A-Za-z0-9:_-]+)\[(\d+)]$/);
    if (!match?.[1] || !match[2]) return null;
    const name = match[1].toLowerCase();
    const index = Number(match[2]) - 1;
    const matches: Element[] = [...current.children].filter(
      (element) => element.localName.toLowerCase() === name,
    );
    current = matches[index] ?? null;
    if (!current) return null;
  }
  return current;
}
