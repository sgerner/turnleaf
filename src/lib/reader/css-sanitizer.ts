export type EpubReferenceKind = 'link' | 'media' | 'resource' | 'stylesheet';

const ABORTED_SPINE_SANITIZE = 'TurnleafSpineSanitizeAborted';

export function createAbortedSpineSanitizeError(): Error {
  const error = new Error('EPUB chapter sanitization aborted before serialization.');
  error.name = ABORTED_SPINE_SANITIZE;
  return error;
}

export function isAbortedSpineSanitizeError(error: unknown): boolean {
  return error instanceof Error && error.name === ABORTED_SPINE_SANITIZE;
}

export const MAX_STYLESHEET_IMPORT_DEPTH = 4;
export const MAX_STYLESHEET_IMPORT_COUNT = 16;
export const MAX_CSS_INPUT_LENGTH = 512 * 1024;
export const MAX_CSS_FUNCTION_DEPTH = 32;
export const MAX_CSS_TOKEN_BUDGET = 200_000;
export const MAX_CSS_DATA_URI_LENGTH = MAX_CSS_INPUT_LENGTH * 3 + 128;

export const SAFE_DATA_IMAGE =
  /^data:image\/(?:gif|jpe?g|png|webp|avif);base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_FONT =
  /^data:(?:font\/(?:woff2?|ttf|otf|sfnt|collection|opentype|truetype)|application\/(?:font-woff2?|font-sfnt|vnd\.ms-opentype|x-font-(?:ttf|truetype|opentype|otf|woff)))(?:;charset=[a-z0-9._-]+)?;base64,[a-z0-9+/=\t\r\n ]+$/i;
const SAFE_DATA_MEDIA =
  /^data:(?:audio\/(?:aac|flac|mp3|mp4|mpeg|ogg|opus|vorbis|wav|wave|webm|x-aac|x-aiff|x-flac|x-m4a|x-pn-wav|x-wav|vnd\.wave)|video\/(?:mp4|ogg|quicktime|webm|x-m4v));base64,[a-z0-9+/=\t\r\n ]+$/i;
export const SAFE_DATA_STYLESHEET = /^data:text\/css(?:;charset=[^;,\r\n]+)?(?:;base64)?,/i;
const BASE64_PAYLOAD = /^[a-z0-9+/=\t\r\n ]*$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const UNSAFE_CSS_CONTROL_CHARACTER = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex
const CSS_REQUIRES_TOKENIZATION = /[@(<>\\\u0000-\u0008\u000b-\u001f\u007f]|\/\*/;

const AUTHOR_COLOR_PROPERTIES = new Set([
  'color',
  'background',
  'background-color',
  'background-image',
  'border',
  'border-color',
  'border-top',
  'border-right',
  'border-bottom',
  'border-left',
  'border-top-color',
  'border-right-color',
  'border-bottom-color',
  'border-left-color',
  'border-block',
  'border-block-start',
  'border-block-end',
  'border-block-color',
  'border-block-start-color',
  'border-block-end-color',
  'border-inline',
  'border-inline-start',
  'border-inline-end',
  'border-inline-color',
  'border-inline-start-color',
  'border-inline-end-color',
  'column-rule',
  'column-rule-color',
  '-webkit-column-rule',
  '-webkit-column-rule-color',
]);

export function isSameOriginBlobUrl(value: string, baseURI?: string): boolean {
  if (!value.toLowerCase().startsWith('blob:')) return false;
  const inner = value.slice(5).trim();
  if (inner.toLowerCase().startsWith('nodedata:')) return true;
  try {
    const innerUrl = new URL(inner);
    const normalizedBase = baseURI?.toLowerCase().startsWith('blob:') ? baseURI.slice(5) : baseURI;
    const reference =
      normalizedBase &&
      !normalizedBase.startsWith('about:') &&
      !normalizedBase.toLowerCase().startsWith('nodedata:')
        ? new URL(normalizedBase)
        : typeof window !== 'undefined'
          ? new URL(window.location.href)
          : null;
    if (['capacitor:', 'ionic:', 'file:'].includes(innerUrl.protocol)) {
      return reference
        ? innerUrl.protocol === reference.protocol && innerUrl.host === reference.host
        : ['localhost', ''].includes(innerUrl.hostname);
    }
    if (!['http:', 'https:'].includes(innerUrl.protocol)) return false;
    if (reference && reference.origin !== 'null' && innerUrl.origin === reference.origin) {
      return true;
    }
    return ['localhost', '127.0.0.1', '[::1]'].includes(innerUrl.hostname);
  } catch {
    return false;
  }
}

function hasUnsafeControl(value: string): boolean {
  return UNSAFE_CONTROL_CHARACTER.test(value);
}

export function decodedReference(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed || hasUnsafeControl(trimmed)) return null;
  if (!trimmed.includes('%')) return trimmed;
  try {
    const decoded = decodeURIComponent(trimmed).trim();
    return hasUnsafeControl(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

export function decodeDataStylesheet(value: string): string | null {
  const trimmed = value.trim();
  if (trimmed.length > MAX_CSS_DATA_URI_LENGTH || !SAFE_DATA_STYLESHEET.test(trimmed)) {
    return null;
  }
  const separator = trimmed.indexOf(',');
  const metadata = trimmed.slice(0, separator).toLowerCase();
  const body = trimmed.slice(separator + 1);
  try {
    if (metadata.endsWith(';base64')) {
      if (!BASE64_PAYLOAD.test(body)) return null;
      const decoded = atob(body.replace(/[\t\r\n ]+/g, ''));
      return UNSAFE_CSS_CONTROL_CHARACTER.test(decoded) ? null : decoded;
    }
    if (hasUnsafeControl(body)) return null;
    const decoded = decodeURIComponent(body);
    return UNSAFE_CSS_CONTROL_CHARACTER.test(decoded) ? null : decoded;
  } catch {
    return null;
  }
}

export function isSafeEpubReference(
  value: string,
  kind: EpubReferenceKind,
  baseURI?: string | undefined,
): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (/^data:/i.test(trimmed)) {
    if (kind === 'resource') {
      return SAFE_DATA_IMAGE.test(trimmed) || SAFE_DATA_FONT.test(trimmed);
    }
    if (kind === 'media') {
      return SAFE_DATA_MEDIA.test(trimmed);
    }
    return kind === 'stylesheet' && decodeDataStylesheet(trimmed) !== null;
  }
  const decoded = decodedReference(trimmed);
  if (!decoded) return false;
  if (decoded.startsWith('#')) return true;
  if (kind !== 'link' && decoded.toLowerCase().startsWith('blob:')) {
    return isSameOriginBlobUrl(decoded, baseURI);
  }
  if (/^[a-z][a-z\d+.-]*:/i.test(decoded)) return false;
  if (decoded.startsWith('/') || decoded.startsWith('\\')) return false;
  return true;
}

export const REWRITABLE_DOM_ASSET_ATTRIBUTES = new Set([
  'background',
  'data',
  'href',
  'poster',
  'src',
  'xlink:href',
]);

export function sanitizeSrcset(
  value: string,
  baseURI?: string | undefined,
  rewriteUrl?: ((url: string) => string) | undefined,
): string | null {
  const candidates = value
    .split(',')
    .map((candidate) => candidate.trim())
    .filter(Boolean)
    .map((candidate) => {
      const match = candidate.match(/^(\S+)(?:\s+(.+))?$/);
      if (!match?.[1] || !isSafeEpubReference(match[1], 'resource', baseURI)) return null;
      const resolvedUrl = rewriteUrl ? rewriteUrl(match[1]) : match[1];
      if (!isSafeEpubReference(resolvedUrl, 'resource', baseURI)) return null;
      return match[2] ? `${resolvedUrl} ${match[2]}` : resolvedUrl;
    })
    .filter((candidate): candidate is string => candidate !== null);
  return candidates.length ? candidates.join(', ') : null;
}

type CssTokenType =
  | 'at-keyword'
  | 'bad-string'
  | 'bad-url'
  | 'brace-close'
  | 'brace-open'
  | 'cdc'
  | 'cdo'
  | 'comma'
  | 'comment'
  | 'function'
  | 'ident'
  | 'other'
  | 'paren-close'
  | 'paren-open'
  | 'semicolon'
  | 'string'
  | 'url'
  | 'whitespace';

interface CssToken {
  type: CssTokenType;
  value: string;
  raw: string;
}

function preprocessCssInput(raw: string): string {
  return raw.replace(/\r\n|\r|\f/g, '\n').replaceAll('\0', '\uFFFD');
}

function isCssWhitespace(character: string | undefined): boolean {
  return character === ' ' || character === '\t' || character === '\n';
}

function isHexDigitCode(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x46) ||
    (code >= 0x61 && code <= 0x66)
  );
}

