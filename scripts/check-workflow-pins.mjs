import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { REDACTED_DIAGNOSTIC_FILES } from './android-smoke.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultWorkflowsDir = join(projectRoot, '.github', 'workflows');

export const DIAGNOSTIC_ARTIFACT_ALLOWED_FILES = REDACTED_DIAGNOSTIC_FILES;

const ALLOWED_DIAGNOSTIC_SET = new Set(DIAGNOSTIC_ARTIFACT_ALLOWED_FILES);
const ACTION_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const LOWERCASE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const VERSION_COMMENT_PATTERN = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const BLOCK_SCALAR_HEADER_PATTERN =
  /^(\s*(?:-\s+)?)(?!uses\s*:)[^:#\s][^:#]*:\s*[|>](?:[+-]|\d+[+-]?|[+-]\d+)?(?:\s+#.*)?$/;
const USES_LINE_PATTERN = /^(\s*(?:-\s+)?)uses\s*:(.*)$/;
const FORBIDDEN_DIAGNOSTIC_ENV_PATTERN =
  /^\s*ANDROID_DIAGNOSTICS_(?:INCLUDE_SCREENSHOT|ALLOW_ATTACHED_DEVICE)\s*:/;
const RAW_IMAGE_PATTERN = /(?:^|\/|\.)(?:screencap|png|jpe?g|webp)(?:$|\b)/i;

function parseUsesRemainder(rawRemainder) {
  const trimmed = rawRemainder.trim();
  if (!trimmed || trimmed.startsWith('|') || trimmed.startsWith('>')) {
    return { refPart: '', commentPart: null };
  }

  if (trimmed.startsWith("'") || trimmed.startsWith('"')) {
    const quote = trimmed[0];
    const closingIndex = trimmed.indexOf(quote, 1);
    if (closingIndex === -1) {
      return { refPart: trimmed, commentPart: null, malformedQuote: true };
    }

    const refPart = trimmed.slice(1, closingIndex).trim();
    const afterQuote = trimmed.slice(closingIndex + 1).trim();
    if (!afterQuote) {
      return { refPart, commentPart: null };
    }
    if (!afterQuote.startsWith('#')) {
      return { refPart: trimmed, commentPart: null, malformedQuote: true };
    }
    return { refPart, commentPart: afterQuote.slice(1).trim() };
  }

  const commentMatch = /^(.*?)\s+#(.*)$/.exec(trimmed);
  if (commentMatch) {
    return {
      refPart: commentMatch[1].trim(),
      commentPart: commentMatch[2].trim(),
    };
  }

  return { refPart: trimmed, commentPart: null };
}

export function validateUsesReference(rawRemainder) {
  const { refPart, commentPart, malformedQuote } = parseUsesRemainder(rawRemainder);

  if (malformedQuote) {
    return { ok: false, reason: 'malformed quoted uses reference' };
  }

  if (!refPart) {
    return { ok: false, reason: 'empty or multiline uses reference is not allowed' };
  }

  if (/\s/.test(refPart)) {
    return { ok: false, reason: `unexpected whitespace in uses reference "${refPart}"` };
  }

  if (refPart.startsWith('./')) {
    if (refPart.length <= 2 || refPart.includes('@')) {
      return { ok: false, reason: `invalid local action path "${refPart}"` };
    }
    return { ok: true, local: true, refPart };
  }

  if (refPart.startsWith('docker://')) {
    return {
      ok: false,
      reason: `container action "${refPart}" is not pinned to a repository commit SHA`,
    };
  }

  const atIndex = refPart.indexOf('@');
  if (atIndex <= 0 || refPart.indexOf('@', atIndex + 1) !== -1) {
    return {
      ok: false,
      reason: `external action "${refPart}" must specify <owner>/<repo>@<40-char lowercase commit sha> # vX.Y.Z`,
    };
  }

  const actionSlug = refPart.slice(0, atIndex);
  const ref = refPart.slice(atIndex + 1);
  const segments = actionSlug.split('/');

  if (
    !ACTION_SLUG_PATTERN.test(actionSlug) ||
    segments.some((segment) => segment === '.' || segment === '..')
  ) {
    return { ok: false, reason: `invalid external action path "${actionSlug}"` };
  }

  if (!LOWERCASE_SHA_PATTERN.test(ref)) {
    return {
      ok: false,
      reason: `external action "${refPart}" must pin a lowercase 40-hex commit SHA instead of "${ref}"`,
    };
  }

  if (!commentPart || !VERSION_COMMENT_PATTERN.test(commentPart)) {
    return {
      ok: false,
      reason: `external action "${refPart}" must include a "# vX.Y.Z" version comment`,
    };
  }

  return {
    ok: true,
    local: false,
    action: actionSlug,
    sha: ref,
    version: commentPart,
  };
}

export function auditWorkflowContent(content, filePath = '<workflow>') {
  const lines = content.split(/\r?\n/);
  const violations = [];
  let checkedCount = 0;
  let blockScalarIndent = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const lineNumber = index + 1;
    const trimmed = line.trim();

    if (!trimmed) continue;

    const indent = /^\s*/.exec(line)[0].length;
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = null;
    }

    if (trimmed.startsWith('#')) continue;

    const blockScalarMatch = BLOCK_SCALAR_HEADER_PATTERN.exec(line);
    if (blockScalarMatch) {
      blockScalarIndent = blockScalarMatch[1].length;
      continue;
    }

    const usesMatch = USES_LINE_PATTERN.exec(line);
    if (!usesMatch) continue;

    checkedCount += 1;
    const validation = validateUsesReference(usesMatch[2]);
    if (!validation.ok) {
      violations.push({
        filePath,
        line: lineNumber,
        reason: validation.reason,
      });
    }
  }

  return { checkedCount, violations };
}

