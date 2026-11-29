import { registerPlugin } from '@capacitor/core';

export interface ExportMarkdownOptions {
  fileName: string;
  content: string;
}

export interface ExportMarkdownResult {
  exported: boolean;
  fileName?: string;
}

export interface NoteExportPlugin {
  exportMarkdown(options: ExportMarkdownOptions): Promise<ExportMarkdownResult>;
}

let plugin: NoteExportPlugin | undefined;

function getPlugin(): NoteExportPlugin {
  plugin ??= registerPlugin<NoteExportPlugin>('NoteExport');
  return plugin;
}

export const NoteExport: NoteExportPlugin = {
  exportMarkdown(options) {
    return getPlugin().exportMarkdown(options);
  },
};
