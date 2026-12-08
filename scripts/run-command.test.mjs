import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import { isBuiltin } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsers } from 'prettier/plugins/yaml';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import { runCommand, runPipedCommand } from './run-command.mjs';
import {
  ALL_SCALAR_NODE_TYPES,
  buildAliasContext,
  collectMappingEntries,
  getEntryMap,
  isMappingNode,
  isSequenceNode,
  unwrapNode,
} from './workflow-yaml-ast.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const CHILD_PROCESS_SPECIFIERS = new Set(['node:child_process', 'child_process']);
const UTIL_SPECIFIERS = new Set(['node:util', 'util']);
const FORBIDDEN_SPAWN_EXPORTS = new Set(['spawn', 'fork']);
const CHILD_PROCESS_CALLABLE_EXPORTS = new Map([
  ['spawn', 'spawn'],
  ['fork', 'spawn'],
  ['execFileSync', 'execFileSync'],
  ['spawnSync', 'spawnSync'],
  ['execSync', 'execSync'],
  ['execFile', 'execFile'],
  ['exec', 'exec'],
]);

function createLexicalScope(parent = null) {
  return {
    parent,
    callables: new Map(),
    namespaces: new Map(),
    values: new Map(),
    reassigned: new Set(),
  };
}

function unwrapExpression(node) {
  let current = node;
  while (
    current &&
    (ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isNonNullExpression(current))
  ) {
    current = current.expression;
  }
  return current;
}

function formatNodeLocation(sourceFile, node) {
  const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
  return `${sourceFile.fileName}:${line + 1}:${character + 1}`;
}

function isRunCommandModuleSpecifier(specifier, currentFileRelativePath) {
  if (!specifier.startsWith('.')) return false;
  const currentDir = posix.dirname(currentFileRelativePath.replaceAll('\\', '/'));
  const resolved = posix.normalize(posix.join(currentDir, specifier));
  return resolved === 'scripts/run-command.mjs';
}

function lookupNamespace(name, scope) {
  for (let cur = scope; cur; cur = cur.parent) {
    if (cur.namespaces.has(name)) {
      return cur.namespaces.get(name);
    }
    if (cur.callables.has(name) || cur.values.has(name)) {
      return null;
    }
  }
  return null;
}

function lookupCallable(name, scope) {
  for (let cur = scope; cur; cur = cur.parent) {
    if (cur.callables.has(name)) {
      return cur.callables.get(name);
    }
    if (cur.namespaces.has(name) || cur.values.has(name)) {
      return null;
    }
  }
  return null;
}

function lookupValueEntry(name, scope) {
  for (let cur = scope; cur; cur = cur.parent) {
    if (cur.values.has(name)) {
      return { scope: cur, entry: cur.values.get(name), reassigned: cur.reassigned.has(name) };
    }
  }
  return null;
}

function markIdentifierReassigned(name, scope) {
  for (let cur = scope; cur; cur = cur.parent) {
    if (cur.values.has(name) || cur.callables.has(name) || cur.namespaces.has(name)) {
      cur.reassigned.add(name);
      return;
    }
  }
  scope.reassigned.add(name);
}

function resolveNamespace(expr, scope) {
  const target = unwrapExpression(expr);
  if (!target) return null;
  if (ts.isIdentifier(target)) {
    return lookupNamespace(target.text, scope);
  }
  return null;
}

function resolveNamespacePropertyCallable(nsKind, propName) {
  if (nsKind === 'child_process' && CHILD_PROCESS_CALLABLE_EXPORTS.has(propName)) {
    return { kind: CHILD_PROCESS_CALLABLE_EXPORTS.get(propName), label: propName };
  }
  if (nsKind === 'run_command' && (propName === 'runCommand' || propName === 'runPipedCommand')) {
    return { kind: propName, label: propName };
  }
  if (nsKind === 'util' && propName === 'promisify') {
    return { kind: 'promisify', label: 'promisify' };
  }
  return null;
}

function resolveCallable(expr, scope) {
  const target = unwrapExpression(expr);
  if (!target) return null;

  if (ts.isIdentifier(target)) {
    return lookupCallable(target.text, scope);
  }

  if (ts.isPropertyAccessExpression(target)) {
    const nsKind = resolveNamespace(target.expression, scope);
    if (nsKind) {
      return resolveNamespacePropertyCallable(nsKind, target.name.text);
    }
  }

  if (ts.isCallExpression(target)) {
    const callee = resolveCallable(target.expression, scope);
    if (callee?.kind === 'promisify' && target.arguments.length >= 1) {
      const inner = resolveCallable(target.arguments[0], scope);
      if (inner?.kind === 'execFile') {
        return { kind: 'promisifiedExecFile', label: 'promisify(execFile)' };
      }
      if (inner?.kind === 'exec') {
        return { kind: 'promisifiedExec', label: 'promisify(exec)' };
      }
      if (inner?.kind === 'spawn') {
        return { kind: 'spawn', label: 'promisify(spawn)' };
      }
    }
  }

  return null;
}

function evaluateNumericExpression(expr, scope, seen = new Set()) {
  const target = unwrapExpression(expr);
  if (!target) return null;

  if (ts.isNumericLiteral(target)) {
    return Number(target.text);
  }

  if (ts.isPrefixUnaryExpression(target)) {
    const operand = evaluateNumericExpression(target.operand, scope, seen);
    if (operand === null) return null;
    if (target.operator === ts.SyntaxKind.PlusToken) return operand;
    if (target.operator === ts.SyntaxKind.MinusToken) return -operand;
    return null;
  }

  if (ts.isBinaryExpression(target)) {
    const left = evaluateNumericExpression(target.left, scope, seen);
    const right = evaluateNumericExpression(target.right, scope, seen);
    if (left === null || right === null) return null;
    switch (target.operatorToken.kind) {
      case ts.SyntaxKind.PlusToken:
        return left + right;
      case ts.SyntaxKind.MinusToken:
        return left - right;
      case ts.SyntaxKind.AsteriskToken:
        return left * right;
      case ts.SyntaxKind.SlashToken:
        return right === 0 ? Number.NaN : left / right;
      default:
        return null;
    }
  }

  if (ts.isIdentifier(target)) {
    if (target.text === 'undefined' || target.text === 'NaN') return Number.NaN;
    if (target.text === 'Infinity') return Number.POSITIVE_INFINITY;
    const found = lookupValueEntry(target.text, scope);
    if (!found || found.reassigned || !found.entry?.expr) return null;
    if (seen.has(found.entry.expr)) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(found.entry.expr);
    return evaluateNumericExpression(found.entry.expr, found.entry.exprScope, nextSeen);
  }

  return null;
}

function resolveObjectLiteral(expr, scope, seen = new Set()) {
  const target = unwrapExpression(expr);
  if (!target) return null;
  if (ts.isObjectLiteralExpression(target)) {
    return { objectLiteral: target, objectScope: scope };
  }
  if (ts.isIdentifier(target)) {
    const found = lookupValueEntry(target.text, scope);
    if (!found || found.reassigned || !found.entry?.expr) return null;
    if (seen.has(found.entry.expr)) return null;
    const nextSeen = new Set(seen);
    nextSeen.add(found.entry.expr);
    return resolveObjectLiteral(found.entry.expr, found.entry.exprScope, nextSeen);
  }
  return null;
}

function getPropertyKeyName(nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) {
    return nameNode.text;
  }
  return null;
}

function findObjectPropertyEntry(objectLiteral, objectScope, keyName) {
  let matched = null;
  for (const prop of objectLiteral.properties) {
    if (ts.isPropertyAssignment(prop)) {
      if (getPropertyKeyName(prop.name) === keyName) {
        matched = { expr: prop.initializer, exprScope: objectScope };
      }
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === keyName) {
        matched = { expr: prop.name, exprScope: objectScope };
      }
    } else if (ts.isSpreadAssignment(prop)) {
      const spreadTarget = unwrapExpression(prop.expression);
      const directSpreadObj = resolveObjectLiteral(spreadTarget, objectScope);
      if (directSpreadObj) {
        const inner = findObjectPropertyEntry(
          directSpreadObj.objectLiteral,
          directSpreadObj.objectScope,
          keyName,
        );
        if (inner) matched = inner;
      } else if (ts.isConditionalExpression(spreadTarget)) {
        for (const branch of [spreadTarget.whenTrue, spreadTarget.whenFalse]) {
          const branchObj = resolveObjectLiteral(branch, objectScope);
          if (branchObj) {
            const inner = findObjectPropertyEntry(
              branchObj.objectLiteral,
              branchObj.objectScope,
              keyName,
            );
            if (inner) matched = inner;
          }
        }
      }
    }
  }
  return matched;
}

