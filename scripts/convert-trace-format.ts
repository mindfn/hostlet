// Offline, one time: convert legacy traces/<turnId>.json snapshots into append-ready traces/<turnId>.jsonl journals.
// Preview: node --conditions=source scripts/convert-trace-format.ts [--home <dir>] --dry-run
// Stop the host, then run without --dry-run. Re-running is safe: already converted turns are left alone.
import { existsSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { readTurnTrace, traceFilePath, writeTurnTrace } from '../src/core/turn-traces.ts';
import type { Part } from '../src/core/types.ts';

interface Options {
  home: string;
  dryRun: boolean;
}

function parseArgs(argv: string[]): Options {
  let home = process.env.HOSTLET_HOME ?? join(process.env.HOME ?? '.', '.hostlet');
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === '--dry-run') dryRun = true;
    else if (arg === '--home') {
      const next = argv[++i];
      if (!next) throw new Error('--home requires a directory path');
      home = next;
    } else if (arg.startsWith('--home=')) home = arg.slice('--home='.length);
    else if (arg === '-h' || arg === '--help') {
      console.log('Usage: node --conditions=source scripts/convert-trace-format.ts [--home <dir>] [--dry-run]');
      process.exit(0);
    } else throw new Error(`Unknown argument: ${arg}`);
  }
  return { home: resolve(home), dryRun };
}

function isPart(value: unknown): value is Part {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

interface PendingTrace {
  topicId: string;
  topicDir: string;
  turnId: string;
  legacyPath: string;
  targetPath: string;
  parts: Part[];
  cleanupOnly: boolean;
}

export interface TraceConversionResult {
  converted: number;
  cleaned: number;
  parts: number;
}

/** Convert every legacy trace snapshot under HOME/topics to the JSONL journal format. */
export function convertTraceFormat(home: string, { dryRun = false } = {}): TraceConversionResult {
  const topicsRoot = join(home, 'topics');
  if (!existsSync(topicsRoot)) throw new Error(`Topics directory not found: ${topicsRoot}`);
  const pending: PendingTrace[] = [];
  const errors: string[] = [];
  for (const entry of readdirSync(topicsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const topicId = entry.name;
    const topicDir = join(topicsRoot, topicId);
    const traceDir = join(topicDir, 'traces');
    if (!existsSync(traceDir)) continue;
    for (const name of readdirSync(traceDir)) {
      if (name.startsWith('.') || !name.endsWith('.json')) continue;
      const legacyPath = join(traceDir, name);
      try {
        const parsed = JSON.parse(readFileSync(legacyPath, 'utf8')) as { turnId?: unknown; parts?: unknown };
        if (!parsed || typeof parsed !== 'object' || typeof parsed.turnId !== 'string' || !parsed.turnId) {
          throw new Error('missing turnId');
        }
        if (!Array.isArray(parsed.parts) || !parsed.parts.every(isPart)) throw new Error('malformed parts');
        const targetPath = traceFilePath(topicDir, parsed.turnId);
        if (!targetPath || join(traceDir, name) !== targetPath.replace(/\.jsonl$/, '.json')) {
          throw new Error(`turnId ${parsed.turnId} does not match ${name}`);
        }
        let cleanupOnly = false;
        if (existsSync(targetPath)) {
          const existing = readTurnTrace(topicDir, parsed.turnId);
          if (!existing || !isDeepStrictEqual(existing, parsed.parts)) {
            throw new Error(`target ${targetPath} already exists with different content`);
          }
          cleanupOnly = true;
        }
        pending.push({ topicId, topicDir, turnId: parsed.turnId, legacyPath, targetPath, parts: parsed.parts, cleanupOnly });
      } catch (error) {
        errors.push(`${legacyPath}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }
  if (errors.length) throw new Error(`Cannot convert legacy traces:\n${errors.join('\n')}`);
  let converted = 0, cleaned = 0, parts = 0;
  for (const item of pending) {
    if (!item.cleanupOnly) {
      if (!dryRun) {
        if (!writeTurnTrace(item.topicDir, item.turnId, item.parts)) throw new Error(`failed to write ${item.targetPath}`);
        const verified = readTurnTrace(item.topicDir, item.turnId);
        if (!verified || !isDeepStrictEqual(verified, item.parts)) {
          throw new Error(`verification failed for ${item.targetPath}`);
        }
      }
      converted++;
    } else {
      cleaned++;
    }
    parts += item.parts.length;
    if (!dryRun) unlinkSync(item.legacyPath);
  }
  return { converted, cleaned, parts };
}

if (import.meta.main) {
  const options = parseArgs(process.argv.slice(2));
  console.log(JSON.stringify(convertTraceFormat(options.home, { dryRun: options.dryRun })));
}
