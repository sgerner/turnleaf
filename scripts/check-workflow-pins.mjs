import { readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const defaultWorkflowsDir = join(projectRoot, '.github', 'workflows');

const ACTION_SLUG_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const LOWERCASE_SHA_PATTERN = /^[0-9a-f]{40}$/;
const VERSION_COMMENT_PATTERN = /^v\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
const BLOCK_SCALAR_HEADER_PATTERN =
  /^(\s*(?:-\s+)?)(?!uses\s*:)[^:#\s][^:#]*:\s*[|>](?:[+-]|\d+[+-]?|[+-]\d+)?(?:\s+#.*)?$/;
const USES_LINE_PATTERN = /^(\s*(?:-\s+)?)uses\s*:(.*)$/;
const ANDROID_RELEASE_WORKFLOW_PATTERN = /(?:^|[\\/])android-release\.ya?ml$/;

function stripInlineComment(line) {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle && line[i - 1] !== '\\') {
      inDouble = !inDouble;
    } else if (ch === '#' && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
      return line.slice(0, i);
    }
  }
  return line;
}

function splitTopLevelOrClauses(expression) {
  const clauses = [];
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let start = 0;

  for (let i = 0; i < expression.length; i += 1) {
    const ch = expression[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === '"' && !inSingle && expression[i - 1] !== '\\') {
      inDouble = !inDouble;
      continue;
    }
    if (inSingle || inDouble) continue;

    if (ch === '(') {
      depth += 1;
    } else if (ch === ')') {
      depth -= 1;
      if (depth < 0) return null;
    } else if (ch === '|' && expression[i + 1] === '|' && depth === 0) {
      clauses.push(expression.slice(start, i).trim());
      start = i + 2;
      i += 1;
    }
  }

  if (depth !== 0 || inSingle || inDouble) return null;
  clauses.push(expression.slice(start).trim());
  return clauses.filter(Boolean);
}

function unwrapOuterParens(clause) {
  let current = clause.trim();
  while (current.startsWith('(') && current.endsWith(')')) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let wrapsWhole = true;
    for (let i = 0; i < current.length; i += 1) {
      const ch = current[i];
      if (ch === "'" && !inDouble) inSingle = !inSingle;
      else if (ch === '"' && !inSingle && current[i - 1] !== '\\') inDouble = !inDouble;
      else if (!inSingle && !inDouble) {
        if (ch === '(') depth += 1;
        else if (ch === ')') {
          depth -= 1;
          if (depth === 0 && i < current.length - 1) {
            wrapsWhole = false;
            break;
          }
        }
      }
    }
    if (!wrapsWhole) break;
    current = current.slice(1, -1).trim();
  }
  return current;
}

function extractJobSection(lines, jobName) {
  const headerPattern = new RegExp(`^ {2}${jobName}:\\s*$`);
  let startIndex = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (headerPattern.test(stripInlineComment(lines[i]).trimEnd())) {
      startIndex = i;
      break;
    }
  }
  if (startIndex === -1) return null;

  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    const cleaned = stripInlineComment(lines[i]);
    if (!cleaned.trim()) continue;
    const indent = /^\s*/.exec(cleaned)[0].length;
    if (indent <= 2) {
      endIndex = i;
      break;
    }
  }

  return { startIndex, endIndex };
}

function extractJobIfExpression(lines, jobStart, jobEnd) {
  for (let i = jobStart + 1; i < jobEnd; i += 1) {
    const cleaned = stripInlineComment(lines[i]);
    if (!cleaned.trim()) continue;
    const indent = /^\s*/.exec(cleaned)[0].length;
    if (indent === 4 && /^ {4}steps\s*:/.test(cleaned)) {
      return null;
    }
    const ifMatch = /^ {4}if\s*:\s*(.*)$/.exec(cleaned);
    if (!ifMatch) continue;

    const line = i + 1;
    const remainder = ifMatch[1].trim();
    if (/^[|>](?:[+-]|\d+[+-]?|[+-]\d+)?$/.test(remainder)) {
      const parts = [];
      for (let j = i + 1; j < jobEnd; j += 1) {
        const subCleaned = stripInlineComment(lines[j]);
        if (!subCleaned.trim()) continue;
        const subIndent = /^\s*/.exec(subCleaned)[0].length;
        if (subIndent <= 4) break;
        parts.push(subCleaned.trim());
      }
      return { line, expression: parts.join(' ') };
    }
    return { line, expression: remainder };
  }
  return null;
}