function getRequiredTimeoutConfig(callableKind, callArgs) {
  if (callableKind === 'runCommand' || callableKind === 'runPipedCommand') {
    return { optionKey: 'timeoutMs', optionsArg: callArgs[2] ?? null };
  }
  if (
    callableKind === 'execFileSync' ||
    callableKind === 'spawnSync' ||
    callableKind === 'promisifiedExecFile'
  ) {
    const optionsArg =
      callArgs.length >= 3 ? callArgs[2] : callArgs.length === 2 ? callArgs[1] : null;
    return { optionKey: 'timeout', optionsArg };
  }
  if (callableKind === 'execFile') {
    const optionsArg =
      callArgs.length >= 4 ? callArgs[2] : callArgs.length === 3 ? callArgs[1] : null;
    return { optionKey: 'timeout', optionsArg };
  }
  if (
    callableKind === 'execSync' ||
    callableKind === 'exec' ||
    callableKind === 'promisifiedExec'
  ) {
    return { optionKey: 'timeout', optionsArg: callArgs[1] ?? null };
  }
  return null;
}

export function inspectScriptSubprocessCalls(sourceText, relativeFilePath) {
  const normalizedPath = relativeFilePath.replaceAll('\\', '/');
  const scriptKind = normalizedPath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(
    normalizedPath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );

  const violations = [];
  const checkedCalls = [];
  let capacitorOpenUnboundedCalls = 0;
  const isRunCommandHelper = normalizedPath === 'scripts/run-command.mjs';
  const isCapacitorOpen = normalizedPath === 'scripts/capacitor-open.mjs';

  function bindPattern(nameNode, initEntry, scope, onForbiddenSpawnNode) {
    if (ts.isIdentifier(nameNode)) {
      const name = nameNode.text;
      scope.values.set(name, initEntry);
      if (initEntry?.callable) {
        if (!isRunCommandHelper && initEntry.callable.kind === 'spawn' && onForbiddenSpawnNode) {
          violations.push(
            `${formatNodeLocation(sourceFile, onForbiddenSpawnNode)}: Direct ${initEntry.callable.label} binding is forbidden outside scripts/run-command.mjs`,
          );
        }
        scope.callables.set(name, initEntry.callable);
      } else if (initEntry?.expr) {
        const callable = resolveCallable(initEntry.expr, initEntry.exprScope);
        if (callable) {
          if (!isRunCommandHelper && callable.kind === 'spawn' && onForbiddenSpawnNode) {
            violations.push(
              `${formatNodeLocation(sourceFile, onForbiddenSpawnNode)}: Direct ${callable.label} binding is forbidden outside scripts/run-command.mjs`,
            );
          }
          scope.callables.set(name, callable);
        }
        const nsKind = resolveNamespace(initEntry.expr, initEntry.exprScope);
        if (nsKind) {
          scope.namespaces.set(name, nsKind);
        }
      }
      return;
    }

    if (ts.isObjectBindingPattern(nameNode)) {
      const sourceNamespace = initEntry?.expr
        ? resolveNamespace(initEntry.expr, initEntry.exprScope)
        : null;
      const sourceObj = initEntry?.expr
        ? resolveObjectLiteral(initEntry.expr, initEntry.exprScope)
        : null;

      for (const element of nameNode.elements) {
        if (element.dotDotDotToken) continue;
        const propNameNode = element.propertyName ?? element.name;
        const propKey = ts.isIdentifier(propNameNode) ? propNameNode.text : null;

        let elementEntry = null;
        if (propKey && sourceNamespace) {
          const nsCallable = resolveNamespacePropertyCallable(sourceNamespace, propKey);
          if (nsCallable) {
            elementEntry = { expr: null, exprScope: scope, callable: nsCallable };
          }
        }
        if (!elementEntry && propKey && sourceObj) {
          const propEntry = findObjectPropertyEntry(
            sourceObj.objectLiteral,
            sourceObj.objectScope,
            propKey,
          );
          if (propEntry) {
            elementEntry = propEntry;
          }
        }
        if (!elementEntry && element.initializer) {
          elementEntry = { expr: element.initializer, exprScope: scope };
        }

        bindPattern(element.name, elementEntry, scope, element);
      }
    }
  }

  function visit(node, scope) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const specifier = node.moduleSpecifier.text;
      const clause = node.importClause;
      if (clause) {
        if (CHILD_PROCESS_SPECIFIERS.has(specifier)) {
          if (clause.name) {
            scope.namespaces.set(clause.name.text, 'child_process');
          }
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              scope.namespaces.set(clause.namedBindings.name.text, 'child_process');
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const spec of clause.namedBindings.elements) {
                const imported = (spec.propertyName ?? spec.name).text;
                const local = spec.name.text;
                if (!isRunCommandHelper && FORBIDDEN_SPAWN_EXPORTS.has(imported)) {
                  violations.push(
                    `${formatNodeLocation(sourceFile, spec)}: Direct ${imported} import is forbidden outside scripts/run-command.mjs`,
                  );
                }
                const mappedKind = CHILD_PROCESS_CALLABLE_EXPORTS.get(imported);
                if (mappedKind) {
                  scope.callables.set(local, { kind: mappedKind, label: imported });
                }
              }
            }
          }
        } else if (isRunCommandModuleSpecifier(specifier, normalizedPath)) {
          if (clause.name) {
            scope.namespaces.set(clause.name.text, 'run_command');
          }
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              scope.namespaces.set(clause.namedBindings.name.text, 'run_command');
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const spec of clause.namedBindings.elements) {
                const imported = (spec.propertyName ?? spec.name).text;
                const local = spec.name.text;
                if (imported === 'runCommand' || imported === 'runPipedCommand') {
                  scope.callables.set(local, { kind: imported, label: imported });
                }
              }
            }
          }
        } else if (UTIL_SPECIFIERS.has(specifier)) {
          if (clause.name) {
            scope.namespaces.set(clause.name.text, 'util');
          }
          if (clause.namedBindings) {
            if (ts.isNamespaceImport(clause.namedBindings)) {
              scope.namespaces.set(clause.namedBindings.name.text, 'util');
            } else if (ts.isNamedImports(clause.namedBindings)) {
              for (const spec of clause.namedBindings.elements) {
                const imported = (spec.propertyName ?? spec.name).text;
                const local = spec.name.text;
                if (imported === 'promisify') {
                  scope.callables.set(local, { kind: 'promisify', label: 'promisify' });
                }
              }
            }
          }
        }
      }
      return;
    }

    if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (decl.initializer) {
          visit(decl.initializer, scope);
        }
        bindPattern(
          decl.name,
          decl.initializer ? { expr: decl.initializer, exprScope: scope } : null,
          scope,
          decl,
        );
      }
      return;
    }

    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      visit(node.right, scope);
      markIdentifierReassigned(node.left.text, scope);
      const callable = resolveCallable(node.right, scope);
      if (callable) {
        if (!isRunCommandHelper && callable.kind === 'spawn') {
          violations.push(
            `${formatNodeLocation(sourceFile, node)}: Direct ${callable.label} assignment is forbidden outside scripts/run-command.mjs`,
          );
        }
        scope.callables.set(node.left.text, callable);
      }
      return;
    }

    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node)
    ) {
      const fnScope = createLexicalScope(scope);
      if (ts.isFunctionDeclaration(node) && node.name) {
        scope.values.set(node.name.text, null);
      }
      for (const param of node.parameters) {
        if (param.initializer) {
          visit(param.initializer, fnScope);
        }
        bindPattern(
          param.name,
          param.initializer ? { expr: param.initializer, exprScope: fnScope } : null,
          fnScope,
          param,
        );
      }
      if (node.body) {
        if (ts.isBlock(node.body)) {
          for (const stmt of node.body.statements) {
            visit(stmt, fnScope);
          }
        } else {
          visit(node.body, fnScope);
        }
      }
      return;
    }

    if (ts.isBlock(node)) {
      const blockScope = createLexicalScope(scope);
      for (const stmt of node.statements) {
        visit(stmt, blockScope);
      }
      return;
    }

    if (ts.isCallExpression(node)) {
      const callable = resolveCallable(node.expression, scope);
      if (!isRunCommandHelper && callable && callable.kind !== 'promisify') {
        checkedCalls.push({ kind: callable.kind, location: formatNodeLocation(sourceFile, node) });
        if (callable.kind === 'spawn') {
          violations.push(
            `${formatNodeLocation(sourceFile, node)}: Direct ${callable.label} call is forbidden outside scripts/run-command.mjs`,
          );
        } else if (isCapacitorOpen && callable.kind === 'runCommand') {
          capacitorOpenUnboundedCalls += 1;
          const optionsObj =
            node.arguments[2] !== undefined ? resolveObjectLiteral(node.arguments[2], scope) : null;
          const timeoutEntry = optionsObj
            ? findObjectPropertyEntry(optionsObj.objectLiteral, optionsObj.objectScope, 'timeoutMs')
            : null;
          if (timeoutEntry) {
            violations.push(
              `${formatNodeLocation(sourceFile, node)}: Interactive launcher in scripts/capacitor-open.mjs must omit timeoutMs`,
            );
          }
        } else {
          const timeoutConfig = getRequiredTimeoutConfig(callable.kind, node.arguments);
          if (!timeoutConfig || !timeoutConfig.optionsArg) {
            violations.push(
              `${formatNodeLocation(sourceFile, node)}: ${callable.label} call must pass an options object with a positive ${timeoutConfig?.optionKey ?? 'timeout'}`,
            );
          } else {
            const optionsObj = resolveObjectLiteral(timeoutConfig.optionsArg, scope);
            if (!optionsObj) {
              violations.push(
                `${formatNodeLocation(sourceFile, node)}: ${callable.label} options must be an object literal specifying ${timeoutConfig.optionKey}`,
              );
            } else {
              const propEntry = findObjectPropertyEntry(
                optionsObj.objectLiteral,
                optionsObj.objectScope,
                timeoutConfig.optionKey,
              );
              if (!propEntry) {
                violations.push(
                  `${formatNodeLocation(sourceFile, node)}: ${callable.label} call omits ${timeoutConfig.optionKey}`,
                );
              } else {
                const evaluated = evaluateNumericExpression(propEntry.expr, propEntry.exprScope);
                if (
                  typeof evaluated !== 'number' ||
                  !Number.isFinite(evaluated) ||
                  evaluated <= 0
                ) {
                  violations.push(
                    `${formatNodeLocation(sourceFile, node)}: ${callable.label} ${timeoutConfig.optionKey} must resolve to a positive finite number`,
                  );
                }
              }
            }
          }
        }
      }
    }

    ts.forEachChild(node, (child) => visit(child, scope));
  }

  const rootScope = createLexicalScope(null);
  visit(sourceFile, rootScope);

  if (isCapacitorOpen && capacitorOpenUnboundedCalls !== 1) {
    violations.push(
      `scripts/capacitor-open.mjs: Expected exactly 1 unbounded interactive runCommand call, found ${capacitorOpenUnboundedCalls}`,
    );
  }

  return { violations, checkedCalls };
}