function isIdentStartCode(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code >= 0x80
  );
}

function isIdentCode(code: number): boolean {
  return isIdentStartCode(code) || (code >= 0x30 && code <= 0x39) || code === 0x2d;
}

function isNonPrintableCssCode(code: number): boolean {
  return code <= 0x08 || code === 0x0b || (code >= 0x0e && code <= 0x1f) || code === 0x7f;
}

function isValidCssEscape(input: string, index: number): boolean {
  return input[index] === '\\' && input[index + 1] !== '\n';
}

function wouldStartCssIdent(input: string, index: number): boolean {
  if (index >= input.length) return false;
  const first = input.charCodeAt(index);
  if (first === 0x2d) {
    if (index + 1 >= input.length) return false;
    const second = input.charCodeAt(index + 1);
    return isIdentStartCode(second) || second === 0x2d || isValidCssEscape(input, index + 1);
  }
  if (isIdentStartCode(first)) return true;
  if (first === 0x5c) return isValidCssEscape(input, index);
  return false;
}

function consumeCssEscapedCodePoint(
  input: string,
  slashIndex: number,
): { value: string; next: number } {
  let cursor = slashIndex + 1;
  if (cursor >= input.length) return { value: '\uFFFD', next: cursor };
  const firstCode = input.charCodeAt(cursor);
  if (isHexDigitCode(firstCode)) {
    let hexEnd = cursor + 1;
    while (
      hexEnd < input.length &&
      hexEnd - cursor < 6 &&
      isHexDigitCode(input.charCodeAt(hexEnd))
    ) {
      hexEnd += 1;
    }
    const codePoint = Number.parseInt(input.slice(cursor, hexEnd), 16);
    cursor = hexEnd;
    if (isCssWhitespace(input[cursor])) cursor += 1;
    if (
      !Number.isFinite(codePoint) ||
      codePoint === 0 ||
      (codePoint >= 0xd800 && codePoint <= 0xdfff) ||
      codePoint > 0x10ffff
    ) {
      return { value: '\uFFFD', next: cursor };
    }
    return { value: String.fromCodePoint(codePoint), next: cursor };
  }
  const codePoint = input.codePointAt(cursor)!;
  const step = codePoint > 0xffff ? 2 : 1;
  return { value: String.fromCodePoint(codePoint), next: cursor + step };
}

function consumeCssIdentSequence(
  input: string,
  startIndex: number,
): { value: string; next: number } {
  let cursor = startIndex;
  let value = '';
  while (cursor < input.length) {
    if (isValidCssEscape(input, cursor)) {
      const escaped = consumeCssEscapedCodePoint(input, cursor);
      value += escaped.value;
      cursor = escaped.next;
      continue;
    }
    const codePoint = input.codePointAt(cursor)!;
    if (!isIdentCode(codePoint)) break;
    value += String.fromCodePoint(codePoint);
    cursor += codePoint > 0xffff ? 2 : 1;
  }
  return { value, next: cursor };
}

