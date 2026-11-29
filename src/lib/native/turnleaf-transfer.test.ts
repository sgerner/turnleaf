import { describe, expect, it, vi } from 'vitest';

const downloadFileMock = vi.fn(async () => ({ path: 'file:///books/1.epub' }));
const addListenerMock = vi.fn(async () => ({ remove: async () => undefined }));

const capacitorProxy = new Proxy(
  {},
  {
    get(_target, prop) {
      if (prop === 'downloadFile') return downloadFileMock;
      if (prop === 'addListener') return addListenerMock;
      return () =>
        Promise.reject(
          new Error(`"TurnleafTransfer.${String(prop)}()" is not implemented on android`),
        );
    },
  },
);

const registerPluginMock = vi.fn(() => capacitorProxy);

vi.mock('@capacitor/core', () => ({
  registerPlugin: registerPluginMock,
}));

describe('TurnleafTransfer Capacitor plugin wrapper', () => {
  it('lazily registers TurnleafTransfer once, forwards calls, and avoids Proxy .then() assimilation', async () => {
    const { TurnleafTransfer } = await import('./turnleaf-transfer');
    expect(registerPluginMock).not.toHaveBeenCalled();

    const resolved = await Promise.resolve(TurnleafTransfer);
    expect(resolved).toBe(TurnleafTransfer);

    const result = await TurnleafTransfer.downloadFile({
      url: 'https://books.example.com/api/Download/chapter?chapterId=1',
      path: 'file:///books/1.epub.partial',
      disableRedirects: true,
    });
    expect(result).toEqual({ path: 'file:///books/1.epub' });

    const listener = vi.fn();
    await TurnleafTransfer.addListener('progress', listener);

    expect(registerPluginMock).toHaveBeenCalledTimes(1);
    expect(registerPluginMock).toHaveBeenCalledWith('TurnleafTransfer');
    expect(downloadFileMock).toHaveBeenCalledTimes(1);
    expect(addListenerMock).toHaveBeenCalledTimes(1);
  });
});
