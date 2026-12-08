// @vitest-environment jsdom

import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  isEinkTheme,
  isReducedMotionActive,
  motionFade,
  motionFly,
  prefersReducedMotion,
} from './motion';

function stubReducedMotion(matches: boolean): void {
  vi.stubGlobal(
    'matchMedia',
    vi.fn((query: string) => ({
      matches: matches && query === '(prefers-reduced-motion: reduce)',
      media: query,
    })),
  );
}

function collectSvelteFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectSvelteFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.svelte')) {
      results.push(fullPath);
    }
  }
  return results;
}

describe('motion helpers', () => {
  beforeEach(() => {
    delete document.documentElement.dataset.theme;
    stubReducedMotion(false);
  });

  afterEach(() => {
    delete document.documentElement.dataset.theme;
    vi.unstubAllGlobals();
  });

  it('detects prefers-reduced-motion and e-ink theme independently and together', () => {
    expect(prefersReducedMotion()).toBe(false);
    expect(isEinkTheme()).toBe(false);
    expect(isReducedMotionActive()).toBe(false);

    stubReducedMotion(true);
    expect(prefersReducedMotion()).toBe(true);
    expect(isEinkTheme()).toBe(false);
    expect(isReducedMotionActive()).toBe(true);

    stubReducedMotion(false);
    document.documentElement.dataset.theme = 'eink';
    expect(prefersReducedMotion()).toBe(false);
    expect(isEinkTheme()).toBe(true);
    expect(isReducedMotionActive()).toBe(true);

    stubReducedMotion(true);
    expect(isReducedMotionActive()).toBe(true);

    document.documentElement.dataset.theme = 'cerberus';
    stubReducedMotion(false);
    expect(isEinkTheme()).toBe(false);
    expect(isReducedMotionActive()).toBe(false);
  });

  it('preserves caller fade and fly parameters when motion is enabled', () => {
    const node = document.createElement('div');
    document.body.append(node);

    const fadeConfig = motionFade(node, { duration: 150, delay: 40 });
    expect(fadeConfig.duration).toBe(150);
    expect(fadeConfig.delay).toBe(40);

    const flyConfig = motionFly(node, { duration: 280, delay: 80, x: 10, y: 16 });
    expect(flyConfig.duration).toBe(280);
    expect(flyConfig.delay).toBe(80);
    expect(flyConfig.css?.(0, 1)).toContain('translate(10px, 16px)');

    node.remove();
  });

  it('returns zero-duration, zero-delay, zero-offset transitions under prefers-reduced-motion', () => {
    stubReducedMotion(true);
    const node = document.createElement('div');
    document.body.append(node);

    const fadeConfig = motionFade(node, { duration: 150, delay: 40 });
    expect(fadeConfig.duration).toBe(0);
    expect(fadeConfig.delay).toBe(0);

    const defaultFadeConfig = motionFade(node);
    expect(defaultFadeConfig.duration).toBe(0);
    expect(defaultFadeConfig.delay).toBe(0);

    const flyConfig = motionFly(node, { duration: 280, delay: 80, x: 10, y: 16 });
    expect(flyConfig.duration).toBe(0);
    expect(flyConfig.delay).toBe(0);
    expect(flyConfig.css?.(0, 1)).toContain('translate(0px, 0px)');

    node.remove();
  });

  it('returns zero-duration, zero-delay, zero-offset transitions under e-ink theme', () => {
    document.documentElement.dataset.theme = 'eink';
    const node = document.createElement('div');
    document.body.append(node);

    const fadeConfig = motionFade(node, { duration: 120, delay: 25 });
    expect(fadeConfig.duration).toBe(0);
    expect(fadeConfig.delay).toBe(0);

    const flyConfig = motionFly(node, { duration: 150, delay: 50, x: -6, y: 12 });
    expect(flyConfig.duration).toBe(0);
    expect(flyConfig.delay).toBe(0);
    expect(flyConfig.css?.(0, 1)).toContain('translate(0px, 0px)');

    node.remove();
  });

  it('prevents components from importing raw svelte/transition helpers directly', () => {
    const srcDir = resolve(process.cwd(), 'src');
    const svelteFiles = collectSvelteFiles(srcDir);
    expect(svelteFiles.length).toBeGreaterThan(0);

    const offenders = svelteFiles.filter((filePath) =>
      /from\s+['"]svelte\/transition['"]/.test(readFileSync(filePath, 'utf8')),
    );

    expect(offenders).toEqual([]);
  });

  it('mirrors global reduced-motion CSS resets for e-ink in src/app.css without polluting eink.css', () => {
    const appCss = readFileSync(resolve(process.cwd(), 'src/app.css'), 'utf8');
    expect(appCss).toContain('@media (prefers-reduced-motion: reduce)');
    expect(appCss).toContain(":root[data-theme='eink']");
    expect(appCss).toContain(":root[data-theme='eink'] .animate-spin");
    expect(appCss).toContain(":root[data-theme='eink'] .animate-pulse");

    const einkCss = readFileSync(resolve(process.cwd(), 'src/lib/themes/eink.css'), 'utf8');
    expect(einkCss).not.toContain('animation-duration');
    expect(einkCss).not.toContain('transition-duration');
  });
});
