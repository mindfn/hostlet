// Run offline AFTER stopping the old host and BEFORE starting the version with structured Notice.group.
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preparePrivateFiles } from '../packages/platform/src/files.ts';
import type { LText } from '../src/core/i18n.ts';
import type { NoticeAction, NoticeGroup } from '../src/core/notices.ts';

const KNOWN_GROUPS: Record<string, { title: string; titleI18n: LText }> = {
  'client-update': { title: '客户端更新', titleI18n: { key: 'host.notice.groups.clientUpdate' } },
  'client-setup': { title: '客户端安装与升级', titleI18n: { key: 'host.notice.groups.clientSetup' } },
  'plugin-update': { title: '插件更新', titleI18n: { key: 'host.notice.groups.pluginUpdate' } },
  'plugin.failed': { title: '插件启动失败', titleI18n: { key: 'host.notice.groups.pluginFailed' } },
};

function readMemberNames(home: string): Map<string, string> {
  const file = join(home, 'members.json');
  const names = new Map<string, string>();
  if (!existsSync(file)) return names;
  const parsed = JSON.parse(readFileSync(file, 'utf8'));
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.members) ? parsed.members : [];
  for (const item of list) {
    if (item && typeof item.id === 'string' && typeof item.name === 'string') names.set(item.id, item.name);
  }
  return names;
}

function groupForKey(key: string, memberNames: Map<string, string>): Omit<NoticeGroup, 'actions'> {
  const known = KNOWN_GROUPS[key];
  if (known) return { key, ...known };
  if (key.startsWith('member-health:')) {
    const memberId = key.slice('member-health:'.length);
    const member = memberNames.get(memberId) ?? memberId;
    return { key, title: `${member} · 回复失败`, titleI18n: { key: 'member-health.groupTitle', args: { member } } };
  }
  return { key, title: key };
}

export interface MigrateNoticeGroupsResult {
  file: string;
  total: number;
  converted: number;
  droppedGroupActions: number;
  applied: boolean;
  backup?: string;
}

export function migrateNoticeGroups(home: string, apply = false): MigrateNoticeGroupsResult {
  const file = join(home, 'plugins', 'notices', 'notices.json');
  if (!existsSync(file)) return { file, total: 0, converted: 0, droppedGroupActions: 0, applied: false };

  const original = readFileSync(file, 'utf8');
  const parsed = JSON.parse(original);
  if (!Array.isArray(parsed)) throw new Error(`Expected an array in ${file}`);
  const memberNames = readMemberNames(home);

  let converted = 0;
  let droppedGroupActions = 0;
  const next = parsed.map((entry: Record<string, unknown>) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return entry;
    const rawGroup = entry.group;
    const rawActions = Array.isArray(entry.groupActions) ? entry.groupActions as NoticeAction[] : undefined;
    const hasLegacyGroup = typeof rawGroup === 'string';
    const hasLegacyActions = Object.hasOwn(entry, 'groupActions');
    if (!hasLegacyGroup && !hasLegacyActions) return entry;

    const copy: Record<string, unknown> = { ...entry };
    if (hasLegacyActions) {
      delete copy.groupActions;
      droppedGroupActions++;
    }
    if (hasLegacyGroup) {
      const group: NoticeGroup = {
        ...groupForKey(rawGroup, memberNames),
        ...(rawActions?.length ? { actions: rawActions } : {}),
      };
      copy.group = group;
      converted++;
    } else if (rawActions?.length && copy.group && typeof copy.group === 'object' && !Array.isArray(copy.group)) {
      const existing = copy.group as NoticeGroup;
      if (!existing.actions?.length) copy.group = { ...existing, actions: rawActions };
    }
    return copy;
  });

  const changed = converted > 0 || droppedGroupActions > 0;
  if (!apply || !changed) {
    return { file, total: parsed.length, converted, droppedGroupActions, applied: false };
  }

  const backups = join(home, 'backups');
  mkdirSync(backups, { recursive: true, mode: 0o700 });
  const backup = mkdtempSync(join(backups, 'notice-groups-'));
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const staging = mkdtempSync(join(dir, '.notice-groups-'));
  const write = (path: string, value: string) => {
    preparePrivateFiles([path]);
    writeFileSync(path, value, { mode: 0o600 });
  };
  try {
    write(join(backup, 'notices.json'), original);
    write(join(staging, 'notices.json'), `${JSON.stringify(next, null, 2)}\n`);
    renameSync(join(staging, 'notices.json'), file);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  return { file, total: parsed.length, converted, droppedGroupActions, applied: true, backup };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [home, flag, extra] = process.argv.slice(2);
  if (!home || home.startsWith('-') || (flag !== undefined && flag !== '--apply') || extra !== undefined) {
    throw new Error('Usage: node scripts/migrate-notice-groups.ts HOME [--apply]');
  }
  console.log(JSON.stringify(migrateNoticeGroups(resolve(home), flag === '--apply')));
}
