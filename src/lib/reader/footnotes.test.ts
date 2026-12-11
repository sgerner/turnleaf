// @vitest-environment jsdom

import { describe, expect, it } from 'vitest';
import {
  EPUB_OPS_NS,
  cloneFootnoteTargetIntoBody,
  computeFootnotePopoverLayout,
  extractFootnoteLabel,
  finalizeFootnoteFragment,
  isFootnoteRefElement,
  isFootnoteTargetElement,
  resolveFootnoteTargetElement,
  stripFootnoteBacklinks,
} from './footnotes';
import { sanitizeEpubDocument } from './session';

describe('EPUB 3 footnote semantic detection', () => {
  it('detects epub:type="noteref" and role="doc-noteref" on links including XML namespaces', () => {
    const htmlDoc = new DOMParser().parseFromString(
      `<!DOCTYPE html><html><body>
        <a id="a1" epub:type="noteref" href="#fn1">1</a>
        <a id="a2" role="doc-noteref" href="#fn2">2</a>
        <a id="a3" role="link doc-noteref" href="#fn3">3</a>
        <a id="a4" href="#sec2">Section 2</a>
        <a id="a5" epub:type="bodymatter" href="#ch2">Chapter 2</a>
      </body></html>`,
      'text/html',
    );
    expect(isFootnoteRefElement(htmlDoc.getElementById('a1')!)).toBe(true);
    expect(isFootnoteRefElement(htmlDoc.getElementById('a2')!)).toBe(true);
    expect(isFootnoteRefElement(htmlDoc.getElementById('a3')!)).toBe(true);
    expect(isFootnoteRefElement(htmlDoc.getElementById('a4')!)).toBe(false);
    expect(isFootnoteRefElement(htmlDoc.getElementById('a5')!)).toBe(false);

    const xhtmlDoc = new DOMParser().parseFromString(
      `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:ops="${EPUB_OPS_NS}">
        <body><a id="ns-ref" ops:type="noteref" href="#fn1">1</a></body>
      </html>`,
      'application/xhtml+xml',
    );
    expect(isFootnoteRefElement(xhtmlDoc.getElementById('ns-ref')!)).toBe(true);
  });

  it('detects target footnote, endnote, rearnote, doc-footnote, and doc-endnote semantics', () => {
    const doc = new DOMParser().parseFromString(
      `<!DOCTYPE html><html><body>
        <aside id="t1" epub:type="footnote">Note 1</aside>
        <aside id="t2" epub:type="endnote">Note 2</aside>
        <aside id="t3" epub:type="rearnote">Note 3</aside>
        <li id="t4" role="doc-footnote">Note 4</li>
        <li id="t5" role="doc-endnote">Note 5</li>
        <section id="t6" epub:type="endnotes"><p>All notes</p></section>
        <div id="t7">Plain div</div>
      </body></html>`,
      'text/html',
    );
    expect(isFootnoteTargetElement(doc.getElementById('t1')!)).toBe(true);
    expect(isFootnoteTargetElement(doc.getElementById('t2')!)).toBe(true);
    expect(isFootnoteTargetElement(doc.getElementById('t3')!)).toBe(true);
    expect(isFootnoteTargetElement(doc.getElementById('t4')!)).toBe(true);
    expect(isFootnoteTargetElement(doc.getElementById('t5')!)).toBe(true);
    expect(isFootnoteTargetElement(doc.getElementById('t6')!)).toBe(false);
    expect(isFootnoteTargetElement(doc.getElementById('t7')!)).toBe(false);
  });

  it('resolves empty anchor targets inside a single note item without promoting to plural containers', () => {
    const doc = new DOMParser().parseFromString(
      `<!DOCTYPE html><html><body>
        <p id="p-note"><a id="empty-anchor"></a>Note text inside paragraph.</p>
        <section epub:type="endnotes"><a id="plural-anchor"></a>All notes</section>
        <aside id="plain-aside">No semantics here.</aside>
      </body></html>`,
      'text/html',
    );
    expect(resolveFootnoteTargetElement(doc.getElementById('empty-anchor')!, true)).toBe(
      doc.getElementById('p-note'),
    );
    expect(resolveFootnoteTargetElement(doc.getElementById('plural-anchor')!, true)).toBeNull();
    expect(resolveFootnoteTargetElement(doc.getElementById('plain-aside')!, false)).toBeNull();
    expect(resolveFootnoteTargetElement(doc.getElementById('plain-aside')!, true)).toBe(
      doc.getElementById('plain-aside'),
    );
  });

  it('extracts concise footnote labels from link text', () => {
    const doc = new DOMParser().parseFromString(
      `<!DOCTYPE html><html><body>
        <a id="l1">[1]</a>
        <a id="l2">(2)</a>
        <a id="l3">†</a>
        <a id="l4">This is a very long link label that should not be used</a>
      </body></html>`,
      'text/html',
    );
    expect(extractFootnoteLabel(doc.getElementById('l1')!)).toBe('1');
    expect(extractFootnoteLabel(doc.getElementById('l2')!)).toBe('2');
    expect(extractFootnoteLabel(doc.getElementById('l3')!)).toBe('†');
    expect(extractFootnoteLabel(doc.getElementById('l4')!)).toBe('');
  });
});

