import * as CapacitorCore from '@capacitor/core';
import { Capacitor } from '@capacitor/core';
import { t } from '../i18n/index.svelte';

export interface NoteExportOptions {
  filename: string;
  title: string;
  markdown: string;
}

export interface NoteExportResult {
  status: 'saved' | 'shared' | 'canceled';
  filename?: string;
}

export interface NoteExportPlugin {
  exportMarkdown(options: NoteExportOptions): Promise<NoteExportResult>;
  shareMarkdown(options: NoteExportOptions): Promise<NoteExportResult>;
}

const initialPlugin =
  typeof CapacitorCore.registerPlugin === 'function'
    ? CapacitorCore.registerPlugin<NoteExportPlugin>('NoteExport')
    : undefined;

let registeredNoteExport: NoteExportPlugin | undefined = initialPlugin;

function getNoteExport(): NoteExportPlugin {
  registeredNoteExport ??= CapacitorCore.registerPlugin<NoteExportPlugin>('NoteExport');
  return registeredNoteExport;
}

export const NoteExport: NoteExportPlugin = {
  exportMarkdown:
    initialPlugin && Object.prototype.hasOwnProperty.call(initialPlugin, 'exportMarkdown')
      ? initialPlugin.exportMarkdown
      : (options) => getNoteExport().exportMarkdown(options),
  shareMarkdown:
    initialPlugin && Object.prototype.hasOwnProperty.call(initialPlugin, 'shareMarkdown')
      ? initialPlugin.shareMarkdown
      : (options) => getNoteExport().shareMarkdown(options),
};

export type AnnotationExportMode = 'save' | 'share' | 'copy';

export interface AnnotationExportOutcome {
  message: string;
  fallback: string;
}

function slugifyBookTitle(title: string): string {
  let slug = '';
  let previousDash = false;
  for (let index = 0; index < title.length; index += 1) {
    const code = title.charCodeAt(index);
    const isAlphaNumeric =
      (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
    if (isAlphaNumeric) {
      slug += title[index];
      previousDash = false;
    } else if (slug.length > 0 && !previousDash) {
      slug += '-';
      previousDash = true;
    }
  }
  if (slug.endsWith('-')) slug = slug.slice(0, -1);
  return slug.slice(0, 80) || 'book';
}

export async function exportAnnotationsMarkdown(
  title: string,
  markdown: string,
  mode: AnnotationExportMode = 'save',
  now = Date.now(),
): Promise<AnnotationExportOutcome> {
  const name = slugifyBookTitle(title);
  try {
    if (mode === 'copy') {
      await navigator.clipboard.writeText(markdown);
      return { message: t('reader.annotations.markdownCopied'), fallback: '' };
    }
    if (Capacitor.isNativePlatform()) {
      const filename = `${name}-notes-${now}.md`;
      const shareTitle = t('reader.annotations.notesForTitle', { title });
      const result =
        mode === 'share'
          ? await NoteExport.shareMarkdown({ filename, title: shareTitle, markdown })
          : await NoteExport.exportMarkdown({ filename, title: shareTitle, markdown });
      if (result.status === 'canceled') {
        return {
          message: t('reader.annotations.exportCanceled'),
          fallback: markdown,
        };
      }
      const savedName = result.filename || filename;
      return {
        message:
          result.status === 'shared'
            ? t('reader.annotations.sharedAs', { filename: savedName })
            : t('reader.annotations.savedNotesAs', { filename: savedName }),
        fallback: '',
      };
    }
    const filename = `${name}-notes.md`;
    const blob = new Blob([markdown], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    document.body.append(link);
    link.click();
    link.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30_000);
    return { message: t('reader.annotations.exportedAs', { filename }), fallback: '' };
  } catch {
    return {
      message: t('reader.annotations.copyFallback'),
      fallback: markdown,
    };
  }
}
