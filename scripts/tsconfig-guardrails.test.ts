import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';
import viteConfig from '../vite.config.ts';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const tsconfigAppPath = path.join(repoRoot, 'tsconfig.app.json');
const tsconfigNodePath = path.join(repoRoot, 'tsconfig.node.json');
const viteEnvPath = path.join(repoRoot, 'src', 'vite-env.d.ts');

interface RawTsconfig {
  compilerOptions?: {
    types?: string[];
  };
  include?: string[];
}

function readRawJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T;
}

function parseTsconfig(configPath: string): ts.ParsedCommandLine {
  const rawResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (rawResult.error) {
    throw new Error(ts.flattenDiagnosticMessageText(rawResult.error.messageText, '\n'));
  }
  return ts.parseJsonConfigFileContent(
    rawResult.config,
    ts.sys,
    path.dirname(configPath),
    undefined,
    configPath,
  );
}

const parsedAppConfig = parseTsconfig(tsconfigAppPath);
let cachedBaseProgram: ts.Program | undefined;

function getBaseProgram(): ts.Program {
  if (!cachedBaseProgram) {
    cachedBaseProgram = ts.createProgram([viteEnvPath], parsedAppConfig.options);
  }
  return cachedBaseProgram;
}

function compileAppSnippet(
  sourceText: string,
  relativeFilePath = 'src/__tsconfig_guardrail_fixture__.ts',
): readonly ts.Diagnostic[] {
  const virtualFilePath = path.resolve(repoRoot, relativeFilePath);
  const baseHost = ts.createCompilerHost(parsedAppConfig.options);

  const host: ts.CompilerHost = {
    ...baseHost,
    fileExists(fileName) {
      if (path.resolve(fileName) === virtualFilePath) {
        return true;
      }
      return baseHost.fileExists(fileName);
    },
    readFile(fileName) {
      if (path.resolve(fileName) === virtualFilePath) {
        return sourceText;
      }
      return baseHost.readFile(fileName);
    },
    getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile) {
      if (path.resolve(fileName) === virtualFilePath) {
        return ts.createSourceFile(fileName, sourceText, languageVersion, true);
      }
      return baseHost.getSourceFile(fileName, languageVersion, onError, shouldCreateNewSourceFile);
    },
  };

  const program = ts.createProgram(
    [viteEnvPath, virtualFilePath],
    parsedAppConfig.options,
    host,
    getBaseProgram(),
  );
  const virtualSourceFile = program.getSourceFile(virtualFilePath);
  if (!virtualSourceFile) {
    throw new Error(`Expected virtual source file at ${virtualFilePath}`);
  }

  return ts.getPreEmitDiagnostics(program, virtualSourceFile);
}

describe('TypeScript app config ambient type guardrails', () => {
  it('sets compilerOptions.types to [] in tsconfig.app.json while scoping node types to tsconfig.node.json', () => {
    const rawAppConfig = readRawJson<RawTsconfig>(tsconfigAppPath);
    expect(rawAppConfig.compilerOptions?.types).toEqual([]);
    expect(parsedAppConfig.errors).toEqual([]);
    expect(parsedAppConfig.options.types).toEqual([]);

    const rawNodeConfig = readRawJson<RawTsconfig>(tsconfigNodePath);
    expect(rawNodeConfig.compilerOptions?.types).toEqual(['node']);
  });

  it('omits test.globals in vite.config.ts so runtime and compile-time Vitest globals stay aligned', () => {
    const configRecord: Record<string, unknown> = { ...viteConfig };
    const testConfig = configRecord.test as { globals?: unknown } | undefined;

    expect(testConfig?.globals).toBeUndefined();
  });

  it('reports TS2304 when unimported Vitest globals are referenced in src modules', () => {
    const diagnostics = compileAppSnippet('expect(1).toBe(1);\n');

    expect(diagnostics.map((diagnostic) => diagnostic.code)).toContain(2304);
    expect(
      diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, ' ')),
    ).toContain("Cannot find name 'expect'.");
  });

  it('retains __APP_VERSION__ and vite/client ambient types from src/vite-env.d.ts alongside explicit vitest imports', () => {
    const diagnostics = compileAppSnippet(
      [
        "import { expect } from 'vitest';",
        '',
        'export const currentVersion: string = __APP_VERSION__;',
        'export const isDevBuild: boolean = import.meta.env.DEV;',
        '',
        'export function verifyVersion(): void {',
        '  expect(currentVersion).toEqual(expect.any(String));',
        '}',
        '',
      ].join('\n'),
    );

    expect(
      diagnostics.map((diagnostic) => ({
        code: diagnostic.code,
        message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
      })),
    ).toEqual([]);
  });
});
