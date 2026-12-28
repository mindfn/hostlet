/* What hosts from v0.1.0-alpha.7 on left behind, brought to version 1. This is history: nothing else in the core may
   name a plugin, and nothing here is changed once version 1 has been released. A later change of format gets a file of
   its own. Every step converts what it recognizes and leaves the rest, as nobody is there to answer a question. */
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readUntouched, type DataRoots, type FileChanges, type Step } from '../migrations.ts';
import { errorText, log } from '../util.ts';

type Data = Record<string, unknown>;
const isData = (value: unknown): value is Data => value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const jsonText = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const isDirectory = (path: string) => !!lstatSync(path, { throwIfNoEntry: false })?.isDirectory();
const names = (dir: string) => isDirectory(dir) ? readdirSync(dir).sort() : [];
const visible = (dir: string) => names(dir).filter((name) => !name.startsWith('.'));

/** A document that cannot be parsed is its owner's to report. It moves along as it is. */
function document(file: string): unknown {
  if (!existsSync(file)) return undefined;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    log('migrations', `读不出 ${file}，原样保留`, errorText(error));
    return undefined;
  }
}

function parsed(line: string): Data | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isData(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const topics = ({ topicsDir }: DataRoots) => names(topicsDir).filter((name) => isDirectory(join(topicsDir, name)));

/** Lines of the channels that `convert` gives another row for. The channels are the messages; the database indexes them. */
function channelEdits(data: DataRoots, hint: string, convert: (row: Data) => Data | undefined) {
  const edits: { file: string; next: string }[] = [], ids = new Set<unknown>();
  for (const topic of topics(data)) {
    const file = join(data.topicsDir, topic, 'channel.jsonl');
    if (!existsSync(file)) continue;
    const source = readFileSync(file, 'utf8');
    if (!source.includes(hint)) continue;
    let changed = false;
    const lines = source.split('\n').map((line) => {
      const row = line.includes(hint) ? parsed(line) : undefined;
      const next = row && convert(row);
      if (!next) return line;
      changed = true;
      ids.add(next.id);
      return JSON.stringify(next);
    });
    if (changed) edits.push({ file, next: lines.join('\n') });
  }
  return { ids, apply: (files: FileChanges) => { for (const { file, next } of edits) files.write(file, next); } };
}

const hasTables = (db: DatabaseSync, ...tables: string[]) => tables.every((name) =>
  db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(name));

const AUTO_NOTE = '[宿主自动结构化交接]';

/** Hosts before 2026-12-11 asked members to seal a session with hidden messages. Unread ones are withdrawn. */
const sealRequests: Step = ({ topicsDir, db }) => {
  if (!db || !hasTables(db, 'messages', 'a2a_addressed')) return;
  const rows = db.prepare(`SELECT DISTINCT m.id, m.topic_id AS topic FROM messages m JOIN a2a_addressed a ON a.message_id = m.id
    WHERE m.from_kind = 'system' AND m.from_id = '会话续接' AND m.deleted_at IS NULL AND a.read_at IS NULL`).all() as { id: string; topic: string }[];
  if (!rows.length) return;
  const at = Date.now();
  return {
    what: `撤回 ${rows.length} 条未读的旧封存请求`,
    files(files) {
      for (const [topic, requests] of Map.groupBy(rows, (row) => row.topic)) {
        const file = join(topicsDir, topic, 'channel.jsonl');
        if (!existsSync(file)) continue;
        const source = readFileSync(file, 'utf8');
        const deleted = new Set(source.split('\n').filter((line) => line.includes('"delete"')).map(parsed).flatMap((row) => row?.op === 'delete' ? [row.id] : []));
        const added = requests.filter(({ id }) => !deleted.has(id)).map(({ id }) => `${JSON.stringify({ op: 'delete', id, by: 'handoff', at })}\n`).join('');
        if (!added) continue;
        // An append that was cut short leaves half a line at the end, which the new lines must not join.
        const end = source.lastIndexOf('\n') + 1, last = source.slice(end);
        files.write(file, `${source.slice(0, end)}${last && parsed(last) ? `${last}\n` : ''}${added}`);
      }
    },
    database(db) {
      const read = db.prepare('UPDATE a2a_addressed SET read_at = ? WHERE message_id = ? AND read_at IS NULL');
      const remove = db.prepare("UPDATE messages SET deleted_at = ?, deleted_by = 'handoff' WHERE id = ?");
      for (const { id } of rows) { read.run(at, id); remove.run(at, id); }
    },
  };
};

/** The host once wrote part of a member's handoff note itself. What the member wrote stays. */
const handoffNotes: Step = (data) => {
  const notes = topics(data).flatMap((topic) => {
    const dir = join(data.topicsDir, topic, 'handoff');
    return names(dir).filter((name) => name.endsWith('.md')).flatMap((name) => {
      const file = join(dir, name);
      if (!lstatSync(file).isFile()) return [];
      const source = readFileSync(file, 'utf8').trim();
      const at = source.startsWith(AUTO_NOTE) ? 0 : source.indexOf(`\n\n---\n\n${AUTO_NOTE}`);
      return at < 0 ? [] : [{ file, own: source.slice(0, at).trim() }];
    });
  });
  if (!notes.length) return;
  return {
    what: `清掉 ${notes.length} 份交接笔记里宿主自动写的部分`,
    files(files) { for (const { file, own } of notes) own ? files.write(file, `${own}\n`) : files.remove(file); },
  };
};

/** A turn names the messages it was given. Hosts before 2026-12-12 kept the last position in the floor there instead. */
const turnInputs: Step = ({ db }) => {
  if (!db || !hasTables(db, 'a2a_turns')) return;
  const old = "json_type(trace, '$.delivered') IS NOT 'array' OR json_type(trace, '$.deferred') IS NOT 'array'";
  const { count } = db.prepare(`SELECT count(*) AS count FROM a2a_turns WHERE json_valid(trace) AND (${old})`).get() as { count: number };
  if (!count) return;
  return {
    what: `更新 ${count} 个旧回合的输入记录`,
    database(db) {
      db.exec(`UPDATE a2a_turns SET trace = json_set(trace,
        '$.delivered', json(CASE json_type(trace, '$.delivered') WHEN 'array' THEN json_extract(trace, '$.delivered') ELSE COALESCE(json_extract(trace, '$.read'), '[]') END),
        '$.deferred', json(CASE json_type(trace, '$.deferred') WHEN 'array' THEN json_extract(trace, '$.deferred') ELSE '[]' END))
        WHERE json_valid(trace) AND (${old})`);
    },
  };
};

/** `visibility: 'shadow'` became the list of members who may see a message: its recipients, or its author. */
const shadowMessages: Step = (data) => {
  const audience = (to: unknown, from: unknown) => list(to).length ? to : isData(from) && from.kind === 'member' ? [from.id] : [];
  const channels = channelEdits(data, '"shadow"', (row) =>
    row.visibility === 'shadow' ? { ...row, visibility: audience(row.to, row.from) } : undefined);
  const rows = data.db && hasTables(data.db, 'messages') ? data.db.prepare(`SELECT id, to_members, from_kind AS kind, from_id AS author FROM messages
    WHERE to_members LIKE '%"shadow"%'`).all() as { id: string; to_members: string; kind: string; author: string }[] : [];
  const stored = rows.flatMap(({ id, to_members, kind, author }) => {
    const routing = parsed(to_members);
    return routing?.visibility === 'shadow'
      ? [{ id, next: JSON.stringify({ ...routing, visibility: audience(routing.to, { kind, id: author }) }) }] : [];
  });
  const count = new Set([...channels.ids, ...stored.map(({ id }) => id)]).size;
  if (!count) return;
  return {
    what: `把 ${count} 条旧式隐藏消息改为按名单可见`,
    files: channels.apply,
    ...(stored.length && { database(db: DatabaseSync) {
      const update = db.prepare('UPDATE messages SET to_members = ? WHERE id = ?');
      for (const { id, next } of stored) update.run(next, id);
    } }),
  };
};

/** A card names who asked (`by`) and who is asked (`to`). Before 2026-12-22 both could be left to the message around it. */
const cardPeople: Step = (data) => {
  const kinds = new Map(list(document(join(data.root, 'members.json'))).filter(isData).map((member) => [member.id, member.kind]));
  const complete = (parts: unknown, from: unknown, to: unknown): unknown[] | undefined => {
    let changed = false;
    const author = isData(from) && from.kind === 'member' && kinds.get(from.id) === 'agent' ? from.id : undefined;
    const people = [...new Set(list(to).filter((id) => id === 'owner' || kinds.get(id) === 'person'))];
    const next = list(parts).map((part) => {
      if (!isData(part) || part.type !== 'card') return part;
      const by = !part.by && author, unasked = !list(part.to).length;
      if (!by && !unasked) return part;
      changed = true;
      return { ...part, ...(by ? { by } : {}), ...(unasked ? { to: people.length ? people : ['owner'] } : {}) };
    });
    return changed ? next : undefined;
  };
  const channels = channelEdits(data, '"type":"card"', (row) => {
    const parts = complete(row.parts, row.from, row.to);
    return parts && { ...row, parts };
  });
  const rows = data.db && hasTables(data.db, 'messages') ? data.db.prepare(`SELECT id, to_members, parts, from_kind AS kind, from_id AS author FROM messages
    WHERE parts LIKE '%"type":"card"%'`).all() as { id: string; to_members: string; parts: string; kind: string; author: string }[] : [];
  const stored = rows.flatMap((row) => {
    const routing: unknown = JSON.parse(row.to_members), parts = complete(JSON.parse(row.parts), { kind: row.kind, id: row.author }, isData(routing) ? routing.to : routing);
    return parts ? [{ id: row.id, next: JSON.stringify(parts) }] : [];
  });
  const count = new Set([...channels.ids, ...stored.map(({ id }) => id)]).size;
  if (!count) return;
  return {
    what: `给 ${count} 条旧卡片消息补上发起人和收件人`,
    files: channels.apply,
    ...(stored.length && { database(db: DatabaseSync) {
      const update = db.prepare('UPDATE messages SET parts = ? WHERE id = ?');
      for (const { id, next } of stored) update.run(next, id);
    } }),
  };
};

/**
 * One notice per failed turn became a list kept by member-health, which shows them grouped by member. A notice stays
 * as it is when its turn is no longer the reply's failed end, or when the owner muted what would replace it.
 */
const failedTurns: Step = ({ root, topicsDir }) => {
  const plugin = (...parts: string[]) => join(root, 'plugins', ...parts);
  const notices = list(document(plugin('notices', 'notices.json')));
  const recovery = document(plugin('recovery', 'pending.json'));
  const pending = list(document(plugin('member-health', 'pending.json')));
  const muted = list(document(plugin('notices', 'muted.json'))).filter(isData).flatMap((rule) => text(rule.key) ?? []);
  const known = new Map(pending.filter(isData).map((one) => [one.replyId, one.turnId]));
  const stillFailed = (topicId: string, replyId: string, turnId: string) => {
    const topic = document(join(topicsDir, topicId, 'topic.json')), channel = join(topicsDir, topicId, 'channel.jsonl');
    if (!isData(topic) || topic.archivedAt != null || topic.deletedAt != null || !existsSync(channel)) return false;
    const last = readFileSync(channel, 'utf8').split('\n').filter((line) => line.includes(replyId)).map(parsed).findLast((row) => row?.id === replyId);
    return last?.turnId === turnId && isData(last.terminal) && last.terminal.status === 'failed';
  };
  const moved = new Set<unknown>(), added: Data[] = [];
  for (const notice of notices) {
    if (!isData(notice) || !text(notice.key)?.startsWith('recovery.fail:')) continue;
    const replyId = (notice.key as string).slice('recovery.fail:'.length);
    const retry = list(notice.actions).filter(isData).find((action) => isData(action.body) && text(action.body.turnId));
    const turnId = isData(retry?.body) ? text(retry.body.turnId) : undefined;
    const memberId = isData(notice.from) && notice.from.kind === 'member' ? text(notice.from.id) : undefined;
    const topicId = /^chat-([^/]+)\//.exec(text(notice.open) ?? '')?.[1] ?? /^\/api\/topics\/([^/]+)\//.exec(text(retry?.path) ?? '')?.[1];
    if (!memberId || !turnId || !topicId || muted.some((key) => key === 'member-health:' || key === `member-health:${replyId}`)) continue;
    if (known.has(replyId) ? known.get(replyId) !== turnId : !stillFailed(topicId, replyId, turnId)) continue;
    if (!known.has(replyId)) added.push({ topicId, memberId, replyId, turnId });
    known.set(replyId, turnId);
    moved.add(notice);
  }
  const cooldowns = isData(recovery) && 'cooldowns' in recovery;
  if (!moved.size && !cooldowns) return;
  return {
    what: moved.size ? `把 ${moved.size} 条回合失败通知并入成员异常` : '清掉已停用的限流冷却记录',
    files(files) {
      if (added.length) files.write(plugin('member-health', 'pending.json'), jsonText([...pending, ...added]));
      if (moved.size) files.write(plugin('notices', 'notices.json'), jsonText(notices.filter((notice) => !moved.has(notice))));
      if (cooldowns) {
        const { cooldowns: _, ...rest } = recovery as Data;
        files.write(plugin('recovery', 'pending.json'), jsonText(rest));
      }
    },
  };
};

const NOTICE_GROUPS: Record<string, { title: string; name: string }> = {
  'client-update': { title: '客户端更新', name: 'clientUpdate' }, 'client-setup': { title: '客户端安装与升级', name: 'clientSetup' },
  'plugin-update': { title: '插件更新', name: 'pluginUpdate' }, 'plugin.failed': { title: '插件启动失败', name: 'pluginFailed' },
};

/** A notice's `group` was a bare key, with the group's actions beside it. */
const noticeGroups: Step = ({ root }) => {
  const file = join(root, 'plugins', 'notices', 'notices.json');
  const notices = list(document(file));
  const old = notices.filter((notice) => isData(notice) && (typeof notice.group === 'string' || 'groupActions' in notice)).length;
  if (!old) return;
  const members = new Map(list(document(join(root, 'members.json'))).filter(isData).map((member) => [member.id, text(member.name)]));
  const groupOf = (key: string) => {
    const known = NOTICE_GROUPS[key], id = key.startsWith('member-health:') ? key.slice('member-health:'.length) : undefined;
    if (known) return { key, title: known.title, titleI18n: { key: `host.notice.groups.${known.name}` } };
    if (id === undefined) return { key, title: key };
    const member = members.get(id) ?? id;
    return { key, title: `${member} · 回复失败`, titleI18n: { key: 'member-health.groupTitle', args: { member } } };
  };
  return {
    what: `更新 ${old} 条通知的分组格式`,
    files(files) {
      files.write(file, jsonText(notices.map((notice) => {
        if (!isData(notice)) return notice;
        const { groupActions, ...rest } = notice;
        const group = typeof rest.group === 'string' ? groupOf(rest.group) : rest.group;
        const actions = isData(group) && !list(group.actions).length && list(groupActions).length ? { actions: groupActions } : {};
        return isData(group) ? { ...rest, group: { ...group, ...actions } } : rest;
      })));
    },
  };
};

/** The restart plugin became part of ops. What ops already holds is newer. */
const restartIntoOps: Step = ({ root }) => {
  const from = join(root, 'plugins', 'restart'), to = join(root, 'plugins', 'ops');
  const settings = document(join(from, 'settings.json')), receipt = existsSync(join(from, 'pending.json'));
  if (!isData(settings) && !receipt) return;
  return {
    what: '把重启插件的设置并入运维',
    files(files) {
      if (isData(settings)) {
        const current = document(join(to, 'settings.json'));
        files.write(join(to, 'settings.json'), jsonText({ ...settings, ...(isData(current) ? current : {}) }));
        files.remove(join(from, 'settings.json'));
      }
      if (!receipt) return;
      if (existsSync(join(to, 'pending.json'))) files.remove(join(from, 'pending.json'));
      else files.move(join(from, 'pending.json'), join(to, 'pending.json'));
    },
  };
};

/** Where a reminder comes from was `thread`, and is `fromThread`. */
const reminderThreads: Step = ({ root }) => {
  const file = join(root, 'plugins', 'schedule', 'tasks.json');
  const tasks = list(document(file));
  let count = 0;
  const renamed = (holder: unknown) => {
    if (!isData(holder) || !('thread' in holder)) return holder;
    const { thread, ...rest } = holder;
    count++;
    return text(thread) && !text(rest.fromThread) ? { ...rest, fromThread: thread } : rest;
  };
  const reminder = (call: unknown) => isData(call) && call.op === 'schedule.remind' ? { ...call, args: renamed(call.args) } : call;
  const next = tasks.map((task) => {
    const call = reminder(task);
    if (!isData(call)) return call;
    return { ...call, ...('notify' in call && { notify: renamed(call.notify) }), ...(Array.isArray(call.steps) && { steps: call.steps.map(reminder) }) };
  });
  if (!count) return;
  return { what: `更新 ${count} 处定时提醒的来源楼层`, files: (files) => files.write(file, jsonText(next)) };
};

/** The clients that could have accounts in alpha.7, as their adapters described themselves. */
const CLIENTS: Record<string, { title: string; color: string; methods: Record<string, string> }> = {
  claude: { title: 'Claude Code', color: '#C96A4B', methods: { login: '客户端登录（claude auth login）', token: '长效订阅 Token（claude setup-token）' } },
  codex: { title: 'Codex', color: '#123C34', methods: { login: '客户端登录（codex login）' } },
  agy: { title: 'Gemini', color: '#2B3A8C', methods: { login: 'Antigravity 登录' } },
  kimi: { title: 'Kimi', color: '#2B2140', methods: { login: 'Kimi 登录' } },
};

/** An account keeps how it signs in and what a list shows of it, so that it needs no loaded adapter to be shown. */
const accounts: Step = ({ root }) => {
  const file = join(root, 'plugins', 'keys', 'keys.json');
  const rows = list(document(file));
  let count = 0;
  const next = rows.map((row) => {
    if (!isData(row) || !text(row.id) || !text(row.adapter)) return row;
    const { authMode, ...rest } = row;
    const client = CLIENTS[row.adapter as string];
    // Claude has more than one way to sign in, so an account without one could not be used.
    const method = text(row.method) ?? (authMode === 'token' ? 'token' : row.adapter === 'claude' ? 'login' : undefined);
    const methodName = text(row.methodName) ?? client?.methods[method ?? 'login'];
    if (!('authMode' in row) && text(row.adapterTitle) && text(row.dir) && row.method === method && row.methodName === methodName) return row;
    count++;
    return {
      ...rest, adapterTitle: text(row.adapterTitle) ?? client?.title ?? row.adapter, ...(method && { method }), ...(methodName && { methodName }),
      dir: text(row.dir) ?? join('secrets', 'accounts', row.id as string),
      ...(client && { icon: text(row.icon) ?? `/clients/${row.adapter}.svg`, color: text(row.color) ?? client.color }),
    };
  });
  if (!count) return;
  return { what: `补全 ${count} 个客户端账号的登录方式和显示信息`, files: (files) => files.write(file, jsonText(next)) };
};

/** Notes outside any topic moved from the memory plugin to the root. A host that skipped this began a second file there. */
const globalNotes: Step = ({ root }) => {
  const dir = join(root, 'plugins', 'memory');
  const found = names(dir).filter((name) => /^notes(?:\.archive-.+)?\.jsonl$/.test(name));
  if (!found.length) return;
  return {
    what: '把全局笔记移到数据目录根下',
    files(files) {
      for (const name of found) {
        const from = join(dir, name), to = join(root, name);
        if (!existsSync(to)) { files.move(from, to); continue; }
        const old = readFileSync(from, 'utf8'), current = readFileSync(to, 'utf8');
        if (name === 'notes.jsonl') {
          // Later lines win when the notes are read, so what was written since stays the current version.
          const present = new Set(current.split('\n'));
          const missing = old.split('\n').filter((line) => line && !present.has(line));
          if (missing.length) files.write(to, `${missing.join('\n')}\n${current}`);
          files.remove(from);
        } else if (old === current) files.remove(from);
        else files.move(from, join(root, name.replace('.archive-', '.archive-memory-')));
      }
    },
  };
};

const INDEXES: Record<string, string> = { atlas: 'memory-atlas', 'fts-tree': 'fts-tree' };

/** Search engines of the memory plugin became plugins, one of which is on. */
const memoryEngines: Step = ({ root }) => {
  const dir = join(root, 'plugins', 'memory');
  const settings = document(join(dir, 'settings.json')), host = document(join(root, 'settings.json')), index = document(join(root, 'plugins.json'));
  const disabled = isData(host) ? list(host['plugins.disabled']) : [];
  const installed = new Set<unknown>(['fts-tree', ...(isData(index) ? list(index.installed) : []).filter(isData).map(({ id }) => id)]);
  const engines = Object.values(INDEXES).filter((id) => installed.has(id));
  const next = new Set(disabled.filter((id) => id !== 'memory'));
  if (disabled.includes('memory')) for (const id of engines) next.add(id);
  // An engine switched off by its own name was chosen after the split, and that choice stands.
  else if (isData(settings) && text(settings.engine) && !engines.some((id) => next.has(id))) {
    const chosen = INDEXES[settings.engine as string] ?? '', on = installed.has(chosen) ? chosen : 'fts-tree';
    for (const id of engines) if (id !== on) next.add(id);
  }
  const switched = next.size !== disabled.length || disabled.some((id) => !next.has(id));
  // Only the plugin itself can have built an index at the new place, and it has been kept up to date since.
  const indexes = Object.entries(INDEXES).map(([engine, id]) => ({ from: join(dir, 'engines', engine), to: join(root, 'data', id, 'index') }))
    .filter(({ from, to }) => visible(from).length && !visible(to).length);
  if (!switched && !indexes.length && settings === undefined) return;
  return {
    what: '把记忆检索的设置和索引交给对应插件',
    files(files) {
      if (switched) files.write(join(root, 'settings.json'), jsonText({ ...(host as Data), 'plugins.disabled': [...next] }));
      for (const { from, to } of indexes) {
        if (existsSync(to)) files.setAside(to);
        files.move(from, to);
      }
      if (settings !== undefined) files.remove(join(dir, 'settings.json'));
      files.removeIfEmpty(join(dir, 'engines'));
      files.removeIfEmpty(dir);
    },
  };
};

/** The profiles topic drew itself from a file in its folder. The plugin has a view for it now. */
const profilesView: Step = (data) => {
  const found = topics(data).flatMap((id) => {
    const topicFile = join(data.topicsDir, id, 'topic.json'), viewFile = join(data.topicsDir, id, 'view.json');
    const topic = document(topicFile);
    if (!isData(topic) || topic.plugin !== 'model-profiles') return [];
    const view = isData(topic.view) && topic.view.main === 'topic:local' ? topic.view : undefined;
    const own = document(viewFile);
    const legacy = isData(own) && isData(own.data) && isData(own.data.profiles) && own.data.profiles.file === 'data/profiles.json';
    return view || legacy ? [{ topicFile, viewFile, legacy, next: view && { ...topic, view: { ...view, main: 'model-profiles.board' } } }] : [];
  });
  if (!found.length) return;
  return {
    what: '让模型画像主题使用插件自己的看板',
    files(files) {
      for (const { topicFile, viewFile, legacy, next } of found) {
        if (next) files.write(topicFile, jsonText(next));
        if (legacy) files.remove(viewFile);
      }
    },
  };
};

/** What model profiles are based on moved from one JSON document to a database of the plugin. */
const profileObservations: Step = ({ root }) => {
  const dir = join(root, 'data', 'model-profiles');
  const source = join(dir, 'observations.json'), target = join(dir, 'observations.sqlite');
  if (!existsSync(source)) return;
  const rows = list(document(source)).filter((row): row is Data => isData(row) && !!text(row.id) && !!text(row.source) && typeof row.at === 'number');
  return {
    what: `把 ${rows.length} 条模型观察转入画像数据库`,
    files(files) {
      const built = files.slot(`${target}.new`);
      const db = new DatabaseSync(built);
      try {
        db.exec(`CREATE TABLE observations (id TEXT PRIMARY KEY, source TEXT NOT NULL, at INTEGER NOT NULL, model TEXT, client TEXT, data TEXT NOT NULL);
          CREATE INDEX observations_source ON observations(source); CREATE INDEX observations_at ON observations(at); BEGIN;`);
        const add = db.prepare('INSERT OR REPLACE INTO observations (id, source, at, model, client, data) VALUES (?, ?, ?, ?, ?, ?)');
        for (const row of rows) add.run(row.id as string, row.source as string, row.at as number, text(row.model) ?? null, text(row.client) ?? null, JSON.stringify(row));
        // A host that skipped this has collected newer ones since. Read so that the original, log and all, stays as it is.
        readUntouched(target, (newer) => {
          if (!newer?.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'observations'").get()) return;
          for (const row of newer.prepare('SELECT id, source, at, model, client, data FROM observations').iterate()) {
            add.run(row.id as string, row.source as string, row.at as number, row.model as string | null, row.client as string | null, row.data as string);
          }
        });
        db.exec('COMMIT');
      } finally {
        db.close();
      }
      for (const suffix of ['', '-wal', '-shm']) if (existsSync(target + suffix)) files.setAside(target + suffix);
      files.move(built, target);
      files.remove(source);
    },
  };
};

/** Built-in plugins that shipped in v1; frozen here so removing a built-in later never breaks v0 → v1 migration. */
const V1_BUILTINS = [
  'prompt', 'cards', 'tools', 'ask-choice', 'models', 'host-api', 'storage', 'topic-tools',
  'inbox', 'works', 'annotations', 'plans', 'signals', 'background', 'schedule', 'skills',
  'mcp', 'notes', 'fts-tree', 'handoff', 'keys', 'sessions', 'adapter-codex', 'adapter-claude',
  'adapter-kimi', 'adapter-opencode', 'adapter-agy', 'adapter-acp', 'terminal', 'console',
  'ops', 'recovery', 'turn-budget', 'member-health', 'model-profiles',
] as const;

/**
 * `plugins/<id>/` holds code and `data/<id>/` everything else. Which of the two a directory was is what the install
 * record says: an external plugin has its code there, and beside it the host kept only the settings. A bundled plugin,
 * or one whose code is in `.override/`, kept nothing but data there.
 */
const pluginData: Step = ({ root }) => {
  const plugins = join(root, 'plugins');
  const index = document(join(root, 'plugins.json'));
  const records = new Map((isData(index) ? list(index.installed) : []).filter(isData).map((record) => [record.id, record]));
  const dataOnly = new Set<unknown>(['notices', ...V1_BUILTINS]);
  const moves = names(plugins).filter((id) => isDirectory(join(plugins, id))).flatMap((id) => {
    const record = records.get(id);
    const all = record ? !!record.codeDir : dataOnly.has(id);
    const entries = names(join(plugins, id)).filter((name) => all ? name !== '.override' : name === 'settings.json');
    return entries.length ? [{ id, entries }] : [];
  });
  if (!moves.length) return;
  const merge = (files: FileChanges, from: string, to: string) => {
    if (existsSync(to)) {
      if (isDirectory(from) && isDirectory(to)) {
        for (const name of names(from)) merge(files, join(from, name), join(to, name));
        return files.removeIfEmpty(from);
      }
      log('migrations', `${to} 与 ${from} 同名，保留后者，前者移入备份`);
      files.setAside(to);
    }
    files.move(from, to);
  };
  return {
    what: `把 ${moves.length} 个插件的配置和数据移到 data/`,
    files(files) {
      for (const { id, entries } of moves) {
        for (const name of entries) merge(files, join(plugins, id, name), join(root, 'data', id, name));
      }
      for (const id of names(plugins)) if (isDirectory(join(plugins, id))) files.removeIfEmpty(join(plugins, id));
    },
  };
};

/** Contents first, all read where older hosts wrote them. The directories move last. */
export const steps: readonly Step[] = [
  sealRequests, handoffNotes, turnInputs, shadowMessages, cardPeople,
  failedTurns, noticeGroups, restartIntoOps, reminderThreads, accounts,
  globalNotes, memoryEngines, profilesView, profileObservations,
  pluginData,
];
