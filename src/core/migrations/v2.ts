/* Version 2: member-health and external member-relay fold into the built-in recovery plugin.
   Pure file steps only: the database is never modified here so no VACUUM backup is needed and rollback stays trivial. */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { DataRoots, FileChanges, Step } from '../migrations.ts';
import { errorText, log } from '../util.ts';

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const isDirectory = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const names = (dir: string) => isDirectory(dir) ? readdirSync(dir).sort() : [];

function document(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    log('migrations', `读不出 ${file}，原样保留`, errorText(error));
    return undefined;
  }
}

const topics = ({ topicsDir }: DataRoots) => names(topicsDir).filter((name) => isDirectory(join(topicsDir, name)));

/**
 * `member-health` became part of `recovery`. Pending failures keep their exact array format under
 * `data/recovery/failures.json`, and any owner appearance override for `member-health` in `plugin-members.json`
 * is copied onto `recovery` (excluding a colliding handle) while leaving historical `member-health` intact.
 */
const memberHealthIntoRecovery: Step = ({ root }) => {
  const fromData = join(root, 'data', 'member-health', 'pending.json');
  const fromLegacy = join(root, 'plugins', 'member-health', 'pending.json');
  const fromFile = existsSync(fromData) ? fromData : existsSync(fromLegacy) ? fromLegacy : undefined;
  const toFile = join(root, 'data', 'recovery', 'failures.json');

  const pluginMembersFile = join(root, 'plugin-members.json');
  const pluginMembersDoc = document(pluginMembersFile);
  const pluginMembers = Array.isArray(pluginMembersDoc) ? pluginMembersDoc : undefined;
  const mhRow = pluginMembers?.find((one) => isData(one) && one.id === 'member-health') as Data | undefined;
  const mhOverride = isData(mhRow?.override) && Object.keys(mhRow.override).length ? mhRow.override : undefined;
  const recRow = pluginMembers?.find((one) => isData(one) && one.id === 'recovery') as Data | undefined;
  const hasRecOverride = isData(recRow?.override) && Object.keys(recRow.override).length > 0;
  const copyOverride = mhOverride && !hasRecOverride ? (() => {
    const next = { ...mhOverride };
    if (next.handle === 'member-health') delete next.handle;
    return Object.keys(next).length ? next : undefined;
  })() : undefined;

  if (!fromFile && !copyOverride) return;
  return {
    what: '把成员异常数据并入异常恢复',
    files(files: FileChanges) {
      if (fromFile && existsSync(fromFile)) {
        if (!existsSync(toFile)) {
          files.move(fromFile, toFile);
        } else {
          const oldItems = list(document(fromFile)).filter(isData);
          const curItems = list(document(toFile)).filter(isData);
          const seen = new Set(curItems.map((one) => text(one.replyId)).filter(Boolean));
          const merged = [...curItems, ...oldItems.filter((one) => {
            const replyId = text(one.replyId);
            return !!replyId && !seen.has(replyId);
          })];
          files.write(toFile, jsonText(merged));
          files.remove(fromFile);
        }
        files.removeIfEmpty(dirname(fromFile));
      }
      if (copyOverride && pluginMembers) {
        const nextMembers = recRow
          ? pluginMembers.map((one) => one === recRow ? { ...recRow, override: copyOverride } : one)
          : [...pluginMembers, {
            id: 'recovery',
            identity: {
              name: '异常恢复', handle: 'recovery', color: { primary: '#b55a4a' },
              icon: 'alert', suggest: false, needsHandling: true,
            },
            receives: false,
            override: copyOverride,
          }];
        files.write(pluginMembersFile, jsonText(nextMembers));
      }
    },
  };
};

/**
 * External `member-relay` became part of built-in `recovery`. Data files move into `data/recovery/` (every file
 * optional), `approved` survives only when `member-relay` was both installed and enabled, legacy `runs.json` rows
 * get stable ids once, the external install record and code directory are retired to avoid double-running, and
 * stale `member-relay.work` topic view references are cleared.
 */