function parseJobSteps(lines, jobStart, jobEnd) {
  let stepsIndex = -1;
  for (let i = jobStart + 1; i < jobEnd; i += 1) {
    if (/^ {4}steps\s*:/.test(stripInlineComment(lines[i]))) {
      stepsIndex = i;
      break;
    }
  }
  if (stepsIndex === -1) return [];

  const steps = [];

  for (let i = stepsIndex + 1; i < jobEnd; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    const indent = /^\s*/.exec(rawLine)[0].length;
    if (indent === 6 && /^ {6}-\s+/.test(rawLine)) {
      if (steps.length > 0) {
        steps[steps.length - 1].endIndex = i;
      }
      steps.push({ line: i + 1, startIndex: i, endIndex: jobEnd });
    }
  }

  for (const step of steps) {
    step.rawLines = lines.slice(step.startIndex, step.endIndex);
    step.text = step.rawLines.join('\n');
    const nameMatch = /^\s*(?:-\s+)?name\s*:\s*(.+)$/m.exec(step.text);
    step.name = nameMatch ? stripInlineComment(nameMatch[1]).trim() : '';
    const idMatch = /^\s*(?:-\s+)?id\s*:\s*([A-Za-z0-9_-]+)\s*$/m.exec(step.text);
    step.id = idMatch ? idMatch[1] : null;
    const usesMatch = /^\s*(?:-\s+)?uses\s*:\s*(.+)$/m.exec(step.text);
    step.uses = usesMatch ? stripInlineComment(usesMatch[1]).trim() : null;
  }

  return steps;
}

function extractStepRunCommands(lines, step) {
  let runHeaderIndex = -1;
  let runIndent = 0;

  for (let i = step.startIndex; i < step.endIndex; i += 1) {
    const match = /^(\s*(?:-\s+)?)run\s*:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    const remainder = stripInlineComment(match[2]).trim();
    runIndent = match[1].length;
    if (/^[|>](?:[+-]|\d+[+-]?|[+-]\d+)?$/.test(remainder)) {
      runHeaderIndex = i;
      break;
    }
    return [{ line: i + 1, command: remainder }];
  }

  if (runHeaderIndex === -1) return [];

  const commands = [];
  let pending = '';
  let pendingLine = 0;

  for (let i = runHeaderIndex + 1; i < step.endIndex; i += 1) {
    const raw = lines[i];
    if (!raw.trim()) continue;
    const indent = /^\s*/.exec(raw)[0].length;
    if (indent <= runIndent) break;

    const trimmed = raw.trim();
    if (!pending && trimmed.startsWith('#')) continue;

    if (!pending) {
      pendingLine = i + 1;
    }

    if (trimmed.endsWith('\\')) {
      pending += `${trimmed.slice(0, -1).trimEnd()} `;
    } else {
      pending += trimmed;
      commands.push({ line: pendingLine, command: pending.trim() });
      pending = '';
    }
  }

  if (pending) {
    commands.push({ line: pendingLine, command: pending.trim() });
  }

  return commands;
}

