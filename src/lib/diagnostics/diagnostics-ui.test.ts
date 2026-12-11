// @vitest-environment jsdom

import { flushSync, mount, unmount, type Component } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ReleasesModule from '../github/releases';
import type * as ThemesModule from '../themes/themes';
import type * as DiagnosticsLogModule from './log';

const env = vi.hoisted(() => ({
  native: false,
  platform: 'android' as 'android' | 'ios' | 'web',
  files: new Map<string, string>(),
  failDocumentsWrite: false,
  failGetServer: false,
  failGetApiKey: false,
  failResetDatabase: false,
  failSaveServer: false,
  savedServer: null as {
    id: string;
    displayName: string;
    baseUrl: string;
    credentialRef: string;
    kavitaVersion: string | null;
    lastConnectedAt: string;
  } | null,
  savedApiKey: null as string | null,
}));

vi.mock('@capacitor/core', () => ({
  Capacitor: {
    isNativePlatform: () => env.native,
    getPlatform: () => (env.native ? env.platform : 'web'),
    convertFileSrc: (value: string) => value,
  },
  CapacitorHttp: {
    get: vi.fn(),
    request: vi.fn(),
  },
}));

vi.mock('@capacitor/filesystem', () => ({
  Directory: {
    Data: 'DATA',
    Documents: 'DOCUMENTS',
  },
  Encoding: {
    UTF8: 'utf8',
  },
  Filesystem: {
    readFile: vi.fn(async ({ path, directory }: { path: string; directory: string }) => {
      const data = env.files.get(`${directory}:${path}`);
      if (data === undefined) throw new Error('File not found');
      return { data };
    }),
    writeFile: vi.fn(
      async ({ path, data, directory }: { path: string; data: string; directory: string }) => {
        if (directory === 'DOCUMENTS' && env.failDocumentsWrite) {
          throw new Error('Documents directory unavailable');
        }
        env.files.set(`${directory}:${path}`, data);
        return { uri: `file://${directory}/${path}` };
      },
    ),
    deleteFile: vi.fn(async ({ path, directory }: { path: string; directory: string }) => {
      env.files.delete(`${directory}:${path}`);
    }),
  },
}));

vi.mock('../database/database', () => ({
  getServer: vi.fn(async () => {
    if (env.failGetServer) throw new Error('SQLite open error');
    return env.savedServer;
  }),
  getPreferences: vi.fn(async () => new Map<string, string>()),
  getBooks: vi.fn(async () => []),
  getSeriesSyncState: vi.fn(async () => ({
    fingerprints: new Map(),
    seriesIdsWithBooks: new Set(),
  })),
  setPreference: vi.fn(async () => undefined),
  saveServer: vi.fn(async (server) => {
    if (env.failSaveServer) throw new Error('SQLite write error');
    env.savedServer = server;
  }),
  resetLocalDatabase: vi.fn(async () => {
    if (env.failResetDatabase) throw new Error('SQLite delete error');
    env.savedServer = null;
  }),
}));

vi.mock('../native/credentials', () => ({
  prepare: vi.fn(async () => undefined),
  getApiKey: vi.fn(async () => {
    if (env.failGetApiKey) throw new Error('Keystore locked');
    return env.savedApiKey;
  }),
  saveApiKey: vi.fn(async (_ref: string, key: string) => {
    env.savedApiKey = key;
  }),
  removeApiKey: vi.fn(async () => {
    env.savedApiKey = null;
  }),
}));

vi.mock('../github/releases', async (importOriginal) => {
  const actual = await importOriginal<typeof ReleasesModule>();
  return {
    ...actual,
    fetchLatestGithubRelease: vi.fn(async () => null),
  };
});

vi.mock('../themes/themes', async (importOriginal) => {
  const actual = await importOriginal<typeof ThemesModule>();
  return {
    ...actual,
    loadTheme: vi.fn(async () => true),
    skeletonThemes: ['fennec', 'vintage'],
  };
});

vi.mock('./log', async (importOriginal) => {
  const actual = await importOriginal<typeof DiagnosticsLogModule>();
  return {
    ...actual,
    exportDiagnostics: vi.fn(actual.exportDiagnostics),
  };
});

import { Filesystem } from '@capacitor/filesystem';
import App from '../../App.svelte';
import DiagnosticsPanel from '../components/DiagnosticsPanel.svelte';
import Onboarding from '../components/Onboarding.svelte';
import { IOSNoteExport } from '../native/ios-note-export';
import { AppPrivateTransfer } from '../native/private-transfer';
import { clearDiagnostics, exportDiagnostics, getDiagnosticCount, recordDiagnostic } from './log';

const mountedComponents: Array<Record<string, unknown>> = [];

function renderComponent<Props extends Record<string, unknown>>(
  component: Component<Props>,
  ...args: Record<string, never> extends Props ? [props?: Props] : [props: Props]
): { container: HTMLElement } {
  const container = document.createElement('div');
  document.body.append(container);
  const [props] = args;
  const instance = mount(
    component,
    (props ? { target: container, props } : { target: container }) as never,
  );
  flushSync();
  mountedComponents.push(instance);
  return { container };
}