const MODULE_SPECIFIERS = new Set(['node:module', 'module']);
const APPROVED_LAZY_PRE_INSTALL_LOADS = [
  {
    file: 'scripts/capacitor-plugins.mjs',
    enclosingFunction: 'getJsdomConstructor',
    kind: 'require',
    specifier: 'jsdom',
    isDynamicSpecifier: false,
  },
  {
    file: 'scripts/capacitor-plugins.mjs',
    enclosingFunction: 'resolveDependencyPackageJsonPath',
    kind: 'require.resolve',
    specifier: null,
    isDynamicSpecifier: true,
  },
];

function createSpecifierScope(parent = null) {
  return {
    parent,
    createRequireFns: new Set(),
    moduleNamespaces: new Set(),
    requireFns: new Set(),
    requireResolveFns: new Set(),
  };
}

function hasScopedBinding(scope, bucket, name) {
  for (let cur = scope; cur; cur = cur.parent) {
    if (cur[bucket].has(name)) {
      return true;
    }
  }
  return false;
}

function getEnclosingFunctionName(node) {
  if (
    (ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isMethodDeclaration(node)) &&
    node.name &&
    ts.isIdentifier(node.name)
  ) {
    return node.name.text;
  }
  if (
    (ts.isArrowFunction(node) || ts.isFunctionExpression(node)) &&
    node.parent &&
    ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name)
  ) {
    return node.parent.name.text;
  }
  return '<anonymous>';
}

function collectModuleSpecifiers(sourceText, relativeFilePath) {
  const scriptKind = relativeFilePath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
  const sourceFile = ts.createSourceFile(
    relativeFilePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    scriptKind,
  );
  const records = [];
  const functionStack = [];

  function isCreateRequireExpr(expr, scope) {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return false;
    if (ts.isIdentifier(unwrapped)) {
      return hasScopedBinding(scope, 'createRequireFns', unwrapped.text);
    }
    if (
      ts.isPropertyAccessExpression(unwrapped) &&
      unwrapped.name.text === 'createRequire' &&
      ts.isIdentifier(unwrapped.expression)
    ) {
      return hasScopedBinding(scope, 'moduleNamespaces', unwrapped.expression.text);
    }
    return false;
  }

  function isCreateRequireCall(expr, scope) {
    const unwrapped = unwrapExpression(expr);
    return Boolean(
      unwrapped &&
      ts.isCallExpression(unwrapped) &&
      isCreateRequireExpr(unwrapped.expression, scope),
    );
  }

  function isRequireFnExpr(expr, scope) {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return false;
    if (isCreateRequireCall(unwrapped, scope)) return true;
    if (ts.isIdentifier(unwrapped)) {
      return unwrapped.text === 'require' || hasScopedBinding(scope, 'requireFns', unwrapped.text);
    }
    return false;
  }

  function isRequireResolveExpr(expr, scope) {
    const unwrapped = unwrapExpression(expr);
    if (!unwrapped) return false;
    if (ts.isIdentifier(unwrapped)) {
      return hasScopedBinding(scope, 'requireResolveFns', unwrapped.text);
    }
    if (
      ts.isPropertyAccessExpression(unwrapped) &&
      unwrapped.name.text === 'resolve' &&
      isRequireFnExpr(unwrapped.expression, scope)
    ) {
      return true;
    }
    return false;
  }

  function recordCallArgument(kind, argNode, callNode) {
    const unwrappedArg = argNode ? unwrapExpression(argNode) : null;
    const isStaticString = Boolean(
      unwrappedArg &&
      (ts.isStringLiteral(unwrappedArg) || ts.isNoSubstitutionTemplateLiteral(unwrappedArg)),
    );
    records.push({
      kind,
      specifier: isStaticString ? unwrappedArg.text : null,
      rawArgument: isStaticString
        ? unwrappedArg.text
        : unwrappedArg
          ? unwrappedArg.getText(sourceFile)
          : '',
      isDynamicSpecifier: !isStaticString,
      isTopLevel: functionStack.length === 0,
      enclosingFunction: functionStack.at(-1) ?? null,
      location: formatNodeLocation(sourceFile, callNode),
    });
  }

  function visit(node, scope) {
    const createsFunctionScope =
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node);

    const createsBlockScope = ts.isBlock(node) && !createsFunctionScope;

    if (createsFunctionScope) {
      functionStack.push(getEnclosingFunctionName(node));
      const fnScope = createSpecifierScope(scope);
      ts.forEachChild(node, (child) => visit(child, fnScope));
      functionStack.pop();
      return;
    }

    if (createsBlockScope) {
      const blockScope = createSpecifierScope(scope);
      ts.forEachChild(node, (child) => visit(child, blockScope));
      return;
    }

    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const specifier = node.moduleSpecifier.text;
      records.push({
        kind: ts.isImportDeclaration(node) ? 'import' : 'export',
        specifier,
        rawArgument: specifier,
        isDynamicSpecifier: false,
        isTopLevel: true,
        enclosingFunction: null,
        location: formatNodeLocation(sourceFile, node),
      });

      if (ts.isImportDeclaration(node) && MODULE_SPECIFIERS.has(specifier) && node.importClause) {
        if (node.importClause.name) {
          scope.moduleNamespaces.add(node.importClause.name.text);
        }
        const bindings = node.importClause.namedBindings;
        if (bindings) {
          if (ts.isNamespaceImport(bindings)) {
            scope.moduleNamespaces.add(bindings.name.text);
          } else if (ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              const importedName = element.propertyName?.text ?? element.name.text;
              if (importedName === 'createRequire') {
                scope.createRequireFns.add(element.name.text);
              }
            }
          }
        }
      }
    } else if (ts.isVariableDeclaration(node) && node.initializer) {
      const init = unwrapExpression(node.initializer);
      if (ts.isIdentifier(node.name)) {
        if (isCreateRequireExpr(init, scope)) {
          scope.createRequireFns.add(node.name.text);
        } else if (isCreateRequireCall(init, scope)) {
          scope.requireFns.add(node.name.text);
        } else if (isRequireResolveExpr(init, scope)) {
          scope.requireResolveFns.add(node.name.text);
        }
      } else if (ts.isObjectBindingPattern(node.name)) {
        const initIsModuleNs = Boolean(
          init && ts.isIdentifier(init) && hasScopedBinding(scope, 'moduleNamespaces', init.text),
        );
        const initIsRequireFn = isRequireFnExpr(init, scope);
        for (const element of node.name.elements) {
          if (!ts.isIdentifier(element.name)) continue;
          const propName =
            element.propertyName && ts.isIdentifier(element.propertyName)
              ? element.propertyName.text
              : element.name.text;
          if (initIsModuleNs && propName === 'createRequire') {
            scope.createRequireFns.add(element.name.text);
          } else if (initIsRequireFn && propName === 'resolve') {
            scope.requireResolveFns.add(element.name.text);
          }
        }
      }
    } else if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        recordCallArgument('dynamic-import', node.arguments[0], node);
      } else if (isRequireResolveExpr(node.expression, scope)) {
        recordCallArgument('require.resolve', node.arguments[0], node);
      } else if (isRequireFnExpr(node.expression, scope)) {
        recordCallArgument('require', node.arguments[0], node);
      }
    }

    ts.forEachChild(node, (child) => visit(child, scope));
  }

  visit(sourceFile, createSpecifierScope(null));
  return records;
}

