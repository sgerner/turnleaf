import { registerPlugin } from '@capacitor/core';

export interface IOSNoteExportOptions {
  filename: string;
  markdown: string;
}

export interface IOSNoteExportResult {
  exported: boolean;
  fileName?: string;
}

export interface IOSNoteExportPlugin {
  exportMarkdown(options: IOSNoteExportOptions): Promise<IOSNoteExportResult>;
}

export const IOSNoteExport = registerPlugin<IOSNoteExportPlugin>('IOSNoteExport');
