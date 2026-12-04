// @vitest-environment jsdom
import { expect, it, vi } from 'vitest';
import { sanitizeEpubDocument } from './session';

it('rewrites mapped EPUB artwork without changing prose or chapter links', async () => {
  const artwork = 'blob:http://localhost:3000/artwork';
  const doc = new DOMParser().parseFromString(
    '<html><body><p>See artwork/1.png for the illustration.</p><a href="chapter.xhtml">Next</a><img src="artwork/1.png" alt="Illustration"><img src="artwork/11.png" alt="Other image"></body></html>',
    'text/html',
  );
  const resolveAssetUrl = vi.fn((reference: string) =>
    reference === 'artwork/1.png' ? artwork : undefined,
  );

  await sanitizeEpubDocument(doc, new Map(), undefined, { resolveAssetUrl });

  expect(doc.querySelector('p')?.textContent).toBe('See artwork/1.png for the illustration.');
  expect(doc.querySelector('a')?.getAttribute('href')).toBe('chapter.xhtml');
  expect(doc.querySelector('[alt="Illustration"]')?.getAttribute('src')).toBe(artwork);
  expect(doc.querySelector('[alt="Other image"]')?.getAttribute('src')).toBe('artwork/11.png');
  expect(resolveAssetUrl).not.toHaveBeenCalledWith('chapter.xhtml', expect.anything());
});
