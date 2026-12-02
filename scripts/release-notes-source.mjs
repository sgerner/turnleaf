import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function releaseVersion(rootDir) {
  const target = rootDir
    ? resolve(rootDir, 'package.json')
    : new URL('../package.json', import.meta.url);
  return JSON.parse(readFileSync(target, 'utf8')).version;
}

export function readReleaseNotes(rootDir) {
  const url = rootDir
    ? resolve(rootDir, 'RELEASE_NOTES.md')
    : new URL('../RELEASE_NOTES.md', import.meta.url);
  const lines = readFileSync(url, 'utf8').split(/\r?\n/);
  const sections = [];
  for (const [index, line] of lines.entries()) {
    if (!line.startsWith('## ')) continue;
    const previous = sections.at(-1);
    if (previous) previous.end = index;
    sections.push({ heading: line.trim(), start: index, end: lines.length });
  }
  return { url, lines, sections };
}
