import { writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseNotes } from './release-notes-source.mjs';

export function shouldSkipReleaseNoteSubject(subject) {
  const trimmed = String(subject ?? '').trim();
  return !trimmed || /^merge\b/i.test(trimmed) || /^chore\(release\):/i.test(trimmed);
}

export function updateReleaseNotesForSubject(rawSubject, { rootDir } = {}) {
  const subject = String(rawSubject ?? '').trim();
  if (shouldSkipReleaseNoteSubject(subject)) return false;

  const { url, lines, sections } = readReleaseNotes(rootDir);
  const unreleased = sections.find((section) => section.heading === '## Unreleased');

  if (!unreleased) {
    lines.unshift('# Release Notes', '', '## Unreleased', '', `- ${subject}`);
    writeFileSync(url, `${lines.join('\n').trimEnd()}\n`);
    return true;
  }

  const sectionLines = lines.slice(unreleased.start + 1, unreleased.end);

  if (sectionLines.some((line) => line.trim() === `- ${subject}`)) return false;

  const insertionIndex = unreleased.start + 1;
  if (lines[insertionIndex]?.trim() !== '') {
    lines.splice(insertionIndex, 0, '');
  }
  lines.splice(insertionIndex + 1, 0, `- ${subject}`);
  if (lines[insertionIndex + 2]?.startsWith('## ')) lines.splice(insertionIndex + 2, 0, '');

  writeFileSync(url, `${lines.join('\n').trimEnd()}\n`);
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [mode, value] = process.argv.slice(2);
  const subject = mode === '--subject' ? value?.trim() : '';
  updateReleaseNotesForSubject(subject);
}
