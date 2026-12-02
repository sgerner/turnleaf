import { describe, expect, it } from 'vitest';
import { installLegacyWebViewShims } from './compat';

describe('legacy Android WebView compatibility shims', () => {
  it('provides spec-compatible AggregateError and AbortSignal.any on legacy targets', () => {
    const fakeGlobal: Record<string, unknown> = {
      AbortSignal: function FakeAbortSignal() {} as unknown as typeof AbortSignal,
    };
    installLegacyWebViewShims(fakeGlobal);

    const AggregateCtor = fakeGlobal.AggregateError as {
      new (errors: unknown[], message?: string): Error & { errors: unknown[] };
      (errors: unknown[], message?: string): Error & { errors: unknown[] };
    };
    const constructed = new AggregateCtor([new Error('first')], 'combined');
    const invoked = AggregateCtor(['second'], 'invoked');
    expect(constructed).toBeInstanceOf(Error);
    expect(constructed.errors).toHaveLength(1);
    expect(invoked.message).toBe('invoked');
    expect(invoked.errors).toEqual(['second']);

    const anyFn = (fakeGlobal.AbortSignal as { any: (signals: AbortSignal[]) => AbortSignal }).any;
    const first = new AbortController();
    const second = new AbortController();
    const combined = anyFn([first.signal, second.signal]);
    expect(combined.aborted).toBe(false);
    second.abort();
    expect(combined.aborted).toBe(true);
  });

  it('provides ParentNode.replaceChildren on Element, Document, and DocumentFragment', () => {
    type MockNode = {
      nodeType: number;
      textContent?: string;
      ownerDocument: MockDoc | null;
      parentNode: MockParent | null;
      children?: MockNode[];
    };
    class MockParent {
      nodeType = 1;
      ownerDocument: MockDoc | null = null;
      parentNode: MockParent | null = null;
      children: MockNode[] = [];
      get firstChild(): MockNode | null {
        return this.children[0] ?? null;
      }
      appendChild(node: MockNode): MockNode {
        if (node.nodeType === 11 && node.children) {
          for (const child of [...node.children]) {
            this.appendChild(child);
          }
          node.children.length = 0;
          return node;
        }
        if (node.parentNode) {
          node.parentNode.removeChild(node);
        }
        node.parentNode = this;
        this.children.push(node);
        return node;
      }
      removeChild(node: MockNode): MockNode {
        const index = this.children.indexOf(node);
        if (index >= 0) {
          this.children.splice(index, 1);
          node.parentNode = null;
        }
        return node;
      }
    }
    class MockDoc extends MockParent {
      override nodeType = 9;
      createDocumentFragment(): MockParent {
        const frag = new MockParent();
        frag.nodeType = 11;
        frag.ownerDocument = this;
        return frag;
      }
      createTextNode(text: string): MockNode {
        return { nodeType: 3, textContent: text, ownerDocument: this, parentNode: null };
      }
      createElement(): MockParent {
        const el = new MockParent();
        el.ownerDocument = this;
        return el;
      }
    }

    function FakeElement() {}
    FakeElement.prototype = Object.create(MockParent.prototype);
    function FakeDocument() {}
    FakeDocument.prototype = Object.create(MockDoc.prototype);
    function FakeDocumentFragment() {}
    FakeDocumentFragment.prototype = Object.create(MockParent.prototype);

    installLegacyWebViewShims({
      Element: FakeElement,
      Document: FakeDocument,
      DocumentFragment: FakeDocumentFragment,
    });

    const doc = Object.setPrototypeOf(new MockDoc(), FakeDocument.prototype) as MockDoc & {
      replaceChildren: (...nodes: Array<unknown>) => void;
    };
    const host = Object.setPrototypeOf(doc.createElement(), FakeElement.prototype) as MockParent & {
      replaceChildren: (...nodes: Array<unknown>) => void;
    };
    const firstChild = doc.createElement();
    const keptChild = doc.createElement();
    host.appendChild(firstChild);
    host.appendChild(keptChild);

    const frag = Object.setPrototypeOf(
      doc.createDocumentFragment(),
      FakeDocumentFragment.prototype,
    ) as MockParent & { replaceChildren: (...nodes: Array<unknown>) => void };
    const fragChild = doc.createElement();
    frag.replaceChildren(fragChild);
    expect(frag.children).toEqual([fragChild]);

    host.replaceChildren(keptChild, 'note', frag);
    expect(host.children).toHaveLength(3);
    expect(host.children[0]).toBe(keptChild);
    expect(host.children[1]?.textContent).toBe('note');
    expect(host.children[2]).toBe(fragChild);
    expect(firstChild.parentNode).toBeNull();

    host.replaceChildren();
    expect(host.children).toHaveLength(0);
  });
});
