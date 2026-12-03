const STRIPPED_SYNOPSIS_SELECTOR = [
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'frame',
  'frameset',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'canvas',
  'audio',
  'video',
  'source',
  'track',
  'head',
  'title',
  'meta',
  'link',
  'base',
  'form',
  'input',
  'button',
  'select',
  'textarea',
].join(',');

const BLOCK_SYNOPSIS_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'div',
  'dl',
  'dt',
  'figcaption',
  'figure',
  'footer',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'nav',
  'ol',
  'p',
  'pre',
  'section',
  'table',
  'tr',
  'ul',
]);

function stripUnsafeControlCharacters(value: string): string {
  let result = '';
  for (const char of value) {
    const code = char.charCodeAt(0);
    if (
      code === 0x09 ||
      code === 0x0a ||
      (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))
    ) {
      result += char;
    }
  }
  return result;
}

function collectPlainText(node: Node, chunks: string[]): void {
  if (node.nodeType === Node.TEXT_NODE) {
    chunks.push(node.nodeValue ?? '');
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;

  const element = node as Element;
  const tag = element.tagName.toLowerCase();
  if (tag === 'br') {
    chunks.push('\n');
    return;
  }
  if (tag === 'li') {
    chunks.push('\n• ');
    for (const child of element.childNodes) {
      collectPlainText(child, chunks);
    }
    return;
  }
  const isBlock = BLOCK_SYNOPSIS_TAGS.has(tag);
  if (isBlock) chunks.push('\n');
  for (const child of element.childNodes) {
    collectPlainText(child, chunks);
  }
  if (isBlock) chunks.push('\n');
}

export function sanitizeSynopsisToPlainText(descriptionHtml: string | null | undefined): string {
  if (!descriptionHtml || !descriptionHtml.trim()) return '';
  if (typeof document === 'undefined') return '';

  const template = document.createElement('template');
  template.innerHTML = descriptionHtml;
  const parsed = template.content;
  for (const forbidden of parsed.querySelectorAll(STRIPPED_SYNOPSIS_SELECTOR)) {
    forbidden.remove();
  }

  const chunks: string[] = [];
  for (const child of parsed.childNodes) {
    collectPlainText(child, chunks);
  }

  const raw = stripUnsafeControlCharacters(chunks.join('').replace(/\r\n?/g, '\n'));
  return raw
    .split('\n')
    .map((line) => line.replace(/[\t \u00a0]+/g, ' ').trim())
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}
