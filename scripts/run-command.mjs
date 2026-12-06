import { spawn } from 'node:child_process';

export function runCommand(
  command,
  args,
  { label = command, spawnImpl = spawn, timeoutMs, killGraceMs = 5_000, ...options } = {},
) {
  if (
    timeoutMs !== undefined &&
    (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0)
  ) {
    return Promise.reject(
      new RangeError(`Invalid timeoutMs for ${label}: expected a positive finite number.`),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let timeoutId;
    let killTimeoutId;

    const clearTimers = () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      if (killTimeoutId !== undefined) {
        clearTimeout(killTimeoutId);
        killTimeoutId = undefined;
      }
    };

    const finishResolve = () => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve();
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    };

    const createTimeoutError = () => {
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      error.exitCode = 1;
      return error;
    };

    const tryKill = (childProcess, signal) => {
      if (typeof childProcess?.kill !== 'function') return false;
      try {
        childProcess.kill(signal);
        return true;
      } catch {
        return false;
      }
    };

    const child = spawnImpl(command, args, {
      ...options,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });

    if (timeoutMs !== undefined) {
      timeoutId = setTimeout(() => {
        timedOut = true;
        if (!tryKill(child, 'SIGTERM')) {
          finishReject(createTimeoutError());
          return;
        }
        killTimeoutId = setTimeout(() => {
          tryKill(child, 'SIGKILL');
          finishReject(createTimeoutError());
        }, killGraceMs);
      }, timeoutMs);
    }

    child.once('error', (error) => {
      finishReject(timedOut ? createTimeoutError() : error);
    });

    child.once('exit', (code, signal) => {
      if (timedOut) {
        finishReject(createTimeoutError());
        return;
      }
      if (code === 0) {
        finishResolve();
        return;
      }
      const error = new Error(
        signal ? `${label} terminated by ${signal}` : `${label} exited with code ${code}`,
      );
      error.exitCode = code ?? 1;
      finishReject(error);
    });
  });
}

export function runPipedCommand(
  command,
  args,
  {
    label = command,
    spawnImpl = spawn,
    timeoutMs,
    killGraceMs = 5_000,
    captureOutput = true,
    includeStderrInError = true,
    onStdout,
    onStderr,
    ...options
  } = {},
) {
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return Promise.reject(
      new RangeError(`Invalid timeoutMs for ${label}: expected a positive finite number.`),
    );
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let timeoutId;
    let killTimeoutId;
    const stdoutChunks = [];
    const stderrChunks = [];

    const clearTimers = () => {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
        timeoutId = undefined;
      }
      if (killTimeoutId !== undefined) {
        clearTimeout(killTimeoutId);
        killTimeoutId = undefined;
      }
    };

    const readCapturedOutput = () => ({
      stdout: captureOutput ? Buffer.concat(stdoutChunks).toString('utf8') : '',
      stderr: captureOutput ? Buffer.concat(stderrChunks).toString('utf8') : '',
    });

    const finishResolve = (result) => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    const finishReject = (error) => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(error);
    };

    const createTimeoutError = () => {
      const { stdout, stderr } = readCapturedOutput();
      const error = new Error(`${label} timed out after ${timeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      error.exitCode = 1;
      error.stdout = stdout;
      error.stderr = stderr;
      return error;
    };

    const tryKill = (childProcess, signal) => {
      if (typeof childProcess?.kill !== 'function') return false;
      try {
        childProcess.kill(signal);
        return true;
      } catch {
        return false;
      }
    };

    const child = spawnImpl(command, args, {
      ...options,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    child.stdout?.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (captureOutput) {
        stdoutChunks.push(buffer);
      }
      onStdout?.(buffer);
    });

    child.stderr?.on('data', (chunk) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (captureOutput) {
        stderrChunks.push(buffer);
      }
      onStderr?.(buffer);
    });

    timeoutId = setTimeout(() => {
      timedOut = true;
      if (!tryKill(child, 'SIGTERM')) {
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
        finishReject(createTimeoutError());
        return;
      }
      killTimeoutId = setTimeout(() => {
        tryKill(child, 'SIGKILL');
        child.stdout?.destroy?.();
        child.stderr?.destroy?.();
        finishReject(createTimeoutError());
      }, killGraceMs);
    }, timeoutMs);

    child.once('error', (error) => {
      finishReject(timedOut ? createTimeoutError() : error);
    });

    child.once('exit', () => {
      if (timedOut) {
        queueMicrotask(() => finishReject(createTimeoutError()));
      }
    });

    child.once('close', (code, signal) => {
      if (timedOut) {
        finishReject(createTimeoutError());
        return;
      }
      const { stdout, stderr } = readCapturedOutput();
      if (code === 0) {
        finishResolve({ stdout, stderr });
        return;
      }
      const detail = includeStderrInError ? stderr.trim() : '';
      const summary = signal
        ? `${label} terminated by ${signal}`
        : `${label} exited with code ${code}`;
      const error = new Error(detail ? `${summary}: ${detail}` : summary);
      error.exitCode = code ?? 1;
      error.stdout = stdout;
      error.stderr = stderr;
      finishReject(error);
    });
  });
}
