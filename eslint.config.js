import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import svelte from 'eslint-plugin-svelte';
import globals from 'globals';
import tseslint from 'typescript-eslint';

const svelteScriptParser = svelte.configs.recommended.find(
  (config) => config.name === 'svelte:base:setup-for-svelte-script',
)?.languageOptions?.parser;

if (!svelteScriptParser) {
  throw new Error('Expected svelte-eslint-parser in svelte.configs.recommended.');
}

const svelteInfixModuleProcessor = {
  meta: {
    name: 'turnleaf/svelte-infix-module',
  },
  preprocess(text, filename) {
    return [
      {
        text,
        filename: filename.endsWith('.ts') ? '0.svelte.ts' : '0.svelte.js',
      },
    ];
  },
  postprocess(messages) {
    return messages.flat();
  },
  supportsAutofix: true,
};

export default defineConfig(
  { ignores: ['.opencode/', 'dist/', 'android/', 'ios/'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  ...svelte.configs.recommended,
  {
    files: ['**/*.svelte', '**/*.svelte.ts', '**/*.svelte.js'],
    languageOptions: {
      parserOptions: {
        extraFileExtensions: ['.svelte'],
        parser: tseslint.parser,
      },
    },
  },
  {
    files: ['**/*.svelte.*.ts', '**/*.svelte.*.js'],
    ignores: ['**/*.d.ts', '**/*.svelte.ts', '**/*.svelte.js'],
    processor: svelteInfixModuleProcessor,
    languageOptions: {
      parser: svelteScriptParser,
      parserOptions: {
        extraFileExtensions: ['.svelte'],
        parser: tseslint.parser,
      },
    },
  },
  {
    files: ['src/**/*.svelte', 'src/**/*.svelte.ts', 'src/**/*.svelte.*.ts'],
    ignores: ['**/*.d.ts'],
    rules: {
      'no-undef': 'off',
    },
  },
  {
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.node,
        __APP_VERSION__: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    },
  },
);
