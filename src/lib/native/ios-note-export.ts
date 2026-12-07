import * as CapacitorCore from '@capacitor/core';

export interface IOSNoteExportOptions {
  filename: string;
  markdown: string;
}

export interface IOSDocumentExportOptions {
  filename: string;
  content: string;
  mimeType?: 'application/json' | 'text/markdown';
}

export interface IOSTextExportOptions {
  filename: string;
  content: string;
}

export interface IOSNoteExportResult {
  exported: boolean;
  fileName?: string;
}

export interface IOSNoteExportPlugin {
  exportMarkdown(options: IOSNoteExportOptions): Promise<IOSNoteExportResult>;
  exportDocument?(options: IOSDocumentExportOptions): Promise<IOSNoteExportResult>;
  exportText(options: IOSTextExportOptions): Promise<IOSNoteExportResult>;
}

let registeredPlugin: IOSNoteExportPlugin | undefined;

function resolvePlugin(): IOSNoteExportPlugin {
  registeredPlugin ??= CapacitorCore.registerPlugin<IOSNoteExportPlugin>('IOSNoteExport');
  return registeredPlugin;
}

export const IOSNoteExport: Required<IOSNoteExportPlugin> = {
  exportMarkdown: (options) => resolvePlugin().exportMarkdown(options),
  exportDocument: (options) => {
    const plugin = resolvePlugin();
    return typeof plugin.exportDocument === 'function'
      ? plugin.exportDocument(options)
      : plugin.exportMarkdown({ filename: options.filename, markdown: options.content });
  },
  exportText: (options) => resolvePlugin().exportText(options),
};
