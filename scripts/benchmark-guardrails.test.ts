import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

interface PackageJson {
  scripts?: Record<string, string>;
}

function readRepoFile(relativePath: string): string {
  return readFileSync(path.join(repoRoot, relativePath), 'utf8');
}

function collectBenchFiles(dirPath: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectBenchFiles(fullPath));
    } else if (entry.isFile() && /\.bench\.(?:[cm]?[jt]s)$/.test(entry.name)) {
      results.push(fullPath);
    }
  }
  return results.sort();
}

function isValueReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (!parent) {
    return false;
  }
  if (
    ts.isImportClause(parent) ||
    ts.isImportSpecifier(parent) ||
    ts.isNamespaceImport(parent) ||
    ts.isTypeReferenceNode(parent) ||
    ts.isTypeQueryNode(parent) ||
    ts.isParameter(parent) ||
    ts.isVariableDeclaration(parent) ||
    ts.isFunctionDeclaration(parent) ||
    ts.isClassDeclaration(parent) ||
    ts.isBindingElement(parent) ||
    ts.isLabeledStatement(parent) ||
    ts.isBreakOrContinueStatement(parent)
  ) {
    return false;
  }
  if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
    return false;
  }
  if (ts.isPropertyAssignment(parent) && parent.name === node) {
    return false;
  }
  return true;
}

interface BenchAstAnalysis {
  importsBenchFromVitest: boolean;
  benchCallCount: number;
  importedReferencesInsideBench: Array<{ name: string; line: number }>;
}

function analyzeBenchFile(filePath: string): BenchAstAnalysis {
  const sourceText = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );

  const importedValueBindings = new Set<string>();
  let importsBenchFromVitest = false;

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }
    const moduleSpecifier = statement.moduleSpecifier.text;
    const importClause = statement.importClause;
    if (!importClause || importClause.isTypeOnly) {
      continue;
    }

    if (importClause.name) {
      importedValueBindings.add(importClause.name.text);
    }

    const namedBindings = importClause.namedBindings;
    if (!namedBindings) {
      continue;
    }

    if (ts.isNamespaceImport(namedBindings)) {
      importedValueBindings.add(namedBindings.name.text);
    } else if (ts.isNamedImports(namedBindings)) {
      for (const specifier of namedBindings.elements) {
        if (specifier.isTypeOnly) {
          continue;
        }
        const importedName = specifier.propertyName?.text ?? specifier.name.text;
        if (moduleSpecifier === 'vitest' && importedName === 'bench') {
          importsBenchFromVitest = true;
        }
        importedValueBindings.add(specifier.name.text);
      }
    }
  }

  let benchCallCount = 0;
  const importedReferencesInsideBench: Array<{ name: string; line: number }> = [];

  function inspectBenchCallback(callbackNode: ts.Node): void {
    function visit(node: ts.Node): void {
      if (ts.isIdentifier(node) && importedValueBindings.has(node.text) && isValueReference(node)) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        importedReferencesInsideBench.push({ name: node.text, line: line + 1 });
      }
      ts.forEachChild(node, visit);
    }
    visit(callbackNode);
  }

  function findBenchCalls(node: ts.Node): void {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === 'bench'
    ) {
      benchCallCount += 1;
      for (const arg of node.arguments) {
        if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
          inspectBenchCallback(arg.body);
        }
      }
    }
    ts.forEachChild(node, findBenchCalls);
  }

  findBenchCalls(sourceFile);

  return {
    importsBenchFromVitest,
    benchCallCount,
    importedReferencesInsideBench,
  };
}

describe('benchmark script, AST, and documentation guardrails', () => {
  it('runs benchmark:library in single-run mode and executes smoke mode inside verify', () => {
    const pkg = JSON.parse(readRepoFile('package.json')) as PackageJson;
    const benchmarkScript = pkg.scripts?.['benchmark:library'] ?? '';
    const verifyScript = pkg.scripts?.verify ?? '';

    expect(benchmarkScript).toContain('vitest bench');
    expect(benchmarkScript).toMatch(/(?:^|\s)--run(?:\s|$)/);
    expect(benchmarkScript).toContain('src/lib/components/library-virtualization.bench.ts');

    expect(verifyScript).toContain('npm run benchmark:library -- --mode smoke');
  });

  it('uses Vitest 5 { bench } fixtures and local bindings outside bench(...) callbacks', () => {
    const benchFiles = collectBenchFiles(path.join(repoRoot, 'src'));
    expect(benchFiles.length).toBeGreaterThan(0);

    for (const benchFile of benchFiles) {
      const relativePath = path.relative(repoRoot, benchFile);
      const analysis = analyzeBenchFile(benchFile);

      expect(
        analysis.importsBenchFromVitest,
        `${relativePath} must use the Vitest 5 { bench } test fixture instead of importing bench from 'vitest'`,
      ).toBe(false);
      expect(
        analysis.benchCallCount,
        `${relativePath} should register at least one bench(...) call`,
      ).toBeGreaterThan(0);
      expect(
        analysis.importedReferencesInsideBench,
        `${relativePath} must bind imported values locally outside bench(...) callbacks to avoid export getter overhead`,
      ).toEqual([]);
    }
  });

  it('keeps AGENTS.md, CONTRIBUTING.md, and PERFORMANCE_BASELINE.md aligned with Vitest 5', () => {
    const agentsDoc = readRepoFile('AGENTS.md');
    const contributingDoc = readRepoFile('CONTRIBUTING.md');
    const baselineDoc = readRepoFile('PERFORMANCE_BASELINE.md');

    expect(agentsDoc).toContain('npm run benchmark:library -- --mode smoke');
    expect(agentsDoc).toContain('{ bench }');
    expect(agentsDoc).not.toMatch(
      /import test helpers \([^)]*`bench`[^)]*\) explicitly from `vitest`/,
    );

    expect(contributingDoc).toContain('npm run benchmark:library -- --mode smoke');
    expect(contributingDoc).toContain('npm run benchmark:library');
    expect(contributingDoc).toContain('-- --watch');

    expect(baselineDoc).toContain('npm run benchmark:library');
    expect(baselineDoc).toContain('--run');
    expect(baselineDoc).toContain('npm run benchmark:library -- --watch');
    expect(baselineDoc).toContain('npm run benchmark:library -- --mode smoke');
  });
});