async function waitForUi<T>(assertion: () => T): Promise<T> {
  return vi.waitFor(() => {
    flushSync();
    return assertion();
  });
}

function buttonByText(root: ParentNode, label: string): HTMLButtonElement {
  const match = Array.from(root.querySelectorAll('button')).find(
    (button) => button.textContent?.trim() === label,
  );
  if (!match) {
    throw new Error(`Button "${label}" not found`);
  }
  return match;
}

function assertControlsReferencesResolve(root: ParentNode): HTMLElement[] {
  const controllers = Array.from(root.querySelectorAll<HTMLElement>('[aria-controls]'));
  expect(controllers.length).toBeGreaterThan(0);

  const doc = root instanceof Document ? root : (root.ownerDocument ?? document);
  const targets: HTMLElement[] = [];

  for (const controller of controllers) {
    const rawValue = controller.getAttribute('aria-controls') ?? '';
    const targetIds = rawValue.trim().split(/\s+/).filter(Boolean);
    expect(targetIds.length).toBeGreaterThan(0);

    for (const id of targetIds) {
      const target = doc.getElementById(id);
      expect(target).not.toBeNull();
      if (root instanceof Element || root instanceof DocumentFragment) {
        expect(root.contains(target)).toBe(true);
      }
      targets.push(target!);
    }
  }

  return targets;
}

