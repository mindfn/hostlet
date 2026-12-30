/* Version 9: slotless turns keep no local reply drafts; remove unpositioned drafts left on non-local topics. */
import { elsewhere } from '../address.ts';
import type { Step } from '../migrations.ts';

const dropRemoteDrafts: Step = ({ db }) => {
  if (!db) return;
  const hasMessages = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages'").get();
  if (!hasMessages) return;
  const rows = db.prepare("SELECT id, topic_id FROM messages WHERE seq IS NULL AND status = 'processing'").all() as { id: string; topic_id: string }[];
  const ids = rows.filter((row) => elsewhere(row.topic_id)).map((row) => row.id);
  if (!ids.length) return;
  return {
    what: `清理 ${ids.length} 条旧版外置主题未落位回复草稿`,
    database(db) {
      const drop = db.prepare("DELETE FROM messages WHERE id = ? AND seq IS NULL AND status = 'processing'");
      for (const id of ids) drop.run(id);
    },
  };
};

export const steps: readonly Step[] = [dropRemoteDrafts];
