#!/usr/bin/env node
/**
 * Thin full-suite test launcher for hostlet.
 * Transparently acquires the installed software-dev slot in-process when present (and not in CI/skip mode),
 * keeping GitHub Actions CI and external contributors zero-friction when the plugin is absent.
 */
import { spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SELF_PATH = fileURLToPath(import.meta.url);
const IS_POSIX = process.platform !== 'win32';
const SIGNAL_NUMBERS = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };

export function shouldBypassSlot(env = process.env) {
  const ci = String(env.CI ?? '').trim().toLowerCase();
  if (ci !== '' && ci !== '0' && ci !== 'false') return true;
  const skip = String(env.HOSTLET_DEV_SLOT_SKIP ?? '').trim().toLowerCase();
  return skip === '1' || skip === 'true';
}

export function resolveSlotScript(env = process.env) {
  const pluginDir = env.HOSTLET_DEV_PLUGIN
    || join(env.HOSTLET_HOME || join(homedir(), '.hostlet'), 'plugins', 'software-dev');
  const candidate = join(pluginDir, 'scripts', 'dev-slot.mjs');
  return existsSync(candidate) ? candidate : null;
}

export function buildTestCommands(mode, extraArgs = [], execPath = process.execPath) {
  const hostArgs = ['--conditions=source', '--test', '--test-concurrency=2', '--test-timeout=30000', 'tests/**/!(sdk).test.ts'];
  const sdkArgs = ['--test', '--test-timeout=30000', 'tests/sdk.test.ts'];
  if (mode === 'host') {
    return [{ command: execPath, args: [...hostArgs, ...extraArgs] }];
  }
  if (mode === 'all') {
    return [
      { command: execPath, args: hostArgs },
      { command: execPath, args: [...sdkArgs, ...extraArgs] },
    ];
  }
  throw new Error(`Unknown test mode "${mode}": expected "all" or "host"`);
}

function runSequenceDirect(commands) {
  return new Promise((resolvePromise, rejectPromise) => {
    let i = 0;
    let activeChild = null;
    const signals = IS_POSIX ? ['SIGINT', 'SIGTERM', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGBREAK'];
    const handlers = signals.map((sig) => {
      const fn = () => {
        if (!activeChild) return;
        try { activeChild.kill(sig); } catch { /* ignore */ }
      };
      process.on(sig, fn);
      return [sig, fn];
    });
    const cleanup = () => {
      for (const [sig, fn] of handlers) process.off(sig, fn);
    };
    const next = () => {
      if (i >= commands.length) {
        cleanup();
        resolvePromise({ code: 0, signal: null });
        return;
      }
      const spec = commands[i++];
      const child = spawn(spec.command, spec.args, { stdio: 'inherit', detached: false });
      activeChild = child;
      child.once('error', (error) => {
        activeChild = null;
        cleanup();
        rejectPromise(error);
      });
      child.once('exit', (code, signal) => {
        activeChild = null;
        if (signal || (code !== null && code !== 0)) {
          cleanup();
          resolvePromise({ code, signal });
          return;
        }
        next();
      });
    };
    next();
  });
}

function sameFile(a, b) {
  try { return realpathSync(a) === realpathSync(b); }
  catch { return resolve(a) === resolve(b); }
}

async function main() {
  const [mode = 'all', ...extraArgs] = process.argv.slice(2);
  let commands;
  try {
    commands = buildTestCommands(mode, extraArgs);
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(2);
  }

  const slotScript = shouldBypassSlot(process.env) ? null : resolveSlotScript(process.env);
  let result;
  if (slotScript) {
    const mod = await import(pathToFileURL(slotScript).href);
    result = await mod.runWithSlot({ label: `hostlet:test:${mode}` }, commands);
  } else {
    result = await runSequenceDirect(commands);
  }

  if (result.signal) {
    process.exit(IS_POSIX ? 128 + (SIGNAL_NUMBERS[result.signal] ?? 15) : 1);
  }
  process.exit(result.code ?? 0);
}

if (process.argv[1] && sameFile(process.argv[1], SELF_PATH)) {
  main();
}
