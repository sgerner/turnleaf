import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import type { SkeletonTheme } from '../themes';

export function readThemeCss(theme: SkeletonTheme): string {
  const filePath =
    theme === 'eink'
      ? resolve(process.cwd(), 'src/lib/themes/eink.css')
      : resolve(process.cwd(), 'node_modules/@skeletonlabs/skeleton/src/themes', `${theme}.css`);
  return readFileSync(filePath, 'utf8');
}

export function parseCssCustomProperties(css: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const match of css.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    if (match[1] && match[2]) {
      vars[match[1].trim()] = match[2].replace(/\s+/g, ' ').trim();
    }
  }
  return vars;
}

export function resolveCssVar(
  value: string | undefined,
  vars: Readonly<Record<string, string>>,
): string | undefined {
  let current = value;
  for (let depth = 0; depth < 10 && current; depth += 1) {
    const match = current.match(/^var\(\s*(--[a-z0-9-]+)(?:\s*,\s*([^)]+))?\s*\)$/i);
    if (!match?.[1]) return current;
    current = vars[match[1]] ?? match[2]?.trim();
  }
  return current;
}

export function loadThemeCssVariables(theme: SkeletonTheme): Record<string, string> {
  return parseCssCustomProperties(readThemeCss(theme));
}
