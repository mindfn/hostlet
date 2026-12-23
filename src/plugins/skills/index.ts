import { createHash, hash } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  archivePath, ArgsError, array, defaultI18n, HttpError, linkDirectory, ltext, object, Phase, readJson, renamePathSync,
  sourceChoiceOf, sourceChoices, writeJson,
} from 'hostlet/sdk';
import type {
  ExternalPluginContext, Home, Plugin, SkillChange,
  SourceChoice as Choice, SourceConflict, SourceDecisions, Topic,
} from 'hostlet/sdk';
import { INSTALL_BODY_LIMIT, installSource, stageSkill, type InstallSource } from './install.ts';
import { scanStagedSkill } from './safety-scan.ts';

interface Skill {
  name: string;
  description: string;
  file: string;
  tag?: string;
  labels?: string[];
  /** The topic whose own it is; without one it is there for every topic. */
  topicId?: string;
  /** The plugin it comes with; without one, and without a topic, it is the data directory's. */
  plugin?: string;
  pluginTitle?: string;
  /** The same name further away, which this one stands in front of: where that one is. */
  hides?: string;
}

type AvailableSkill = Skill & { enabled: boolean };
type SkillSource = { nearest: AvailableSkill; above: AvailableSkill[] };
type SkillDirectory = { dir: string; topicId?: string; plugin?: string; pluginTitle?: string };
interface InstallArgs {
  source: InstallSource;
  scope?: 'global' | 'topic';
  topicId?: string;
  replace?: boolean;
}
interface SkillConflict extends SourceConflict {
  place: string;
  source: { file: string; label: string; tag?: string };
}

interface ClientEntry {
  path: string;
  directory: boolean;
  link?: string;
  skill?: Skill;
}

