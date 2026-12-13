import {
  parseDictionaryEntryLine,
  parseDictionaryHeader,
  parseDictionaryManifest,
  parseHttpUrl,
  type DictionaryEntryRow,
  type DictionaryManifest,
  type InstalledDictionary,
} from './dictionary-format';
import type { DictionaryStore } from './dictionary-store';

export const MAX_DICTIONARY_FILE_BYTES = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_LINE_LENGTH = 64 * 1024;
const MAX_ENTRIES = 3_000_000;
const BATCH_SIZE = 1_000;

export type DictionaryImportErrorReason =
  'invalid-manifest' | 'invalid-file' | 'checksum' | 'too-large' | 'network' | 'unsupported';

export class DictionaryImportError extends Error {
  constructor(readonly reason: DictionaryImportErrorReason) {
    super(`Dictionary import failed: ${reason}`);
    this.name = 'DictionaryImportError';
  }
}

export function assertDictionaryEntryLimit(
  imported: number,
  pending: number,
  limit = MAX_ENTRIES,
): void {
  if (imported + pending > limit) throw new DictionaryImportError('too-large');
}

export interface DictionaryImportProgress {
  phase: 'download' | 'import';
  /** Bytes downloaded or entries imported so far. */
  done: number;
  total?: number | undefined;
}

export interface DictionaryImportOptions {
  signal?: AbortSignal | undefined;
  onProgress?: ((progress: DictionaryImportProgress) => void) | undefined;
  /** Hands control back between batches so imports never block the UI. */
  yieldToMain?: (() => Promise<void>) | undefined;
}

function defaultYield(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function isGzip(blob: Blob): Promise<boolean> {
  const head = new Uint8Array(await blob.slice(0, 2).arrayBuffer());
  return head[0] === 0x1f && head[1] === 0x8b;
}

export function limitDictionaryStream(
  stream: ReadableStream<Uint8Array>,
  limit = MAX_DICTIONARY_FILE_BYTES,
): ReadableStream<Uint8Array> {
  let total = 0;
  return stream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > limit) throw new DictionaryImportError('too-large');
        controller.enqueue(chunk);
      },
    }),
  );
}

async function* lines(stream: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = stream
    .pipeThrough(new TextDecoderStream() as unknown as ReadableWritablePair<string, Uint8Array>)
    .getReader();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;
      let newline = buffer.indexOf('\n');
      while (newline >= 0) {
        if (newline > MAX_LINE_LENGTH) throw new DictionaryImportError('invalid-file');
        yield buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf('\n');
      }
      if (buffer.length > MAX_LINE_LENGTH) throw new DictionaryImportError('invalid-file');
    }
    if (buffer.length > MAX_LINE_LENGTH) throw new DictionaryImportError('invalid-file');
    if (buffer) yield buffer;
  } finally {
    reader.releaseLock();
  }
}

/**
 * Imports a Turnleaf dictionary file (JSON Lines, optionally gzip) into the
 * store, replacing any installed copy. Invalid lines are skipped; a missing or
 * invalid header rejects the whole file.
 */