const memberRelayIntoRecovery: Step = (data) => {
  const { root, topicsDir } = data;
  const fromDir = join(root, 'data', 'member-relay');
  const toDir = join(root, 'data', 'recovery');
  const codeDir = join(root, 'plugins', 'member-relay');
  const pluginsFile = join(root, 'plugins.json');
  const settingsFile = join(root, 'settings.json');

  const dataFiles = ['policies.json', 'attempts.json', 'switches.json', 'runs.json'] as const;
  const presentData = dataFiles.filter((name) => existsSync(join(fromDir, name)));
  const hasCode = !!lstatSync(codeDir, { throwIfNoEntry: false });

  const pluginsDoc = document(pluginsFile);
  const installedList = isData(pluginsDoc) ? list(pluginsDoc.installed) : [];
  const hasInstall = installedList.some((one) => isData(one) && one.id === 'member-relay');

  const settingsDoc = document(settingsFile);
  const disabledList = isData(settingsDoc) ? list(settingsDoc['plugins.disabled']) : [];
  const isDisabled = disabledList.includes('member-relay');

  const relayActive = hasInstall && !isDisabled;

  const topicUpdates: { file: string; next: Data }[] = [];
  for (const id of topics(data)) {
    const file = join(topicsDir, id, 'topic.json');
    const topic = document(file);
    if (!isData(topic)) continue;
    let changed = false;
    const next: Data = { ...topic };
    if (isData(topic.view)) {
      if (topic.view.main === 'member-relay.work') {
        next.view = null;
        changed = true;
      } else if (topic.view.panel === 'member-relay.work') {
        const { panel: _, ...restView } = topic.view;
        next.view = restView;
        changed = true;
      }
    }
    if (isData(topic.caps) && 'member-relay' in topic.caps) {
      const { 'member-relay': _, ...restCaps } = topic.caps;
      next.caps = restCaps;
      changed = true;
    }
    if (changed) topicUpdates.push({ file, next });
  }

  if (!presentData.length && !hasCode && !hasInstall && !isDisabled && !topicUpdates.length) return;
  return {
    what: '把外置成员续借并入内置异常恢复',
    files(files: FileChanges) {
      // 1. policies.json: preserve `approved` only when installed AND enabled; otherwise strip it (fail-closed).
      const fromPolicies = join(fromDir, 'policies.json');
      const toPolicies = join(toDir, 'policies.json');
      if (existsSync(fromPolicies)) {
        if (existsSync(toPolicies)) {
          files.setAside(fromPolicies);
        } else if (relayActive) {
          files.move(fromPolicies, toPolicies);
        } else {
          const parsed = document(fromPolicies);
          if (isData(parsed)) {
            const { approved: _, ...rest } = parsed;
            files.write(toPolicies, jsonText(rest));
            files.remove(fromPolicies);
          } else {
            files.setAside(fromPolicies);
          }
        }
      }

      // 2. runs.json: backfill stable row `id` once during migration so incremental collection push keys every row.
      const fromRuns = join(fromDir, 'runs.json');
      const toRuns = join(toDir, 'runs.json');
      if (existsSync(fromRuns)) {
        if (existsSync(toRuns)) {
          files.setAside(fromRuns);
        } else {
          const parsed = document(fromRuns);
          if (Array.isArray(parsed)) {
            const used = new Set<string>();
            const nextRuns = parsed.map((row, index) => {
              if (!isData(row)) return row;
              const existingId = text(row.id);
              if (existingId && !used.has(existingId)) {
                used.add(existingId);
                return row;
              }
              const stamp = typeof row.at === 'number' && Number.isFinite(row.at) ? Math.trunc(row.at) : 0;
              let candidate = `run_m2_${stamp}_${index}`;
              for (let n = 1; used.has(candidate); n++) candidate = `run_m2_${stamp}_${index}_${n}`;
              used.add(candidate);
              return { id: candidate, ...row };
            });
            files.write(toRuns, jsonText(nextRuns));
            files.remove(fromRuns);
          } else {
            files.move(fromRuns, toRuns);
          }
        }
      }

      // 3. attempts.json & switches.json (optional files).
      for (const name of ['attempts.json', 'switches.json'] as const) {
        const from = join(fromDir, name), to = join(toDir, name);
        if (!existsSync(from)) continue;
        if (existsSync(to)) files.setAside(from);
        else files.move(from, to);
      }
      files.removeIfEmpty(fromDir);

      // 4. Retire external member-relay installation so it can never double-run beside built-in recovery.
      if (hasInstall && isData(pluginsDoc)) {
        const nextInstalled = installedList.filter((one) => !(isData(one) && one.id === 'member-relay'));
        files.write(pluginsFile, jsonText({ ...pluginsDoc, installed: nextInstalled }));
      }
      if (lstatSync(codeDir, { throwIfNoEntry: false })) {
        files.setAside(codeDir);
      }
      if (isDisabled && isData(settingsDoc)) {
        const nextDisabled = disabledList.filter((one) => one !== 'member-relay');
        files.write(settingsFile, jsonText({ ...settingsDoc, 'plugins.disabled': nextDisabled }));
      }
      for (const { file, next } of topicUpdates) {
        files.write(file, jsonText(next));
      }
    },
  };
};

export const steps: readonly Step[] = [memberHealthIntoRecovery, memberRelayIntoRecovery];
