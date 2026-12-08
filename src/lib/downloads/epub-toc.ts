import { Capacitor } from '@capacitor/core';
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

async function readEpubBytes(file: ConflictEpubFileRef): Promise<Uint8Array | null> {
  const relativePath = file.relativePath?.trim() ?? '';
  const url = file.webViewUrl?.trim() ?? '';

  if (Capacitor.isNativePlatform() && url) {
    try {
      const response = await fetch(url);
      if (response.ok) {
        const bytes = new Uint8Array(await response.arrayBuffer());
        if (bytes.length > 0) return bytes;
      }
    } catch {
      // Fall through to Filesystem.readFile when the WebView file URL is unavailable.
    }
  }

  if (relativePath && !relativePath.includes('..') && !relativePath.startsWith('/')) {
    try {
      const readResult = await Filesystem.readFile({
        path: relativePath,
        directory: Directory.Data,
      });
      const bytes =
        readResult.data instanceof Blob
          ? new Uint8Array(await readResult.data.arrayBuffer())
          : typeof readResult.data === 'string' && readResult.data.length > 0
            ? decodeBase64Bytes(readResult.data)
            : null;
      if (bytes && bytes.length > 0) return bytes;
    } catch {
      // Fall through to data:/blob: URL inspection when Filesystem does not hold the file.
    }
  }

  if (!url || (!url.startsWith('data:') && !/^blob:(?:https?:\/\/|null\/)/i.test(url))) {
    return null;
  }
  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    return bytes.length > 0 ? bytes : null;
  } catch {
    return null;
  }
}

export async function readDownloadedEpubTocAndSpine(
  file: ConflictEpubFileRef,
): Promise<ExtractedEpubTocAndSpine | null> {
  try {
    const bytes = await readEpubBytes(file);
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
