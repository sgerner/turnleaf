import { describe, expect, it, vi } from 'vitest';

const exportMarkdownMock = vi.fn(async () => ({
  exported: true,
  fileName: 'turnleaf-notes.md',
}));

const capacitorProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === 'exportMarkdown') return exportMarkdownMock;
      return () =>
        Promise.reject(new Error(`"NoteExport.${String(prop)}()" is not implemented on android`));
    },
  },
);

const registerPluginMock = vi.fn(() => capacitorProxy);

vi.mock('@capacitor/core', () => ({
  registerPlugin: registerPluginMock,
}));

describe('NoteExport Capacitor plugin wrapper', () => {
  it('lazily registers NoteExport once, forwards exportMarkdown, and avoids Proxy .then() assimilation', async () => {
    const { NoteExport } = await import('./note-export');
    expect(registerPluginMock).not.toHaveBeenCalled();

    const resolved = await Promise.resolve(NoteExport);
    expect(resolved).toBe(NoteExport);

    const result = await NoteExport.exportMarkdown({
      fileName: 'turnleaf-notes.md',
      content: '# Turnleaf\n\n- Saved note\n',
    });
    expect(result).toEqual({
      exported: true,
      fileName: 'turnleaf-notes.md',
    });

    expect(registerPluginMock).toHaveBeenCalledTimes(1);
    expect(registerPluginMock).toHaveBeenCalledWith('NoteExport');
    expect(exportMarkdownMock).toHaveBeenCalledExactlyOnceWith({
      fileName: 'turnleaf-notes.md',
      content: '# Turnleaf\n\n- Saved note\n',
    });
  });
});
