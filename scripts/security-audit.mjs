import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCommand } from './run-command.mjs';

const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

export function npmExecutable(platform = process.platform) {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

export function auditArguments(userConfigPath, includeDev = false) {
  const scope = includeDev ? ['--include=dev', '--audit-level=high'] : ['--omit=dev'];
  return ['audit', ...scope, '--ignore-scripts', '--userconfig', userConfigPath];
}

export const AUDIT_TIMEOUT_MS = 120_000;

export async function runAudit({
  spawnImpl,
  cwd = projectRoot,
  run = runCommand,
  timeoutMs = AUDIT_TIMEOUT_MS,
} = {}) {
  const tempDirectory = await mkdtemp(join(tmpdir(), 'turnleaf-npm-audit-'));
  const userConfigPath = join(tempDirectory, 'empty.npmrc');
  await writeFile(userConfigPath, '');
  const env = { ...process.env };
  delete env.npm_config_allow_scripts;
  delete env.npm_config_strict_allow_scripts;
  env.npm_config_userconfig = userConfigPath;

  try {
    for (const includeDev of [false, true]) {
      await run(npmExecutable(), auditArguments(userConfigPath, includeDev), {
        cwd,
        env,
        label: includeDev ? 'npm audit all dependencies' : 'npm audit production dependencies',
        spawnImpl,
        timeoutMs,
      });
    }
  } finally {
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runAudit().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
