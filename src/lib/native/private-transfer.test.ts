import { beforeEach, describe, expect, it, vi } from 'vitest';

const { registerPluginSpy, downloadFileMock, cancelTransferMock, addListenerMock } = vi.hoisted(
  () => ({
    registerPluginSpy: vi.fn(),
    downloadFileMock: vi.fn(),
    cancelTransferMock: vi.fn(),
    addListenerMock: vi.fn(),
  }),
);

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => true,
  },
  get registerPlugin() {
    return registerPluginSpy;
  },
}));

describe('AppPrivateTransfer lazy plugin registration', () => {
  beforeEach(() => {
    vi.resetModules();
    registerPluginSpy.mockReset();
    downloadFileMock.mockReset();
    cancelTransferMock.mockReset();
    addListenerMock.mockReset();
    registerPluginSpy.mockReturnValue({
      downloadFile: downloadFileMock,
      cancelTransfer: cancelTransferMock,
      addListener: addListenerMock,
    });
  });

  it('defers registerPlugin until first method access and caches the plugin instance', async () => {
    const { AppPrivateTransfer } = await import('./private-transfer');
    expect(registerPluginSpy).not.toHaveBeenCalled();

    downloadFileMock.mockResolvedValueOnce({ path: 'file:///data/books/test.epub.partial' });
    const result = await AppPrivateTransfer.downloadFile({
      url: 'https://kavita.example/api/Download/chapter',
      path: 'file:///data/books/test.epub.partial',
    });

    expect(result).toEqual({ path: 'file:///data/books/test.epub.partial' });
    expect(registerPluginSpy).toHaveBeenCalledExactlyOnceWith('AppPrivateTransfer');

    cancelTransferMock.mockResolvedValueOnce(undefined);
    await AppPrivateTransfer.cancelTransfer({ transferId: 'epub-1' });
    addListenerMock.mockResolvedValueOnce({ remove: async () => undefined });
    await AppPrivateTransfer.addListener('progress', () => undefined);
    expect(registerPluginSpy).toHaveBeenCalledTimes(1);
  });
});
