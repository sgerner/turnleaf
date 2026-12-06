import { Capacitor } from '@capacitor/core';
import { Directory, Encoding, Filesystem } from '@capacitor/filesystem';
import { IOSNoteExport } from './ios-note-export';
import { AppPrivateTransfer } from './private-transfer';

export type ExportableDocumentMimeType = 'application/json' | 'text/markdown';

export type ExportTextDocumentOutcome =
  | { kind: 'saved'; fileName: string }
  | { kind: 'downloaded'; fileName: string }
  | { kind: 'canceled' };

export async function exportTextDocument(options: {
  fileName: string;
  content: string;
  mimeType: ExportableDocumentMimeType;
}): Promise<ExportTextDocumentOutcome> {
  const { fileName, content, mimeType } = options;
  const platform = Capacitor.getPlatform();

  if (Capacitor.isNativePlatform() && platform === 'android') {
    const result =
      typeof AppPrivateTransfer.exportDocument === 'function'
        ? await AppPrivateTransfer.exportDocument({
            fileName,
            content,
            mimeType,
          })
        : await AppPrivateTransfer.exportMarkdown({
            fileName,
            content,
          });
    if (!result.exported) {
      return { kind: 'canceled' };
    }
    return { kind: 'saved', fileName: result.fileName || fileName };
  }

  if (platform === 'ios') {
    const result =
      typeof IOSNoteExport.exportDocument === 'function'
        ? await IOSNoteExport.exportDocument({ filename: fileName, content, mimeType })
        : await IOSNoteExport.exportMarkdown({ filename: fileName, markdown: content });
    if (!result.exported) {
      return { kind: 'canceled' };
    }
    return { kind: 'saved', fileName: result.fileName || fileName };
  }

  if (Capacitor.isNativePlatform()) {
    await Filesystem.writeFile({
      path: fileName,
      data: content,
      directory: Directory.Documents,
      encoding: Encoding.UTF8,
    });
    return { kind: 'saved', fileName };
  }

  if (typeof document === 'undefined' || typeof URL.createObjectURL !== 'function') {
    throw new Error('Document download is unavailable.');
  }

  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 30_000);
  return { kind: 'downloaded', fileName };
}
