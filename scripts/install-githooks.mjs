import { execFileSync } from 'node:child_process';

const GIT_HOOKS_TIMEOUT_MS = 10_000;

function main() {
  try {
    execFileSync('git', ['rev-parse', '--is-inside-work-tree'], {
      stdio: 'ignore',
      timeout: GIT_HOOKS_TIMEOUT_MS,
    });
    execFileSync('git', ['config', 'core.hooksPath', '.githooks'], {
      stdio: 'ignore',
      timeout: GIT_HOOKS_TIMEOUT_MS,
    });
  } catch {
    // Ignore environments without git or without a writable repo config.
  }
}

main();
