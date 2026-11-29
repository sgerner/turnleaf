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

function parseContentXPathSteps(contentPath: string): { tag: string; index: number }[] | null {
  const trimmed = contentPath.replace(/\/+$/, '');
  if (!trimmed) return [];
  if (!trimmed.startsWith('/')) return null;

  const rawParts = trimmed.slice(1).split('/');
  const steps: { tag: string; index: number }[] = [];

  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i];
    if (!part) return null;

    const textMatch = part.match(/^text\(\)(?:\[(\d+)])?$/i);
    if (textMatch) {
      if (i !== rawParts.length - 1) return null;
      const index = textMatch[1] !== undefined ? Number(textMatch[1]) : 1;
      if (!Number.isInteger(index) || index < 1) return null;
      steps.push({ tag: 'text()', index });
      continue;
    }

    const elementMatch = part.match(/^([A-Za-z0-9:_-]+)(?:\[(\d+)])?$/);
    if (!elementMatch?.[1]) return null;
    const index = elementMatch[2] !== undefined ? Number(elementMatch[2]) : 1;
    if (!Number.isInteger(index) || index < 1) return null;
    steps.push({ tag: elementMatch[1].toLowerCase(), index });
  }

  return steps;
}

export function parseKavitaXPath(xpath: string): KavitaXPathTarget | null {
  const match = matchKavitaXPath(xpath);
  if (!match || !Number.isInteger(match.fragment) || match.fragment < 1) return null;
  if (!parseContentXPathSteps(match.content)) return null;
  const content = match.content.replace(/\/+$/, '');
  return {
    spineIndex: match.fragment - 1,
    contentXPath: `/html/body${content}`,
  };
}

export function kavitaXPathSteps(xpath: string): { tag: string; index: number }[] | null {
  const match = matchKavitaXPath(xpath);
  if (!match || !Number.isInteger(match.fragment) || match.fragment < 1) return null;
  const contentSteps = parseContentXPathSteps(match.content);
  if (!contentSteps) return null;
  return [{ tag: 'DocFragment', index: match.fragment }, ...contentSteps];
}

export function toKavitaXPath(contentXPath: string, spineIndex: number): string | null {
  if (!Number.isInteger(spineIndex) || spineIndex < 0) return null;
  const content = contentXPath
    .replace(/^\/?html(?:\[1])?\/body(?:\[1])?/i, '')
    .replace(/^\/?body(?:\[1])?/i, '')
    .replace(/\/+$/, '');
  const suffix = content ? (content.startsWith('/') ? content : `/${content}`) : '';
  return `//body/DocFragment[${spineIndex + 1}]/body${suffix}`;
}

export type ResolvedContentXPathNode = Element | (Text & { readonly localName?: undefined });

export function resolveContentXPath(
  document: Document,
  xpath: string,
): ResolvedContentXPathNode | null {
  const rootMatch = xpath.match(/^\/html(?:\[1])?\/body(?:\[1])?(?<content>\/.*)?$/i);
  if (!rootMatch) return null;
  const steps = parseContentXPathSteps(rootMatch.groups?.content ?? '');
  if (!steps) return null;

  let current: Element | null =
    [...document.documentElement.children].find(
      (element) => element.localName.toLowerCase() === 'body',
    ) ?? null;
  if (!current) return null;

  for (const step of steps) {
    if (step.tag === 'text()') {
      const textNodes = [...current.childNodes].filter(
        (child): child is Text => child.nodeType === 3,
      );
      return textNodes[step.index - 1] ?? null;
    }
    const matches: Element[] = [...current.children].filter(
      (element) => element.localName.toLowerCase() === step.tag,
    );
    current = matches[step.index - 1] ?? null;
    if (!current) return null;
  }
  return current;
}