describe('shared diagnostics across onboarding and startup', () => {
  beforeEach(async () => {
    env.native = false;
    env.platform = 'android';
    env.files.clear();
    env.failDocumentsWrite = false;
    env.failGetServer = false;
    env.failGetApiKey = false;
    env.failResetDatabase = false;
    env.failSaveServer = false;
    env.savedServer = null;
    env.savedApiKey = null;
    window.localStorage.clear();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    await clearDiagnostics();
  });

  if (!Element.prototype.animate) {
    Element.prototype.animate = () =>
      ({
        cancel: () => {},
        finish: () => {},
        onfinish: null,
      }) as unknown as Animation;
  }

  afterEach(async () => {
    for (const instance of mountedComponents.splice(0)) {
      await unmount(instance);
    }
    document.body.innerHTML = '';
  });

  it('exposes redacted diagnostics in Onboarding after testConnection failure and expands textarea on clipboard failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (
          url.includes(encodeURIComponent('/api/Library/libraries')) ||
          url.includes('/api/Library/libraries')
        ) {
          return {
            ok: false,
            status: 401,
            headers: { get: () => null },
            json: async () => ({ message: 'Invalid key for secret-book-library' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: () => null },
          json: async () => ({ version: '0.8.4' }),
        };
      }) as unknown as typeof fetch,
    );

    const writeText = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('Denied'));
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    const { container } = renderComponent(Onboarding, {
      onConnected: vi.fn(),
    });

    // Diagnostics panel is hidden initially when no error or saved log exists.
    expect(container.querySelector('[aria-label="Turnleaf diagnostics log"]')).toBeNull();
    expect(
      Array.from(container.querySelectorAll('button')).some((b) =>
        b.textContent?.includes('Copy diagnostics'),
      ),
    ).toBe(false);

    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = container.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    urlInput.value = 'https://private-kavita.example.com:5000';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'super-secret-api-key-999';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = container.querySelector('form')!;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForUi(() => {
      expect(container.querySelector('#connection-error')?.textContent).toContain(
        'Kavita rejected this auth key.',
      );
    });

    const viewButton = buttonByText(container, 'View diagnostics');
    const panelId = viewButton.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    expect(viewButton.getAttribute('aria-expanded')).toBe('false');
    const [collapsedPanel] = assertControlsReferencesResolve(container);
    expect(collapsedPanel?.id).toBe(panelId);
    expect(collapsedPanel?.hidden).toBe(true);
    expect(collapsedPanel?.querySelector('textarea')).toBeNull();

    const copyButton = buttonByText(container, 'Copy diagnostics');
    copyButton.click();

    await waitForUi(() => {
      expect(writeText).toHaveBeenCalledTimes(1);
    });
    const copiedLog = String(writeText.mock.calls[0]?.[0] ?? '');
    expect(copiedLog).toContain('endpoint=/api/Library/libraries status=401');
    expect(copiedLog).not.toContain('private-kavita.example.com');
    expect(copiedLog).not.toContain('super-secret-api-key-999');
    expect(copiedLog).not.toContain('secret-book-library');

    // When clipboard fails on Android/WebView, DiagnosticsPanel expands the readonly textarea.
    copyButton.click();

    const textarea = await waitForUi(() => {
      const field = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Turnleaf diagnostics log"]',
      );
      expect(field).not.toBeNull();
      return field!;
    });
    expect(buttonByText(container, 'Hide diagnostics').getAttribute('aria-expanded')).toBe('true');
    const [expandedPanel] = assertControlsReferencesResolve(container);
    expect(expandedPanel?.id).toBe(panelId);
    expect(expandedPanel?.hidden).toBe(false);
    expect(expandedPanel?.contains(textarea)).toBe(true);
    expect(textarea.readOnly).toBe(true);
    expect(textarea.value).toContain('endpoint=/api/Library/libraries status=401');
    expect(textarea.value).not.toContain('super-secret-api-key-999');
  });

  it('records allowlisted onboarding setup validation and storage failures without leaking inputs', async () => {
    const { container } = renderComponent(Onboarding, {
      onConnected: vi.fn(),
    });

    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]')!;
    urlInput.value = 'http://plain-http.example.local:5000';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    const form = container.querySelector('form')!;
    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForUi(() => {
      expect(buttonByText(container, 'View diagnostics')).toBeTruthy();
    });
    const logText = exportDiagnostics({ appVersion: '0.3.5', platform: 'web' });
    expect(logText).toContain('validation endpoint=local/setup detail=insecure-http-blocked');
    expect(logText).not.toContain('plain-http.example.local');

    // Also verify server-save-failed is logged when Kavita succeeds but SQLite saveServer fails.
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        status: 200,
        headers: { get: () => null },
        json: async () => [{ id: 1, name: 'Private Shelf', type: 2 }],
      })) as unknown as typeof fetch,
    );
    env.failSaveServer = true;

    urlInput.value = 'https://books.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    const keyInput = container.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    keyInput.value = 'valid-secret-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    form.dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));

    await waitForUi(() => {
      const afterStorageFailure = exportDiagnostics({ appVersion: '0.3.5', platform: 'web' });
      expect(afterStorageFailure).toContain(
        'startup endpoint=local/database detail=server-save-failed',
      );
      expect(afterStorageFailure).not.toContain('books.example.com');
      expect(afterStorageFailure).not.toContain('valid-secret-key');
      expect(afterStorageFailure).not.toContain('Private Shelf');
    });
  });

  it('shows compact DiagnosticsPanel on Onboarding when persisted logs exist, exposes disclosure state, and retains clear status until submit', async () => {
    window.localStorage.setItem(
      'turnleaf_diagnostics_v1',
      JSON.stringify([
        {
          at: '2026-11-21T09:00:00.000Z',
          category: 'request',
          endpoint: '/api/Health',
          detail: 'network-error',
        },
      ]),
    );

    const { container } = renderComponent(App);

    // Onboarding renders with compact DiagnosticsPanel visible immediately because logs exist.
    const viewButton = await waitForUi(() => buttonByText(container, 'View diagnostics'));
    const panelId = viewButton.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    expect(viewButton.getAttribute('aria-expanded')).toBe('false');
    const [collapsedOnboardingPanel] = assertControlsReferencesResolve(container);
    expect(collapsedOnboardingPanel?.id).toBe(panelId);
    expect(collapsedOnboardingPanel?.hidden).toBe(true);
    expect(collapsedOnboardingPanel?.querySelector('textarea')).toBeNull();

    const statusRegion = container.querySelector<HTMLElement>('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(statusRegion?.textContent).toBe('');

    viewButton.click();
    flushSync();

    const hideButton = buttonByText(container, 'Hide diagnostics');
    expect(hideButton.getAttribute('aria-expanded')).toBe('true');
    expect(hideButton.getAttribute('aria-controls')).toBe(panelId);

    const [panel] = assertControlsReferencesResolve(container);
    expect(panel?.id).toBe(panelId);
    expect(panel?.hidden).toBe(false);
    const textarea = panel!.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Turnleaf diagnostics log"]',
    )!;
    expect(textarea.value).toContain('endpoint=/api/Health detail=network-error');

    const selectSpy = vi.spyOn(textarea, 'select');
    buttonByText(container, 'Select all text').click();
    expect(selectSpy).toHaveBeenCalledOnce();

    // Clearing logs keeps DiagnosticsPanel mounted on Onboarding so focus and role="status" speech survive.
    const clearButton = buttonByText(container, 'Clear diagnostics');
    clearButton.focus();
    clearButton.click();

    await waitForUi(() => {
      expect(getDiagnosticCount()).toBe(0);
      expect(statusRegion?.textContent).toBe('Diagnostics cleared.');
    });
    expect(container.contains(clearButton)).toBe(true);
    expect(document.activeElement).toBe(clearButton);
    expect(container.textContent).toContain('Diagnostics (0)');

    // Repeated clear clicks reset and re-populate the persistent status region.
    clearButton.click();
    await waitForUi(() => {
      expect(statusRegion?.textContent).toBe('Diagnostics cleared.');
    });

    // Submitting Onboarding resets the latched panel state before evaluating the new connection attempt.
    let resolveFetch!: (value: unknown) => void;
    vi.stubGlobal(
      'fetch',
      vi.fn(
        () =>
          new Promise((resolve) => {
            resolveFetch = resolve;
          }),
      ) as unknown as typeof fetch,
    );
    const urlInput = container.querySelector<HTMLInputElement>('input[type="url"]')!;
    const keyInput = container.querySelector<HTMLInputElement>('#kavita-auth-key')!;
    urlInput.value = 'https://books.example.com';
    urlInput.dispatchEvent(new Event('input', { bubbles: true }));
    keyInput.value = 'valid-key';
    keyInput.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    container
      .querySelector('form')!
      .dispatchEvent(new SubmitEvent('submit', { bubbles: true, cancelable: true }));
    flushSync();

    expect(
      Array.from(container.querySelectorAll('button')).some(
        (button) => button.textContent?.trim() === 'Clear diagnostics',
      ),
    ).toBe(false);

    await waitForUi(() => expect(resolveFetch).toBeTypeOf('function'));
    resolveFetch({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => [{ id: 1, name: 'Books', type: 2 }],
    });
  });

  it('hydrates prior logs on startup failure inside <main> with <h1>, scopes role="alert", exports via Android SAF picker without Directory.Documents, expands on export failure, and clears on reset', async () => {
    env.native = true;
    env.platform = 'android';
    env.failGetServer = true;
    env.files.set(
      'DATA:diagnostics.json',
      JSON.stringify([
        {
          at: '2026-11-21T08:00:00.000Z',
          category: 'response',
          endpoint: 'https://secret.example/api/Library/libraries?apiKey=secret',
          status: 500,
        },
      ]),
    );

    const exportTextSpy = vi
      .spyOn(AppPrivateTransfer, 'exportText')
      .mockResolvedValueOnce({ exported: true, fileName: 'turnleaf-diagnostics-picked.txt' });

    const { container } = renderComponent(App);

    const main = await waitForUi(() => {
      const el = container.querySelector('main');
      expect(el).not.toBeNull();
      expect(el?.querySelector('[role="alert"]')?.textContent).toContain(
        'Turnleaf could not open its local data.',
      );
      return el!;
    });

    const heading = main.querySelector('h1');
    expect(heading).not.toBeNull();
    expect(heading?.textContent?.trim()).toBe('Unable to open Turnleaf');

    const alerts = main.querySelectorAll('[role="alert"]');
    expect(alerts).toHaveLength(1);
    const alert = alerts[0]!;
    expect(alert.tagName).toBe('P');
    expect(alert.querySelector('button')).toBeNull();
    expect(alert.querySelector('[role="status"]')).toBeNull();

    const toggleButton = buttonByText(main, 'View diagnostics');
    const panelId = toggleButton.getAttribute('aria-controls');
    expect(panelId).toBeTruthy();
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');
    const [collapsedStartupPanel] = assertControlsReferencesResolve(main);
    expect(collapsedStartupPanel?.id).toBe(panelId);
    expect(collapsedStartupPanel?.hidden).toBe(true);
    expect(collapsedStartupPanel?.querySelector('textarea')).toBeNull();

    // Native Android export succeeds via AppPrivateTransfer.exportText without touching Directory.Documents.
    const downloadButton = buttonByText(main, 'Download log');
    expect(alert.contains(downloadButton)).toBe(false);
    downloadButton.click();

    await waitForUi(() => {
      expect(exportTextSpy).toHaveBeenCalledOnce();
    });
    expect(Filesystem.writeFile).not.toHaveBeenCalledWith(
      expect.objectContaining({ directory: 'DOCUMENTS' }),
    );
    const statusRegion = main.querySelector<HTMLElement>('[role="status"]');
    expect(statusRegion).not.toBeNull();
    expect(alert.contains(statusRegion)).toBe(false);
    await waitForUi(() => {
      expect(statusRegion?.textContent).toContain(
        'Saved as turnleaf-diagnostics-picked.txt. Review it before sharing.',
      );
    });

    const exportedPayload = exportTextSpy.mock.calls[0]?.[0];
    expect(exportedPayload?.fileName).toMatch(/^turnleaf-diagnostics-\d+\.txt$/);
    expect(exportedPayload?.content).toContain(
      '2026-11-21T08:00:00.000Z response endpoint=/api/Library/libraries status=500',
    );
    expect(exportedPayload?.content).toContain(
      'startup endpoint=local/database detail=database-open-failed',
    );
    expect(exportedPayload?.content).not.toContain('secret.example');
    expect(Array.from(env.files.keys()).some((key) => key.startsWith('DOCUMENTS:'))).toBe(false);

    // Dismissing the Android picker clears exporting quietly without expanding the fallback viewer.
    exportTextSpy.mockResolvedValueOnce({ exported: false });
    downloadButton.click();

    await waitForUi(() => {
      expect(exportTextSpy).toHaveBeenCalledTimes(2);
      expect(downloadButton.disabled).toBe(false);
    });
    expect(statusRegion?.textContent).toBe('');
    expect(toggleButton.getAttribute('aria-expanded')).toBe('false');

    // When the Android picker is unavailable, expands readonly textarea and updates aria-expanded to true.
    exportTextSpy.mockRejectedValueOnce(
      new Error('No document picker is available on this device.'),
    );
    downloadButton.click();

    const textarea = await waitForUi(() => {
      const field = main.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Turnleaf diagnostics log"]',
      );
      expect(field).not.toBeNull();
      return field!;
    });
    expect(buttonByText(main, 'Hide diagnostics').getAttribute('aria-expanded')).toBe('true');
    const [expandedStartupPanel] = assertControlsReferencesResolve(main);
    expect(expandedStartupPanel?.id).toBe(panelId);
    expect(expandedStartupPanel?.hidden).toBe(false);
    expect(expandedStartupPanel?.contains(textarea)).toBe(true);
    expect(textarea.value).toContain('detail=database-open-failed');

    // Resetting local data opens ConfirmDialog without window.confirm and clears both in-memory and persisted Directory.Data diagnostics.
    const confirmSpy = vi.spyOn(window, 'confirm');
    env.failGetServer = false;
    buttonByText(main, 'Reset local data').click();

    const dialog = await waitForUi(() => {
      const el = container.querySelector<HTMLElement>('[role="alertdialog"]');
      expect(el).not.toBeNull();
      return el!;
    });
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(dialog.textContent).not.toContain('Export backup first');
    buttonByText(dialog, 'Reset local data').click();

    await waitForUi(() => {
      expect(getDiagnosticCount()).toBe(0);
      expect(env.files.has('DATA:diagnostics.json')).toBe(false);
    });
  });

  it('exports iOS diagnostics via IOSNoteExport.exportText and opens the fallback viewer on cancel or error', async () => {
    env.native = true;
    env.platform = 'ios';
    recordDiagnostic({
      category: 'startup',
      endpoint: 'local/filesystem',
      detail: 'namespace-file-cleanup-failed',
    });

    const iosExportSpy = vi
      .spyOn(IOSNoteExport, 'exportText')
      .mockResolvedValueOnce({ exported: true, fileName: 'turnleaf-diagnostics-ios.txt' });

    const { container } = renderComponent(DiagnosticsPanel, {});
    const downloadButton = buttonByText(container, 'Download log');
    const statusRegion = container.querySelector<HTMLElement>('[role="status"]')!;

    downloadButton.click();

    await waitForUi(() => {
      expect(iosExportSpy).toHaveBeenCalledOnce();
      expect(statusRegion.textContent).toBe(
        'Saved as turnleaf-diagnostics-ios.txt. Review it before sharing.',
      );
    });
    expect(Filesystem.writeFile).not.toHaveBeenCalledWith(
      expect.objectContaining({ directory: 'DOCUMENTS' }),
    );
    expect(iosExportSpy.mock.calls[0]?.[0]).toMatchObject({
      filename: expect.stringMatching(/^turnleaf-diagnostics-\d+\.txt$/),
      content: expect.stringContaining(
        'startup endpoint=local/filesystem detail=namespace-file-cleanup-failed',
      ),
    });
    expect(container.querySelector('textarea[aria-label="Turnleaf diagnostics log"]')).toBeNull();

    // Canceling the iOS picker opens the fallback log viewer and clears exporting.
    iosExportSpy.mockResolvedValueOnce({ exported: false });
    downloadButton.click();

    const cancelTextarea = await waitForUi(() => {
      const field = container.querySelector<HTMLTextAreaElement>(
        'textarea[aria-label="Turnleaf diagnostics log"]',
      );
      expect(field).not.toBeNull();
      return field!;
    });
    expect(downloadButton.disabled).toBe(false);
    expect(cancelTextarea.value).toContain('detail=namespace-file-cleanup-failed');
    expect(buttonByText(container, 'Hide diagnostics').getAttribute('aria-expanded')).toBe('true');

    // Collapse viewer, then verify missing picker rejection also opens fallback viewer.
    buttonByText(container, 'Hide diagnostics').click();
    flushSync();
    expect(container.querySelector('textarea[aria-label="Turnleaf diagnostics log"]')).toBeNull();

    iosExportSpy.mockRejectedValueOnce(new Error('Text export is unavailable.'));
    downloadButton.click();

    await waitForUi(() => {
      expect(
        container.querySelector('textarea[aria-label="Turnleaf diagnostics log"]'),
      ).not.toBeNull();
    });
    expect(statusRegion.textContent).toContain('Download is unavailable here.');
    expect(downloadButton.disabled).toBe(false);
  });

  it('exposes unique disclosure IDs, custom panelId support, and persistent status in Settings DiagnosticsPanel', async () => {
    recordDiagnostic({
      category: 'request',
      endpoint: '/api/Health',
      detail: 'network-error',
    });

    const first = renderComponent(DiagnosticsPanel, {});
    const second = renderComponent(DiagnosticsPanel, {});
    const custom = renderComponent(DiagnosticsPanel, { panelId: 'custom-settings-diagnostics' });

    const firstToggle = buttonByText(first.container, 'View diagnostics');
    const secondToggle = buttonByText(second.container, 'View diagnostics');
    const customToggle = buttonByText(custom.container, 'View diagnostics');

    const firstPanelId = firstToggle.getAttribute('aria-controls');
    const secondPanelId = secondToggle.getAttribute('aria-controls');
    expect(firstPanelId).toBeTruthy();
    expect(secondPanelId).toBeTruthy();
    expect(firstPanelId).not.toBe(secondPanelId);
    expect(customToggle.getAttribute('aria-controls')).toBe('custom-settings-diagnostics');

    expect(firstToggle.getAttribute('aria-expanded')).toBe('false');
    const [firstCollapsedTarget] = assertControlsReferencesResolve(first.container);
    const [secondCollapsedTarget] = assertControlsReferencesResolve(second.container);
    const [customCollapsedTarget] = assertControlsReferencesResolve(custom.container);
    expect(firstCollapsedTarget?.id).toBe(firstPanelId);
    expect(firstCollapsedTarget?.hidden).toBe(true);
    expect(secondCollapsedTarget?.id).toBe(secondPanelId);
    expect(secondCollapsedTarget?.hidden).toBe(true);
    expect(customCollapsedTarget?.id).toBe('custom-settings-diagnostics');
    expect(customCollapsedTarget?.hidden).toBe(true);
    expect(customCollapsedTarget?.querySelector('textarea')).toBeNull();

    customToggle.click();
    flushSync();

    expect(buttonByText(custom.container, 'Hide diagnostics').getAttribute('aria-expanded')).toBe(
      'true',
    );
    const [customPanel] = assertControlsReferencesResolve(custom.container);
    expect(customPanel?.id).toBe('custom-settings-diagnostics');
    expect(customPanel?.hidden).toBe(false);
    expect(
      customPanel?.querySelector('textarea[aria-label="Turnleaf diagnostics log"]'),
    ).not.toBeNull();

    const status = custom.container.querySelector<HTMLElement>('[role="status"]');
    expect(status).not.toBeNull();
    expect(status?.textContent).toBe('');

    buttonByText(custom.container, 'Clear diagnostics').click();
    await waitForUi(() => {
      expect(status?.textContent).toBe('Diagnostics cleared.');
    });
  });

  it('renders identical DOM structure, button order, classes, rows, and ARIA attributes across compact and settings modes', async () => {
    let resolveExport: (() => void) | null = null;
    env.native = true;
    vi.spyOn(AppPrivateTransfer, 'exportText').mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExport = () => resolve({ exported: true, fileName: 'turnleaf-diagnostics.txt' });
        }),
    );

    recordDiagnostic({
      category: 'request',
      endpoint: '/api/Health',
      detail: 'network-error',
    });

    // 1. Compact mode
    const { container: compactRoot } = renderComponent(DiagnosticsPanel, {
      compact: true,
      kavitaVersion: '0.8.2',
    });

    expect(compactRoot.firstElementChild?.className).toBe(
      'min-w-0 rounded-xl border border-[var(--control-border)] p-3 text-left',
    );

    const compactButtonsClosed = Array.from(compactRoot.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(compactButtonsClosed).toEqual([
      'Copy diagnostics',
      'Download log',
      'View diagnostics',
      'Clear diagnostics',
    ]);
    for (const button of compactRoot.querySelectorAll('button')) {
      expect(button.className).toBe(
        'btn btn-sm btn-multiline min-h-11 preset-tonal-surface !text-sm',
      );
      expect(button.disabled).toBe(false);
    }

    // Only Download log binds disabled={exporting} while an export is in flight.
    buttonByText(compactRoot, 'Download log').click();
    flushSync();
    expect(buttonByText(compactRoot, 'Download log').disabled).toBe(true);
    expect(buttonByText(compactRoot, 'Copy diagnostics').disabled).toBe(false);
    expect(buttonByText(compactRoot, 'View diagnostics').disabled).toBe(false);
    expect(buttonByText(compactRoot, 'Clear diagnostics').disabled).toBe(false);

    resolveExport!();
    await waitForUi(() => {
      expect(buttonByText(compactRoot, 'Download log').disabled).toBe(false);
    });

    const compactStatus = compactRoot.querySelector<HTMLElement>('[role="status"]')!;
    expect(compactStatus.className).toBe('mt-2 break-words text-xs text-surface-800-200');

    const [compactCollapsedTarget] = assertControlsReferencesResolve(compactRoot);
    expect(compactCollapsedTarget?.hidden).toBe(true);
    expect(compactCollapsedTarget?.className).toBe('hidden');

    buttonByText(compactRoot, 'View diagnostics').click();
    flushSync();

    const [compactExpandedTarget] = assertControlsReferencesResolve(compactRoot);
    expect(compactExpandedTarget).toBe(compactCollapsedTarget);
    expect(compactExpandedTarget?.hidden).toBe(false);
    expect(compactExpandedTarget?.className).toBe('mt-3 grid gap-2');

    const compactButtonsOpen = Array.from(compactRoot.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(compactButtonsOpen).toEqual([
      'Copy diagnostics',
      'Download log',
      'Hide diagnostics',
      'Clear diagnostics',
      'Select all text',
    ]);

    const compactTextarea = compactRoot.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Turnleaf diagnostics log"]',
    )!;
    expect(compactTextarea.getAttribute('rows')).toBe('7');
    expect(compactTextarea.className).toBe('input min-h-36 w-full font-mono text-xs');
    expect(compactTextarea.readOnly).toBe(true);
    expect(buttonByText(compactRoot, 'Select all text').className).toBe(
      'btn btn-sm btn-multiline min-h-11 preset-tonal-surface justify-self-start !text-sm',
    );
    expect(compactTextarea.previousElementSibling?.className).toBe('text-xs text-surface-700-300');

    // 2. Default settings mode
    const { container: settingsRoot } = renderComponent(DiagnosticsPanel, {
      kavitaVersion: '0.8.4',
    });

    const section = settingsRoot.querySelector('section')!;
    expect(section.getAttribute('aria-labelledby')).toBe('library-settings-diagnostics-title');
    expect(section.querySelector('#library-settings-diagnostics-title')?.textContent?.trim()).toBe(
      'Diagnostics',
    );
    expect(buttonByText(settingsRoot, 'Copy diagnostics').parentElement?.className).toBe(
      'mt-3 grid grid-cols-1 gap-2 sm:grid-cols-2',
    );

    const settingsButtonsClosed = Array.from(settingsRoot.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(settingsButtonsClosed).toEqual([
      'Copy diagnostics',
      'Download log',
      'View diagnostics',
      'Clear diagnostics',
    ]);
    expect(buttonByText(settingsRoot, 'Copy diagnostics').className).toBe(
      'btn btn-multiline min-h-11 preset-tonal-surface',
    );
    expect(buttonByText(settingsRoot, 'Download log').className).toBe(
      'btn btn-multiline min-h-11 preset-tonal-surface',
    );
    expect(buttonByText(settingsRoot, 'View diagnostics').className).toBe(
      'btn btn-multiline min-h-11 preset-tonal-surface mt-2 w-full',
    );
    expect(buttonByText(settingsRoot, 'Clear diagnostics').className).toBe(
      'btn btn-multiline min-h-11 preset-tonal-surface mt-2 w-full',
    );

    const [settingsCollapsedTarget] = assertControlsReferencesResolve(settingsRoot);
    expect(settingsCollapsedTarget?.hidden).toBe(true);
    expect(settingsCollapsedTarget?.className).toBe('hidden');

    buttonByText(settingsRoot, 'View diagnostics').click();
    flushSync();

    const [settingsExpandedTarget] = assertControlsReferencesResolve(settingsRoot);
    expect(settingsExpandedTarget).toBe(settingsCollapsedTarget);
    expect(settingsExpandedTarget?.hidden).toBe(false);
    expect(settingsExpandedTarget?.className).toBe('mt-3 grid gap-2');

    // In settings mode, Clear diagnostics stays below the open fallback viewer.
    const settingsButtonsOpen = Array.from(settingsRoot.querySelectorAll('button')).map((b) =>
      b.textContent?.trim(),
    );
    expect(settingsButtonsOpen).toEqual([
      'Copy diagnostics',
      'Download log',
      'Hide diagnostics',
      'Select all text',
      'Clear diagnostics',
    ]);

    const settingsTextarea = settingsRoot.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Turnleaf diagnostics log"]',
    )!;
    expect(settingsTextarea.getAttribute('rows')).toBe('10');
    expect(settingsTextarea.className).toBe('input min-h-48 w-full font-mono text-xs');
    expect(settingsTextarea.readOnly).toBe(true);
    expect(settingsTextarea.value).toContain('Kavita version: 0.8.4');
    expect(buttonByText(settingsRoot, 'Select all text').className).toBe(
      'btn btn-multiline min-h-11 preset-tonal-surface',
    );
    expect(settingsTextarea.previousElementSibling?.className).toBe('text-sm text-surface-700-300');

    const settingsFocusSpy = vi.spyOn(settingsTextarea, 'focus');
    const settingsSelectSpy = vi.spyOn(settingsTextarea, 'select');
    buttonByText(settingsRoot, 'Select all text').click();
    expect(settingsFocusSpy).toHaveBeenCalledOnce();
    expect(settingsSelectSpy).toHaveBeenCalledOnce();

    buttonByText(settingsRoot, 'Clear diagnostics').click();
    await waitForUi(() => {
      const settingsStatus = settingsRoot.querySelector<HTMLElement>('[role="status"]')!;
      expect(settingsStatus.className).toBe('mt-2 break-words text-sm text-surface-700-300');
      expect(settingsStatus.textContent).toBe('Diagnostics cleared.');
    });
  });

  it('resolves every rendered aria-controls reference before and after expansion in compact and full variants', () => {
    recordDiagnostic({
      category: 'request',
      endpoint: '/api/Health',
      detail: 'network-error',
    });

    for (const compact of [true, false]) {
      const { container } = renderComponent(DiagnosticsPanel, { compact });

      // Before expansion: aria-controls resolves to a mounted, hidden wrapper with no rendered textarea.
      const viewButton = buttonByText(container, 'View diagnostics');
      expect(viewButton.getAttribute('aria-expanded')).toBe('false');
      const [beforeTarget] = assertControlsReferencesResolve(container);
      expect(beforeTarget?.hidden).toBe(true);
      expect(beforeTarget?.querySelector('textarea')).toBeNull();

      // After expansion: aria-controls resolves to the same wrapper, now unhidden and containing the log viewer.
      viewButton.click();
      flushSync();

      const hideButton = buttonByText(container, 'Hide diagnostics');
      expect(hideButton.getAttribute('aria-expanded')).toBe('true');
      const [expandedTarget] = assertControlsReferencesResolve(container);
      expect(expandedTarget).toBe(beforeTarget);
      expect(expandedTarget?.hidden).toBe(false);
      expect(
        expandedTarget?.querySelector('textarea[aria-label="Turnleaf diagnostics log"]'),
      ).not.toBeNull();

      // After collapsing again: aria-controls continues to resolve to the mounted hidden wrapper.
      hideButton.click();
      flushSync();

      expect(buttonByText(container, 'View diagnostics').getAttribute('aria-expanded')).toBe(
        'false',
      );
      const [collapsedAgainTarget] = assertControlsReferencesResolve(container);
      expect(collapsedAgainTarget).toBe(beforeTarget);
      expect(collapsedAgainTarget?.hidden).toBe(true);
      expect(collapsedAgainTarget?.querySelector('textarea')).toBeNull();
    }
  });

  it('refreshes the open viewer when kavitaVersion or log entries change without redundant exportDiagnostics calls', async () => {
    const reactiveProps = new SvelteMap<'kavitaVersion', string | null>([
      ['kavitaVersion', '0.8.2'],
    ]);
    const exportSpy = vi.mocked(exportDiagnostics);
    exportSpy.mockClear();

    const container = document.createElement('div');
    document.body.append(container);
    const instance = mount(DiagnosticsPanel, {
      target: container,
      props: {
        get kavitaVersion() {
          return reactiveProps.get('kavitaVersion');
        },
      },
    });
    flushSync();

    // Hidden on mount and hidden background log events do not run exportDiagnostics.
    expect(exportSpy).not.toHaveBeenCalled();

    recordDiagnostic({
      category: 'request',
      endpoint: '/api/Health',
      detail: 'network-error',
    });
    flushSync();
    expect(exportSpy).not.toHaveBeenCalled();

    // Opening the viewer exports once synchronously via subscribeDiagnostics.
    buttonByText(container, 'View diagnostics').click();
    flushSync();
    expect(exportSpy).toHaveBeenCalledTimes(1);

    const textarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Turnleaf diagnostics log"]',
    )!;
    expect(textarea.value).toContain('Kavita version: 0.8.2');
    expect(textarea.value).toContain('endpoint=/api/Health detail=network-error');

    // Updating kavitaVersion while open refreshes the viewer with exactly one exportDiagnostics call.
    exportSpy.mockClear();
    reactiveProps.set('kavitaVersion', '0.8.5');
    flushSync();
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(textarea.value).toContain('Kavita version: 0.8.5');

    // New diagnostic events while open also trigger a single exportDiagnostics refresh.
    exportSpy.mockClear();
    recordDiagnostic({
      category: 'response',
      endpoint: '/api/Library/libraries',
      status: 503,
    });
    flushSync();
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(textarea.value).toContain('endpoint=/api/Library/libraries status=503');

    // Hiding the viewer does not trigger redundant exports.
    exportSpy.mockClear();
    buttonByText(container, 'Hide diagnostics').click();
    flushSync();
    expect(exportSpy).not.toHaveBeenCalled();

    // Reopening via web download rebinds diagnosticsField and tracks kavitaVersion updates.
    vi.spyOn(URL, 'createObjectURL').mockReturnValueOnce('blob:turnleaf-diagnostics');
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementationOnce(() => {});
    buttonByText(container, 'Download log').click();
    await waitForUi(() => {
      expect(
        container.querySelector('textarea[aria-label="Turnleaf diagnostics log"]'),
      ).not.toBeNull();
    });

    const reboundTextarea = container.querySelector<HTMLTextAreaElement>(
      'textarea[aria-label="Turnleaf diagnostics log"]',
    )!;
    const reboundSelectSpy = vi.spyOn(reboundTextarea, 'select');
    buttonByText(container, 'Select all text').click();
    expect(reboundSelectSpy).toHaveBeenCalledOnce();

    exportSpy.mockClear();
    reactiveProps.set('kavitaVersion', '0.8.6');
    flushSync();
    expect(exportSpy).toHaveBeenCalledTimes(1);
    expect(reboundTextarea.value).toContain('Kavita version: 0.8.6');

    exportSpy.mockClear();
    await unmount(instance);
    recordDiagnostic({
      category: 'request',
      endpoint: '/api/Health',
      detail: 'timeout',
    });
    flushSync();
    expect(exportSpy).not.toHaveBeenCalled();
  });
});