export async function importDictionaryFile(
  file: Blob,
  store: DictionaryStore,
  options: DictionaryImportOptions = {},
): Promise<InstalledDictionary> {
  if (file.size > MAX_DICTIONARY_FILE_BYTES) throw new DictionaryImportError('too-large');
  const yieldToMain = options.yieldToMain ?? defaultYield;
  let stream: ReadableStream<Uint8Array> = file.stream();
  if (await isGzip(file)) {
    if (typeof DecompressionStream !== 'function') throw new DictionaryImportError('unsupported');
    stream = stream.pipeThrough(
      new DecompressionStream('gzip') as unknown as ReadableWritablePair<Uint8Array, Uint8Array>,
    );
  }
  const iterator = lines(limitDictionaryStream(stream));
  let headerLine: string | undefined;
  try {
    for (;;) {
      const next = await iterator.next();
      if (next.done) break;
      if (next.value.trim()) {
        headerLine = next.value;
        break;
      }
    }
  } catch (error) {
    if (error instanceof DictionaryImportError) throw error;
    throw new DictionaryImportError('invalid-file');
  }
  const header = headerLine ? parseDictionaryHeader(headerLine) : null;
  if (!header) {
    await iterator.return(undefined);
    throw new DictionaryImportError('invalid-file');
  }

  const sink = await store.beginImport(header);
  let entries = 0;
  let batch: DictionaryEntryRow[] = [];
  try {
    for (;;) {
      let next: IteratorResult<string>;
      try {
        next = await iterator.next();
      } catch (error) {
        if (error instanceof DictionaryImportError) throw error;
        throw new DictionaryImportError('invalid-file');
      }
      if (next.done) break;
      if (options.signal?.aborted) throw options.signal.reason;
      const row = parseDictionaryEntryLine(next.value);
      if (!row) continue;
      batch.push(row);
      if (batch.length >= BATCH_SIZE) {
        assertDictionaryEntryLimit(entries, batch.length);
        await sink.add(batch);
        entries += batch.length;
        batch = [];
        options.onProgress?.({ phase: 'import', done: entries });
        await yieldToMain();
      }
    }
    if (batch.length > 0) {
      assertDictionaryEntryLimit(entries, batch.length);
      await sink.add(batch);
      entries += batch.length;
    }
    if (entries === 0) throw new DictionaryImportError('invalid-file');
    options.onProgress?.({ phase: 'import', done: entries });
    return await sink.commit(entries);
  } catch (error) {
    await sink.abort();
    throw error;
  }
}

async function readLimited(
  response: Response,
  limit: number,
  onProgress?: (done: number) => void,
): Promise<Blob> {
  const declared = Number(response.headers.get('content-length') ?? 0);
  if (declared > limit) throw new DictionaryImportError('too-large');
  if (!response.body) {
    const blob = await response.blob();
    if (blob.size > limit) throw new DictionaryImportError('too-large');
    return blob;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => undefined);
      throw new DictionaryImportError('too-large');
    }
    chunks.push(value);
    onProgress?.(total);
  }
  return new Blob(chunks as BlobPart[]);
}

async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function fetchDictionaryManifest(
  manifestUrl: string,
  options: { fetch?: typeof fetch | undefined; signal?: AbortSignal | undefined } = {},
): Promise<DictionaryManifest> {
  const url = parseHttpUrl(
    manifestUrl,
    typeof location !== 'undefined' ? location.href : undefined,
  );
  if (!url) throw new DictionaryImportError('invalid-manifest');
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: options.signal ?? null,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new DictionaryImportError('network');
  }
  if (!response.ok) throw new DictionaryImportError('network');
  let body: unknown;
  try {
    const text = await (await readLimited(response, MAX_MANIFEST_BYTES)).text();
    body = JSON.parse(text);
  } catch (error) {
    if (error instanceof DictionaryImportError) throw error;
    throw new DictionaryImportError('invalid-manifest');
  }
  const manifest = parseDictionaryManifest(body, response.url || url);
  if (!manifest) throw new DictionaryImportError('invalid-manifest');
  return manifest;
}

/** Downloads the dictionary named by a manifest, verifies it, and imports it. */
export async function downloadDictionary(
  manifestUrl: string,
  store: DictionaryStore,
  options: DictionaryImportOptions & { fetch?: typeof fetch | undefined } = {},
): Promise<InstalledDictionary> {
  const manifest = await fetchDictionaryManifest(manifestUrl, options);
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  let response: Response;
  try {
    response = await fetchImpl(manifest.url, {
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      signal: options.signal ?? null,
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new DictionaryImportError('network');
  }
  if (!response.ok) throw new DictionaryImportError('network');
  let file: Blob;
  try {
    file = await readLimited(response, MAX_DICTIONARY_FILE_BYTES, (done) =>
      options.onProgress?.({ phase: 'download', done, total: manifest.bytes }),
    );
  } catch (error) {
    if (error instanceof DictionaryImportError || options.signal?.aborted) throw error;
    throw new DictionaryImportError('network');
  }
  if (manifest.sha256 || manifest.contentSha256) {
    const actual = await sha256Hex(file);
    if (actual !== manifest.sha256 && actual !== manifest.contentSha256) {
      throw new DictionaryImportError('checksum');
    }
  }
  return importDictionaryFile(file, store, options);
}
