import * as CapacitorCore from '@capacitor/core';

export interface IOSNoteExportOptions {
  filename: string;
  markdown: string;
}

export interface IOSJsonExportOptions {
  filename: string;
  json: string;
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
  exportJson(options: IOSJsonExportOptions): Promise<IOSNoteExportResult>;
  exportText(options: IOSTextExportOptions): Promise<IOSNoteExportResult>;
}

let registeredPlugin: IOSNoteExportPlugin | undefined;

function resolvePlugin(): IOSNoteExportPlugin {
  registeredPlugin ??= CapacitorCore.registerPlugin<IOSNoteExportPlugin>('IOSNoteExport');
  return registeredPlugin;
}

export const IOSNoteExport: IOSNoteExportPlugin = {
  exportMarkdown: (options) => resolvePlugin().exportMarkdown(options),
  exportJson: (options) => resolvePlugin().exportJson(options),
  exportText: (options) => resolvePlugin().exportText(options),
};
