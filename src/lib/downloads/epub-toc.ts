import { Directory, Filesystem } from '@capacitor/filesystem';
import { extractEpubTocAndSpine, type ExtractedEpubTocAndSpine } from './epub-validation';
import { indexToc, sectionLabelForHref, type TocItem } from '../reader/toc';

export interface ConflictEpubFileRef {
  relativePath?: string | null | undefined;
  webViewUrl?: string | null | undefined;
}

function decodeBase64Bytes(data: string): Uint8Array {
  const binary = atob(data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function isSafeRelativePath(relativePath: string): boolean {
  return Boolean(relativePath) && !relativePath.includes('..') && !relativePath.startsWith('/');
}

async function decodeSliceBytes(data: string | Blob): Promise<Uint8Array> {
  if (data instanceof Blob) {
    return new Uint8Array(await data.arrayBuffer());
  }
  if (typeof data === 'string') {
    return decodeBase64Bytes(data);
  }
  throw new Error('The native EPUB read returned unsupported data.');
}

async function readNativeRange(path: string, offset: number, length: number): Promise<Uint8Array> {
  const result = await Filesystem.readFile({
    path,
    directory: Directory.Data,
    offset,
    length,
  });
  const bytes = await decodeSliceBytes(result.data);
  if (bytes.length !== length) {
    throw new Error('The native EPUB read was incomplete.');
  }
  return bytes;
}

async function readWebUrlBytes(url: string): Promise<Uint8Array | null> {
  if (!url || (!url.startsWith('data:') && !/^blob:(?:https?:\/\/|null\/)/i.test(url))) {
    return null;
  }
  const response = await fetch(url);
  if (!response.ok) return null;
  const bytes = new Uint8Array(await response.arrayBuffer());
  return bytes.length > 0 ? bytes : null;
}

export function resolveChapterLabelForSpineIndex(
  toc: readonly TocItem[],
  spineHrefs: readonly string[],
  spineIndex: number,
): string | null {
  if (!Number.isInteger(spineIndex) || spineIndex < 0 || spineIndex >= spineHrefs.length) {
    return null;
  }
  const spineHref = spineHrefs[spineIndex] ?? '';
  if (!spineHref.trim()) return null;
  const indexed = indexToc(toc, spineHrefs);
  const label = sectionLabelForHref(
    indexed.labels,
    spineHref,
    spineIndex,
    spineHrefs,
    () => '',
  ).trim();
  return label || null;
}

export async function readDownloadedEpubTocAndSpine(
  file: ConflictEpubFileRef,
): Promise<ExtractedEpubTocAndSpine | null> {
  try {
    const relativePath = file.relativePath?.trim() ?? '';
    if (relativePath) {
      if (!isSafeRelativePath(relativePath)) {
        return null;
      }
      let stat: Awaited<ReturnType<typeof Filesystem.stat>> | null = null;
      try {
        stat = await Filesystem.stat({
          path: relativePath,
          directory: Directory.Data,
        });
      } catch {
        // Fall through to data:/blob: URL inspection when Filesystem does not hold the file.
      }
      if (stat) {
        if (stat.type !== 'file' || !Number.isFinite(stat.size) || stat.size <= 0) {
          return null;
        }
        return await extractEpubTocAndSpine(stat.size, (offset, length) =>
          readNativeRange(relativePath, offset, length),
        );
      }
    }

    const url = file.webViewUrl?.trim() ?? '';
    const bytes = await readWebUrlBytes(url);
    if (!bytes || bytes.length === 0) return null;
    return await extractEpubTocAndSpine(bytes.length, async (offset, length) =>
      bytes.subarray(offset, offset + length),
    );
  } catch {
    return null;
  }
}

export async function resolveDownloadedEpubChapterLabel(
  file: ConflictEpubFileRef,
  spineIndex: number,
): Promise<string | null> {
  if (!Number.isInteger(spineIndex) || spineIndex < 0) return null;
  const extracted = await readDownloadedEpubTocAndSpine(file);
  if (!extracted) return null;
  return resolveChapterLabelForSpineIndex(extracted.toc, extracted.spineHrefs, spineIndex);
}