function isApprovedLazyPreInstallLoad(relativeFilePath, record) {
  if (record.isTopLevel) return false;
  return APPROVED_LAZY_PRE_INSTALL_LOADS.some(
    (entry) =>
      entry.file === relativeFilePath &&
      entry.enclosingFunction === record.enclosingFunction &&
      entry.kind === record.kind &&
      entry.isDynamicSpecifier === record.isDynamicSpecifier &&
      entry.specifier === record.specifier,
  );
}

function auditPreInstallScriptSpecifiers(sourceText, relativeFilePath) {
  const localImports = [];
  const violations = [];

  for (const record of collectModuleSpecifiers(sourceText, relativeFilePath)) {
    if (!record.isDynamicSpecifier && record.specifier?.startsWith('.')) {
      localImports.push(record.specifier);
      continue;
    }
    if (
      !record.isDynamicSpecifier &&
      record.specifier?.startsWith('node:') &&
      isBuiltin(record.specifier)
    ) {
      continue;
    }
    if (isApprovedLazyPreInstallLoad(relativeFilePath, record)) {
      continue;
    }

    const scopeLabel = record.isTopLevel
      ? 'top-level'
      : `unapproved function "${record.enclosingFunction}"`;
    const targetLabel = record.isDynamicSpecifier
      ? `dynamic specifier (${record.rawArgument})`
      : `"${record.specifier}"`;
    violations.push(
      `${record.location}: Disallowed ${scopeLabel} ${record.kind} of ${targetLabel}`,
    );
  }

  return { localImports, violations };
}

function readYamlScalarString(entry, aliasCtx) {
  const rawNode = entry?.valueWrapper?.children?.[0] ?? null;
  if (!rawNode) return null;
  const { node, invalidAlias } = unwrapNode(rawNode, aliasCtx);
  if (
    invalidAlias ||
    !node ||
    !ALL_SCALAR_NODE_TYPES.has(node.type) ||
    typeof node.value !== 'string'
  ) {
    return null;
  }
  return node.value;
}

function expandNpmScriptEntrypoints(
  scriptName,
  pkgScripts,
  entrypoints,
  visitedScripts = new Set(),
) {
  if (!scriptName || visitedScripts.has(scriptName)) return;
  visitedScripts.add(scriptName);
  const scriptCmd = pkgScripts?.[scriptName] ?? '';
  if (!scriptCmd) return;

  for (const match of scriptCmd.matchAll(/\bnode\s+(?:\.\/)?(scripts\/[A-Za-z0-9_.-]+\.mjs)\b/g)) {
    entrypoints.add(match[1]);
  }
  for (const match of scriptCmd.matchAll(/\bnpm\s+run\s+(?:--silent\s+)?([A-Za-z0-9:_-]+)\b/g)) {
    expandNpmScriptEntrypoints(match[1], pkgScripts, entrypoints, visitedScripts);
  }
}

function collectPreInstallEntrypointsFromShellText(shellText, pkgScripts, entrypoints) {
  if (!shellText) return false;
  for (const rawLine of shellText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const npmCiMatch = /(?:^|[;&|()])\s*npm\s+ci(?=$|[\s;&|()])/.exec(rawLine);
    const segment = npmCiMatch ? rawLine.slice(0, npmCiMatch.index) : rawLine;

    for (const match of segment.matchAll(/\bnode\s+(?:\.\/)?(scripts\/[A-Za-z0-9_.-]+\.mjs)\b/g)) {
      entrypoints.add(match[1]);
    }
    for (const match of segment.matchAll(/\bnpm\s+run\s+(?:--silent\s+)?([A-Za-z0-9:_-]+)\b/g)) {
      expandNpmScriptEntrypoints(match[1], pkgScripts, entrypoints);
    }

    if (npmCiMatch) {
      return true;
    }
  }
  return false;
}

function discoverPreInstallWorkflowEntrypoints(workflowSources, pkg) {
  const entrypoints = new Set(['scripts/install-githooks.mjs']);
  expandNpmScriptEntrypoints('postinstall', pkg.scripts, entrypoints);

  for (const { filePath, content } of workflowSources) {
    const ast = parsers.yaml.parse(content);
    const documentNode = ast.children?.[0];
    if (!documentNode) continue;

    const aliasCtx = buildAliasContext(documentNode, filePath, [], false);
    const bodyNode = documentNode.children?.find((child) => child.type === 'documentBody');
    const rootNode = bodyNode?.children?.[0] ?? null;
    const { node: resolvedRoot, invalidAlias } = unwrapNode(rootNode, aliasCtx);
    if (invalidAlias || !isMappingNode(resolvedRoot)) continue;

    const rootEntries = getEntryMap(collectMappingEntries(resolvedRoot, aliasCtx));
    const rawJobsNode = rootEntries.get('jobs')?.valueWrapper?.children?.[0] ?? null;
    const { node: jobsNode, invalidAlias: invalidJobsAlias } = unwrapNode(rawJobsNode, aliasCtx);
    if (invalidJobsAlias || !isMappingNode(jobsNode)) continue;

    for (const jobEntry of collectMappingEntries(jobsNode, aliasCtx)) {
      const rawJobNode = jobEntry.valueWrapper?.children?.[0] ?? null;
      const { node: jobNode, invalidAlias: invalidJobAlias } = unwrapNode(rawJobNode, aliasCtx);
      if (invalidJobAlias || !isMappingNode(jobNode)) continue;

      const jobFields = getEntryMap(collectMappingEntries(jobNode, aliasCtx));
      const rawStepsNode = jobFields.get('steps')?.valueWrapper?.children?.[0] ?? null;
      const { node: stepsNode, invalidAlias: invalidStepsAlias } = unwrapNode(
        rawStepsNode,
        aliasCtx,
      );
      if (invalidStepsAlias || !isSequenceNode(stepsNode)) continue;

      for (const seqItem of stepsNode.children ?? []) {
        const rawStepNode = seqItem.children?.[0] ?? null;
        const { node: stepNode, invalidAlias: invalidStepAlias } = unwrapNode(
          rawStepNode,
          aliasCtx,
        );
        if (invalidStepAlias || !isMappingNode(stepNode)) continue;

        const stepFields = getEntryMap(collectMappingEntries(stepNode, aliasCtx));
        const runText = readYamlScalarString(stepFields.get('run'), aliasCtx);
        if (collectPreInstallEntrypointsFromShellText(runText, pkg.scripts, entrypoints)) {
          break;
        }

        const rawWithNode = stepFields.get('with')?.valueWrapper?.children?.[0] ?? null;
        const { node: withNode, invalidAlias: invalidWithAlias } = unwrapNode(
          rawWithNode,
          aliasCtx,
        );
        if (!invalidWithAlias && isMappingNode(withNode)) {
          const withFields = getEntryMap(collectMappingEntries(withNode, aliasCtx));
          const withScriptText = readYamlScalarString(withFields.get('script'), aliasCtx);
          if (collectPreInstallEntrypointsFromShellText(withScriptText, pkg.scripts, entrypoints)) {
            break;
          }
        }
      }
    }
  }

  return Array.from(entrypoints).sort();
}

