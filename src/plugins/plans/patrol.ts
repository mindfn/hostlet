import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

export type EscalationLevel = 0 | 1 | 2 | 3 | 4;

export interface PatrolEntry {
  /** Identifies the current wait/work round: `wait:<seq>` or `work:<startedAt>:<lastWorkAt>`. */
  roundKey: string;
  /** Highest escalation tier delivered in this round: 0=none, 1=handler, 2=assignee, 3=createdBy, 4=owner inbox. */
  level: EscalationLevel;
  /** Timestamp when `level` was delivered/reached. */
  lastAt: number;
  /** Optional message address delivered at the latest member tier. */
  where?: string;
  /** Optional migration baseline floor so migrated stock escalates cleanly from tier 1 while keeping original wait duration visible. */
  baselineAt?: number;
}

interface PatrolFile {
  version: 1;
  entries: Record<string, PatrolEntry>;
}

/**
 * Lightweight persistent patrol/escalation ledger (`plugins/plans/patrol.json`).
 * Preserves current-round delivery tiers across plugin hot-reloads and host restarts
 * without mutating `plans.json` on every timer tick.
 */
export class PatrolStore {
  private readonly file: string;
  private loaded = false;
  private entries = new Map<string, PatrolEntry>();

  constructor(file: string) {
    this.file = file;
  }

  private ensureLoaded(): void {
    if (this.loaded) return;
    this.loaded = true;
    if (!existsSync(this.file)) return;
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8')) as Partial<PatrolFile>;
      if (parsed && typeof parsed.entries === 'object' && parsed.entries) {
        for (const [id, entry] of Object.entries(parsed.entries)) {
          if (!entry || typeof entry.roundKey !== 'string' || typeof entry.level !== 'number' || typeof entry.lastAt !== 'number') continue;
          this.entries.set(id, {
            roundKey: entry.roundKey,
            level: Math.max(0, Math.min(4, Math.floor(entry.level))) as EscalationLevel,
            lastAt: entry.lastAt,
            ...(typeof entry.where === 'string' ? { where: entry.where } : {}),
            ...(typeof entry.baselineAt === 'number' && Number.isFinite(entry.baselineAt) ? { baselineAt: entry.baselineAt } : {}),
          });
        }
      }
    } catch {
      // Corrupt patrol state starts clean; live plans remain the source of truth.
    }
  }

  private persist(): void {
    if (!this.entries.size && !existsSync(this.file)) return;
    mkdirSync(dirname(this.file), { recursive: true });
    const payload: PatrolFile = { version: 1, entries: Object.fromEntries(this.entries) };
    writeFileSync(this.file, `${JSON.stringify(payload, null, 2)}\n`);
  }

  get(planId: string): PatrolEntry | undefined {
    this.ensureLoaded();
    return this.entries.get(planId);
  }

  set(planId: string, entry: PatrolEntry): void {
    this.ensureLoaded();
    const prev = this.entries.get(planId);
    if (prev && prev.roundKey === entry.roundKey && prev.level === entry.level
      && prev.lastAt === entry.lastAt && prev.where === entry.where && prev.baselineAt === entry.baselineAt) {
      return;
    }
    this.entries.set(planId, { ...entry });
    this.persist();
  }

  delete(planId: string): void {
    this.ensureLoaded();
    if (!this.entries.delete(planId)) return;
    this.persist();
  }

  prune(activeIds: ReadonlySet<string>): void {
    this.ensureLoaded();
    let changed = false;
    for (const id of this.entries.keys()) {
      if (!activeIds.has(id)) {
        this.entries.delete(id);
        changed = true;
      }
    }
    if (changed) this.persist();
  }
}
