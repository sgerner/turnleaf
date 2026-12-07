import { fileURLToPath } from 'node:url';
import { build, type Rollup } from 'vite';
import { describe, expect, it } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const VITE_CONFIG_PATH = fileURLToPath(new URL('../vite.config.ts', import.meta.url));

function getOutputChunks(result: Awaited<ReturnType<typeof build>>): Rollup.OutputChunk[] {
  const outputs = Array.isArray(result)
    ? result.flatMap((entry) => ('output' in entry ? entry.output : []))
    : 'output' in result
      ? result.output
      : [];
  return outputs.filter((item): item is Rollup.OutputChunk => item.type === 'chunk');
}

function normalizeModulePath(id: string): string {
  return id.replace(/\\/g, '/');
}

function collectStaticChunkClosure(
  start: Rollup.OutputChunk,
  chunksByFileName: ReadonlyMap<string, Rollup.OutputChunk>,
): Rollup.OutputChunk[] {
  const visited = new Set<string>();
  const ordered: Rollup.OutputChunk[] = [];
  const queue: string[] = [start.fileName];
  while (queue.length > 0) {
    const fileName = queue.shift()!;
    if (visited.has(fileName)) continue;
    visited.add(fileName);
    const chunk = chunksByFileName.get(fileName);
    if (!chunk) continue;
    ordered.push(chunk);
    for (const imported of chunk.imports) {
      queue.push(imported);
    }
  }
  return ordered;
}

describe('startup entry bundle guardrails', () => {
  it('emits chunks under 500 kB raw with zero warnings and keeps inactive views and download modules out of cold-boot closures', async () => {
    const warnings: string[] = [];
    const previousVitestEnv = process.env.VITEST;
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    let result: Awaited<ReturnType<typeof build>>;
    try {
      result = await build({
        root: REPO_ROOT,
        configFile: VITE_CONFIG_PATH,
        mode: 'production',
        customLogger: {
          info() {},
          warn(msg) {
            if (!msg.includes('[PLUGIN_TIMINGS]')) {
              warnings.push(msg);
            }
          },
          warnOnce(msg) {
            if (!msg.includes('[PLUGIN_TIMINGS]')) {
              warnings.push(msg);
            }
          },
          error(msg) {
            warnings.push(`ERROR: ${msg}`);
          },
          clearScreen() {},
          hasErrorLogged: () => false,
          hasWarned: false,
        },
        build: { write: false },
      });
    } finally {
      if (previousVitestEnv !== undefined) {
        process.env.VITEST = previousVitestEnv;
      }
      if (previousNodeEnv !== undefined) {
        process.env.NODE_ENV = previousNodeEnv;
      } else {
        delete process.env.NODE_ENV;
      }
    }

    expect(warnings).toEqual([]);

    const chunks = getOutputChunks(result);
    const chunksByFileName = new Map(chunks.map((chunk) => [chunk.fileName, chunk]));

    for (const chunk of chunks) {
      const chunkBytes = Buffer.byteLength(chunk.code, 'utf8');
      expect(
        chunkBytes,
        `expected ${chunk.fileName} (${chunkBytes} bytes) to stay under 500 kB`,
      ).toBeLessThan(500 * 1000);
    }

    const entryChunk = chunks.find((chunk) => chunk.isEntry);
    expect(entryChunk).toBeDefined();

    const entryBytes = Buffer.byteLength(entryChunk!.code, 'utf8');
    expect(entryBytes).toBeLessThan(500 * 1000);

    const entryClosure = collectStaticChunkClosure(entryChunk!, chunksByFileName);
    const entryClosureBytes = entryClosure.reduce(
      (sum, chunk) => sum + Buffer.byteLength(chunk.code, 'utf8'),
      0,
    );
    expect(entryClosureBytes).toBeLessThan(500 * 1000);

    const entryClosureModules = entryClosure.flatMap((chunk) =>
      Object.keys(chunk.modules).map(normalizeModulePath),
    );
    expect(entryClosureModules.some((id) => id.endsWith('/src/main.ts'))).toBe(true);
    expect(entryClosureModules.some((id) => id.endsWith('/src/App.svelte'))).toBe(true);
    expect(
      entryClosureModules.some((id) => id.endsWith('/src/lib/downloads/transfer-errors.ts')),
    ).toBe(true);
    expect(entryClosureModules.some((id) => id.endsWith('/src/lib/reader/note-meta.ts'))).toBe(
      true,
    );

    for (const deferredSuffix of [
      '/src/lib/components/Onboarding.svelte',
      '/src/lib/components/Library.svelte',
      '/src/lib/components/DiagnosticsPanel.svelte',
      '/src/lib/components/ConfirmDialog.svelte',
      '/src/lib/downloads/native-download.ts',
      '/src/lib/downloads/epub-validation.ts',
      '/src/lib/downloads/download-session.ts',
      '/src/lib/components/book-open.ts',
      '/src/lib/reader/notes-backup.ts',
      '/src/lib/native/document-export.ts',
    ]) {
      expect(
        entryClosureModules.some((id) => id.endsWith(deferredSuffix)),
        `expected startup closure to exclude ${deferredSuffix}`,
      ).toBe(false);
    }

    const onboardingChunk = chunks.find((chunk) => chunk.fileName.includes('Onboarding-'));
    expect(onboardingChunk).toBeDefined();
    const onboardingClosureModules = collectStaticChunkClosure(
      onboardingChunk!,
      chunksByFileName,
    ).flatMap((chunk) => Object.keys(chunk.modules).map(normalizeModulePath));
    for (const excludedFromOnboarding of [
      '/src/lib/components/Library.svelte',
      '/src/lib/downloads/native-download.ts',
      '/src/lib/downloads/download-session.ts',
      '/src/lib/downloads/epub-validation.ts',
      '/src/lib/components/book-open.ts',
      '/src/lib/reader/notes-backup.ts',
      '/src/lib/native/document-export.ts',
    ]) {
      expect(
        onboardingClosureModules.some((id) => id.endsWith(excludedFromOnboarding)),
        `expected Onboarding closure to exclude ${excludedFromOnboarding}`,
      ).toBe(false);
    }

    const libraryChunk = chunks.find((chunk) => chunk.fileName.includes('Library-'));
    expect(libraryChunk).toBeDefined();
    const libraryClosureModules = collectStaticChunkClosure(
      libraryChunk!,
      chunksByFileName,
    ).flatMap((chunk) => Object.keys(chunk.modules).map(normalizeModulePath));
    for (const excludedFromLibrary of [
      '/src/lib/components/Onboarding.svelte',
      '/src/lib/downloads/epub-validation.ts',
      '/src/lib/downloads/download-session.ts',
      '/src/lib/components/book-open.ts',
      '/src/lib/reader/notes-backup.ts',
      '/src/lib/native/document-export.ts',
    ]) {
      expect(
        libraryClosureModules.some((id) => id.endsWith(excludedFromLibrary)),
        `expected Library closure to exclude ${excludedFromLibrary}`,
      ).toBe(false);
    }
  }, 30_000);
});
