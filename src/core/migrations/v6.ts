/* Version 6: backfill structured `Notice.group` on existing notices from known built-in producers. Pure file step. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { DataRoots, FileChanges, Step } from '../migrations.ts';
import { noticeSourceGroupKey, type NoticeGroup } from '../notices.ts';
import { errorText, log } from '../util.ts';

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data => value !== null && typeof value === 'object' && !Array.isArray(value);
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const text = (value: unknown): string | undefined => typeof value === 'string' && value ? value : undefined;
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;

function document(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    log('migrations', `读不出 ${file}，原样保留`, errorText(error));
    return undefined;
  }
}

const HOST_RESTART_GROUP: NoticeGroup = {
  key: 'host-restart',
  title: '宿主重启',
  titleI18n: { key: 'host.notice.groups.hostRestart' },
};
const TREE_GROUP: NoticeGroup = {
  key: 'tree',
  title: '主题树整理',
  titleI18n: { key: 'host.notice.groups.tree' },
};
const APPROVAL_GROUP: NoticeGroup = {
  key: 'approval',
  title: '审批',
  titleI18n: { key: 'host.notice.groups.approval' },
};
const SOURCE_GROUPS: Record<string, NoticeGroup> = {
  recovery: { key: noticeSourceGroupKey('recovery'), title: '异常恢复', titleI18n: { key: 'host.notice.sources.recovery' } },
  signals: { key: noticeSourceGroupKey('signals'), title: '信号', titleI18n: { key: 'host.notice.sources.signals' } },
  schedule: { key: noticeSourceGroupKey('schedule'), title: '定时任务', titleI18n: { key: 'host.notice.sources.schedule' } },
  storage: { key: noticeSourceGroupKey('storage'), title: '存储空间', titleI18n: { key: 'host.notice.sources.storage' } },
  a2a: { key: noticeSourceGroupKey('a2a'), title: '对话投递', titleI18n: { key: 'host.notice.sources.a2a' } },
};

function isRestartReceiptI18n(i18n: unknown): boolean {
  if (!isData(i18n)) return false;
  if (i18n.key === 'host.notice.restart.canceled') return true;
  if (Array.isArray(i18n.join) && isData(i18n.join[0]) && i18n.join[0].key === 'host.notice.restart.doneTook') return true;
  return false;
}

/**
 * Only exact markers left by known built-in producers are backfilled; unknown or external notices stay ungrouped
 * rather than guessing from sender IDs or installed plugins.
 */
function inferredGroup(notice: Data): NoticeGroup | undefined {
  const key = text(notice.key);
  if (key !== undefined) {
    if (key === 'restart.waiting' || key === 'restart' || key === 'restart.done' || key === 'restart.canceled') {
      return HOST_RESTART_GROUP;
    }
    if (key === 'recovery.outage'
      || key.startsWith('recovery-relay:')
      || key.startsWith('recovery-relay-limit:')
      || key.startsWith('recovery-relay-bound:')) {
      return SOURCE_GROUPS.recovery;
    }
    if (key.startsWith('signals:')) return SOURCE_GROUPS.signals;
    if (key.startsWith('schedule:')) return SOURCE_GROUPS.schedule;
    if (key.startsWith('tree:')) return TREE_GROUP;
    if (key === 'host-api.rules' || key.startsWith('host-api:') || key.startsWith('approval.consent:')) {
      return APPROVAL_GROUP;
    }
    if (key.startsWith('storage:')) return SOURCE_GROUPS.storage;
    if (key.startsWith('a2a:')) return SOURCE_GROUPS.a2a;
    return undefined;
  }
  return isRestartReceiptI18n(notice.i18n) ? HOST_RESTART_GROUP : undefined;
}

const backfillNoticeGroups: Step = ({ root }: DataRoots) => {
  const dataFile = join(root, 'data', 'notices', 'notices.json');
  const legacyFile = join(root, 'plugins', 'notices', 'notices.json');
  const file = existsSync(dataFile) ? dataFile : legacyFile;
  const notices = list(document(file));
  let count = 0;
  const next = notices.map((notice) => {
    if (!isData(notice) || notice.group !== undefined) return notice;
    const group = inferredGroup(notice);
    if (!group) return notice;
    count++;
    return { ...notice, group };
  });
  if (!count) return;
  return {
    what: `为 ${count} 条已有通知补齐默认分组`,
    files(files: FileChanges) {
      files.write(file, jsonText(next));
    },
  };
};

export const steps: readonly Step[] = [backfillNoticeGroups];