function evaluateCodeqlEvent({
  workflow = 'CodeQL',
  eventName,
  action = undefined,
  prNumber = undefined,
  baseRefFrom = undefined,
  runId = 9001,
}) {
  const nonBaseEdited = action === 'edited' && !baseRefFrom;
  const groupSuffix = (eventName === 'pull_request' && !nonBaseEdited && prNumber) || runId;
  const group = `${workflow}-${groupSuffix}`;
  const cancelInProgress = eventName === 'pull_request' && !nonBaseEdited;
  const shouldAnalyze = action !== 'closed' && (eventName !== 'pull_request' || !nonBaseEdited);

  return { group, cancelInProgress, shouldAnalyze };
}

describe('runCommand', () => {
  it('resolves on exit code 0 and keeps timeoutMs optional', async () => {
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    });

    await expect(
      runCommand('cap', ['open', 'android'], {
        cwd: '/repo',
        label: 'Capacitor open',
        spawnImpl,
      }),
    ).resolves.toBeUndefined();

    expect(spawnImpl).toHaveBeenCalledWith('cap', ['open', 'android'], {
      cwd: '/repo',
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
  });

  it('clears the timeout timer when the child exits cleanly before timeoutMs', async () => {
    const killSpy = vi.fn();
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = killSpy;
      queueMicrotask(() => child.emit('exit', 0, null));
      return child;
    });

    await expect(
      runCommand('npm', ['run', 'build'], {
        label: 'npm run build',
        spawnImpl,
        timeoutMs: 60_000,
      }),
    ).resolves.toBeUndefined();

    expect(killSpy).not.toHaveBeenCalled();
  });

  it('preserves exit codes and terminating signals when failing before timeoutMs', async () => {
    const exitSpawn = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => child.emit('exit', 3, null));
      return child;
    });

    await expect(
      runCommand('./gradlew', ['assembleDebug'], {
        label: './gradlew assembleDebug',
        spawnImpl: exitSpawn,
        timeoutMs: 60_000,
      }),
    ).rejects.toMatchObject({
      message: './gradlew assembleDebug exited with code 3',
      exitCode: 3,
    });

    const signalSpawn = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => child.emit('exit', null, 'SIGINT'));
      return child;
    });

    await expect(
      runCommand('./gradlew', ['assembleDebug'], {
        label: './gradlew assembleDebug',
        spawnImpl: signalSpawn,
        timeoutMs: 60_000,
      }),
    ).rejects.toMatchObject({
      message: './gradlew assembleDebug terminated by SIGINT',
      exitCode: 1,
    });
  });

  it('rejects non-positive or non-finite timeoutMs values without spawning', async () => {
    const spawnImpl = vi.fn();

    for (const invalidTimeout of [0, -25, Number.NaN, Number.POSITIVE_INFINITY, '100']) {
      await expect(
        runCommand('npm', ['audit'], {
          label: 'npm audit',
          spawnImpl,
          timeoutMs: invalidTimeout,
        }),
      ).rejects.toThrow(RangeError);
    }

    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('sends SIGTERM when timeoutMs elapses and rejects with ETIMEDOUT', async () => {
    const killSignals = [];
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn((signal) => {
        killSignals.push(signal);
        queueMicrotask(() => child.emit('exit', null, signal));
      });
      return child;
    });

    await expect(
      runCommand('npm', ['audit'], {
        label: 'npm audit production dependencies',
        spawnImpl,
        timeoutMs: 20,
      }),
    ).rejects.toMatchObject({
      message: 'npm audit production dependencies timed out after 20ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });

    expect(killSignals).toEqual(['SIGTERM']);
  });

  it('escalates to SIGKILL after killGraceMs when a hung child ignores SIGTERM', async () => {
    const killSignals = [];
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.kill = vi.fn((signal) => {
        killSignals.push(signal);
        if (signal === 'SIGKILL') {
          queueMicrotask(() => child.emit('exit', null, 'SIGKILL'));
        }
      });
      return child;
    });

    await expect(
      runCommand('./gradlew', ['assembleDebug'], {
        label: './gradlew assembleDebug',
        spawnImpl,
        timeoutMs: 20,
        killGraceMs: 20,
      }),
    ).rejects.toMatchObject({
      message: './gradlew assembleDebug timed out after 20ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });

    expect(killSignals).toEqual(['SIGTERM', 'SIGKILL']);

    await expect(
      runCommand(
        process.execPath,
        ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"],
        {
          label: 'hung node child',
          timeoutMs: 40,
          killGraceMs: 40,
        },
      ),
    ).rejects.toMatchObject({
      message: 'hung node child timed out after 40ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });
  });
});

describe('workflow concurrency, timeout-minutes, and PR retarget/edit guards', () => {
  it('aligns retarget-aware edited and closed PR gating across ci.yml, codeql.yml, and dependency-review.yml', async () => {
    const [ciYaml, codeqlYaml, depReviewYaml] = await Promise.all([
      readFile(join(projectRoot, '.github', 'workflows', 'ci.yml'), 'utf8'),
      readFile(join(projectRoot, '.github', 'workflows', 'codeql.yml'), 'utf8'),
      readFile(join(projectRoot, '.github', 'workflows', 'dependency-review.yml'), 'utf8'),
    ]);

    expect(codeqlYaml).not.toMatch(/^\s*-\s*main\s*$/m);
    expect(codeqlYaml).toMatch(
      /push:\s*\n\s*branches:\s*\n\s*-\s*master\s*\n\s*pull_request:\s*\n\s*branches:\s*\n\s*-\s*master\s*\n\s*types:\s*\n\s*-\s*opened\s*\n\s*-\s*synchronize\s*\n\s*-\s*reopened\s*\n\s*-\s*edited\s*\n\s*-\s*closed/,
    );
    expect(ciYaml).toMatch(
      /pull_request:\s*\n\s*types:\s*\n\s*-\s*opened\s*\n\s*-\s*synchronize\s*\n\s*-\s*reopened\s*\n\s*-\s*edited\s*\n\s*-\s*closed/,
    );
    expect(depReviewYaml).toMatch(
      /pull_request:\s*\n\s*types:\s*\n\s*-\s*opened\s*\n\s*-\s*synchronize\s*\n\s*-\s*reopened\s*\n\s*-\s*edited\s*\n\s*-\s*closed/,
    );

    const expectedConcurrencyGroup =
      "group: ${{ github.workflow }}-${{ (github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) && github.event.pull_request.number) || github.run_id }}";
    const expectedCancelInProgress =
      "cancel-in-progress: ${{ github.event_name == 'pull_request' && !(github.event.action == 'edited' && !github.event.changes.base.ref.from) }}";

    for (const prWorkflowYaml of [ciYaml, codeqlYaml, depReviewYaml]) {
      expect(prWorkflowYaml).toContain(expectedConcurrencyGroup);
      expect(prWorkflowYaml).toContain(expectedCancelInProgress);
      expect(prWorkflowYaml).toContain('github.event.changes.base.ref.from');
    }

    expect(codeqlYaml).toContain('timeout-minutes: 45');
    expect(codeqlYaml).toContain('language: javascript-typescript');
    expect(codeqlYaml).toContain('language: java-kotlin');
    expect(codeqlYaml).toContain('languages: swift');
    expect(codeqlYaml).toContain('category: /language:swift');

    for (const workflow of ['CodeQL', 'CI', 'Dependency Review']) {
      expect(
        evaluateCodeqlEvent({
          workflow,
          eventName: 'pull_request',
          action: 'edited',
          prNumber: 249,
          baseRefFrom: 'feature/parent-stack',
        }),
      ).toEqual({
        group: `${workflow}-249`,
        cancelInProgress: true,
        shouldAnalyze: true,
      });

      expect(
        evaluateCodeqlEvent({
          workflow,
          eventName: 'pull_request',
          action: 'edited',
          prNumber: 249,
          baseRefFrom: undefined,
          runId: 7777,
        }),
      ).toEqual({
        group: `${workflow}-7777`,
        cancelInProgress: false,
        shouldAnalyze: false,
      });

      expect(
        evaluateCodeqlEvent({
          workflow,
          eventName: 'pull_request',
          action: 'closed',
          prNumber: 249,
        }),
      ).toEqual({
        group: `${workflow}-249`,
        cancelInProgress: true,
        shouldAnalyze: false,
      });

      for (const action of ['opened', 'synchronize', 'reopened']) {
        expect(
          evaluateCodeqlEvent({
            workflow,
            eventName: 'pull_request',
            action,
            prNumber: 249,
          }),
        ).toEqual({
          group: `${workflow}-249`,
          cancelInProgress: true,
          shouldAnalyze: true,
        });
      }
    }

    for (const eventName of ['push', 'schedule', 'workflow_dispatch']) {
      expect(evaluateCodeqlEvent({ eventName, runId: 8888 })).toEqual({
        group: 'CodeQL-8888',
        cancelInProgress: false,
        shouldAnalyze: true,
      });
    }
  });

  it('sets PR concurrency and bounded timeout-minutes across all workflow jobs while keeping capacitor-open unbounded', async () => {
    const [
      { parsers },
      { auditWorkflowContent },
      {
        auditDuplicateMappingKeys,
        buildAliasContext,
        collectMappingEntries,
        getEntryMap,
        INLINE_SCALAR_NODE_TYPES,
        isMappingNode,
        isMultilineScalar,
        isSequenceNode,
        MAX_JOB_TIMEOUT_MINUTES,
        MIN_JOB_TIMEOUT_MINUTES,
        parseBoundedTimeoutMinutes,
        unwrapNode,
      },
    ] = await Promise.all([
      import('prettier/plugins/yaml'),
      import('./check-workflow-pins.mjs'),
      import('./workflow-yaml-ast.mjs'),
    ]);
    const workflowsDir = join(projectRoot, '.github', 'workflows');
    const [dirEntries, capacitorOpenSource] = await Promise.all([
      readdir(workflowsDir, { withFileTypes: true }),
      readFile(join(projectRoot, 'scripts', 'capacitor-open.mjs'), 'utf8'),
    ]);

    const workflowFiles = dirEntries
      .filter((entry) => entry.isFile() && /\.(?:yml|yaml)$/.test(entry.name))
      .map((entry) => entry.name)
      .sort((left, right) => left.localeCompare(right));

    expect(workflowFiles.length).toBeGreaterThanOrEqual(5);

    function unwrapEntryNode(entry, aliasCtx) {
      if (!entry) return null;
      const rawNode = entry.valueWrapper?.children?.[0] ?? null;
      if (!rawNode) return null;
      const { node, invalidAlias } = unwrapNode(rawNode, aliasCtx);
      return invalidAlias ? null : node;
    }

    function extractTriggerNames(onNode, aliasCtx) {
      if (!onNode) return new Set();
      if (INLINE_SCALAR_NODE_TYPES.has(onNode.type) && typeof onNode.value === 'string') {
        return new Set([onNode.value.trim()]);
      }
      if (isSequenceNode(onNode)) {
        return new Set(
          (onNode.children ?? [])
            .map((item) => {
              const rawItem = item.children?.[0] ?? null;
              const { node } = unwrapNode(rawItem, aliasCtx);
              return INLINE_SCALAR_NODE_TYPES.has(node?.type) ? node.value.trim() : '';
            })
            .filter(Boolean),
        );
      }
      if (isMappingNode(onNode)) {
        return new Set(getEntryMap(collectMappingEntries(onNode, aliasCtx)).keys());
      }
      return new Set();
    }

    function assertValidConcurrencyNode(concNode, aliasCtx, label, { hasPullRequestTrigger }) {
      expect(concNode, `${label} must define concurrency`).toBeTruthy();
      expect(isMappingNode(concNode)).toBe(true);
      const concFields = getEntryMap(collectMappingEntries(concNode, aliasCtx));
      const groupNode = unwrapEntryNode(concFields.get('group'), aliasCtx);
      const cancelNode = unwrapEntryNode(concFields.get('cancel-in-progress'), aliasCtx);

      expect(
        Boolean(
          groupNode &&
          INLINE_SCALAR_NODE_TYPES.has(groupNode.type) &&
          !isMultilineScalar(groupNode) &&
          groupNode.value.trim().length > 0,
        ),
      ).toBe(true);
      expect(
        Boolean(
          cancelNode &&
          INLINE_SCALAR_NODE_TYPES.has(cancelNode.type) &&
          !isMultilineScalar(cancelNode),
        ),
      ).toBe(true);

      const cancelVal = cancelNode.value.trim();
      if (hasPullRequestTrigger) {
        expect(groupNode.value).toContain('pull_request.number');
        expect(groupNode.value).toContain('github.run_id');
        expect(cancelVal).toMatch(
          /^\$\{\{[\s\S]*github\.event_name\s*==\s*'pull_request'[\s\S]*\}\}$/,
        );
      } else {
        const isBool =
          cancelNode.type === 'plain' && (cancelVal === 'true' || cancelVal === 'false');
        const isExpr = /^\$\{\{\s*\S[\s\S]*\}\}$/.test(cancelVal);
        expect(isBool || isExpr).toBe(true);
      }
    }

    const pinRegistry = new Map();
    let totalRunsOnJobs = 0;

    for (const fileName of workflowFiles) {
      const relPath = join('.github', 'workflows', fileName);
      const source = await readFile(join(workflowsDir, fileName), 'utf8');
      const audit = auditWorkflowContent(source, relPath, {
        cwd: projectRoot,
        pinRegistry,
      });
      expect(audit.violations, `${relPath} workflow audit violations`).toEqual([]);

      const ast = parsers.yaml.parse(source);
      expect(ast.children).toHaveLength(1);
      const documentNode = ast.children[0];
      const aliasViolations = [];
      const aliasCtx = buildAliasContext(documentNode, relPath, aliasViolations);
      expect(aliasViolations, `${relPath} alias violations`).toEqual([]);
      expect(
        auditDuplicateMappingKeys(documentNode, aliasCtx, relPath),
        `${relPath} duplicate YAML keys`,
      ).toEqual([]);

      const bodyNode = documentNode.children.find((node) => node.type === 'documentBody');
      const rootNode = unwrapNode(bodyNode?.children?.[0] ?? null, aliasCtx).node;
      const rootMap = getEntryMap(collectMappingEntries(rootNode, aliasCtx));

      const triggers = extractTriggerNames(unwrapEntryNode(rootMap.get('on'), aliasCtx), aliasCtx);
      const hasPullRequestTrigger = triggers.has('pull_request');
      const rootConcurrency = unwrapEntryNode(rootMap.get('concurrency'), aliasCtx);

      if (hasPullRequestTrigger || rootConcurrency) {
        assertValidConcurrencyNode(rootConcurrency, aliasCtx, `${relPath} root`, {
          hasPullRequestTrigger,
        });
      }

      const jobsNode = unwrapEntryNode(rootMap.get('jobs'), aliasCtx);
      const jobEntries = collectMappingEntries(jobsNode, aliasCtx);
      expect(jobEntries.length, `${relPath} must define at least one job`).toBeGreaterThan(0);

      for (const jobEntry of jobEntries) {
        const jobId = jobEntry.keyName;
        const jobNode = unwrapEntryNode(jobEntry, aliasCtx);
        const jobFields = getEntryMap(collectMappingEntries(jobNode, aliasCtx));
        const jobConcurrency = unwrapEntryNode(jobFields.get('concurrency'), aliasCtx);

        if (!rootConcurrency || jobConcurrency) {
          assertValidConcurrencyNode(jobConcurrency, aliasCtx, `${relPath} job "${jobId}"`, {
            hasPullRequestTrigger: false,
          });
        }

        if (jobFields.has('runs-on')) {
          totalRunsOnJobs += 1;
          const parsedTimeout = parseBoundedTimeoutMinutes(
            jobFields.get('timeout-minutes'),
            aliasCtx,
          );
          expect(
            parsedTimeout.ok,
            `${relPath} job "${jobId}" must set bounded integer timeout-minutes`,
          ).toBe(true);
          expect(parsedTimeout.minutes).toBeGreaterThanOrEqual(MIN_JOB_TIMEOUT_MINUTES);
          expect(parsedTimeout.minutes).toBeLessThan(MAX_JOB_TIMEOUT_MINUTES);
        }
      }
    }

    expect(totalRunsOnJobs).toBeGreaterThanOrEqual(13);

    expect(capacitorOpenSource).not.toContain('timeoutMs');
  });
});

describe('runPipedCommand', () => {
  it('captures piped stdout and stderr and forwards stream chunks when exiting cleanly', async () => {
    const streamedStdout = [];
    const streamedStderr = [];
    const spawnImpl = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn();
      queueMicrotask(() => {
        child.stdout.emit('data', 'hello ');
        child.stdout.emit('data', Buffer.from('world\n', 'utf8'));
        child.stderr.emit('data', Buffer.from('warn line\n', 'utf8'));
        child.emit('close', 0, null);
      });
      return child;
    });

    await expect(
      runPipedCommand('gh', ['api', 'repos/sgerner/turnleaf/releases'], {
        cwd: '/repo',
        label: 'gh api releases',
        spawnImpl,
        timeoutMs: 60_000,
        onStdout: (chunk) => streamedStdout.push(chunk.toString('utf8')),
        onStderr: (chunk) => streamedStderr.push(chunk.toString('utf8')),
      }),
    ).resolves.toEqual({
      stdout: 'hello world\n',
      stderr: 'warn line\n',
    });

    expect(streamedStdout).toEqual(['hello ', 'world\n']);
    expect(streamedStderr).toEqual(['warn line\n']);
    expect(spawnImpl).toHaveBeenCalledWith('gh', ['api', 'repos/sgerner/turnleaf/releases'], {
      cwd: '/repo',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  });

  it('rejects missing, non-positive, or non-finite timeoutMs values without spawning', async () => {
    const spawnImpl = vi.fn();

    for (const invalidTimeout of [
      undefined,
      0,
      -50,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      '1000',
    ]) {
      await expect(
        runPipedCommand('gh', ['api', 'user'], {
          label: 'gh api user',
          spawnImpl,
          timeoutMs: invalidTimeout,
        }),
      ).rejects.toThrow(RangeError);
    }

    expect(spawnImpl).not.toHaveBeenCalled();
  });

  it('includes trimmed stderr in non-zero exit errors unless disabled and escalates hung children from SIGTERM to SIGKILL', async () => {
    const failingSpawn = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      queueMicrotask(() => {
        child.stderr.emit('data', Buffer.from('  HTTP 502 Bad Gateway \n', 'utf8'));
        child.emit('close', 1, null);
      });
      return child;
    });

    await expect(
      runPipedCommand('gh', ['release', 'upload'], {
        label: 'gh release upload',
        spawnImpl: failingSpawn,
        timeoutMs: 1_000,
      }),
    ).rejects.toMatchObject({
      message: 'gh release upload exited with code 1: HTTP 502 Bad Gateway',
      exitCode: 1,
      stderr: '  HTTP 502 Bad Gateway \n',
    });

    const killSignals = [];
    const hungSpawn = vi.fn(() => {
      const child = new EventEmitter();
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = vi.fn((signal) => {
        killSignals.push(signal);
      });
      return child;
    });

    await expect(
      runPipedCommand('gh', ['api', 'releases/latest'], {
        label: 'gh api releases/latest',
        spawnImpl: hungSpawn,
        timeoutMs: 20,
        killGraceMs: 20,
      }),
    ).rejects.toMatchObject({
      message: 'gh api releases/latest timed out after 20ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });
    expect(killSignals).toEqual(['SIGTERM', 'SIGKILL']);

    await expect(
      runPipedCommand(
        process.execPath,
        [
          '-e',
          "process.stdout.write('partial'); process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);",
        ],
        {
          label: 'hung piped node child',
          timeoutMs: 40,
          killGraceMs: 40,
        },
      ),
    ).rejects.toMatchObject({
      message: 'hung piped node child timed out after 40ms',
      code: 'ETIMEDOUT',
      exitCode: 1,
    });
  });
});

describe('TypeScript AST subprocess timeout and pre-npm-ci import guardrails', () => {
  it('enforces bounded timeouts across all non-test scripts while keeping capacitor-open interactive and pre-npm-ci scripts free of node_modules', async () => {
    const scriptEntries = await readdir(join(projectRoot, 'scripts'));
    const nonTestScriptFiles = scriptEntries
      .filter(
        (name) =>
          (name.endsWith('.mjs') || name.endsWith('.ts')) &&
          !name.endsWith('.d.ts') &&
          !/\.(?:test|spec|bench)\.(?:mjs|ts)$/.test(name),
      )
      .sort();

    expect(nonTestScriptFiles.length).toBeGreaterThanOrEqual(20);

    const allViolations = [];
    let totalCheckedCalls = 0;

    for (const fileName of nonTestScriptFiles) {
      const relativeFilePath = posix.join('scripts', fileName);
      const sourceText = await readFile(join(projectRoot, 'scripts', fileName), 'utf8');
      const { violations, checkedCalls } = inspectScriptSubprocessCalls(
        sourceText,
        relativeFilePath,
      );
      allViolations.push(...violations);
      totalCheckedCalls += checkedCalls.length;
    }

    expect(allViolations).toEqual([]);
    expect(totalCheckedCalls).toBeGreaterThanOrEqual(25);

    const workflowsDir = join(projectRoot, '.github', 'workflows');
    const [workflowEntries, rawPackageJson] = await Promise.all([
      readdir(workflowsDir),
      readFile(join(projectRoot, 'package.json'), 'utf8'),
    ]);
    const pkg = JSON.parse(rawPackageJson);
    const workflowFiles = workflowEntries
      .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
      .sort();
    expect(workflowFiles.length).toBeGreaterThanOrEqual(3);

    const workflowSources = await Promise.all(
      workflowFiles.map(async (fileName) => ({
        filePath: posix.join('.github/workflows', fileName),
        content: await readFile(join(workflowsDir, fileName), 'utf8'),
      })),
    );
    const preInstallEntrypoints = discoverPreInstallWorkflowEntrypoints(workflowSources, pkg);

    expect(preInstallEntrypoints).toEqual([
      'scripts/android-reading-journey.mjs',
      'scripts/check-release-inputs.mjs',
      'scripts/detect-ios-changes.mjs',
      'scripts/github-release.mjs',
      'scripts/install-githooks.mjs',
      'scripts/ios-sync.mjs',
      'scripts/verify-release-apk.mjs',
    ]);

    const visitedScripts = new Set();
    const queue = [...preInstallEntrypoints];
    const nonBuiltinViolations = [];

    while (queue.length > 0) {
      const currentRel = queue.shift();
      if (!currentRel || visitedScripts.has(currentRel)) continue;
      visitedScripts.add(currentRel);

      const sourceText = await readFile(join(projectRoot, currentRel), 'utf8');
      const { localImports, violations } = auditPreInstallScriptSpecifiers(sourceText, currentRel);
      nonBuiltinViolations.push(...violations);
      for (const specifier of localImports) {
        const resolvedRel = relative(
          projectRoot,
          resolve(dirname(join(projectRoot, currentRel)), specifier),
        ).replaceAll('\\', '/');
        queue.push(resolvedRel);
      }
    }

    expect(visitedScripts.has('scripts/run-command.mjs')).toBe(true);
    expect(visitedScripts.has('scripts/capacitor-plugins.mjs')).toBe(true);
    expect(visitedScripts.size).toBeGreaterThanOrEqual(16);
    expect(nonBuiltinViolations).toEqual([]);
  }, 20_000);

  it('rejects direct spawn usage, omitted timeouts, non-positive timeouts, and bounded capacitor-open mutations via AST inspection', () => {
    expect(
      inspectScriptSubprocessCalls(
        "import { spawn } from 'node:child_process';\nspawn('git', ['status']);\n",
        'scripts/example.mjs',
      ).violations,
    ).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Direct spawn import is forbidden outside scripts/run-command.mjs'),
        expect.stringContaining('Direct spawn call is forbidden outside scripts/run-command.mjs'),
      ]),
    );

    expect(
      inspectScriptSubprocessCalls(
        [
          "import { runCommand, runPipedCommand } from './run-command.mjs';",
          'export async function bad({ run = runCommand, timeoutMs } = {}) {',
          "  await run('npm', ['test'], { timeoutMs });",
          "  await runPipedCommand('gh', ['api', 'user'], {});",
          '}',
        ].join('\n'),
        'scripts/example.mjs',
      ).violations,
    ).toEqual([
      expect.stringContaining('runCommand timeoutMs must resolve to a positive finite number'),
      expect.stringContaining('runPipedCommand call omits timeoutMs'),
    ]);

    expect(
      inspectScriptSubprocessCalls(
        [
          "import { execFile, execFileSync, spawnSync } from 'node:child_process';",
          "import { promisify } from 'node:util';",
          'const ZERO_TIMEOUT = 0;',
          'const NEG_TIMEOUT = -500;',
          'const execAsync = promisify(execFile);',
          'export async function check({ exec = execAsync } = {}) {',
          "  execFileSync('git', ['status']);",
          "  spawnSync('java', ['-version'], { encoding: 'utf8', timeout: ZERO_TIMEOUT });",
          "  await exec('adb', ['devices'], { timeout: NEG_TIMEOUT });",
          '}',
        ].join('\n'),
        'scripts/example.mjs',
      ).violations,
    ).toEqual([
      expect.stringContaining('execFileSync options must be an object literal specifying timeout'),
      expect.stringContaining('spawnSync timeout must resolve to a positive finite number'),
      expect.stringContaining(
        'promisify(execFile) timeout must resolve to a positive finite number',
      ),
    ]);

    expect(
      inspectScriptSubprocessCalls(
        [
          "import { runCommand } from './run-command.mjs';",
          "runCommand('cap', ['open', 'ios'], { timeoutMs: 5_000 });",
        ].join('\n'),
        'scripts/capacitor-open.mjs',
      ).violations,
    ).toEqual([
      expect.stringContaining(
        'Interactive launcher in scripts/capacitor-open.mjs must omit timeoutMs',
      ),
    ]);
  });

  it('rejects unguarded require, createRequire, and dynamic import loads in pre-install scripts and stops workflow scanning at npm ci', () => {
    expect(
      auditPreInstallScriptSpecifiers(
        [
          "import { createRequire } from 'node:module';",
          'const req = createRequire(import.meta.url);',
          "req('jsdom');",
        ].join('\n'),
        'scripts/example.mjs',
      ).violations,
    ).toEqual([expect.stringContaining('Disallowed top-level require of "jsdom"')]);

    expect(
      auditPreInstallScriptSpecifiers(
        [
          "import { createRequire as makeRequire } from 'node:module';",
          "makeRequire(import.meta.url)('prettier');",
          "import * as nodeModule from 'node:module';",
          'function helper() {',
          '  const req = nodeModule.createRequire(import.meta.url);',
          "  req.resolve('vitest');",
          '}',
          "require('eslint');",
          "require.resolve('typescript');",
          "await import('jsdom');",
        ].join('\n'),
        'scripts/example.mjs',
      ).violations,
    ).toEqual([
      expect.stringContaining('Disallowed top-level require of "prettier"'),
      expect.stringContaining(
        'Disallowed unapproved function "helper" require.resolve of "vitest"',
      ),
      expect.stringContaining('Disallowed top-level require of "eslint"'),
      expect.stringContaining('Disallowed top-level require.resolve of "typescript"'),
      expect.stringContaining('Disallowed top-level dynamic-import of "jsdom"'),
    ]);

    expect(
      auditPreInstallScriptSpecifiers(
        [
          "import { createRequire } from 'node:module';",
          'function getJsdomConstructor() {',
          '  const req = createRequire(import.meta.url);',
          "  return req('jsdom').JSDOM;",
          '}',
          'function resolveDependencyPackageJsonPath(rootDir, depName) {',
          "  const req = createRequire(rootDir + '/package.json');",
          '  return req.resolve(`${depName}/package.json`);',
          '}',
        ].join('\n'),
        'scripts/capacitor-plugins.mjs',
      ).violations,
    ).toEqual([]);

    const syntheticWorkflow = [
      'name: Synthetic',
      'on: [workflow_dispatch]',
      'jobs:',
      '  multi-line-install:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - run: |',
      '          node scripts/early-a.mjs',
      '          npm ci',
      '          node scripts/post-install-only.mjs',
      '      - run: node scripts/later-step.mjs',
      '  no-install-with-script:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: reactivecircus/android-emulator-runner@a421e43855164a8197daf9d8d40fe71c6996bb0d',
      '        with:',
      '          script: npm run custom:journey',
    ].join('\n');

    expect(
      discoverPreInstallWorkflowEntrypoints(
        [{ filePath: '.github/workflows/synthetic.yml', content: syntheticWorkflow }],
        {
          scripts: {
            postinstall: 'node scripts/install-githooks.mjs',
            'custom:journey': 'node scripts/journey-entry.mjs',
          },
        },
      ),
    ).toEqual(['scripts/early-a.mjs', 'scripts/install-githooks.mjs', 'scripts/journey-entry.mjs']);
  });

  it('imports capacitor-plugins.mjs without node_modules and fails explicitly with cause when jsdom is missing', () => {
    const isolatedDir = mkdtempSync(join(tmpdir(), 'turnleaf-no-node-modules-'));
    try {
      mkdirSync(join(isolatedDir, 'scripts'), { recursive: true });
      cpSync(
        join(projectRoot, 'scripts', 'capacitor-plugins.mjs'),
        join(isolatedDir, 'scripts', 'capacitor-plugins.mjs'),
      );
      cpSync(
        join(projectRoot, 'scripts', 'detect-ios-changes.mjs'),
        join(isolatedDir, 'scripts', 'detect-ios-changes.mjs'),
      );
      cpSync(join(projectRoot, 'package.json'), join(isolatedDir, 'package.json'));

      const probe = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          [
            "import { parseXmlDocument, parseXmlPlist } from './scripts/capacitor-plugins.mjs';",
            "import './scripts/detect-ios-changes.mjs';",
            'const results = [];',
            'for (const [name, fn] of [',
            "  ['parseXmlDocument', () => parseXmlDocument('<root/>', 'test.xml')],",
            "  ['parseXmlPlist', () => parseXmlPlist('<plist><dict/></plist>', 'test.plist')],",
            ']) {',
            '  try {',
            '    fn();',
            '    results.push({ name, threw: false });',
            '  } catch (error) {',
            '    results.push({',
            '      name,',
            '      threw: true,',
            '      message: error.message,',
            '      causeCode: error.cause?.code ?? null,',
            '    });',
            '  }',
            '}',
            'console.log(JSON.stringify(results));',
          ].join('\n'),
        ],
        {
          cwd: isolatedDir,
          encoding: 'utf8',
        },
      );

      expect(probe.status).toBe(0);
      const parsedResults = JSON.parse(probe.stdout.trim());
      expect(parsedResults).toEqual([
        {
          name: 'parseXmlDocument',
          threw: true,
          message: expect.stringContaining('jsdom is required for XML/plist parsing'),
          causeCode: 'MODULE_NOT_FOUND',
        },
        {
          name: 'parseXmlPlist',
          threw: true,
          message: expect.stringContaining('jsdom is required for XML/plist parsing'),
          causeCode: 'MODULE_NOT_FOUND',
        },
      ]);
    } finally {
      rmSync(isolatedDir, { recursive: true, force: true });
    }
  });
});