function auditAndroidReleaseWorkflow(lines, filePath) {
  const violations = [];

  let jobsLineIndex = lines.findIndex((line) => /^jobs\s*:/.test(stripInlineComment(line)));
  if (jobsLineIndex === -1) jobsLineIndex = lines.length;
  const headerText = lines
    .slice(0, jobsLineIndex)
    .map((line) => stripInlineComment(line))
    .join('\n');

  const hasWorkflowDispatch = /^\s{2}workflow_dispatch\s*:/m.test(headerText);
  const hasWorkflowRun = /^\s{2}workflow_run\s*:/m.test(headerText);
  const hasPushTrigger = /^\s{2}push\s*:/m.test(headerText);

  const buildJob = extractJobSection(lines, 'build-release-apk');
  if (!buildJob) {
    violations.push({
      filePath,
      line: 1,
      reason: 'android-release.yml must define the build-release-apk job',
    });
    return violations;
  }

  const jobIf = extractJobIfExpression(lines, buildJob.startIndex, buildJob.endIndex);
  if (!jobIf || !jobIf.expression) {
    violations.push({
      filePath,
      line: buildJob.startIndex + 1,
      reason: 'build-release-apk must define a job-level if guard',
    });
  } else {
    const normalizedExpr = jobIf.expression
      .replace(/^\$\{\{\s*/, '')
      .replace(/\s*\}\}$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    const rawClauses = splitTopLevelOrClauses(normalizedExpr);

    if (!rawClauses || rawClauses.length === 0) {
      violations.push({
        filePath,
        line: jobIf.line,
        reason: 'build-release-apk job-level if guard has unbalanced parentheses or quotes',
      });
    } else {
      let sawDispatchGuard = false;
      let sawWorkflowRunGuard = false;
      let sawPushTagGuard = false;

      for (const rawClause of rawClauses) {
        const clause = unwrapOuterParens(rawClause);
        const innerOr = splitTopLevelOrClauses(clause);
        if (!innerOr || innerOr.length !== 1) {
          violations.push({
            filePath,
            line: jobIf.line,
            reason: `build-release-apk if clause "${rawClause}" must not contain unguarded nested || branches`,
          });
          continue;
        }

        if (clause.includes('workflow_dispatch')) {
          sawDispatchGuard = true;
          const hasEventCheck = /github\.event_name\s*==\s*'workflow_dispatch'/.test(clause);
          const hasMasterRef = /github\.ref\s*==\s*'refs\/heads\/master'/.test(clause);
          if (!hasEventCheck || !hasMasterRef) {
            violations.push({
              filePath,
              line: jobIf.line,
              reason:
                "build-release-apk workflow_dispatch guard must require github.ref == 'refs/heads/master'",
            });
          }
        } else if (clause.includes('workflow_run')) {
          sawWorkflowRunGuard = true;
          const hasMasterRef = /github\.ref\s*==\s*'refs\/heads\/master'/.test(clause);
          const hasHeadShaMatch =
            /github\.sha\s*==\s*github\.event\.workflow_run\.head_sha/.test(clause) ||
            /github\.event\.workflow_run\.head_sha\s*==\s*github\.sha/.test(clause);
          if (!hasMasterRef || !hasHeadShaMatch) {
            violations.push({
              filePath,
              line: jobIf.line,
              reason:
                "build-release-apk workflow_run guard must require github.ref == 'refs/heads/master' and github.sha == github.event.workflow_run.head_sha",
            });
          }
        } else if (clause.includes("'tag'") || clause.includes("'push'")) {
          sawPushTagGuard = true;
          const hasPushEvent = /github\.event_name\s*==\s*'push'/.test(clause);
          const hasTagRefType = /github\.ref_type\s*==\s*'tag'/.test(clause);
          const hasSemverPrefix = /startsWith\(\s*github\.ref\s*,\s*'refs\/tags\/v'\s*\)/.test(
            clause,
          );
          if (!hasPushEvent || !hasTagRefType || !hasSemverPrefix) {
            violations.push({
              filePath,
              line: jobIf.line,
              reason:
                "build-release-apk tag guard must require github.event_name == 'push', github.ref_type == 'tag', and startsWith(github.ref, 'refs/tags/v')",
            });
          }
        } else {
          violations.push({
            filePath,
            line: jobIf.line,
            reason: `build-release-apk has unguarded job-level if condition "${rawClause}"`,
          });
        }
      }

      if (hasWorkflowDispatch && !sawDispatchGuard) {
        violations.push({
          filePath,
          line: jobIf.line,
          reason:
            "build-release-apk must guard workflow_dispatch with github.ref == 'refs/heads/master'",
        });
      }
      if (hasWorkflowRun && !sawWorkflowRunGuard) {
        violations.push({
          filePath,
          line: jobIf.line,
          reason:
            "build-release-apk must guard workflow_run with github.ref == 'refs/heads/master' and github.sha == github.event.workflow_run.head_sha",
        });
      }
      if (hasPushTrigger && !sawPushTagGuard) {
        violations.push({
          filePath,
          line: jobIf.line,
          reason:
            "build-release-apk must guard push triggers with github.event_name == 'push', github.ref_type == 'tag', and startsWith(github.ref, 'refs/tags/v')",
        });
      }
    }
  }

  const buildSteps = parseJobSteps(lines, buildJob.startIndex, buildJob.endIndex);
  const attestIndex = buildSteps.findIndex((step) =>
    step.uses?.startsWith('actions/attest-build-provenance@'),
  );
  const uploadIndex = buildSteps.findIndex(
    (step) =>
      step.uses?.startsWith('actions/upload-artifact@') &&
      /path\s*:\s*release-payload\b/.test(step.text),
  );

  if (attestIndex === -1) {
    violations.push({
      filePath,
      line: buildJob.startIndex + 1,
      reason: 'build-release-apk must run actions/attest-build-provenance',
    });
  } else {
    const attestStep = buildSteps[attestIndex];
    if (!attestStep.id) {
      violations.push({
        filePath,
        line: attestStep.line,
        reason:
          'actions/attest-build-provenance step must set an id so outputs.bundle-path can be staged',
      });
    } else {
      const bundleOutputExpr = `steps.${attestStep.id}.outputs.bundle-path`;
      const endSearch = uploadIndex === -1 ? buildSteps.length : uploadIndex;
      const stagesBundle = buildSteps
        .slice(attestIndex + 1, endSearch)
        .some(
          (step) =>
            step.text.includes(bundleOutputExpr) &&
            /\b(?:cp|install)\b[^\n]*release-payload\/app-release\.apk\.intoto\.jsonl/.test(
              step.text,
            ),
        );
      if (!stagesBundle) {
        violations.push({
          filePath,
          line: attestStep.line,
          reason: `build-release-apk must copy ${bundleOutputExpr} to release-payload/app-release.apk.intoto.jsonl before uploading release-payload`,
        });
      }
    }
  }

  const publishJob = extractJobSection(lines, 'publish-github-release');
  if (!publishJob) {
    violations.push({
      filePath,
      line: 1,
      reason: 'android-release.yml must define the publish-github-release job',
    });
    return violations;
  }

  const publishSteps = parseJobSteps(lines, publishJob.startIndex, publishJob.endIndex);
  const verifySteps = publishSteps.filter((step) => step.text.includes('gh attestation verify'));

  if (verifySteps.length === 0) {
    violations.push({
      filePath,
      line: publishJob.startIndex + 1,
      reason: 'publish-github-release must run gh attestation verify',
    });
    return violations;
  }

  let hasOnlineVerify = false;
  let hasBundleVerify = false;

  for (const step of verifySteps) {
    const hasTestedRevisionEnv =
      /^\s*TESTED_REVISION\s*:\s*\$\{\{\s*needs\.build-release-apk\.outputs\.tested_revision\s*\}\}/m.test(
        step.text,
      );
    if (!hasTestedRevisionEnv) {
      violations.push({
        filePath,
        line: step.line,
        reason:
          'Verify APK provenance attestation step must pass TESTED_REVISION from needs.build-release-apk.outputs.tested_revision',
      });
    }

    const definesMasterWorkflowPin =
      /\.github\/workflows\/android-release\.yml@refs\/heads\/master\b/.test(step.text);
    const hasUnpinnedWorkflowAssignment = /\.github\/workflows\/android-release\.yml["'\s]*$/m.test(
      step.text,
    );

    const commands = extractStepRunCommands(lines, step);
    for (const { line, command } of commands) {
      if (!/\bgh\s+attestation\s+verify\b/.test(command)) continue;

      const isBundleCall = /--bundle(?:=|\s+)/.test(command);
      if (isBundleCall) {
        if (/release-payload\/app-release\.apk\.intoto\.jsonl/.test(command)) {
          hasBundleVerify = true;
        } else {
          violations.push({
            filePath,
            line,
            reason:
              'offline gh attestation verify --bundle call must target release-payload/app-release.apk.intoto.jsonl',
          });
        }
      } else {
        hasOnlineVerify = true;
      }

      const signerMatch = /--signer-workflow(?:=|\s+)("[^"]+"|'[^']+'|\S+)/.exec(command);
      const signerValue = signerMatch ? signerMatch[1].replace(/^['"]|['"]$/g, '') : '';
      const hasDirectPinnedRef =
        /\.github\/workflows\/android-release\.yml@(?:refs\/heads\/master|\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)$/.test(
          signerValue,
        );
      const hasVarPinnedRef =
        /^\$\{?SIGNER_WORKFLOW\}?$/.test(signerValue) &&
        definesMasterWorkflowPin &&
        !hasUnpinnedWorkflowAssignment;

      if (!signerMatch || (!hasDirectPinnedRef && !hasVarPinnedRef)) {
        violations.push({
          filePath,
          line,
          reason:
            'gh attestation verify must pin --signer-workflow to .github/workflows/android-release.yml@refs/heads/master (and verified release refs)',
        });
      } else if (hasDirectPinnedRef && !definesMasterWorkflowPin) {
        violations.push({
          filePath,
          line,
          reason:
            'Verify APK provenance attestation must pin @refs/heads/master for master release verification',
        });
      }

      const sourceRefMatch = /--source-ref(?:=|\s+)("[^"]+"|'[^']+'|\S+)/.exec(command);
      const sourceRefValue = sourceRefMatch ? sourceRefMatch[1].replace(/^['"]|['"]$/g, '') : '';
      const validSourceRef =
        sourceRefValue === 'refs/heads/master' ||
        (/^\$\{?SOURCE_REF\}?$/.test(sourceRefValue) &&
          /SOURCE_REF=["']?refs\/heads\/master["']?/.test(step.text));

      if (!validSourceRef) {
        violations.push({
          filePath,
          line,
          reason:
            'gh attestation verify must pin --source-ref to refs/heads/master (or verified SOURCE_REF)',
        });
      }

      const sourceDigestMatch = /--source-digest(?:=|\s+)("[^"]+"|'[^']+'|\S+)/.exec(command);
      const sourceDigestValue = sourceDigestMatch
        ? sourceDigestMatch[1].replace(/^['"]|['"]$/g, '')
        : '';
      if (!/^\$\{?TESTED_REVISION\}?$/.test(sourceDigestValue)) {
        violations.push({
          filePath,
          line,
          reason: 'gh attestation verify must pin --source-digest to $TESTED_REVISION',
        });
      }

      if (!/--deny-self-hosted-runners\b/.test(command)) {
        violations.push({
          filePath,
          line,
          reason: 'gh attestation verify must pass --deny-self-hosted-runners',
        });
      }
    }
  }

  if (!hasOnlineVerify) {
    violations.push({
      filePath,
      line: verifySteps[0].line,
      reason: 'publish-github-release must run online gh attestation verify against GitHub API',
    });
  }

  if (!hasBundleVerify) {
    violations.push({
      filePath,
      line: verifySteps[0].line,
      reason:
        'publish-github-release must run offline gh attestation verify --bundle against release-payload/app-release.apk.intoto.jsonl',
    });
  }

  return violations;
}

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

  if (ANDROID_RELEASE_WORKFLOW_PATTERN.test(filePath)) {
    violations.push(...auditAndroidReleaseWorkflow(lines, filePath));
  }

  return { checkedCount, violations };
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
    violations.push(...result.violations);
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
