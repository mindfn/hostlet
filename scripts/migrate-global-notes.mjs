#!/usr/bin/env node
/**
 * One-time migration: move global notes from <home>/plugins/memory/notes*.jsonl
 * to <home>/notes*.jsonl with SHA-256 verification and atomic rename.
 *
 * Usage:
 *   node scripts/migrate-global-notes.mjs [--home <dir>] [--dry-run]
 */
import { createHash, randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const NOTE_FILE_RE = /^notes(?:\.archive-.+)?\.jsonl$/;

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function lineCount(path) {
  const text = readFileSync(path, 'utf8');
  return text ? text.split('\n').filter(Boolean).length : 0;
}

export function migrateGlobalNotes(homeDir, { dryRun = false } = {}) {
  const home = resolve(homeDir);
  const legacyDir = join(home, 'plugins', 'memory');
  const candidates = existsSync(legacyDir)
    ? readdirSync(legacyDir).filter((name) => NOTE_FILE_RE.test(name)).sort()
    : [];

  if (!candidates.length) {
    const target = join(home, 'notes.jsonl');
    return {
      home,
      dryRun,
      status: existsSync(target) ? 'already_migrated' : 'nothing_to_migrate',
      files: [],
    };
  }

  const plan = [];
  for (const name of candidates) {
    const from = join(legacyDir, name);
    const to = join(home, name);
    const fromHash = sha256(from);
    const bytes = readFileSync(from).length;
    const lines = lineCount(from);
    if (existsSync(to)) {
      const toHash = sha256(to);
      if (toHash !== fromHash) {
        throw new Error(
          `Conflict: both ${from} (sha256=${fromHash}) and ${to} (sha256=${toHash}) exist with different contents. Merge manually before rerunning.`,
        );
      }
      plan.push({ name, from, to, bytes, lines, sha256: fromHash, action: 'remove_duplicate_source' });
    } else {
      plan.push({ name, from, to, bytes, lines, sha256: fromHash, action: 'move' });
    }
  }

  if (!dryRun) {
    for (const item of plan) {
      if (item.action === 'move') {
        const temp = join(home, `.migrate-${item.name}-${randomUUID()}.tmp`);
        try {
          copyFileSync(item.from, temp);
          const copiedHash = sha256(temp);
          if (copiedHash !== item.sha256) {
            throw new Error(`SHA-256 mismatch after copying ${item.from} to ${temp}: expected ${item.sha256}, got ${copiedHash}`);
          }
          renameSync(temp, item.to);
        } finally {
          rmSync(temp, { force: true });
        }
        rmSync(item.from);
      } else if (item.action === 'remove_duplicate_source') {
        rmSync(item.from);
      }
    }
  }

  return {
    home,
    dryRun,
    status: dryRun ? 'dry_run' : 'migrated',
    files: plan,
  };
}

function parseArgs(argv) {
  let home = process.env.HOSTLET_HOME || join(homedir(), '.hostlet');
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--home') {
      const next = argv[++i];
      if (!next) throw new Error('--home requires a directory path');
      home = next;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/migrate-global-notes.mjs [--home <dir>] [--dry-run]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return { home, dryRun };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const result = migrateGlobalNotes(opts.home, { dryRun: opts.dryRun });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  }
}