/** What each `SKILL.md` said when it was last read: a file that has not been written since is not read again. */
const read = new Map<string, { at: number; skill: Skill; fingerprint: string }>();
function metadata(text: string) {
  const head = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '';
  const field = (key: string) => new RegExp(`^${key}:[ \\t]*(.+)$`, 'm').exec(head)?.[1]?.trim().replace(/^["']|["']$/g, '');
  const tag = field('version');
  const labels = field('labels')?.replace(/^\[|\]$/g, '').split(/[,，]/).map((label) => label.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
  return { name: field('name'), description: field('description') ?? '', ...(tag ? { tag } : {}), ...(labels?.length ? { labels } : {}) };
}

/** Metadata from the frontmatter of a SKILL.md, using the folder name by default. */
function describe(file: string, folder: string): Skill | undefined {
  const info = statSync(file, { throwIfNoEntry: false });
  if (!info?.isFile()) return undefined;
  const actual = realpathSync(file).split(sep);
  if (actual.some((part) => part === '.trash' || part === '.staging' || part.startsWith('.replaced-'))) return undefined;
  const at = info.mtimeMs;
  const known = read.get(file);
  if (known?.at === at) return known.skill;
  const text = readFileSync(file, 'utf8');
  const infoFromFile = metadata(text);
  const skill = { ...infoFromFile, name: infoFromFile.name ?? folder, file };
  read.set(file, { at, skill, fingerprint: hash('sha256', text) });
  return skill;
}

function* skillsIn(dir: string): Iterable<Skill> {
  if (!existsSync(dir)) return;
  for (const folder of readdirSync(dir, { withFileTypes: true })) {
    if (folder.name.startsWith('.') || (!folder.isDirectory() && !folder.isSymbolicLink())) continue;
    const skill = describe(join(dir, folder.name, 'SKILL.md'), folder.name);
    if (skill) yield skill;
  }
}

/** The version follows the visible regular files that are shipped together as one Skill. */
function versionOf(skill: Skill): string {
  const root = dirname(skill.file);
  const files: string[] = [];
  function walk(prefix: string) {
    for (const item of readdirSync(join(root, prefix), { withFileTypes: true })) {
      if (item.name.startsWith('.')) continue;
      const path = prefix ? `${prefix}/${item.name}` : item.name;
      if (item.isDirectory()) walk(path);
      else if (item.isFile()) files.push(path);
    }
  }
  walk('');
  const digest = createHash('sha256');
  for (const file of files.sort()) {
    const content = readFileSync(join(root, file));
    digest.update(JSON.stringify([file, content.length]));
    digest.update(content);
  }
  return `sha256:${digest.digest('hex')}`;
}

/**
 * Skills are folders with a `SKILL.md`, and each belongs to one place: a topic's own `skills/` (there for that
 * topic and the topics under it), the data directory's `skills/` (there for every topic), or a plugin's (there for
 * every topic while the plugin runs; the ones that ship with the host are these). A topic sees what is on its way
 * up, then the data directory's, then the plugins', the nearest first by a name: so one in the data directory is
 * this machine's own version of one that ships. To share one between topics, it is moved to a topic above both.
 * There is one copy of each: where a client looks for skills, in a topic's folder, there are only links to it.
 */
export function skillsPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'skills',
    title: 'Skill',
    about: '每个带 SKILL.md 的文件夹是一个 skill：数据目录 skills/ 下的和插件自带的每个主题都有，某个主题目录 skills/ 下的只有它和它下面的主题有。成员的客户端自己会找的，链接进主题目录；不会找的，会话开头给一份清单，需要时用工具读全文。',
    group: '给成员的工具',
    async start(ctx) {
      const { sender } = ctx.get('members').register(ctx, { name: 'Skill', handle: 'skills', icon: 'layers', color: { primary: '#8e62a2' } });
      const entry = ctx.get('entry');
      const topics = ctx.get('topics');
      const instances = ctx.get('instances');
      // A topic's own skills, its source choices and each client's skill folder (`.claude/skills` → `.claude`) are records, not leftovers.
      ctx.when('works', (works) => works.registerTopicRecords(() => {
        const clientDirs = new Map<string, string[]>();
        for (const { name, adapter } of instances.adapters()) {
          if (!adapter.skillsDir) continue;
          const root = adapter.skillsDir.split('/')[0]!;
          const label = adapter.title || name;
          const owners = clientDirs.get(root);
          if (owners) {
            if (!owners.includes(label)) owners.push(label);
          } else {
            clientDirs.set(root, [label]);
          }
        }
        return [
          { name: 'skills', about: '主题专属 Skill 目录' },
          { name: 'skill-sources.json', about: '同名 Skill 来源选择记录' },
          ...[...clientDirs.entries()].map(([root, labels]) => ({
            name: root,
            about: `${labels.join(' / ')} 客户端 Skill 目录`,
          })),
        ];
      }));
      const changed = (change: SkillChange) => ctx.runtime.emit('skills.changed', change);
      // Plugins' own skill folders, each kept with the plugin that registered it and dropped when it stops.
      const pluginDirs = new Set<SkillDirectory>();
      const registerDir = (dir: SkillDirectory) => {
        pluginDirs.add(dir);
        if (ctx.runtime.ready) changed({ kind: 'sources' });
        return () => { if (pluginDirs.delete(dir) && ctx.runtime.ready) changed({ kind: 'sources' }); };
      };
      ctx.provide('skills', { registerDir: (dir) => registerDir({ dir }) }, ({ name, title }) => ({
        registerDir: (dir) => registerDir({ dir, plugin: name, pluginTitle: title }),
      }));
      ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills', import.meta.url))));
      // Whoever says the Skills changed (this plugin, or a plugin that brings its own), what topics can do changed too.
      ctx.on('skills.changed', () => ctx.runtime.emit('topic.capsChanged', {}));
      const disabledSkills = () => (ext.config.get('disabled') as string[] | undefined) ?? [];
      const setDefaults = (next: Set<string>) => {
        const previous = new Set(disabledSkills());
        const changes = [...new Set([...previous, ...next])].filter((name) => previous.has(name) !== next.has(name));
        if (!changes.length) return;
        ext.config.set('disabled', [...next]);
        for (const name of changes) changed({ name, kind: 'switched', on: !next.has(name) });
      };
      mkdirSync(home.path('skills'), { recursive: true });
      // Where a topic's skills are: its own folder first, then each topic above it, then the data directory's, then what plugins bring.
      const dirs = async (topicId?: string): Promise<SkillDirectory[]> => [
        ...(topicId ? topics.path(topicId).reverse().map((topic) => ({ dir: join(topic.dir, 'skills'), topicId: topic.id })) : []),
        { dir: home.path('skills') },
        ...pluginDirs,
      ];
      /** A topic's own and those above it are on unless a topic says otherwise; the others follow the global switch. */
      const scanDirectories = (locations: SkillDirectory[]) => {
        const off = new Set(disabledSkills());
        const found = new Map<string, SkillSource>();
        for (const { dir, topicId: owner, plugin, pluginTitle } of locations) {
          for (const skill of skillsIn(dir)) {
            const nearer = found.get(skill.name);
            const fingerprint = read.get(skill.file)!.fingerprint;
            const duplicate = !owner && nearer && [nearer.nearest, ...nearer.above]
              .some((copy) => !copy.topicId && read.get(copy.file)!.fingerprint === fingerprint);
            if (duplicate) continue;
            const source = { ...skill, ...(owner ? { topicId: owner } : {}), ...(plugin ? { plugin, pluginTitle } : {}), enabled: !!owner || !off.has(skill.name) };
            if (!nearer) found.set(skill.name, { nearest: source, above: [] });
            else if (!owner || nearer.nearest.topicId !== owner) nearer.above.push(source);
          }
        }
        return [...found.values()].sort((a, b) => a.nearest.name.localeCompare(b.nearest.name));
      };
      const visibleDirs = async (topicId?: string, callerTopic?: string) => (await dirs(topicId))
        .filter(({ plugin }) => topics.pluginEnabled(topicId, plugin) && topics.pluginEnabled(callerTopic, plugin));
      const scan = async (topicId: string) => scanDirectories(await visibleDirs(topicId));
      const from = (s: Skill, topicId?: string) => (s.topicId ? (s.topicId === topicId ? '这个主题自己的' : `来自主题「${topics.get(s.topicId)?.title}」`) : s.plugin ? `插件「${s.pluginTitle ?? s.plugin}」自带的` : '');
      const nearestSkill = ({ nearest, above: [above] }: SkillSource) =>
        above ? { ...nearest, hides: above.topicId ? `主题「${topics.get(above.topicId)?.title}」的` : from(above) || '数据目录的' } : nearest;
      const makeConflict = (kind: SkillConflict['kind'], place: string, localPath: string, skill: Skill): SkillConflict => {
        const source = { file: skill.file, label: from(skill) || '数据目录', ...(skill.tag ? { tag: skill.tag } : {}) };
        const upstreamVersion = versionOf(skill);
        const args = {
          name: skill.name, localPath, upstreamLabel: source.label, upstreamFile: source.file,
          version: [source.tag, upstreamVersion.slice(0, 19)].filter(Boolean).join(' · '),
        };
        return {
          key: `${place}:${skill.name}`, kind, place, localPath, name: skill.name, source,
          upstream: source.file, upstreamVersion,
          choices: kind === 'topic' ? ['keep-local', 'use-upstream'] : ['keep-local'],
          title: ltext('host.notice.skills.sourceTitle', { name: skill.name }),
          body: ltext(kind === 'topic' ? 'host.notice.skills.sourceDetails' : 'host.notice.skills.nativeDetails', args),
        };
      };
      const forTopic = (topic: Topic, sources: SkillSource[]) => {
        const decisions = choices(topic);
        const conflicts: SkillConflict[] = [];
        const followed = new Map<string, string>();
        const all = sources.map((source) => {
          const { nearest, above: [above] } = source;
          if (nearest.topicId === topic.id && above) {
            const conflict = makeConflict('topic', 'skills', dirname(nearest.file), above);
            conflicts.push(conflict);
            if (sourceChoiceOf(conflict, decisions) === 'use-upstream') {
              followed.set(above.name, conflict.upstreamVersion);
              return above;
            }
          }
          return nearestSkill(source);
        });
        const active = all.filter((skill) => topics.uses(topic.id, `skill:${skill.name}`, skill.enabled));
        return { all, active, conflicts, followed, decisions };
      };
      ctx.use({
        phase: Phase.TOPIC_CAPS,
        order: -30,   /* first on the topic page: skills are what is switched most */
        async handle(capsCtx) {
          const topic = topics.get(capsCtx.topicId);
          if (!topic || topic.deletedAt) return;
          const locations = await dirs(capsCtx.topicId);
          const available = scanDirectories(locations.filter(({ plugin }) => topics.pluginEnabled(capsCtx.topicId, plugin)));
          const availableNames = new Set(available.map(({ nearest }) => nearest.name));
          const blocked = scanDirectories(locations).filter(({ nearest }) => !availableNames.has(nearest.name));
          capsCtx.addCaps([...forTopic(topic, available).all, ...forTopic(topic, blocked).all].map((s) => ({
            id: `skill:${s.name}`, title: s.name, group: 'Skill', default: s.enabled,
            about: [from(s, capsCtx.topicId), s.hides ? `盖住了${s.hides}同名的那个` : ''].filter(Boolean).reduce((text, more) => `${text}（${more}）`, s.description),
            ...(s.labels ? { labels: s.labels } : {}),
            ...(!topics.pluginEnabled(capsCtx.topicId, s.plugin) ? {
              blockedByPlugin: true,
              enable: { op: 'topics.cap_set', args: { id: `plugin:${s.plugin}`, on: true } },
            } : {}),
          })));
        },
        get: () => ({
          title: '本主题可见的 Skill 开关清单',
          when: '查询主题可用能力时',
        }),
      });
      const placeOf = (adapter: string) => instances.adapters().find((a) => a.name === adapter)?.adapter.skillsDir;
      const clientEntries = (topic: Topic, place: string) => {
        const dir = resolve(topic.dir, place);
        const parts = relative(topic.dir, dir).split(sep);
        if (!parts[0] || parts[0] === '..') return;
        // A client can look through its own symlink. Hostlet only writes inside the topic.
        let at = topic.dir;
        const writable = parts.every((part) => {
          at = join(at, part);
          return !lstatSync(at, { throwIfNoEntry: false })?.isSymbolicLink();
        });
        const entries = new Map<string, ClientEntry>();
        const info = statSync(dir, { throwIfNoEntry: false });
        if (info?.isDirectory()) {
          for (const item of readdirSync(dir, { withFileTypes: true })) {
            const path = join(dir, item.name);
            const directory = item.isDirectory() && !item.name.startsWith('.');
            entries.set(item.name, {
              path, directory,
              link: item.isSymbolicLink() ? resolve(dir, readlinkSync(path)) : undefined,
              skill: directory ? describe(join(path, 'SKILL.md'), item.name) : undefined,
            });
          }
        }
        return { dir, entries, writable: writable && (!info || info.isDirectory()) };
      };
      const localFor = (entries: Map<string, ClientEntry>, name: string, upstream?: Skill) => {
        const exact = entries.get(name);
        if (exact?.skill) return exact;
        const alias = [...entries.values()].find(({ skill }) => skill?.name === name);
        if (alias) return alias;
        const atLink = upstream && entries.get(basename(dirname(upstream.file)));
        return atLink?.directory ? atLink : undefined;
      };
      const links = (topic: Topic, place: string, active: AvailableSkill[]) => {
        const local = clientEntries(topic, place);
        if (!local) return;
        const { dir, entries, writable } = local;
        const wanted = new Map<string, string>();
        const conflicts: SkillConflict[] = [];
        for (const skill of active) {
          const occupied = localFor(entries, skill.name, skill);
          if (occupied) {
            conflicts.push(makeConflict('native', place, occupied.path, skill));
          } else {
            const folder = dirname(skill.file);
            const name = basename(folder), entry = entries.get(name);
            if ((!entry || entry.link) && !wanted.has(name)) wanted.set(name, resolve(folder));
          }
        }
        return {
          dir, entries, conflicts,
          drop: writable ? [...entries].filter(([name, { link }]) => link && wanted.get(name) !== link).map(([name]) => name) : [],
          add: writable ? [...wanted].filter(([name, path]) => entries.get(name)?.link !== path) : [],
        };
      };
      const text = async (topic: Topic, name: string, place?: string) => {
        const { active, all } = forTopic(topic, await scan(topic.id));
        const skill = active.find((s) => s.name === name);
        const entries = place && clientEntries(topic, place)?.entries;
        const local = entries ? localFor(entries, name, skill)?.skill : undefined;
        if (local && topics.uses(topic.id, `skill:${name}`, true) && topics.uses(topic.id, `skill:${local.name}`, true)) {
          return readFileSync(local.file, 'utf8');
        }
        if (!skill) {
          const unavailable = all.find((s) => s.name === name)
            ?? forTopic(topic, scanDirectories(await dirs(topic.id))).all.find((s) => s.name === name);
          if (unavailable) {
            const enableId = topics.pluginEnabled(topic.id, unavailable.plugin) ? `skill:${name}` : `plugin:${unavailable.plugin}`;
            throw new Error(`Skill ${name} 已安装但本主题未启用，调 topics.cap_set({ id: "${enableId}", on: true }) 可启用`);
          }
          throw new Error(`没有叫 ${name} 的 skill`);
        }
        if (local) throw new Error(`没有叫 ${name} 的 skill`);
        return readFileSync(skill.file, 'utf8');
      };

      const choiceFile = (topic: Topic) => join(topic.dir, 'skill-sources.json');
      const choices = (topic: Topic) => readJson<SourceDecisions>(choiceFile(topic), {});
      const storeChoices = (topic: Topic, decisions: SourceDecisions) => {
        const file = choiceFile(topic);
        const current = lstatSync(file, { throwIfNoEntry: false });
        if (Object.keys(decisions).length) {
          if (current?.isSymbolicLink()) throw new HttpError(409, 'Skill 来源选择需要保存在主题自己的文件里');
          writeJson(file, decisions);
        } else if (current) unlinkSync(file);
      };
      const nativeConflicts = (topic: Topic, selection: ReturnType<typeof forTopic>) => {
        const places = new Set(instances.adapters().flatMap(({ adapter }) => adapter.skillsDir ? [adapter.skillsDir] : []));
        const present = [...places].filter((place) => statSync(join(topic.dir, place), { throwIfNoEntry: false })?.isDirectory());
        return present.flatMap((place) => links(topic, place, selection.active)?.conflicts ?? []);
      };
      const readSources = async (topic: Topic) => {
        const selection = forTopic(topic, await scan(topic.id));
        return { conflicts: [...selection.conflicts, ...nativeConflicts(topic, selection)], decisions: selection.decisions };
      };
      const sources = sourceChoices(ctx, {
        sender,
        label: 'Skill',
        read: readSources,
        store: storeChoices,
        chosen: (topic, conflict, choice) => changed({ name: conflict.name, topicId: topic.id, kind: 'selected', place: conflict.place, choice }),
      });
      const inspectSkills = async (topic: Topic, place?: string) => {
        const selection = forTopic(topic, await scan(topic.id));
        const { active, conflicts, followed, decisions } = selection;
        const plan = place ? links(topic, place, active) : undefined;
        const blocked = new Map((plan?.conflicts ?? []).map((c) => [c.name, c.localPath]));
        const files = [...(plan?.entries.values() ?? [])].flatMap(({ skill }) => skill ? [[skill.file, hash('sha256', readFileSync(skill.file))]] : []);
        const sources = active.map((skill) => blocked.has(skill.name)
          ? [skill.name, blocked.get(skill.name)]
          : [skill.name, skill.file, followed.get(skill.name)]);
        const pendingLinks = Boolean(plan?.add.length || plan?.drop.length);
        const signature = files.length || sources.length || pendingLinks
          ? hash('sha256', JSON.stringify([files, sources, pendingLinks]))
          : undefined;
        return { active, conflicts, decisions, plan, signature };
      };
      const openingText = (on: Skill[]) => on.length ? {
        section: 'topic' as const, title: '可以用的 skill（要用哪个，先用 hostlet 的 skill_read 读它的全文再照着做；后续新增可用 skills.list 查看）',
        lines: on.map((s) => `- ${s.name}：${s.description}`), more: '用 host_invoke 调 skills.list 查看',
      } : undefined;
      ctx.use({
        phase: Phase.TOPIC_CONTEXT,
        order: 30,
        async handle(topicCtx) {
          if (!topicCtx.opening || !topicCtx.member || placeOf(topicCtx.member.adapter)) return;
          const topic = topics.get(topicCtx.topicId);
          if (!topic || topic.deletedAt) return;
          const { active } = await inspectSkills(topic);
          const block = openingText(active);
          if (block) topicCtx.appendBlock(block);
        },
        get: () => ({
          title: '未声明客户端原生 Skill 目录时，在开场主题上下文提供可用 Skill 清单',
          when: '新会话首轮（纯只读）',
        }),
      });
      ctx.use({
        phase: Phase.SESSION_INPUT,
        async handle(sessionCtx) {
          const place = placeOf(sessionCtx.member.adapter);
          if (!place) return;
          const topic = topics.get(sessionCtx.topicId);
          if (!topic || topic.deletedAt) return;
          const { signature } = await inspectSkills(topic, place);
          if (signature) sessionCtx.addFingerprint('tools', signature);
        },
        get: () => ({
          title: '客户端原生 Skill 来源、版本与目录链接状态的只读指纹',
          when: '适配器声明原生 Skill 目录时（纯只读，参与 tools 维度刷新）',
        }),
      });
      ctx.use({
        phase: Phase.SESSION_PREPARE,
        async handle(sessionCtx) {
          const place = placeOf(sessionCtx.member.adapter);
          const topic = topics.get(sessionCtx.topicId);
          if (!topic || topic.deletedAt) return;
          const { plan } = await inspectSkills(topic, place);
          await sources.refresh(topic);
          if (place && plan) {
            try {
              for (const name of plan.drop) unlinkSync(join(plan.dir, name));
              if (plan.add.length) mkdirSync(plan.dir, { recursive: true });
              for (const [name, source] of plan.add) linkDirectory(source, join(plan.dir, name));
            } catch (problem) {
              ctx.runtime.onError('skills: linking into the topic folder', problem);
            }
          }
        },
        get: () => ({
          title: '同步客户端原生 Skill 目录符号链接并核对同名来源卡',
          when: '仅在真正拉起或重启实例前执行，只写主题目录',
        }),
      });
      ctx.use({
        phase: Phase.TURN_INIT,
        order: -50,
        async handle(turnCtx) {
          if (turnCtx.append) return;
          const topic = topics.get(turnCtx.topicId);
          if (!topic || topic.deletedAt) return;
          await sources.refresh(topic);
        },
        get: () => ({
          title: '核对被本地覆盖的上游 Skill 同名版本卡',
          when: '主题开始新回合时（不改变回合文本，不碰工作目录软链）',
        }),
      });
      ctx.when('tools', (tools) => tools.register('hostlet', {
        name: 'skill_read',
        plugin: 'skills',
        description: '读一个 skill 的全文。名字用开场清单里的，或先用 skills.list 查看。',
        input: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'], additionalProperties: false },
        run: ({ name }, { topicId, member }) => text(needTopic(topicId), String(name), placeOf(member.adapter)),
      }));

      ctx.effect(entry.group('skills', 'Skill 的安装、来源、正文和默认开关'));
      const name = { type: 'string' as const, description: 'skill 的名字' };
      const id = { type: 'string' as const, description: '主题编号' };
      const needTopic = (id: string) => {
        const topic = topics.get(id);
        if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个主题');
        return topic;
      };
      const locationOf = ({ file, topicId, plugin, pluginTitle }: Skill, own?: string) => {
        if (topicId) return topicId === own
          ? { origin: 'custom', layer: 'topic', source: '当前主题', file, topicId } as const
          : { origin: 'custom', layer: 'ancestor', source: `上级主题「${topics.get(topicId)?.title}」`, file, topicId } as const;
        if (plugin) return { origin: 'builtin', layer: 'plugin', source: `插件「${pluginTitle ?? plugin}」`, file, plugin } as const;
        return { origin: 'custom', layer: 'global', source: '全局目录', file } as const;
      };
      const withLocations = (skill: AvailableSkill, shadowed: Skill[], own?: string) => ({
        ...skill, ...locationOf(skill, own),
        ...(shadowed.length ? { shadowed: shadowed.map((copy) => locationOf(copy, own)) } : {}),
      });
      const listSkills = (locations: SkillDirectory[], topic?: Topic) => {
        const sources = scanDirectories(locations);
        const selected = topic ? forTopic(topic, sources).all : sources.map(nearestSkill);
        return selected.map((skill, i) => {
          const { nearest, above } = sources[i]!;
          const shadowed = skill.file === nearest.file ? above : above.slice(1);
          const enabled = topic ? topics.uses(topic.id, `skill:${skill.name}`, skill.enabled) : skill.enabled;
          return withLocations({ ...skill, enabled }, shadowed, topic?.id);
        });
      };
      ctx.effect(entry.op({
        name: 'skills.conflicts', about: '查看这个主题的 Skill 来源冲突、上游版本和选择。',
        input: object({ id }, ['id']), http: ['GET', '/api/topics/:id/skills/conflicts'], agent: true, topic: 'id',
        async run({ id }: { id: string }, caller) {
          const state = await sources.refresh(needTopic(id));   /* asking settles the topic's cards and stale choices */
          return caller.member ? conflictRows(state) : (await conflictViews.read(id))[0];
        },
      }));
      /* What the console shows is read as it stands; only a query settles the cards. */
      const topicConflicts = async (id: string) => conflictRows(await sources.read(needTopic(id)));
      function conflictRows(state: Awaited<ReturnType<typeof sources.read>>) {
          return state.conflicts.map((conflict) => ({
            kind: conflict.kind,
            place: conflict.place,
            name: conflict.name,
            localPath: conflict.localPath,
            upstream: conflict.source,
            upstreamVersion: conflict.upstreamVersion,
            choice: sourceChoiceOf(conflict, state.decisions),
            text: defaultI18n.render(conflict.body),
            availableChoices: conflict.choices,
          }));
      }
      ctx.effect(entry.op({
        name: 'skills.conflict', about: '选择保留本地 Skill、改用上游或清除选择。',
        input: object({ id, name, place: { type: 'string' }, choice: { type: ['string', 'null'], enum: ['keep-local', 'use-upstream', null] }, upstreamVersion: { type: 'string', description: '来源卡中显示的上游版本' } }, ['id', 'name', 'place', 'choice']),
        http: ['POST', '/api/topics/:id/skills/conflict'], agent: true, topic: 'id',
        async run({ id, name, place, choice, upstreamVersion }: { id: string; name: string; place: string; choice: Choice | null; upstreamVersion?: string }) {
          await sources.choose(needTopic(id), `${place}:${name}`, choice, upstreamVersion);
        },
      }));
      ctx.on('topic.updated', ({ topic, capsChanged }) => {
        for (const { id, on } of capsChanged ?? []) {
          if (id.startsWith('skill:')) changed({ name: id.slice('skill:'.length), topicId: topic.id, kind: 'overridden', on });
        }
      });
      ctx.effect(entry.op({
        name: 'skills.list', about: '查看 Skill 的来源层级、覆盖关系、简介和启用状态。人在控制台默认查看全局。',
        input: object({ topicId: id }), http: ['GET', '/api/skills'], agent: true, topic: 'topicId', reach: 'any',
        async run({ topicId }: { topicId?: string }, caller) {
          return caller.member ? skillsView(topicId, caller.topicId) : (await skillViews.read(topicId ?? ''))[0];
        },
      }));
      async function skillsView(topicId?: string, memberTopicId?: string) {
        const locations = await visibleDirs(topicId, memberTopicId);
        const topic = topicId !== undefined ? needTopic(topicId) : undefined;
        return { dirs: locations.map(({ dir }) => dir), skills: listSkills(locations, topic) };
      }
      /* The console's skill list (per topic, '' for the global list) and each topic's conflicts are pushed as they are
         read: a skill, a source, a switch, a plugin or a topic changing pushes them again. */
      const push = ctx.get('push');
      /* A topic gone (in the trash or removed) shows nothing. */
      const topicGone = (id: string | undefined) => { const topic = id ? topics.get(id) : undefined; return !!id && (!topic || topic.deletedAt !== null); };
      const skillViews = push.scoped('skills', { list: async (scope) => topicGone(scope || undefined) ? [] : [await skillsView(scope || undefined)] });
      const conflictViews = push.scoped('skills.conflicts', { list: async (topicId) => topicGone(topicId) ? [] : [await topicConflicts(topicId)] });
      for (const event of ['skills.changed', 'plugin.changed', 'topic.updated'] as const) ctx.on(event, () => { skillViews.sync(); conflictViews.sync(); });
      ctx.effect(entry.op({
        name: 'skills.get', about: '查看一个全局 skill 的正文和来源。',
        input: object({ name }, ['name']),
        http: ['GET', '/api/skills/:name'], agent: true,
        async run({ name }: { name: string }, caller) {
          const skill = listSkills(await visibleDirs(undefined, caller.member ? caller.topicId : undefined)).find((s) => s.name === name);
          if (!skill) throw new HttpError(404, '没有这个 skill');
          return { ...skill, text: readFileSync(skill.file, 'utf8') };
        },
      }));
      ctx.effect(entry.op({
        name: 'skills.install', about: '从本地目录、链接或上传文件安装 Skill。安装前扫描内容，覆盖同名来源须确认。',
        input: object({
          source: installSource,
          scope: { type: 'string', enum: ['global', 'topic'], description: '安装范围。成员须先向用户确认后显式填写' },
          topicId: id,
          replace: { type: 'boolean', description: '用户确认覆盖同名 Skill 后填 true' },
        }, ['source']),
        http: ['POST', '/api/skills/install'], agent: 'approve', topic: 'topicId', reach: 'below', maxBody: INSTALL_BODY_LIMIT,
        approval({ source, scope, topicId, replace }: InstallArgs) {
          if (!scope) throw new ArgsError('请先问用户装到全局，还是装到当前主题及子主题，再填写 scope');
          const target = source.kind === 'directory' ? source.path : source.kind === 'url' ? source.url
            : source.filename ?? source.files?.map(({ path }) => path).join('、');
          return {
            title: '安装 Skill', target,
            impact: scope === 'global' ? '安装到全局目录，适用于所有主题' : `安装到主题「${topics.get(topicId!)?.title ?? topicId}」及其子主题`,
            risk: replace ? '会替换目标层的同名 Skill，并盖过更远层的同名来源' : undefined,
          };
        },
        async run({ source, scope = 'global', topicId, replace }: InstallArgs) {
          if (scope === 'topic' && !topicId) throw new ArgsError('装到主题时需要提供 topicId');
          const targetId = scope === 'topic' ? topicId : undefined;
          const stage = home.storage.temporary('skill-install');
          let release = true;
          try {
            const candidate = join(stage.path, 'candidate');
            mkdirSync(candidate);
            await stageSkill(source, candidate);
            const file = join(candidate, 'SKILL.md');
            if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new HttpError(400, 'Skill 目录须包含 SKILL.md');
            const { name, ...detail } = metadata(readFileSync(file, 'utf8'));
            const invalidName = () => new HttpError(400, 'SKILL.md 需要声明有效的 name');
            if (!name?.trim() || name.startsWith('.') || name.includes('/')) throw invalidName();
            archivePath(name, invalidName);
            const { filesScanned, findings } = scanStagedSkill(candidate);
            const high = findings.filter(({ severity }) => severity === 'high');
            if (high.length) {
              const lines = high.map(({ file, line, rule, detail }) => `${file}:${line} [${rule}] ${detail}`);
              throw new HttpError(400, `Skill 安装扫描发现高危内容\n${lines.join('\n')}`);
            }

            // Check conflicts after staging. The final check and renames share a synchronous step.
            const [target, ...upstream] = await dirs(targetId);
            const topic = targetId ? needTopic(targetId) : undefined;
            if (topic && topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
            const root = target!.dir;
            const info = lstatSync(root, { throwIfNoEntry: false });
            if ((topic && !lstatSync(topic.dir, { throwIfNoEntry: false })?.isDirectory()) || (info && !info.isDirectory())) {
              throw new HttpError(400, 'Skill 安装位置需要是实际目录');
            }
            const targetDir = join(root, name);
            const replaced = [...skillsIn(root)].filter((skill) => skill.name === name).map((skill) => dirname(skill.file));
            const shadowed = upstream.flatMap(({ dir, ...location }) =>
              [...skillsIn(dir)].filter((skill) => skill.name === name).map((skill) => ({ ...skill, ...location })));
            if (!replace && (replaced.length || shadowed.length)) {
              const targetSource = locationOf({ name, ...detail, file: join(targetDir, 'SKILL.md'), topicId: targetId }, targetId).source;
              const sources = [
                ...replaced.map((dir) => `替换${targetSource}的 ${dir}`),
                ...shadowed.map((skill) => `覆盖${locationOf(skill, targetId).source}的 ${skill.file}`),
              ];
              throw new HttpError(409, `安装「${name}」会${sources.join('、')}。确认后请传 replace: true`);
            }

            mkdirSync(root, { recursive: true });
            const moved: { from: string; backup: string }[] = [];
            try {
              for (const [index, from] of replaced.entries()) {
                const backup = join(stage.path, `before-${index}`);
                renamePathSync(from, backup);
                moved.push({ from, backup });
              }
              renamePathSync(candidate, targetDir);
            } catch (error) {
              release = false; // Keep backups until their original paths have been restored.
              for (const { from, backup } of moved.reverse()) renamePathSync(backup, from);
              release = true;
              throw error;
            }

            const installedFile = join(targetDir, 'SKILL.md');
            for (const dir of replaced) read.delete(join(dir, 'SKILL.md'));
            read.delete(installedFile);
            const defaultsToOn = !!topic || !disabledSkills().includes(name);
            const enabled = topic ? topics.uses(topic.id, `skill:${name}`, defaultsToOn) : defaultsToOn;
            const skill = withLocations({ name, ...detail, file: installedFile, ...(targetId ? { topicId: targetId } : {}), enabled }, shadowed, targetId);
            changed({ name, kind: 'installed', ...(targetId ? { topicId: targetId } : {}) });
            return { skill, scope, targetDir, replaced, shadowed: skill.shadowed ?? [], scan: { filesScanned, warnings: findings.filter(({ severity }) => severity === 'warn') } };
          } finally {
            if (release) stage.release();
          }
        },
      }));
      ctx.effect(entry.op({
        name: 'skills.defaults_set', about: '从配置表单更新全局默认停用的 Skill。',
        input: object({ disabled: array({ type: 'string' }) }, ['disabled']),
        http: ['PUT', '/api/skills/defaults'], run: ({ disabled }) => setDefaults(new Set(disabled)),
      }));
      ctx.effect(entry.op({
        name: 'skills.switch', about: '改一个全局 skill 的默认启用状态。',
        input: object({ name, action: { type: 'string', enum: ['enable', 'disable'] } }, ['name', 'action']),
        http: ['POST', '/api/skills/:name/:action'], agent: 'approve',
        approval: ({ name, action }) => ({ title: action === 'disable' ? '默认停用 Skill' : '默认启用 Skill', target: name }),
        run({ name, action }: { name: string; action: 'enable' | 'disable' }) {
          const off = new Set(disabledSkills());
          const on = action === 'enable';
          if (on) off.delete(name); else off.add(name);
          setDefaults(off);
        },
      }));
    },
  };
}

export default skillsPlugin;