function stripYamlScalar(rawValue) {
  const trimmed = String(rawValue ?? '').trim();
  if (!trimmed) return '';
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed.replace(/\s+#.*$/, '').trim();
}

function expandWorkflowVariables(pattern, variables = { 'runner.temp': '/tmp/runner' }) {
  return String(pattern ?? '').replace(/\$\{\{\s*([^}]+?)\s*\}\}/g, (_match, rawKey) => {
    const key = rawKey.trim();
    return Object.prototype.hasOwnProperty.call(variables, key)
      ? String(variables[key])
      : '/tmp/expr';
  });
}

function normalizePosixPath(value) {
  const normalized = String(value ?? '')
    .replace(/\\/g, '/')
    .trim();
  if (normalized.length > 1 && normalized.endsWith('/')) {
    return normalized.replace(/\/+$/, '');
  }
  return normalized;
}

function globToRegExp(pattern) {
  let regexSource = '^';
  for (let index = 0; index < pattern.length;) {
    if (pattern.slice(index, index + 4) === '/**/') {
      regexSource += '(?:/.*)?/';
      index += 4;
      continue;
    }
    if (index === 0 && pattern.slice(0, 3) === '**/') {
      regexSource += '(?:.+/)?';
      index += 3;
      continue;
    }
    if (index + 3 === pattern.length && pattern.slice(index, index + 3) === '/**') {
      regexSource += '(?:/.*)?';
      index += 3;
      continue;
    }
    if (pattern.slice(index, index + 2) === '**') {
      regexSource += '.*';
      index += 2;
      continue;
    }
    if (pattern[index] === '*') {
      regexSource += '[^/]*';
      index += 1;
      continue;
    }
    if (pattern[index] === '?') {
      regexSource += '[^/]';
      index += 1;
      continue;
    }
    regexSource += pattern[index].replace(/[|\\{}()[\]^$+?.]/g, '\\$&');
    index += 1;
  }
  regexSource += '$';
  return new RegExp(regexSource);
}

function matchesUploadPattern(candidatePath, normalizedPattern) {
  if (!normalizedPattern) return false;
  if (/[*?]/.test(normalizedPattern)) {
    return globToRegExp(normalizedPattern).test(candidatePath);
  }
  return candidatePath === normalizedPattern || candidatePath.startsWith(`${normalizedPattern}/`);
}

