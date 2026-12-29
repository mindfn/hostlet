/* Version 7: external identities belong to channels, and failed deliveries stay on the addressed row. */
import { join } from 'node:path';
import type { Step } from '../migrations.ts';
import { readJson } from '../util.ts';

type LegacyMember = { external?: boolean; identity?: { external?: boolean } };

const removeExternalMembers: Step = ({ root }) => {
  const file = join(root, 'plugin-members.json');
  const records = readJson<LegacyMember[]>(file, []);
  const keep = records.filter(m => m.identity?.external !== true && m.external !== true);
  if (keep.length === records.length) return;
  return {
    what: `从 plugin-members.json 移除 ${records.length - keep.length} 个旧外部身份`,
    files(files) { files.write(file, `${JSON.stringify(keep, null, 2)}\n`); },
  };
};

const addDeliveryError: Step = ({ db }) => {
  const columns = db?.prepare('PRAGMA table_info(a2a_addressed)').all();
  if (!columns?.length || columns.some(c => c.name === 'delivery_error')) return;
  return {
    what: '为投递记录补齐 a2a_addressed.delivery_error 列',
    database(db) { db.exec('ALTER TABLE a2a_addressed ADD COLUMN delivery_error TEXT'); },
  };
};

export const steps: readonly Step[] = [removeExternalMembers, addDeliveryError];