describe('EPUB 3 footnote sanitization and backlink stripping', () => {
  it('strips doc-backlink, epub:type="backlink", and hrefs targeting the source reference', () => {
    const doc = document.implementation.createHTMLDocument('');
    doc.body.innerHTML = `
      <p>Civic charter note text.
        <a role="doc-backlink" href="#other">↩</a>
        <a epub:type="backlink" href="#other2">back</a>
        <span><a href="../Text/chapter-1.xhtml#fnref-1">[return]</a></span>
      </p>
    `;
    stripFootnoteBacklinks(doc.body, {
      sourceLinkId: 'fnref-1',
      sourceSectionHref: 'OEBPS/Text/chapter-1.xhtml',
      targetSectionHref: 'OEBPS/Notes/endnotes.xhtml',
    });
    expect(doc.body.querySelectorAll('a')).toHaveLength(0);
    expect(doc.body.textContent?.trim()).toBe('Civic charter note text.');
  });

  it('sanitizes dangerous markup with sanitizeEpubDocument and neutralizes nested links', async () => {
    const sourceDoc = new DOMParser().parseFromString(
      `<!DOCTYPE html><html><body>
        <aside id="fn-1" epub:type="footnote">
          <style>body { color: red; }</style>
          <script>window.pwned = true;</script>
          <p id="inner-p" onclick="alert(1)">Archival <em>source</em> <a href="javascript:alert(1)">bad</a> and <a href="ch2.xhtml#sec">see ch. 2</a>.</p>
          <img src="images/missing.png" alt="missing" />
          <a href="#fnref-1" role="doc-backlink">↩</a>
        </aside>
      </body></html>`,
      'text/html',
    );
    const scratchDoc = document.implementation.createHTMLDocument('');
    cloneFootnoteTargetIntoBody(sourceDoc.getElementById('fn-1')!, scratchDoc);
    stripFootnoteBacklinks(scratchDoc.body, { sourceLinkId: 'fnref-1' });
    await sanitizeEpubDocument(scratchDoc);
    const finalized = finalizeFootnoteFragment(scratchDoc.body, () => true);

    expect(finalized).not.toBeNull();
    expect(finalized!.html).not.toContain('<script');
    expect(finalized!.html).not.toContain('<style');
    expect(finalized!.html).not.toContain('onclick');
    expect(finalized!.html).not.toContain('javascript:');
    expect(finalized!.html).not.toContain('<a ');
    expect(finalized!.html).not.toContain('id="inner-p"');
    expect(finalized!.html).not.toContain('<img');
    expect(finalized!.html).toContain('<em>source</em>');
    expect(finalized!.text).toBe('Archival source bad and see ch. 2.');
  });

  it('returns null when footnote content is empty after stripping backlinks', () => {
    const scratchDoc = document.implementation.createHTMLDocument('');
    scratchDoc.body.innerHTML = '<p><a role="doc-backlink" href="#fnref-1">↩</a></p>';
    stripFootnoteBacklinks(scratchDoc.body, { sourceLinkId: 'fnref-1' });
    const finalized = finalizeFootnoteFragment(scratchDoc.body, () => true);
    expect(finalized).toBeNull();
  });
});

describe('computeFootnotePopoverLayout', () => {
  const mobileBounds = {
    width: 390,
    height: 844,
    insetTop: 24,
    insetRight: 16,
    insetBottom: 48,
    insetLeft: 16,
  };

  it('anchors below the reference when vertical space below is sufficient', () => {
    const layout = computeFootnotePopoverLayout(
      { left: 260, top: 220, right: 280, bottom: 238, width: 20, height: 18 },
      mobileBounds,
      140,
    );
    expect(layout.placement).toBe('below');
    expect(layout.top).toBe(248);
    expect(layout.left).toBeGreaterThanOrEqual(mobileBounds.insetLeft);
    expect(layout.left + layout.width).toBeLessThanOrEqual(
      mobileBounds.width - mobileBounds.insetRight,
    );
    expect(layout.caretLeft).toBeGreaterThanOrEqual(18);
    expect(layout.caretLeft).toBeLessThanOrEqual(layout.width - 18);
  });

  it('flips above the reference when space below is insufficient without obscuring the reference', () => {
    const anchor = { left: 180, top: 710, right: 200, bottom: 728, width: 20, height: 18 };
    const layout = computeFootnotePopoverLayout(anchor, mobileBounds, 140);
    expect(layout.placement).toBe('above');
    expect(layout.top + 140).toBeLessThanOrEqual(anchor.top - 10);
    expect(layout.top).toBeGreaterThanOrEqual(mobileBounds.insetTop);
  });

  it('clamps horizontal position and caret within safe-area edges near left and right edges', () => {
    const leftEdge = computeFootnotePopoverLayout(
      { left: 6, top: 200, right: 22, bottom: 218, width: 16, height: 18 },
      mobileBounds,
      120,
    );
    expect(leftEdge.left).toBe(16);
    expect(leftEdge.caretLeft).toBe(18);

    const rightEdge = computeFootnotePopoverLayout(
      { left: 372, top: 200, right: 386, bottom: 218, width: 14, height: 18 },
      mobileBounds,
      120,
    );
    expect(rightEdge.left + rightEdge.width).toBe(mobileBounds.width - mobileBounds.insetRight);
    expect(rightEdge.caretLeft).toBeLessThanOrEqual(rightEdge.width - 18);
  });
});
