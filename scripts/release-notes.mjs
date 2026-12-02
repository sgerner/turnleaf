import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readReleaseNotes, releaseVersion } from './release-notes-source.mjs';

export function extractReleaseNotes({ rootDir, version = releaseVersion(rootDir) } = {}) {
  const heading = `## ${version}`;
  const { lines, sections } = readReleaseNotes(rootDir);
  const section = sections.find((item) => item.heading === heading);
  const bodyLines = section ? lines.slice(section.start + 1, section.end) : [];

  if (!section || !bodyLines.some((line) => line.trim())) {
    throw new Error(`Could not find release notes under ${heading} in RELEASE_NOTES.md`);
  }

  if (bodyLines.some((line) => /^-\s+chore\(release\):/i.test(line.trim()))) {
    throw new Error(
      `Release notes under ${heading} in RELEASE_NOTES.md must not contain chore(release): entries`,
    );
  }

  return `${lines.slice(section.start, section.end).join('\n').trim()}\n`;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.stdout.write(extractReleaseNotes());
}
