import { ESLint } from 'eslint';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import tseslint from 'typescript-eslint';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const eslint = new ESLint({ cwd: repoRoot });
const fixingEslint = new ESLint({ cwd: repoRoot, fix: true });

async function lintSnippet(code, filePath) {
  const [result] = await eslint.lintText(code, { filePath });
  return result;
}

describe('Svelte and ESLint zero-warning guardrails', () => {
  it('enforces zero warnings in check and lint scripts wired into build and verify', () => {
    expect(packageJson.scripts.check).toContain('svelte-check');
    expect(packageJson.scripts.check).toContain('--tsconfig ./tsconfig.app.json');
    expect(packageJson.scripts.check).toContain('--fail-on-warnings');
    expect(packageJson.scripts.check).toContain('tsc -p tsconfig.node.json');

    expect(packageJson.scripts.lint).toContain('eslint');
    expect(packageJson.scripts.lint).toContain('--max-warnings=0');

    expect(packageJson.scripts.build).toContain('npm run check');
    expect(packageJson.scripts.verify).toContain('npm run lint');
    expect(packageJson.scripts.verify).toContain('npm run check');
  });

  it('configures TypeScript ESLint parsing for .svelte, .svelte.{ts,js}, and infix .svelte.*.{ts,js} files without projectService', async () => {
    for (const target of [
      'src/lib/Component.svelte',
      'src/lib/runes.svelte.ts',
      'src/lib/runes.svelte.js',
      'src/lib/runes.svelte.test.ts',
      'src/lib/runes.svelte.test.js',
    ]) {
      const config = await eslint.calculateConfigForFile(target);
      expect(
        config.languageOptions?.parser?.meta?.name ?? config.languageOptions?.parser?.name,
      ).toBe('svelte-eslint-parser');
      expect(config.languageOptions?.parserOptions?.parser).toBe(tseslint.parser);
      expect(config.languageOptions?.parserOptions?.extraFileExtensions).toEqual(['.svelte']);
      expect(config.languageOptions?.parserOptions?.projectService).toBeUndefined();
    }

    const ambientConfig = await eslint.calculateConfigForFile('src/lib/ambient.svelte.d.ts');
    expect(ambientConfig.languageOptions?.parser).toBe(tseslint.parser);
    expect(ambientConfig.processor).toBeUndefined();

    for (const directSuffixTarget of [
      'src/lib/nested.svelte.helper.svelte.ts',
      'src/lib/nested.svelte.helper.svelte.js',
    ]) {
      const config = await eslint.calculateConfigForFile(directSuffixTarget);
      expect(
        config.languageOptions?.parser?.meta?.name ?? config.languageOptions?.parser?.name,
      ).toBe('svelte-eslint-parser');
      expect(config.processor).toBeUndefined();
    }
  });

  it('parses Svelte 5 runes, TypeScript syntax, and Svelte reactivity rules with parity in .svelte.{ts,js} and .svelte.test.{ts,js} modules', async () => {
    const validTsSnippet = [
      'export interface CounterState {',
      '  readonly count: number;',
      '  increment: () => void;',
      '}',
      '',
      'export function createCounter(initial: number): CounterState {',
      '  let count = $state<number>(initial);',
      '  const current = $derived(count);',
      '  return {',
      '    get count() {',
      '      return current;',
      '    },',
      '    increment() {',
      '      count += 1;',
      '    },',
      '  };',
      '}',
      '',
    ].join('\n');

    for (const filePath of ['src/lib/counter.svelte.ts', 'src/lib/counter.svelte.test.ts']) {
      const tsModuleResult = await lintSnippet(validTsSnippet, filePath);
      expect(tsModuleResult.messages).toEqual([]);
    }

    const typeImportSnippet = [
      '// leading comment to verify line numbers and autofix offsets',
      "import { CounterState } from './counter.svelte.ts';",
      'export type CounterSnapshot = CounterState;',
      '',
    ].join('\n');

    for (const filePath of [
      'src/lib/counter-consumer.svelte.ts',
      'src/lib/counter-consumer.svelte.test.ts',
    ]) {
      const typeImportRuleResult = await lintSnippet(typeImportSnippet, filePath);
      expect(typeImportRuleResult.messages).toEqual([
        expect.objectContaining({
          ruleId: '@typescript-eslint/consistent-type-imports',
          line: 2,
        }),
      ]);
    }

    const [autofixedInfixResult] = await fixingEslint.lintText(typeImportSnippet, {
      filePath: 'src/lib/counter-consumer.svelte.test.ts',
    });
    expect(autofixedInfixResult.messages).toEqual([]);
    expect(autofixedInfixResult.output).toContain(
      "import type { CounterState } from './counter.svelte.ts';",
    );

    const validJsSnippet = [
      'export function createToggle(initial = false) {',
      '  let open = $state(Boolean(initial));',
      '  const label = $derived(open ? "open" : "closed");',
      '  return {',
      '    get label() {',
      '      return label;',
      '    },',
      '  };',
      '}',
      '',
    ].join('\n');

    for (const filePath of ['src/lib/toggle.svelte.js', 'src/lib/toggle.svelte.test.js']) {
      const jsModuleResult = await lintSnippet(validJsSnippet, filePath);
      expect(jsModuleResult.messages).toEqual([]);
    }

    const mutableMapSnippet = [
      'function buildLookup() {',
      '  const entries = new Map();',
      '  entries.set("theme", "vintage");',
      '  return entries;',
      '}',
      'buildLookup();',
      '',
    ].join('\n');

    const inspectSnippet = [
      'export function inspectCount(seed = 1) {',
      '  const count = $state(seed);',
      '  $inspect(count);',
      '  return count;',
      '}',
      '',
    ].join('\n');

    const reactiveLoopSnippet = [
      'let count = 0;',
      '$: setTimeout(() => {',
      '  count += 1;',
      '}, 0);',
      'export const snapshot = () => count;',
      '',
    ].join('\n');

    const legacyComponentLoopResult = await lintSnippet(
      ['<script>', reactiveLoopSnippet.trimEnd(), '</script>', '', '<p>{snapshot()}</p>', ''].join(
        '\n',
      ),
      'src/lib/components/LegacyReactiveLoopFixture.svelte',
    );
    expect(legacyComponentLoopResult.messages.map((message) => message.ruleId)).toContain(
      'svelte/infinite-reactive-loop',
    );

    const modulePairs = [
      ['src/lib/parity.svelte.ts', 'src/lib/parity.svelte.test.ts'],
      ['src/lib/parity.svelte.js', 'src/lib/parity.svelte.test.js'],
    ];

    for (const [directPath, infixPath] of modulePairs) {
      const [directConfig, infixConfig] = await Promise.all([
        eslint.calculateConfigForFile(directPath),
        eslint.calculateConfigForFile(infixPath),
      ]);
      for (const ruleId of [
        'svelte/prefer-svelte-reactivity',
        'svelte/no-inspect',
        'svelte/infinite-reactive-loop',
      ]) {
        expect(infixConfig.rules?.[ruleId]).toEqual(directConfig.rules?.[ruleId]);
      }

      const [directMapResult, infixMapResult] = await Promise.all([
        lintSnippet(mutableMapSnippet, directPath),
        lintSnippet(mutableMapSnippet, infixPath),
      ]);
      expect(infixMapResult.messages).toEqual(directMapResult.messages);
      expect(infixMapResult.messages).toEqual([
        expect.objectContaining({
          ruleId: 'svelte/prefer-svelte-reactivity',
          line: 2,
        }),
      ]);

      const [directInspectResult, infixInspectResult] = await Promise.all([
        lintSnippet(inspectSnippet, directPath),
        lintSnippet(inspectSnippet, infixPath),
      ]);
      expect(infixInspectResult.messages).toEqual(directInspectResult.messages);
      expect(infixInspectResult.messages).toEqual([
        expect.objectContaining({
          ruleId: 'svelte/no-inspect',
          line: 3,
        }),
      ]);

      const [directLoopResult, infixLoopResult] = await Promise.all([
        lintSnippet(reactiveLoopSnippet, directPath),
        lintSnippet(reactiveLoopSnippet, infixPath),
      ]);
      expect(infixLoopResult.messages).toEqual(directLoopResult.messages);
    }
  });

  it('allows TypeScript DOM types in src .svelte components and flags Svelte debug warnings', async () => {
    const domTypeResult = await lintSnippet(
      [
        '<script lang="ts">',
        '  let listener: EventListenerOrEventListenerObject | null = null;',
        '  let options: AddEventListenerOptions = { passive: true };',
        '  let block = $state<ScrollLogicalPosition>("nearest");',
        '</script>',
        '',
        '<p>{block}{listener ? "bound" : options.passive ? "passive" : "idle"}</p>',
        '',
      ].join('\n'),
      'src/lib/components/DomTypesFixture.svelte',
    );
    expect(domTypeResult.messages).toEqual([]);

    const debugWarningResult = await lintSnippet(
      [
        '<script lang="ts">',
        '  let page = $state(1);',
        '  $inspect(page);',
        '</script>',
        '',
        '{@debug page}',
        '<p>{page}</p>',
        '',
      ].join('\n'),
      'src/lib/components/DebugWarningFixture.svelte',
    );
    expect(debugWarningResult.warningCount).toBe(2);
    expect(debugWarningResult.messages.map((message) => message.ruleId)).toEqual(
      expect.arrayContaining(['svelte/no-inspect', 'svelte/no-at-debug-tags']),
    );
  });

  it('disables no-undef only for typed src Svelte files while preserving it for untyped and non-src files', async () => {
    for (const typedSrcFile of [
      'src/App.svelte',
      'src/lib/state.svelte.ts',
      'src/lib/state.svelte.test.ts',
    ]) {
      const config = await eslint.calculateConfigForFile(typedSrcFile);
      const severity = Array.isArray(config.rules?.['no-undef'])
        ? config.rules['no-undef'][0]
        : config.rules?.['no-undef'];
      expect(severity).toBe(0);
    }

    const typedInfixDomResult = await lintSnippet(
      [
        'export function createScrollTarget(): ScrollLogicalPosition {',
        '  const position = $state<ScrollLogicalPosition>("nearest");',
        '  return position;',
        '}',
        '',
      ].join('\n'),
      'src/lib/state.svelte.test.ts',
    );
    expect(typedInfixDomResult.messages).toEqual([]);

    const untypedTargets = [
      {
        filePath: 'scripts/untyped-fixture.mjs',
        code: 'export const value = missingRuntimeGlobal;\n',
      },
      {
        filePath: 'scripts/untyped-fixture.js',
        code: 'export const value = missingRuntimeGlobal;\n',
      },
      {
        filePath: 'src/lib/untyped-fixture.svelte.js',
        code: 'const count = $state(1);\nexport const value = count + missingRuntimeGlobal;\n',
      },
      {
        filePath: 'src/lib/untyped-fixture.svelte.test.js',
        code: 'const count = $state(1);\nexport const value = count + missingRuntimeGlobal;\n',
      },
      {
        filePath: 'scripts/untyped-fixture.svelte.test.js',
        code: 'const count = $state(1);\nexport const value = count + missingRuntimeGlobal;\n',
      },
      {
        filePath: 'scripts/OutsideSrcFixture.svelte',
        code: '<script>\n  const value = missingRuntimeGlobal;\n</script>\n\n<p>{value}</p>\n',
      },
    ];

    for (const target of untypedTargets) {
      const result = await lintSnippet(target.code, target.filePath);
      const noUndefMessages = result.messages.filter((message) => message.ruleId === 'no-undef');
      expect(noUndefMessages, `Expected single no-undef in ${target.filePath}`).toHaveLength(1);
      expect(noUndefMessages[0]?.message).toContain('missingRuntimeGlobal');
    }
  });
});