function consumeCssStringToken(
  input: string,
  quoteIndex: number,
): { token: CssToken; next: number } {
  const quote = input[quoteIndex]!;
  let cursor = quoteIndex + 1;
  let value = '';
  while (cursor < input.length) {
    const ch = input[cursor]!;
    if (ch === quote) {
      cursor += 1;
      return {
        token: { type: 'string', value, raw: input.slice(quoteIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\n') {
      return {
        token: { type: 'bad-string', value: '', raw: input.slice(quoteIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\\') {
      if (cursor + 1 >= input.length) {
        cursor += 1;
        break;
      }
      if (input[cursor + 1] === '\n') {
        cursor += 2;
        continue;
      }
      const escaped = consumeCssEscapedCodePoint(input, cursor);
      value += escaped.value;
      cursor = escaped.next;
      continue;
    }
    value += ch;
    cursor += 1;
  }
  return {
    token: { type: 'string', value, raw: input.slice(quoteIndex, cursor) },
    next: cursor,
  };
}

function consumeBadCssUrlRemnants(input: string, startIndex: number): number {
  let cursor = startIndex;
  while (cursor < input.length) {
    if (isValidCssEscape(input, cursor)) {
      cursor = consumeCssEscapedCodePoint(input, cursor).next;
    } else if (input[cursor] === ')') {
      return cursor + 1;
    } else {
      cursor += 1;
    }
  }
  return cursor;
}

function consumeCssUrlToken(
  input: string,
  afterOpenParenIndex: number,
  tokenStartIndex: number,
): { token: CssToken; next: number } {
  let cursor = afterOpenParenIndex;
  while (cursor < input.length && isCssWhitespace(input[cursor])) cursor += 1;
  let value = '';
  while (cursor < input.length) {
    const ch = input[cursor]!;
    const code = input.charCodeAt(cursor);
    if (ch === ')') {
      cursor += 1;
      return {
        token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (isCssWhitespace(ch)) {
      while (cursor < input.length && isCssWhitespace(input[cursor])) cursor += 1;
      if (cursor >= input.length) {
        return {
          token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
          next: cursor,
        };
      }
      if (input[cursor] === ')') {
        cursor += 1;
        return {
          token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
          next: cursor,
        };
      }
      cursor = consumeBadCssUrlRemnants(input, cursor);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '"' || ch === "'" || ch === '(' || isNonPrintableCssCode(code)) {
      cursor = consumeBadCssUrlRemnants(input, cursor + 1);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    if (ch === '\\') {
      if (isValidCssEscape(input, cursor)) {
        const escaped = consumeCssEscapedCodePoint(input, cursor);
        value += escaped.value;
        cursor = escaped.next;
        continue;
      }
      cursor = consumeBadCssUrlRemnants(input, cursor + 1);
      return {
        token: { type: 'bad-url', value: '', raw: input.slice(tokenStartIndex, cursor) },
        next: cursor,
      };
    }
    value += ch;
    cursor += 1;
  }
  return {
    token: { type: 'url', value, raw: input.slice(tokenStartIndex, cursor) },
    next: cursor,
  };
}

/**
 * Tokenizes CSS per W3C CSS Syntax Module Level 3 (§3.3 + §4) so escaped function names
 * (`\75 rl`), escaped at-keywords (`@\69 mport`), escaped URL schemes (`ht\74ps\3a //`),
 * string line continuations, and string vs. comment boundaries are normalized before
 * applying the EPUB resource allowlist.
 */
function tokenizeCss(
  rawInput: string,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): CssToken[] {
  consumeCssInputBudget(rawInput, budget);
  const input = preprocessCssInput(rawInput);
  const tokens: CssToken[] = [];
  let cursor = 0;

  while (cursor < input.length) {
    consumeCssWorkBudget(budget);
    const ch = input[cursor]!;
    if (ch === '/' && input[cursor + 1] === '*') {
      const closeIndex = input.indexOf('*/', cursor + 2);
      const next = closeIndex === -1 ? input.length : closeIndex + 2;
      tokens.push({ type: 'comment', value: '', raw: input.slice(cursor, next) });
      cursor = next;
      continue;
    }
    if (isCssWhitespace(ch)) {
      let next = cursor + 1;
      while (next < input.length && isCssWhitespace(input[next])) next += 1;
      const raw = input.slice(cursor, next);
      tokens.push({ type: 'whitespace', value: raw, raw });
      cursor = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const parsed = consumeCssStringToken(input, cursor);
      tokens.push(parsed.token);
      cursor = parsed.next;
      continue;
    }
    if (ch === '<' && input.startsWith('<!--', cursor)) {
      tokens.push({ type: 'cdo', value: '<!--', raw: '<!--' });
      cursor += 4;
      continue;
    }
    if (ch === '-' && (input.startsWith('-->', cursor) || input.startsWith('--!>', cursor))) {
      const length = input[cursor + 2] === '!' ? 4 : 3;
      const raw = input.slice(cursor, cursor + length);
      tokens.push({ type: 'cdc', value: raw, raw });
      cursor += length;
      continue;
    }
    if (ch === '@' && wouldStartCssIdent(input, cursor + 1)) {
      const ident = consumeCssIdentSequence(input, cursor + 1);
      tokens.push({
        type: 'at-keyword',
        value: ident.value,
        raw: input.slice(cursor, ident.next),
      });
      cursor = ident.next;
      continue;
    }
    if (wouldStartCssIdent(input, cursor)) {
      const ident = consumeCssIdentSequence(input, cursor);
      if (input[ident.next] === '(') {
        const afterParen = ident.next + 1;
        if (ident.value.toLowerCase() === 'url') {
          let peek = afterParen;
          while (peek < input.length && isCssWhitespace(input[peek])) peek += 1;
          const nextChar = input[peek];
          if (nextChar !== '"' && nextChar !== "'") {
            const urlResult = consumeCssUrlToken(input, afterParen, cursor);
            tokens.push(urlResult.token);
            cursor = urlResult.next;
            continue;
          }
        }
        tokens.push({
          type: 'function',
          value: ident.value,
          raw: input.slice(cursor, afterParen),
        });
        cursor = afterParen;
        continue;
      }
      tokens.push({ type: 'ident', value: ident.value, raw: input.slice(cursor, ident.next) });
      cursor = ident.next;
      continue;
    }
    if (ch === '#') {
      let next = cursor + 1;
      while (next < input.length) {
        if (isValidCssEscape(input, next)) {
          next = consumeCssEscapedCodePoint(input, next).next;
        } else if (isIdentCode(input.codePointAt(next)!)) {
          next += input.codePointAt(next)! > 0xffff ? 2 : 1;
        } else {
          break;
        }
      }
      const raw = input.slice(cursor, next);
      tokens.push({ type: 'other', value: raw, raw });
      cursor = next;
      continue;
    }
    const singleType: CssTokenType =
      ch === '('
        ? 'paren-open'
        : ch === ')'
          ? 'paren-close'
          : ch === '{'
            ? 'brace-open'
            : ch === '}'
              ? 'brace-close'
              : ch === ';'
                ? 'semicolon'
                : ch === ','
                  ? 'comma'
                  : 'other';
    tokens.push({ type: singleType, value: ch, raw: ch });
    cursor += 1;
  }

  return tokens;
}

function escapeCssString(value: string): string {
  let escaped = '';
  for (const character of value) {
    const code = character.charCodeAt(0);
    if (character === '\\' || character === '"') {
      escaped += `\\${character}`;
    } else if (character === '<') {
      escaped += '\\3c ';
    } else if (code <= 0x1f || code === 0x7f) {
      escaped += `\\${code.toString(16)} `;
    } else {
      escaped += character;
    }
  }
  return escaped;
}

function isCssTrivia(token: CssToken | undefined): boolean {
  return token?.type === 'whitespace' || token?.type === 'comment';
}

export class CssComplexityLimitError extends Error {
  constructor() {
    super('CSS complexity limit exceeded.');
    this.name = 'CssComplexityLimitError';
  }
}

export interface CssSanitizeBudget {
  chars: number;
  steps: number;
  imports: number;
}

export function createCssSanitizeBudget(): CssSanitizeBudget {
  return { chars: 0, steps: 0, imports: 0 };
}

function consumeCssInputBudget(rawInput: string, budget: CssSanitizeBudget): void {
  if (rawInput.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  budget.chars += rawInput.length;
  if (budget.chars > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
}

function consumeCssWorkBudget(budget: CssSanitizeBudget, count = 1): void {
  budget.steps += count;
  if (budget.steps > MAX_CSS_TOKEN_BUDGET) {
    throw new CssComplexityLimitError();
  }
}

function consumeCssImportBudget(budget: CssSanitizeBudget, nextDepth: number): void {
  if (nextDepth > MAX_STYLESHEET_IMPORT_DEPTH) {
    throw new CssComplexityLimitError();
  }
  budget.imports += 1;
  if (budget.imports > MAX_STYLESHEET_IMPORT_COUNT) {
    throw new CssComplexityLimitError();
  }
}

function precomputeBalancedParens(
  tokens: readonly CssToken[],
  budget: CssSanitizeBudget,
): Int32Array {
  consumeCssWorkBudget(budget, tokens.length);
  const closeIndices = new Int32Array(tokens.length);
  closeIndices.fill(-1);
  const openStack: number[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type === 'function' || token.type === 'paren-open') {
      if (openStack.length >= MAX_CSS_FUNCTION_DEPTH) {
        throw new CssComplexityLimitError();
      }
      openStack.push(index);
    } else if (token.type === 'paren-close' && openStack.length > 0) {
      const openIndex = openStack.pop()!;
      closeIndices[openIndex] = index;
    }
  }

  for (const unclosedIndex of openStack) {
    closeIndices[unclosedIndex] = tokens.length;
  }

  return closeIndices;
}

interface ParsedCssImport {
  target: string | null;
  mediaStart: number;
  mediaEnd: number;
  hasBlock: boolean;
  next: number;
}

function consumeCssImportStatement(
  tokens: readonly CssToken[],
  atIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
): ParsedCssImport {
  const preludeStart = atIndex + 1;
  let preludeEnd = preludeStart;
  let cursor = preludeStart;
  let parenDepth = 0;
  let hasBlock = false;

  while (cursor < endIndex) {
    const current = tokens[cursor]!;
    if (parenDepth === 0) {
      if (current.type === 'semicolon') {
        preludeEnd = cursor;
        cursor += 1;
        break;
      }
      if (current.type === 'brace-close') {
        preludeEnd = cursor;
        break;
      }
      if (current.type === 'brace-open') {
        hasBlock = true;
        let braceDepth = 1;
        cursor += 1;
        while (cursor < endIndex && braceDepth > 0) {
          if (tokens[cursor]!.type === 'brace-open') braceDepth += 1;
          else if (tokens[cursor]!.type === 'brace-close') braceDepth -= 1;
          cursor += 1;
        }
        break;
      }
    }
    if (current.type === 'function' || current.type === 'paren-open') parenDepth += 1;
    else if (current.type === 'paren-close' && parenDepth > 0) parenDepth -= 1;
    cursor += 1;
    preludeEnd = cursor;
  }

  if (hasBlock) {
    return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: true, next: cursor };
  }

  let p = preludeStart;
  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  const first = p < preludeEnd ? tokens[p] : undefined;
  let target: string;
  if (first?.type === 'string' || first?.type === 'url') {
    target = first.value;
    p += 1;
  } else if (first?.type === 'function' && first.value.toLowerCase() === 'url') {
    const closeIdx = closeIndices[p]!;
    const innerEnd = Math.min(closeIdx, preludeEnd);
    let significant: CssToken | undefined;
    let significantCount = 0;
    for (let k = p + 1; k < innerEnd; k += 1) {
      const entry = tokens[k]!;
      if (!isCssTrivia(entry)) {
        significant = entry;
        significantCount += 1;
      }
    }
    if (significantCount === 1 && significant?.type === 'string') {
      target = significant.value;
      p = closeIdx < preludeEnd ? closeIdx + 1 : preludeEnd;
    } else {
      return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
    }
  } else {
    return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
  }

  while (p < preludeEnd && isCssTrivia(tokens[p])) p += 1;
  for (let m = p; m < preludeEnd; m += 1) {
    const token = tokens[m]!;
    if (token.type === 'bad-string' || token.type === 'bad-url' || token.type === 'at-keyword') {
      return { target: null, mediaStart: 0, mediaEnd: 0, hasBlock: false, next: cursor };
    }
  }

  return { target, mediaStart: p, mediaEnd: preludeEnd, hasBlock: false, next: cursor };
}

export type CssResourceResolver = (reference: string) => string | null;

export function normalizeCssDataUri(trimmed: string): string {
  const comma = trimmed.indexOf(',');
  if (comma < 0) return trimmed;
  return `${trimmed.slice(0, comma + 1)}${trimmed.slice(comma + 1).replace(/[\t\r\n ]+/g, '')}`;
}

export function defaultCssResourceResolver(
  reference: string,
  baseURI?: string | undefined,
): string | null {
  if (!isSafeEpubReference(reference, 'resource', baseURI)) return null;
  const trimmed = reference.trim();
  if (/^data:/i.test(trimmed)) return normalizeCssDataUri(trimmed);
  return decodedReference(trimmed);
}

function sanitizeImageSetTokenRange(
  fnName: string,
  tokens: readonly CssToken[],
  startIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  functionDepth: number,
  importDepth: number,
  budget: CssSanitizeBudget,
): string {
  if (functionDepth > MAX_CSS_FUNCTION_DEPTH) {
    throw new CssComplexityLimitError();
  }
  const groupRanges: Array<[number, number]> = [];
  let groupStart = startIndex;
  let depth = 0;
  for (let idx = startIndex; idx < endIndex; idx += 1) {
    const token = tokens[idx]!;
    if (depth === 0 && token.type === 'comma') {
      groupRanges.push([groupStart, idx]);
      groupStart = idx + 1;
      continue;
    }
    if (token.type === 'function' || token.type === 'paren-open') depth += 1;
    else if (token.type === 'paren-close' && depth > 0) depth -= 1;
  }
  groupRanges.push([groupStart, endIndex]);

  const safeCandidates: string[] = [];
  for (const [rangeStart, rangeEnd] of groupRanges) {
    let idx = rangeStart;
    while (idx < rangeEnd && isCssTrivia(tokens[idx])) idx += 1;
    const head = idx < rangeEnd ? tokens[idx] : undefined;
    if (!head) continue;
    if (head.type === 'string') {
      const resolved = resolveResource(head.value);
      if (!resolved) continue;
      const rest = sanitizeCssTokenRange(
        tokens,
        idx + 1,
        rangeEnd,
        closeIndices,
        baseURI,
        resolveResource,
        functionDepth,
        importDepth,
        budget,
      ).trim();
      const normalizedUrl = `url("${escapeCssString(resolved)}")`;
      safeCandidates.push(rest ? `${normalizedUrl} ${rest}` : normalizedUrl);
      continue;
    }
    const sanitizedGroup = sanitizeCssTokenRange(
      tokens,
      idx,
      rangeEnd,
      closeIndices,
      baseURI,
      resolveResource,
      functionDepth,
      importDepth,
      budget,
    ).trim();
    if (!sanitizedGroup || /^none(?:\s|$)/i.test(sanitizedGroup)) continue;
    safeCandidates.push(sanitizedGroup);
  }

  return safeCandidates.length > 0 ? `${fnName}(${safeCandidates.join(', ')})` : 'none';
}

function sanitizeCssTokenRange(
  tokens: readonly CssToken[],
  startIndex: number,
  endIndex: number,
  closeIndices: Int32Array,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  functionDepth: number,
  importDepth: number,
  budget: CssSanitizeBudget,
): string {
  if (functionDepth > MAX_CSS_FUNCTION_DEPTH) {
    throw new CssComplexityLimitError();
  }
  let output = '';
  let index = startIndex;

  while (index < endIndex) {
    consumeCssWorkBudget(budget);
    const token = tokens[index]!;
    if (token.type === 'comment' || token.type === 'cdo' || token.type === 'cdc') {
      output += ' ';
      index += 1;
      continue;
    }
    if (token.type === 'bad-url') {
      output += 'none';
      index += 1;
      continue;
    }
    if (token.type === 'bad-string') {
      output += '""';
      index += 1;
      continue;
    }
    if (token.type === 'string') {
      output += `"${escapeCssString(token.value)}"`;
      index += 1;
      continue;
    }
    if (token.type === 'url') {
      const resolved = resolveResource(token.value);
      output += resolved ? `url("${escapeCssString(resolved)}")` : 'none';
      index += 1;
      continue;
    }
    if (token.type === 'at-keyword' && token.value.toLowerCase() === 'import') {
      const parsed = consumeCssImportStatement(tokens, index, endIndex, closeIndices);
      index = parsed.next;
      const rawTarget = parsed.target;
      const trimmedTarget = rawTarget?.trim() ?? '';
      if (
        trimmedTarget &&
        SAFE_DATA_STYLESHEET.test(trimmedTarget) &&
        trimmedTarget.length > MAX_CSS_DATA_URI_LENGTH
      ) {
        throw new CssComplexityLimitError();
      }
      if (rawTarget !== null && isSafeEpubReference(rawTarget, 'stylesheet', baseURI)) {
        const nextImportDepth = importDepth + 1;
        consumeCssImportBudget(budget, nextImportDepth);
        const media =
          parsed.mediaStart < parsed.mediaEnd
            ? sanitizeCssTokenRange(
                tokens,
                parsed.mediaStart,
                parsed.mediaEnd,
                closeIndices,
                baseURI,
                resolveResource,
                functionDepth,
                nextImportDepth,
                budget,
              ).trim()
            : '';
        if (/^data:/i.test(trimmedTarget)) {
          const embedded = decodeDataStylesheet(rawTarget);
          const sanitizedEmbedded =
            embedded !== null
              ? sanitizePlainOrTokenizedCss(
                  embedded,
                  baseURI,
                  resolveResource,
                  false,
                  budget,
                  nextImportDepth,
                ).trim()
              : '';
          if (sanitizedEmbedded) {
            output += media ? `@media ${media} {\n${sanitizedEmbedded}\n}` : sanitizedEmbedded;
          }
        } else {
          const safeImport = decodedReference(rawTarget);
          if (safeImport) {
            output += `@import "${escapeCssString(safeImport)}"${media ? ` ${media}` : ''};`;
          }
        }
      }
      continue;
    }
    if (token.type === 'function') {
      const fnName = token.value.toLowerCase();
      const closeIdx = closeIndices[index]!;
      const innerStart = index + 1;
      const innerEnd = Math.min(closeIdx, endIndex);
      index = closeIdx < endIndex ? closeIdx + 1 : endIndex;
      if (fnName === 'url' || fnName === 'src') {
        let significant: CssToken | undefined;
        let significantCount = 0;
        for (let k = innerStart; k < innerEnd; k += 1) {
          const entry = tokens[k]!;
          if (!isCssTrivia(entry)) {
            significant = entry;
            significantCount += 1;
          }
        }
        if (significantCount === 1 && significant?.type === 'string') {
          const resolved = resolveResource(significant.value);
          output += resolved ? `url("${escapeCssString(resolved)}")` : 'none';
        } else {
          output += 'none';
        }
        continue;
      }
      if (fnName === 'image-set' || fnName === '-webkit-image-set') {
        output += sanitizeImageSetTokenRange(
          fnName,
          tokens,
          innerStart,
          innerEnd,
          closeIndices,
          baseURI,
          resolveResource,
          functionDepth + 1,
          importDepth,
          budget,
        );
        continue;
      }
      if (fnName === 'expression') {
        output += 'none';
        continue;
      }
      const sanitizedInner = sanitizeCssTokenRange(
        tokens,
        innerStart,
        innerEnd,
        closeIndices,
        baseURI,
        resolveResource,
        functionDepth + 1,
        importDepth,
        budget,
      );
      output += `${token.raw}${sanitizedInner})`;
      continue;
    }
    if (
      token.type === 'other' &&
      token.value === '<' &&
      (index + 1 >= endIndex || tokens[index + 1]?.value === '/')
    ) {
      output += '< ';
      index += 1;
      continue;
    }
    if (
      token.type === 'ident' &&
      (AUTHOR_COLOR_PROPERTIES.has(token.value.toLowerCase()) ||
        token.value.toLowerCase() === 'important')
    ) {
      output += token.value;
      index += 1;
      continue;
    }
    output += token.raw;
    index += 1;
  }

  return output;
}

function sanitizeCssTokens(
  tokens: readonly CssToken[],
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  importDepth = 0,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): string {
  const closeIndices = precomputeBalancedParens(tokens, budget);
  return sanitizeCssTokenRange(
    tokens,
    0,
    tokens.length,
    closeIndices,
    baseURI,
    resolveResource,
    0,
    importDepth,
    budget,
  );
}

function skipCssComment(input: string, start: number): number {
  const end = input.indexOf('*/', start + 2);
  return end === -1 ? input.length : end + 2;
}

function skipCssQuoted(input: string, start: number): number {
  const quote = input[start];
  let index = start + 1;
  while (index < input.length) {
    const ch = input[index];
    if (ch === '\\') {
      index += 2;
      continue;
    }
    if (ch === quote) return index + 1;
    index += 1;
  }
  return input.length;
}

function skipCssWhitespaceAndComments(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const ch = input[index]!;
    if (/\s/.test(ch)) {
      index += 1;
      continue;
    }
    if (ch === '/' && input[index + 1] === '*') {
      index = skipCssComment(input, index);
      continue;
    }
    break;
  }
  return index;
}

function scanCssSegmentEnd(input: string, start: number): number {
  let index = start;
  let parenDepth = 0;
  while (index < input.length) {
    const ch = input[index]!;
    if (ch === '\\' && index + 1 < input.length) {
      index += 2;
      continue;
    }
    if (ch === '/' && input[index + 1] === '*') {
      index = skipCssComment(input, index);
      continue;
    }
    if (ch === "'" || ch === '"') {
      index = skipCssQuoted(input, index);
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (ch === ')') {
      parenDepth = Math.max(0, parenDepth - 1);
      index += 1;
      continue;
    }
    if (parenDepth === 0 && (ch === ';' || ch === '{' || ch === '}')) {
      return index;
    }
    index += 1;
  }
  return input.length;
}

function stripTrailingImportant(value: string, budget: CssSanitizeBudget): string {
  type ValueSpan = {
    kind: 'ws' | 'comment' | 'bang' | 'ident' | 'other';
    value?: string | undefined;
    start: number;
    end: number;
  };
  const spans: ValueSpan[] = [];
  let index = 0;
  while (index < value.length) {
    consumeCssWorkBudget(budget);
    const ch = value[index]!;
    if (/\s/.test(ch)) {
      const start = index;
      while (index < value.length && /\s/.test(value[index]!)) index += 1;
      spans.push({ kind: 'ws', start, end: index });
      continue;
    }
    if (ch === '/' && value[index + 1] === '*') {
      const end = skipCssComment(value, index);
      spans.push({ kind: 'comment', start: index, end });
      index = end;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const end = skipCssQuoted(value, index);
      spans.push({ kind: 'other', start: index, end });
      index = end;
      continue;
    }
    if (ch === '!') {
      spans.push({ kind: 'bang', start: index, end: index + 1 });
      index += 1;
      continue;
    }
    if (wouldStartCssIdent(value, index)) {
      const ident = consumeCssIdentSequence(value, index);
      spans.push({ kind: 'ident', value: ident.value, start: index, end: ident.next });
      index = ident.next;
      continue;
    }
    spans.push({ kind: 'other', start: index, end: index + 1 });
    index += 1;
  }

  let endIdx = spans.length - 1;
  while (endIdx >= 0 && (spans[endIdx]!.kind === 'ws' || spans[endIdx]!.kind === 'comment')) {
    endIdx -= 1;
  }
  const identSpan = endIdx >= 0 ? spans[endIdx] : undefined;
  if (
    !identSpan ||
    identSpan.kind !== 'ident' ||
    (identSpan.value ?? value.slice(identSpan.start, identSpan.end)).toLowerCase() !== 'important'
  ) {
    return value;
  }
  endIdx -= 1;
  while (endIdx >= 0 && (spans[endIdx]!.kind === 'ws' || spans[endIdx]!.kind === 'comment')) {
    endIdx -= 1;
  }
  const bangSpan = endIdx >= 0 ? spans[endIdx] : undefined;
  if (!bangSpan || bangSpan.kind !== 'bang') {
    return value;
  }

  let cut = bangSpan.start;
  while (cut > 0 && /\s/.test(value[cut - 1]!)) {
    cut -= 1;
  }
  return value.slice(0, cut);
}

function stripImportantColorDeclarations(
  css: string,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
): string {
  if (!css.includes('!')) {
    if (css.length > 0) {
      consumeCssWorkBudget(budget, Math.max(1, Math.ceil(css.length / 64)));
    }
    return css;
  }
  const out: string[] = [];
  let index = 0;
  let atDeclarationStart = true;

  while (index < css.length) {
    consumeCssWorkBudget(budget);
    if (atDeclarationStart) {
      const propStart = skipCssWhitespaceAndComments(css, index);
      const propIdent = wouldStartCssIdent(css, propStart)
        ? consumeCssIdentSequence(css, propStart)
        : null;
      if (propIdent && propIdent.next > propStart) {
        const colonIdx = skipCssWhitespaceAndComments(css, propIdent.next);
        if (css[colonIdx] === ':' && css[colonIdx + 1] !== ':') {
          const delimIdx = scanCssSegmentEnd(css, colonIdx + 1);
          if (css[delimIdx] === '{') {
            out.push(css.slice(index, delimIdx + 1));
            index = delimIdx + 1;
            atDeclarationStart = true;
            continue;
          }
          const propName = propIdent.value.toLowerCase();
          const rawValue = css.slice(colonIdx + 1, delimIdx);
          const cleanedValue = AUTHOR_COLOR_PROPERTIES.has(propName)
            ? stripTrailingImportant(rawValue, budget)
            : rawValue;
          out.push(css.slice(index, colonIdx + 1), cleanedValue);
          if (delimIdx < css.length) {
            out.push(css[delimIdx]!);
            index = delimIdx + 1;
          } else {
            index = delimIdx;
          }
          atDeclarationStart = true;
          continue;
        }
      }
    }

    const delimIdx = scanCssSegmentEnd(css, index);
    if (delimIdx < css.length) {
      out.push(css.slice(index, delimIdx + 1));
      index = delimIdx + 1;
      atDeclarationStart = true;
    } else {
      out.push(css.slice(index));
      index = css.length;
    }
  }

  return out.join('');
}

const EPUB_WRITING_MODE_DECLARATION =
  /(^|[;{]\s*)-epub-writing-mode\s*:\s*(vertical-(?:rl|lr)|horizontal-tb)(\s*!important)?(?=\s*(?:;|}|$))(?!\s*;\s*writing-mode\s*:)/gi;

function normalizeEpubWritingModeCss(css: string): string {
  if (!css.toLowerCase().includes('-epub-writing-mode')) return css;
  return css.replace(
    EPUB_WRITING_MODE_DECLARATION,
    (_whole, prefix: string, mode: string, important?: string) => {
      const priority = important ? ' !important' : '';
      return `${prefix}-epub-writing-mode: ${mode}${priority}; writing-mode: ${mode}${priority}`;
    },
  );
}

const WRITING_MODE_DECLARATION =
  /(?:^|;)\s*(?:-(?:webkit|epub)-)?writing-mode\s*:\s*([a-z-]+)\s*(?:!important)?\s*(?=;|$)/gi;

export function isVerticalWritingMode(value: string): boolean {
  return value.trim().toLowerCase().startsWith('vertical');
}

function extractInlineWritingMode(styleText: string | null): string {
  if (!styleText) return '';
  let resolved = '';
  for (const match of styleText.matchAll(WRITING_MODE_DECLARATION)) {
    if (match[1]) resolved = match[1].trim().toLowerCase();
  }
  return resolved;
}

const documentWritingModeCache = new WeakMap<Document, { signature: string; mode: string }>();

function computeDocumentWritingModeSignature(document: Document): string {
  const rootStyle = document.documentElement?.getAttribute('style') ?? '';
  const bodyStyle = document.body?.getAttribute('style') ?? '';
  const hasView = document.defaultView ? '1' : '0';
  const styles = document.getElementsByTagName('style');
  let stylePart = String(styles.length);
  for (let i = 0; i < styles.length; i += 1) {
    const styleEl = styles[i]!;
    stylePart += `:${styleEl.getAttribute('media') ?? ''}:${styleEl.textContent?.length ?? 0}`;
  }
  return `${hasView}|${rootStyle}|${bodyStyle}|${stylePart}`;
}

function extractStylesheetWritingMode(document: Document, element: Element): string {
  let resolved = '';
  const styles = document.getElementsByTagName('style');
  for (let i = 0; i < styles.length; i += 1) {
    const styleEl = styles[i]!;
    const cssText = styleEl.textContent ?? '';
    if (!cssText.toLowerCase().includes('writing-mode')) continue;
    for (const blockMatch of cssText.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const rawSelector = blockMatch[1]?.trim();
      const declarations = blockMatch[2] ?? '';
      if (!rawSelector || !declarations.toLowerCase().includes('writing-mode')) continue;
      const mode = extractInlineWritingMode(declarations);
      if (!mode) continue;
      for (const selectorPart of rawSelector.split(',')) {
        const selector = selectorPart.trim();
        if (!selector) continue;
        try {
          if (element.matches(selector)) resolved = mode;
        } catch {
          if (selector.toLowerCase() === element.localName?.toLowerCase()) {
            resolved = mode;
          }
        }
      }
    }
  }
  return resolved;
}

function readElementWritingMode(element: Element | null | undefined): string {
  if (!element) return '';
  const view = element.ownerDocument?.defaultView;
  if (view && typeof view.getComputedStyle === 'function') {
    try {
      const computed = view.getComputedStyle(element);
      const computedMode = (
        computed.getPropertyValue('writing-mode') ||
        computed.getPropertyValue('-webkit-writing-mode') ||
        (computed as CSSStyleDeclaration & { writingMode?: string }).writingMode ||
        ''
      )
        .trim()
        .toLowerCase();
      if (computedMode) return computedMode;
    } catch {
      // Fall back to inline and stylesheet inspection when computed styles are unavailable.
    }
  }
  const inlineStyle =
    (element as HTMLElement).style?.getPropertyValue?.('writing-mode') ||
    (element as HTMLElement).style?.getPropertyValue?.('-webkit-writing-mode') ||
    (element as HTMLElement).style?.getPropertyValue?.('-epub-writing-mode') ||
    extractInlineWritingMode(element.getAttribute('style'));
  const normalizedInline = inlineStyle.trim().toLowerCase();
  if (normalizedInline) return normalizedInline;
  return element.ownerDocument ? extractStylesheetWritingMode(element.ownerDocument, element) : '';
}

function setElementWritingMode(element: Element, mode: string): void {
  const htmlElement = element as HTMLElement;
  if (htmlElement.style && typeof htmlElement.style.setProperty === 'function') {
    htmlElement.style.setProperty('writing-mode', mode);
    return;
  }
  const existing = element.getAttribute('style')?.trim() ?? '';
  const prefix =
    existing && !existing.endsWith(';') ? `${existing}; ` : existing ? `${existing} ` : '';
  element.setAttribute('style', `${prefix}writing-mode: ${mode};`);
}

export function syncDocumentWritingMode(document: Document | null | undefined): string {
  if (!document?.documentElement) return '';
  const initialSignature = computeDocumentWritingModeSignature(document);
  const cached = documentWritingModeCache.get(document);
  if (cached?.signature === initialSignature) {
    return cached.mode;
  }
  const rootMode = readElementWritingMode(document.documentElement);
  if (isVerticalWritingMode(rootMode)) {
    documentWritingModeCache.set(document, { signature: initialSignature, mode: rootMode });
    return rootMode;
  }
  const bodyMode = readElementWritingMode(document.body);
  if (isVerticalWritingMode(bodyMode)) {
    setElementWritingMode(document.documentElement, bodyMode);
    documentWritingModeCache.set(document, {
      signature: computeDocumentWritingModeSignature(document),
      mode: bodyMode,
    });
    return bodyMode;
  }
  const resolved = rootMode || bodyMode;
  documentWritingModeCache.set(document, { signature: initialSignature, mode: resolved });
  return resolved;
}

export async function sanitizeCssWithImports(
  rawCss: string,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  resolveImport: (
    safeTarget: string,
    nextDepth: number,
    budget: CssSanitizeBudget,
  ) => Promise<string | null>,
  isAborted?: (() => boolean) | undefined,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
  importDepth = 0,
): Promise<string | null> {
  if (isAborted?.()) {
    throw createAbortedSpineSanitizeError();
  }
  if (importDepth > MAX_STYLESHEET_IMPORT_DEPTH || rawCss.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  if (!CSS_REQUIRES_TOKENIZATION.test(rawCss)) {
    consumeCssInputBudget(rawCss, budget);
    return normalizeEpubWritingModeCss(stripImportantColorDeclarations(rawCss, budget));
  }
  const tokens = tokenizeCss(rawCss, budget);
  const closeIndices = precomputeBalancedParens(tokens, budget);
  if (
    !tokens.some((token) => token.type === 'at-keyword' && token.value.toLowerCase() === 'import')
  ) {
    return normalizeEpubWritingModeCss(
      stripImportantColorDeclarations(
        sanitizeCssTokenRange(
          tokens,
          0,
          tokens.length,
          closeIndices,
          baseURI,
          resolveResource,
          0,
          importDepth,
          budget,
        ),
        budget,
      ),
    );
  }
  let output = '';
  let chunkStart = 0;
  let index = 0;
  while (index < tokens.length) {
    const token = tokens[index]!;
    if (token.type === 'at-keyword' && token.value.toLowerCase() === 'import') {
      if (index > chunkStart) {
        output += sanitizeCssTokenRange(
          tokens,
          chunkStart,
          index,
          closeIndices,
          baseURI,
          resolveResource,
          0,
          importDepth,
          budget,
        );
      }
      const parsed = consumeCssImportStatement(tokens, index, tokens.length, closeIndices);
      index = parsed.next;
      chunkStart = index;
      const rawTarget = parsed.target;
      const trimmedTarget = rawTarget?.trim() ?? '';
      if (
        trimmedTarget &&
        SAFE_DATA_STYLESHEET.test(trimmedTarget) &&
        trimmedTarget.length > MAX_CSS_DATA_URI_LENGTH
      ) {
        throw new CssComplexityLimitError();
      }
      if (isAborted?.()) {
        throw createAbortedSpineSanitizeError();
      }
      if (rawTarget !== null && isSafeEpubReference(rawTarget, 'stylesheet', baseURI)) {
        const nextImportDepth = importDepth + 1;
        consumeCssImportBudget(budget, nextImportDepth);
        let importedCss: string | null = null;
        if (/^data:/i.test(trimmedTarget)) {
          const embedded = decodeDataStylesheet(rawTarget);
          if (embedded !== null) {
            importedCss = await sanitizeCssWithImports(
              embedded,
              baseURI,
              resolveResource,
              resolveImport,
              isAborted,
              budget,
              nextImportDepth,
            );
          }
        } else {
          const safeTarget = decodedReference(rawTarget);
          if (safeTarget !== null && !/^data:/i.test(safeTarget)) {
            importedCss = await resolveImport(safeTarget, nextImportDepth, budget);
          }
        }
        if (isAborted?.()) {
          throw createAbortedSpineSanitizeError();
        }
        if (importedCss) {
          const media =
            parsed.mediaStart < parsed.mediaEnd
              ? sanitizeCssTokenRange(
                  tokens,
                  parsed.mediaStart,
                  parsed.mediaEnd,
                  closeIndices,
                  baseURI,
                  resolveResource,
                  0,
                  nextImportDepth,
                  budget,
                ).trim()
              : '';
          output += media ? `@media ${media} {\n${importedCss}\n}` : importedCss;
        }
      }
      continue;
    }
    index += 1;
  }
  if (chunkStart < tokens.length) {
    output += sanitizeCssTokenRange(
      tokens,
      chunkStart,
      tokens.length,
      closeIndices,
      baseURI,
      resolveResource,
      0,
      importDepth,
      budget,
    );
  }
  return normalizeEpubWritingModeCss(stripImportantColorDeclarations(output, budget));
}

export function sanitizePlainOrTokenizedCss(
  value: string,
  baseURI: string | undefined,
  resolveResource: CssResourceResolver,
  stripImportantColors = true,
  budget: CssSanitizeBudget = createCssSanitizeBudget(),
  importDepth = 0,
): string {
  if (importDepth > MAX_STYLESHEET_IMPORT_DEPTH || value.length > MAX_CSS_INPUT_LENGTH) {
    throw new CssComplexityLimitError();
  }
  if (!CSS_REQUIRES_TOKENIZATION.test(value)) {
    consumeCssInputBudget(value, budget);
    if (!stripImportantColors) {
      if (value.length > 0) {
        consumeCssWorkBudget(budget, Math.max(1, Math.ceil(value.length / 64)));
      }
      return normalizeEpubWritingModeCss(value);
    }
    return normalizeEpubWritingModeCss(stripImportantColorDeclarations(value, budget));
  }
  const sanitized = sanitizeCssTokens(
    tokenizeCss(value, budget),
    baseURI,
    resolveResource,
    importDepth,
    budget,
  );
  return normalizeEpubWritingModeCss(
    stripImportantColors ? stripImportantColorDeclarations(sanitized, budget) : sanitized,
  );
}

export function sanitizeCss(
  value: string,
  baseURI?: string | undefined,
  resolveResource?: CssResourceResolver | undefined,
): string {
  try {
    return sanitizePlainOrTokenizedCss(
      value,
      baseURI,
      resolveResource ?? ((reference) => defaultCssResourceResolver(reference, baseURI)),
    );
  } catch (error) {
    if (error instanceof CssComplexityLimitError) return '';
    throw error;
  }
}