export function resolveUploadArtifactFiles(
  pathPatterns,
  candidateFiles,
  variables = { 'runner.temp': '/tmp/runner' },
) {
  const normalizedCandidates = candidateFiles.map((file) => normalizePosixPath(file));
  const selected = new Set();

  for (const rawPattern of pathPatterns) {
    const trimmed = String(rawPattern ?? '').trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const negated = trimmed.startsWith('!');
    const body = negated ? trimmed.slice(1).trim() : trimmed;
    const expanded = normalizePosixPath(expandWorkflowVariables(body, variables));
    if (!expanded) continue;

    for (const candidate of normalizedCandidates) {
      if (!matchesUploadPattern(candidate, expanded)) continue;
      if (negated) {
        selected.delete(candidate);
      } else {
        selected.add(candidate);
      }
    }
  }

  return Array.from(selected).sort();
}

export function extractUploadArtifactSteps(content, filePath = '<workflow>') {
  const lines = content.split(/\r?\n/);
  const steps = [];
  let blockScalarIndent = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const indent = /^\s*/.exec(line)[0].length;
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (trimmed.startsWith('#')) continue;

    const blockScalarMatch = BLOCK_SCALAR_HEADER_PATTERN.exec(line);
    if (blockScalarMatch) {
      blockScalarIndent = blockScalarMatch[1].length;
      continue;
    }

    const usesMatch = USES_LINE_PATTERN.exec(line);
    if (!usesMatch) continue;

    const { refPart } = parseUsesRemainder(usesMatch[2]);
    const actionSlug = refPart.includes('@') ? refPart.slice(0, refPart.indexOf('@')) : refPart;
    if (actionSlug !== 'actions/upload-artifact') continue;

    const isInlineDash = usesMatch[1].trimStart().startsWith('-');
    const dashIndent = isInlineDash ? indent : Math.max(0, indent - 2);
    const propIndent = isInlineDash ? line.indexOf('uses:') : indent;

    let stepStart = index;
    if (!isInlineDash) {
      for (let back = index - 1; back >= 0; back -= 1) {
        const prevLine = lines[back];
        const prevTrimmed = prevLine.trim();
        if (!prevTrimmed || prevTrimmed.startsWith('#')) continue;
        const prevIndent = /^\s*/.exec(prevLine)[0].length;
        if (prevIndent === dashIndent && prevTrimmed.startsWith('-')) {
          stepStart = back;
          break;
        }
        if (prevIndent <= dashIndent) break;
      }
    }

    let stepEnd = lines.length;
    for (let forward = index + 1; forward < lines.length; forward += 1) {
      const nextLine = lines[forward];
      const nextTrimmed = nextLine.trim();
      if (!nextTrimmed || nextTrimmed.startsWith('#')) continue;
      const nextIndent = /^\s*/.exec(nextLine)[0].length;
      if (nextIndent <= dashIndent) {
        stepEnd = forward;
        break;
      }
    }

    let stepName = '';
    let artifactName = '';
    const pathPatterns = [];
    let inWith = false;
    let withPropIndent = null;

    for (let cursor = stepStart; cursor < stepEnd; cursor += 1) {
      const stepLine = lines[cursor];
      const stepTrimmed = stepLine.trim();
      if (!stepTrimmed || stepTrimmed.startsWith('#')) continue;
      const rawIndent = /^\s*/.exec(stepLine)[0].length;
      const normalizedLine =
        cursor === stepStart && stepTrimmed.startsWith('-')
          ? stepTrimmed.replace(/^-\s+/, '')
          : stepTrimmed;
      const effectiveIndent =
        cursor === stepStart && stepTrimmed.startsWith('-')
          ? stepLine.indexOf(normalizedLine)
          : rawIndent;

      if (inWith && effectiveIndent <= propIndent) {
        inWith = false;
        withPropIndent = null;
      }

      if (!inWith && effectiveIndent === propIndent) {
        if (normalizedLine.startsWith('name:')) {
          stepName = stripYamlScalar(normalizedLine.slice('name:'.length));
        } else if (/^with\s*:\s*(?:#.*)?$/.test(normalizedLine)) {
          inWith = true;
        }
        continue;
      }

      if (inWith && effectiveIndent > propIndent) {
        if (withPropIndent === null) {
          withPropIndent = effectiveIndent;
        }
        if (effectiveIndent !== withPropIndent) continue;

        if (normalizedLine.startsWith('name:')) {
          artifactName = stripYamlScalar(normalizedLine.slice('name:'.length));
        } else if (normalizedLine.startsWith('path:')) {
          const remainder = normalizedLine.slice('path:'.length).trim();
          if (/^[|>](?:[+-]|\d+[+-]?|[+-]\d+)?(?:\s+#.*)?$/.test(remainder)) {
            for (let sub = cursor + 1; sub < stepEnd; sub += 1) {
              const subLine = lines[sub];
              const subTrimmed = subLine.trim();
              if (!subTrimmed) continue;
              const subIndent = /^\s*/.exec(subLine)[0].length;
              if (subIndent <= withPropIndent) {
                cursor = sub - 1;
                break;
              }
              if (!subTrimmed.startsWith('#')) {
                pathPatterns.push(stripYamlScalar(subTrimmed));
              }
              if (sub === stepEnd - 1) {
                cursor = sub;
              }
            }
          } else {
            const singlePath = stripYamlScalar(remainder);
            if (singlePath) pathPatterns.push(singlePath);
          }
        }
      }
    }

    steps.push({
      filePath,
      line: index + 1,
      stepName,
      artifactName,
      pathPatterns,
    });
  }

  return steps;
}

export function auditDiagnosticArtifactUploads(content, filePath = '<workflow>') {
  const lines = content.split(/\r?\n/);
  const violations = [];
  const declaredDiagnosticDirs = new Set();
  let blockScalarIndent = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const trimmed = line.trim();
    if (!trimmed) continue;

    const indent = /^\s*/.exec(line)[0].length;
    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }
    if (trimmed.startsWith('#')) continue;

    const blockScalarMatch = BLOCK_SCALAR_HEADER_PATTERN.exec(line);
    if (blockScalarMatch) {
      blockScalarIndent = blockScalarMatch[1].length;
      continue;
    }

    const diagDirMatch = /^\s*ANDROID_DIAGNOSTICS_DIR\s*:\s*(.+)$/.exec(line);
    if (diagDirMatch) {
      const dirValue = normalizePosixPath(
        expandWorkflowVariables(stripYamlScalar(diagDirMatch[1])),
      );
      if (dirValue) declaredDiagnosticDirs.add(dirValue);
    }

    if (FORBIDDEN_DIAGNOSTIC_ENV_PATTERN.test(line)) {
      violations.push({
        filePath,
        line: index + 1,
        reason:
          'CI workflows must not enable ANDROID_DIAGNOSTICS_INCLUDE_SCREENSHOT or ANDROID_DIAGNOSTICS_ALLOW_ATTACHED_DEVICE',
      });
    }
  }

  const uploadSteps = extractUploadArtifactSteps(content, filePath);
  for (const step of uploadSteps) {
    const positivePatterns = step.pathPatterns.filter((entry) => !entry.startsWith('!'));

    for (const pattern of positivePatterns) {
      if (RAW_IMAGE_PATTERN.test(pattern)) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `upload-artifact step "${step.artifactName || step.stepName || 'unnamed'}" must not upload raw screenshot or image path "${pattern}"`,
        });
      }
    }

    const touchesDeclaredDiagDir = step.pathPatterns.some((pattern) => {
      const raw = pattern.startsWith('!') ? pattern.slice(1).trim() : pattern;
      const expanded = normalizePosixPath(expandWorkflowVariables(raw));
      for (const dir of declaredDiagnosticDirs) {
        if (expanded === dir || expanded.startsWith(`${dir}/`) || dir.startsWith(`${expanded}/`)) {
          return true;
        }
      }
      return false;
    });

    const isDiagnosticStep =
      touchesDeclaredDiagDir ||
      /diagnostics/i.test(step.artifactName) ||
      /diagnostics/i.test(step.stepName) ||
      step.pathPatterns.some((pattern) => /diagnostics/i.test(pattern));
    if (!isDiagnosticStep) continue;

    if (positivePatterns.length === 0) {
      violations.push({
        filePath: step.filePath,
        line: step.line,
        reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must specify an explicit allowlist of redacted files`,
      });
      continue;
    }

    const candidateDirs = new Set(declaredDiagnosticDirs);
    for (const pattern of positivePatterns) {
      const expanded = normalizePosixPath(expandWorkflowVariables(pattern));
      if (/[*?[\]]/.test(expanded)) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must not use wildcard pattern "${pattern}"`,
        });
        continue;
      }

      if (expanded.split('/').some((segment) => segment === '.' || segment === '..')) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must not contain path traversal segments in "${pattern}"`,
        });
        continue;
      }

      const fileName = posix.basename(expanded);
      if (!ALLOWED_DIAGNOSTIC_SET.has(fileName)) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" must allowlist only [${DIAGNOSTIC_ARTIFACT_ALLOWED_FILES.join(', ')}], got "${pattern}"`,
        });
        continue;
      }

      candidateDirs.add(posix.dirname(expanded));
    }

    for (const dir of candidateDirs) {
      const probeCandidates = [
        ...DIAGNOSTIC_ARTIFACT_ALLOWED_FILES.map((name) => `${dir}/${name}`),
        `${dir}/screencap.png`,
        `${dir}/screenshots/screencap.png`,
        `${dir}/unredacted.txt`,
      ];
      const resolved = resolveUploadArtifactFiles(step.pathPatterns, probeCandidates);
      const disallowed = resolved.filter(
        (item) => !ALLOWED_DIAGNOSTIC_SET.has(posix.basename(item)),
      );
      if (disallowed.length > 0) {
        violations.push({
          filePath: step.filePath,
          line: step.line,
          reason: `diagnostic upload-artifact step "${step.artifactName || step.stepName}" matched non-allowlisted file(s): ${disallowed.join(', ')}`,
        });
      }
    }
  }

  return violations;
}

export async function checkWorkflowPins({
  workflowsDir = defaultWorkflowsDir,
  cwd = projectRoot,
} = {}) {
  const targetStats = await stat(workflowsDir);
  let workflowPaths;

  if (targetStats.isFile()) {
    workflowPaths = [workflowsDir];
  } else {
    const entries = await readdir(workflowsDir, { withFileTypes: true });
    workflowPaths = entries
      .filter((entry) => entry.isFile() && /\.(?:yml|yaml)$/.test(entry.name))
      .map((entry) => entry.name)
      .sort()
      .map((fileName) => join(workflowsDir, fileName));
  }

  if (workflowPaths.length === 0) {
    throw new Error(`No workflow files (*.yml, *.yaml) found in ${workflowsDir}`);
  }

  let totalChecked = 0;
  const violations = [];

  for (const absolutePath of workflowPaths) {
    const relativePath = relative(cwd, absolutePath);
    const displayPath =
      relativePath && !relativePath.startsWith('..') ? relativePath : basename(absolutePath);
    const content = await readFile(absolutePath, 'utf8');
    const result = auditWorkflowContent(content, displayPath);
    totalChecked += result.checkedCount;
    violations.push(...result.violations, ...auditDiagnosticArtifactUploads(content, displayPath));
  }

  return {
    ok: violations.length === 0,
    workflowCount: workflowPaths.length,
    checkedCount: totalChecked,
    violations,
  };
}

export function formatPinViolations(violations) {
  return [
    'Unpinned or invalid GitHub Actions workflow references detected:',
    ...violations.map(
      (violation) => `  - ${violation.filePath}:${violation.line}: ${violation.reason}`,
    ),
  ].join('\n');
}

export async function runCli(argv = process.argv.slice(2)) {
  const rawTarget = argv[0] === '--workflows-dir' ? argv[1] : argv[0];
  const targetPath = rawTarget ? resolve(rawTarget) : defaultWorkflowsDir;
  const cwd = rawTarget ? dirname(targetPath) : projectRoot;
  const result = await checkWorkflowPins({ workflowsDir: targetPath, cwd });

  if (!result.ok) {
    throw new Error(formatPinViolations(result.violations));
  }

  console.log(
    `Verified ${result.checkedCount} workflow uses step(s) across ${result.workflowCount} workflow file(s).`,
  );
  return result;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
