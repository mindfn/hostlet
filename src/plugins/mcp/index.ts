import { hash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { commandLine, commandText } from '@hostlet/adapter-kit';
import { ArgsError, errorText, HttpError, ltext, object, readJson, sourceChoiceOf, sourceChoices, writeDocuments, writeJson } from 'hostlet/sdk';
import type {
  Caller, Home, McpChange, McpServer, Plugin, SourceChoice as Choice, SourceConflict, SourceDecisions, Topic,
} from 'hostlet/sdk';
import { callTool, listTools, type ExternalTool, type McpCredentials } from './client.ts';

/** An MCP server the owner added. What it is lives in `plugins/mcp/mcp.json` (or a topic's `mcp.json`); the values of its env and headers live under `secrets/`. */
interface Saved {
  name: string;
  /** What it is for, in the owner's words. */
  description?: string;
  enabled: boolean;
  url?: string;
  command?: string;
  args?: string[];
  env?: string[];
  headers?: string[];
}
type Secrets = Record<string, McpCredentials>;
type ManagedSource = { kind: 'topic' | 'ancestor' | 'global'; path: string; topicId?: string; server: Saved };
type NativeSource = { kind: 'native'; path: string; definition: Record<string, unknown> };
type Source = ManagedSource | NativeSource;
interface Sources {
  name: string;
  local?: ManagedSource | NativeSource;
  upstream?: ManagedSource;
  upstreamVersion?: string;
  effective: Source;
  choice: Choice | null;
  on: boolean;
}
interface SaveInput { name: string; target?: string; description?: string | null; env?: string; toggle?: boolean; }
interface CallInput {
  name: string;
  tool: string;
  arguments?: Record<string, unknown>;
  topicId?: string;
  timeoutMs?: number;
}

const validName = (name: string) => /^[a-zA-Z0-9_-]+$/.test(name);
const targetOf = (s: Saved) => s.url ?? commandText([s.command ?? '', ...(s.args ?? [])]);
const orderedPairs = (values: Record<string, string> = {}) => Object.keys(values).sort().map((key) => [key, values[key]]);

function stdioTarget(text: string) {
  const [command, ...args] = commandLine(text, '');
  if (!command) throw new HttpError(400, '启动命令需要包含程序名或路径');
  return { command, args };
}

const pairs = (text = ''): Record<string, string> =>
  Object.fromEntries(text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).map((line) => {
    const at = line.indexOf('=');
    if (at <= 0) throw new HttpError(400, '环境变量和请求头要逐行写成 名字=值');
    return [line.slice(0, at).trim(), line.slice(at + 1).trim()];
  }));

/**
 * MCP servers from outside the host: the owner lists them once and every member's CLI is handed the ones that are
 * switched on when its instance starts. The host does not connect to them itself.
 */
export function mcpPlugin(home: Home): Plugin {
  return {
    name: 'mcp',
    title: '外部 MCP 服务',
    about: '你加进来的 MCP 服务，实例启动时交给成员的 CLI 去连。',
    group: '给成员的工具',
    needs: ['entry', 'tools', 'topics', 'members', 'cards', 'push'],
    start(ctx) {
      ctx.hook('topic.records', () => '.mcp.json');
      const { sender } = ctx.get('members').register(ctx, { name: '外部 MCP 服务', handle: 'mcp', icon: 'net', color: { primary: '#687889' } });
      const entry = ctx.get('entry');
      const tools = ctx.get('tools');
      const topics = ctx.get('topics');
      ctx.effect(ctx.get('push').forward('mcp.changed'));
      const changed = (change: McpChange) => ctx.runtime.emit('mcp.changed', change);
      const secretsFile = home.path('secrets', 'mcp.json');
      const doc = (topic?: Topic, filename = 'mcp.json') => topic ? join(topic.dir, filename) : home.path('plugins', 'mcp', filename);
      const list = (topic?: Topic) => readJson<Saved[]>(doc(topic), []);
      const writeDoc = (topic: Topic | undefined, name: string, value: unknown) => {
        const path = doc(topic, name);
        if (topic && lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
          throw new HttpError(409, 'MCP 配置和来源选择需要保存在主题自己的文件里');
        }
        writeJson(path, value);
      };
      const topicPrefix = (id: string) => `topic:${id}:`;
      const secretKey = (name: string, id?: string) => id ? topicPrefix(id) + name : name;
      const secrets = (): Secrets => (existsSync(secretsFile) ? JSON.parse(readFileSync(secretsFile, 'utf8')) as Secrets : {});
      const versionOf = ({ server, topicId }: ManagedSource, kept: Secrets) => {
        const { url, command, args, enabled } = server;
        const credentials = kept[secretKey(server.name, topicId)];
        return `sha256:${hash('sha256', JSON.stringify([url, command, args ?? [], enabled, orderedPairs(credentials?.headers), orderedPairs(credentials?.env)]))}`;
      };
      const writeSecrets = (all: Secrets) => {
        writeDocuments(home, [{ path: secretsFile, value: all, mode: 0o600 }]);
      };

      const dropSecrets = (matches: (key: string) => boolean, kept = secrets()) => {
        const keys = Object.keys(kept).filter(matches);
        if (keys.length) {
          for (const key of keys) delete kept[key];
          writeSecrets(kept);
        }
        return kept;
      };
      const activeTopics = new Set(topics.list().map((topic) => topic.id));
      dropSecrets((key) => key.startsWith('topic:') && !activeTopics.has(key.split(':')[1]!));
      // Reserve the distributed service names even when their registrars are switched off.
      const platformNames = () => new Set(['hostlet', 'plans', ...tools.servers().map((s) => s.server)]);
      const managed = (server: Saved, topic: Topic | undefined, kind: ManagedSource['kind']): ManagedSource =>
        ({ kind, path: doc(topic), topicId: topic?.id, server });
      const choiceDoc = (topic: Topic) => doc(topic, 'mcp-sources.json');
      const storeChoices = (topic: Topic, decisions: SourceDecisions) => {
        if (Object.keys(decisions).length) writeDoc(topic, 'mcp-sources.json', decisions);
        else if (lstatSync(choiceDoc(topic), { throwIfNoEntry: false })) unlinkSync(choiceDoc(topic));
      };
      const readNative = (topic: Topic) => {
        const path = join(topic.dir, '.mcp.json');
        const entries = new Map<string, NativeSource>();
        if (!existsSync(path)) return { entries };
        try {
          const data = JSON.parse(readFileSync(path, 'utf8'));
          const servers = data?.mcpServers ?? {};
          if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return { entries, warning: `无法读取 ${path} 的 mcpServers 对象` };
          for (const [name, definition] of Object.entries(servers)) {
            if (!definition || typeof definition !== 'object' || Array.isArray(definition)) continue;
            const native = definition as Record<string, unknown>;
            if (typeof native.url === 'string' || typeof native.command === 'string') entries.set(name, { kind: 'native', path, definition: native });
          }
          return { entries };
        } catch {
          return { entries, warning: `无法读取 ${path} 的 JSON` };
        }
      };
      const sourceLabel = (source: Source) => ({ topic: '本主题', ancestor: '上级主题', global: '全局', native: '客户端原生' }[source.kind]);
      const sourceInfo = (source: Source) => {
        if (source.kind !== 'native') {
          const { description, headers, env } = source.server;
          return { kind: source.kind, path: source.path, topicId: source.topicId, target: targetOf(source.server), description,
            ...(headers?.length && { headers }), ...(env?.length && { env }) };
        }
        const { url, command } = source.definition;
        const parsed = typeof url === 'string' && URL.canParse(url) ? new URL(url) : undefined;
        const target = parsed ? parsed.origin + parsed.pathname
          : typeof command === 'string' ? command : '客户端配置';
        return { kind: source.kind, path: source.path, target };
      };
      const describeSource = (source: Source) => {
        const { path, target } = sourceInfo(source);
        return `${sourceLabel(source)} ${path}（${target}）`;
      };
      const describeVersion = (version?: string) => version ? `\n上游版本 ${version.slice(0, 19)}` : '';
      const mcpConflict = (name: string, local: ManagedSource | NativeSource, upstream: ManagedSource, upstreamVersion: string): SourceConflict => ({
        key: name,
        kind: local.kind === 'native' ? 'native' : 'topic',
        name,
        localPath: local.path,
        upstream: upstream.path,
        upstreamVersion,
        choices: ['keep-local', 'use-upstream'],
        title: ltext('host.notice.mcp.sourceTitle', { name }),
        body: ltext('host.notice.mcp.sourceDetails', {
          local: describeSource(local), upstream: describeSource(upstream), version: upstreamVersion.slice(0, 19),
        }),
      });
      const sourcesFor = (topic: Topic) => {
        const platform = platformNames();
        const above = new Map<string, ManagedSource>();
        for (const parent of [...topics.path(topic.id).slice(0, -1).reverse(), undefined]) {
          for (const server of list(parent)) if (validName(server.name) && !platform.has(server.name) && !above.has(server.name)) {
            above.set(server.name, managed(server, parent, parent ? 'ancestor' : 'global'));
          }
        }
        const own = new Map(list(topic).filter((s) => validName(s.name) && !platform.has(s.name)).map((s) => [s.name, managed(s, topic, 'topic')]));
        const { entries: native, warning } = readNative(topic);
        const decisions = readJson<SourceDecisions>(choiceDoc(topic), {});
        const kept = secrets();
        const sources: Sources[] = [];
        for (const name of new Set([...own.keys(), ...above.keys()])) {
          const upstream = above.get(name);
          const local = own.get(name) ?? (upstream && native.get(name));
          const upstreamVersion = local && upstream ? versionOf(upstream, kept) : undefined;
          const conflict = local && upstream && upstreamVersion ? mcpConflict(name, local, upstream, upstreamVersion) : undefined;
          const choice = conflict ? sourceChoiceOf(conflict, decisions) : null;
          const effective = (choice === 'use-upstream' ? upstream : local ?? upstream)!;
          const on = topics.uses(topic.id, `mcp:${name}`, effective.kind === 'native' ? upstream!.server.enabled : effective.server.enabled);
          sources.push({ name, local, upstream, upstreamVersion, effective, choice, on });
        }
        return { sources, decisions, warning, own, kept };
      };
      const mcpConflictFor = (source: Sources) =>
        source.local && source.upstream && source.upstreamVersion
          ? mcpConflict(source.name, source.local, source.upstream, source.upstreamVersion)
          : undefined;
      const cleanSecrets = (topic: Topic, { own, kept }: ReturnType<typeof sourcesFor>) => {
        const scope = topicPrefix(topic.id);
        return dropSecrets((key) => key.startsWith(scope) && !own.has(key.slice(scope.length)), kept);
      };
      const readSources = (topic: Topic) => {
        const state = sourcesFor(topic);
        // An unreadable native file is not evidence that the owner moved it away.
        return {
          conflicts: state.sources.flatMap((source) => {
            const conflict = mcpConflictFor(source);
            return conflict ? [conflict] : [];
          }),
          decisions: state.decisions,
          partial: !!state.warning,
        };
      };
      const sources = sourceChoices(ctx, {
        sender,
        label: 'MCP',
        read: readSources,
        store: storeChoices,
        chosen: (topic, conflict, choice) => changed({ name: conflict.name, topicId: topic.id, kind: 'selected', choice }),
      });
      const serversFor = (topicId: string) => {
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt) return { servers: [] };
        const selection = sourcesFor(topic);
        const kept = selection.kept;
        const servers: McpServer[] = [];
        const native: [string, Record<string, unknown>][] = [];
        for (const { name, effective, on } of selection.sources) {
          if (effective.kind === 'native') {
            native.push([name, effective.definition]);
            continue;
          }
          if (!on) continue;
          const { server: s, topicId: id } = effective;
          const credentials = kept[secretKey(name, id)];
          servers.push({
            name,
            external: true,
            ...(s.url ? { url: s.url, headers: credentials?.headers ?? {} } : { command: s.command ?? '', args: s.args ?? [], env: credentials?.env ?? {} }),
          });
        }
        const files = native.length ? hash('sha256', JSON.stringify(native.sort(([a], [b]) => a.localeCompare(b)))) : undefined;
        return { servers, files };
      };
      const startedMcp = new Map<string, Map<string, string>>();
      const pendingRefreshes = new Map<string, string[]>();
      const refreshNotices = new Map<string, { key: string; text: string }>();
      const pairKey = (topicId: string, memberId: string) => `${topicId}:${memberId}`;
      ctx.hook('topic.caps', ({ topicId }) => {
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt) return [];
        return sourcesFor(topic).sources.map(({ name, effective, upstream }) => {
          const managed = effective.kind === 'native' ? upstream!.server : effective.server;
          return { id: `mcp:${name}`, title: name, about: managed.description || targetOf(managed), group: '外部 MCP 服务', default: managed.enabled };
        });
      });
      ctx.note('session.mcp', { title: '这个主题选用的外部 MCP 服务', when: '按主题开关和来源选择下发（纯只读）' });
      ctx.hook('session.mcp', ({ topicId }) => serversFor(topicId).servers);
      ctx.note('session.input', { title: '客户端原生 .mcp.json 同名配置的只读指纹', when: '本主题存在生效的原生 MCP 覆盖时（参与 tools 维度刷新）' });
      ctx.hook('session.input', ({ topicId }) => {
        const { files } = serversFor(topicId);
        return files ? { tools: files } : undefined;
      });
      ctx.note('session.prepare', { title: '核对外部 MCP 同名来源卡、实际连接变化并清理失效密钥与选择', when: '仅在真正拉起或重启实例前执行' });
      ctx.hook('session.prepare', async ({ topicId, member }) => {
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt) return;
        cleanSecrets(topic, sourcesFor(topic));
        const pair = pairKey(topicId, member.id);
        const current = new Map(serversFor(topicId).servers.map((server) => [server.name, hash('sha256', JSON.stringify([
          server.url, server.command, server.args ?? [], orderedPairs(server.env), orderedPairs(server.headers),
        ]))]));
        const previous = startedMcp.get(pair);
        if (previous) {
          const names = [...new Set([...previous.keys(), ...current.keys()])]
            .filter((name) => previous.get(name) !== current.get(name)).sort((a, b) => a.localeCompare(b));
          if (names.length) pendingRefreshes.set(pair, names);
        }
        startedMcp.set(pair, current);
        await sources.refresh(topic);
      });
      ctx.note('turn.init', { title: '提示实际生效的外部 MCP 刷新并核对同名版本卡', when: '换进程后的本轮输入明确列出变化服务；同一回合重复组装不重复提示' });
      ctx.hook('turn.init', async ({ topicId, member, trigger, addressed, append }) => {
        if (append) return undefined;
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt) return undefined;
        cleanSecrets(topic, sourcesFor(topic));
        await sources.refresh(topic);
        const pair = pairKey(topicId, member.id);
        const key = JSON.stringify([trigger?.id, addressed]);
        const pending = pendingRefreshes.get(pair);
        if (pending) {
          const text = `[系统] 外部 MCP 配置已变化（${pending.join('、')}）。本轮已换进程并装入最新连接与凭据；MCP 刷新会保留原会话续接，旧回合不会被中途打断。`;
          pendingRefreshes.delete(pair);
          refreshNotices.set(pair, { key, text });
          return text;
        }
        const previous = refreshNotices.get(pair);
        return previous?.key === key ? previous.text : undefined;
      });
      ctx.on('topic.updated', ({ topic, capsChanged }) => {
        for (const { id, on } of capsChanged ?? []) {
          if (id.startsWith('mcp:')) changed({ name: id.slice('mcp:'.length), topicId: topic.id, kind: 'overridden', on });
        }
        if (!topic.deletedAt) return;
        dropSecrets((key) => key.startsWith(topicPrefix(topic.id)));
      });

      // Values of env and headers are never sent back: only their names.
      // Only the tool list is cached. The connection (including its credentials) is hashed as the lookup key.
      const cachedTools = (server: Saved, kept: McpCredentials) =>
        home.storage.cacheFile<ExternalTool[]>('mcp-tools', [server.name, server.url, server.command, server.args, kept]);
      const probe = (server: Saved, kept: McpCredentials) => listTools(server, kept);
      /** The topics that say for themselves whether they use a server; all others follow its default. */
      const topicsOf = (prefix: 'mcp' | 'tools', name: string) =>
        topics.list().filter((topic) => `${prefix}:${name}` in topic.caps)
          .map((topic) => ({ id: topic.id, title: topics.path(topic.id).map((x) => x.title).join(' › '), on: topic.caps[`${prefix}:${name}`]! }));
      const sourcesOf = (list: { source: { core?: true; plugin?: string; title: string } }[]) => {
        const seen = new Map<string, { core?: true; plugin?: string; title: string }>();
        for (const item of list) seen.set(item.source.core ? 'core' : item.source.plugin ? `plugin:${item.source.plugin}` : `title:${item.source.title}`, item.source);
        return [...seen.values()];
      };
      ctx.effect(entry.group('mcp', '宿主和外部 MCP 服务、工具清单和默认开关'));
      const name = { type: 'string' as const, description: 'MCP 服务的名字' };
      const id = { type: 'string' as const, description: '主题编号' };
      const saveFields = {
        name, target: { type: 'string' as const, description: '服务地址或启动命令（新增时必填；编辑已有服务时省略保留原值）。含空格的程序路径或参数各自用引号括起。' },
        description: { type: ['string', 'null'] as const, description: '服务的用途；null 或空字符串清除，修改时省略保留原值' },
        env: { type: 'string' as const, secret: true as const, format: 'key-value-lines', title: '环境变量或请求头', description: '每行一个名字和值。HTTP 服务使用请求头，命令使用环境变量。' },
        toggle: { type: 'boolean' as const, description: '默认开关（可单独传只切开关，也可与其他字段一起更新）' },
      };
      const needTopic = (id: string) => {
        const topic = topics.get(id);
        if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个主题');
        return topic;
      };
      const validateCallShape = (input: CallInput) => {
        const serverName = input.name.trim();
        if (!validName(serverName)) throw new HttpError(400, '名字只能用字母、数字、- 和 _');
        if (platformNames().has(serverName)) throw new HttpError(400, `${serverName} 是平台内置服务，请直接调用对应宿主操作`);
        const tool = input.tool.trim();
        if (!tool) throw new ArgsError('tool 不能为空');
        if (input.timeoutMs !== undefined && (input.timeoutMs < 1000 || input.timeoutMs > 120_000)) {
          throw new ArgsError('timeoutMs 须在 1000 到 120000 之间');
        }
        return { serverName, tool };
      };
      const resolveExternalServer = (serverName: string, topic?: Topic): { server: Saved; kept: McpCredentials } => {
        if (topic) {
          const { sources: available, kept } = sourcesFor(topic);
          const found = available.find((source) => source.name === serverName);
          if (!found) throw new HttpError(404, `这个主题没有配置外部 MCP 服务：${serverName}`);
          if (!found.on) throw new HttpError(403, `外部 MCP 服务 ${serverName} 在当前主题未启用`);
          if (found.effective.kind === 'native') {
            throw new HttpError(400, `外部 MCP 服务 ${serverName} 来自客户端原生 .mcp.json，宿主不直接调用，请改用托管的外部 MCP 服务`);
          }
          return {
            server: found.effective.server,
            kept: kept[secretKey(found.effective.server.name, found.effective.topicId)] ?? {},
          };
        }
        const server = list().find((s) => s.name === serverName);
        if (!server) throw new HttpError(404, `没有这个外部 MCP 服务：${serverName}`);
        return { server, kept: secrets()[serverName] ?? {} };
      };
      const prepareCall = (input: CallInput, caller: Caller) => {
        const { serverName, tool } = validateCallShape(input);
        const topicId = input.topicId ?? caller.topicId;
        const topic = topicId !== undefined ? needTopic(topicId) : undefined;
        if (topic && topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
        const { server, kept } = resolveExternalServer(serverName, topic);
        return { server, kept, tool, args: input.arguments ?? {}, timeoutMs: input.timeoutMs };
      };
      const prepareSave = (input: SaveInput, topic?: Topic, pendingFillPaths?: Set<string>) => {
        const name = input.name.trim();
        if (!validName(name)) throw new HttpError(400, '名字只能用字母、数字、- 和 _');
        if (platformNames().has(name)) throw new HttpError(400, `${name} 是平台自己的服务名，换一个`);
        const all = list(topic);
        const existing = all.find((s) => s.name === name);
        const onlyToggle = input.toggle !== undefined && input.target === undefined && input.description === undefined && input.env === undefined;
        if (onlyToggle) return { kind: 'toggle' as const, name, all, existing, toggle: input.toggle! };
        const parsedEnv = input.env !== undefined ? pairs(input.env) : undefined;
        const targetText = input.target !== undefined ? input.target.trim() : undefined;
        if (targetText === '' || (targetText === undefined && !existing && !pendingFillPaths?.has('/target'))) {
          throw new HttpError(400, '填它的地址（http 开头）或启动命令');
        }
        const http = targetText !== undefined ? /^https?:\/\//.test(targetText) : existing?.url !== undefined;
        const endpoint = targetText !== undefined
          ? (http ? { url: targetText } : stdioTarget(targetText))
          : existing
            ? (existing.url !== undefined ? { url: existing.url } : { command: existing.command, args: existing.args })
            : undefined;
        return { kind: 'save' as const, name, all, existing, http, endpoint, parsedEnv, toggle: input.toggle, description: input.description };
      };
      const save = (input: SaveInput, topic?: Topic) => {
        const prepared = prepareSave(input, topic);
        const { name, all, existing } = prepared;
        const scope = topic ? { name, topicId: topic.id } : { name };
        if (prepared.kind === 'toggle') {
          if (!existing) throw new HttpError(404, '没有这个服务');
          if (existing.enabled === prepared.toggle) return;
          writeDoc(topic, 'mcp.json', all.map((s) => (s.name === name ? { ...s, enabled: prepared.toggle } : s)));
          changed({ ...scope, kind: 'switched', on: prepared.toggle });
          return;
        }
        const { http, endpoint, parsedEnv, toggle } = prepared;
        // An edit may keep this source's values. An inherited definition has its own credentials.
        const previous = secrets();
        const key = secretKey(name, topic?.id);
        const kept = parsedEnv === undefined && existing ? previous[key] ?? {} : undefined;
        const env = http ? {} : kept?.env ?? parsedEnv ?? {};
        const headers = http ? kept?.headers ?? parsedEnv ?? {} : {};
        const description = prepared.description === undefined ? existing?.description : prepared.description === null ? '' : prepared.description.trim();
        const saved: Saved = {
          name, ...(description ? { description } : {}), enabled: toggle !== undefined ? toggle : (existing?.enabled ?? true),
          ...(http ? { ...endpoint, headers: Object.keys(headers) } : { ...endpoint, env: Object.keys(env) }),
        };
        const credentials = http ? { headers } : { env };
        if (isDeepStrictEqual(existing, saved) && isDeepStrictEqual(previous[key], credentials)) return;
        writeSecrets({ ...previous, [key]: credentials });
        try {
          writeDoc(topic, 'mcp.json', existing ? all.map((s) => (s.name === name ? saved : s)) : [...all, saved]);
        } catch (error) {
          writeSecrets(previous);
          throw error;
        }
        if (!topic && existing) cachedTools(existing, previous[key] ?? {}).discard();
        changed({ ...scope, kind: existing ? 'updated' : 'added' });
      };
      const remove = (name: string, topic?: Topic) => {
        const all = list(topic);
        const existing = all.find((s) => s.name === name);
        const key = secretKey(name, topic?.id);
        const { [key]: gone, ...rest } = secrets();
        writeDoc(topic, 'mcp.json', all.filter((s) => s.name !== name));
        if (gone) writeSecrets(rest);
        if (!topic && existing) cachedTools(existing, gone ?? {}).discard();
        if (existing) changed({ name, ...(topic ? { topicId: topic.id } : {}), kind: 'removed' });
      };
      ctx.effect(entry.op({
        name: 'mcp.list', about: '列出宿主和外部 MCP 服务、已知的工具和各主题的开关；discover 为 true 时按当前主题返回轻量启停清单，不带工具 Schema。',
        input: object({ discover: { type: 'boolean', description: '只读发现：按当前主题列出有效外部 MCP 与平台工具组，仅名称、用途和启停状态' } }),
        http: ['GET', '/api/mcp'], agent: true,
        run({ discover }: { discover?: boolean }, caller) {
          const topicId = caller.member ? caller.topicId : undefined;
          if (discover) {
            const topic = topicId !== undefined ? needTopic(topicId) : undefined;
            const visibleHost = new Set(tools.servers(topicId).map((server) => server.server));
            const host = tools.servers().map(({ server, tools: available }) => ({
              name: server, description: available.map((tool) => tool.name).join('、'),
              enabled: (topic ? topics.uses(topic.id, `tools:${server}`, true) : true) && visibleHost.has(server),
              ...(!visibleHost.has(server) ? { blockedByPlugin: true } : {}),
            }));
            const external = topic
              ? sourcesFor(topic).sources.map(({ name, effective, upstream, on }) => {
                const managed = effective.kind === 'native' ? upstream!.server : effective.server;
                return { name, description: managed.description || targetOf(managed), enabled: on, source: sourceLabel(effective) };
              })
              : list().filter((server) => !platformNames().has(server.name)).map((server) => ({
                name: server.name, description: server.description || targetOf(server), enabled: server.enabled, source: '全局',
              }));
            return { host, external };
          }
          const kept = secrets();
          const platform = platformNames();
          return {
            host: tools.servers(topicId).map((s) => ({ ...s, sources: sourcesOf(s.tools), topics: topicsOf('tools', s.server) })),
            external: list().filter((s) => !platform.has(s.name)).map((s) => ({ ...s, target: targetOf(s), tools: cachedTools(s, kept[s.name] ?? {}).read(), topics: topicsOf('mcp', s.name) })),
          };
        },
      }));
      ctx.effect(entry.op({
        name: 'mcp.probe', about: '连接一次 MCP 服务（外部或平台内置）并验证它的工具清单。',
        input: object({ name }, ['name']), http: ['POST', '/api/mcp/:name/probe'],
        async run({ name }: { name: string }) {
          const server = platformNames().has(name) ? undefined : list().find((s) => s.name === name);
          if (server) {
            const kept = secrets()[name] ?? {};
            try {
              return { tools: await cachedTools(server, kept).refresh(() => probe(server, kept)) };
            } catch (problem) {
              throw new HttpError(400, `没连上：${errorText(problem)}`);
            }
          }
          if (tools.servers().some((s) => s.server === name)) {
            try {
              return { tools: await tools.probe(name) };
            } catch (problem) {
              throw new HttpError(400, `没连上：${errorText(problem)}`);
            }
          }
          throw new HttpError(404, '没有这个服务');
        },
      }));
      ctx.effect(entry.op({
        name: 'mcp.call',
        about: '直连主题或全局的托管外部 MCP 服务调用指定工具（复用 secrets/mcp.json 凭据，返回结构化 text/json）。',
        input: object({
          name,
          tool: { type: 'string', minLength: 1, description: '要调用的 MCP 工具名' },
          arguments: { type: 'object', description: '传给该 MCP 工具的参数对象，缺省为空对象' },
          topicId: { type: 'string', description: '主题编号；按本主题 → 祖先 → 全局解析已启用的托管外部 MCP 服务' },
          timeoutMs: { type: 'integer', minimum: 1000, maximum: 120000, description: '单次调用超时毫秒数（1000–120000，默认 30000）' },
        }, ['name', 'tool']),
        output: object({
          ok: { type: 'boolean', description: '工具执行是否未报业务错误（!isError）' },
          isError: { type: 'boolean', description: 'MCP tools/call 返回的 isError 标志' },
          content: { type: 'array', description: 'MCP tools/call 原始 content 数组' },
          text: { type: 'string', description: 'content 中文本项按换行拼接后的内容' },
          json: { description: '结构化结果（优先 structuredContent，否则对 text 做 JSON.parse）' },
        }, ['ok', 'isError', 'content', 'text']),
        http: ['POST', '/api/mcp/:name/call'],
        agent: true,
        topic: 'topicId',
        reach: 'own',
        validate: (input: CallInput, caller) => {
          if (caller.member && !caller.approved && caller.topicId && input.topicId && input.topicId !== caller.topicId) {
            validateCallShape(input);
            return;
          }
          prepareCall(input, caller);
        },
        async run(input: CallInput, caller) {
          const { server, kept, tool, args, timeoutMs } = prepareCall(input, caller);
          try {
            return await callTool(server, kept, tool, args, timeoutMs);
          } catch (problem) {
            if (problem instanceof HttpError) throw problem;
            throw new HttpError(400, `调用外部 MCP 失败：${errorText(problem)}`);
          }
        },
      }));
      ctx.effect(entry.op({
        name: 'mcp.save', about: '添加或增量编辑外部 MCP 服务，或改它的默认开关（编辑已有服务时省略的字段保留原值，无变更不写入）。',
        input: object(saveFields, ['name']),
        http: ['POST', '/api/mcp'], agent: 'approve',
        validate: (input: SaveInput, _caller, form) => {
          prepareSave(input, undefined, form && !form.submitted ? new Set(form.inputs.map((one) => one.path)) : undefined);
        },
        approval: ({ name }) => ({ title: '保存外部 MCP 服务', target: name }),
        run: (input: SaveInput) => save(input),
      }));
      ctx.effect(entry.op({
        name: 'mcp.remove', about: '删除一个外部 MCP 服务及其环境变量或请求头。',
        input: object({ name }, ['name']),
        http: ['DELETE', '/api/mcp/:name'], agent: 'approve',
        approval: ({ name }) => ({
          title: '删除外部 MCP 服务', target: name, risk: '同时删除该服务的环境变量或请求头',
        }),
        run: ({ name }: { name: string }) => remove(name),
      }));
      ctx.effect(entry.op({
        name: 'mcp.topic_save', about: '在这个主题添加、增量编辑或移除外部 MCP 服务（编辑已有服务时省略的字段保留原值，无变更不写入）。',
        input: object({ id, ...saveFields, remove: { type: 'boolean', description: '删除这个主题自己的服务' } }, ['id', 'name']),
        http: ['POST', '/api/topics/:id/mcp'], agent: 'approve', topic: 'id',
        validate: ({ id, remove: removing, ...input }: SaveInput & { id: string; remove?: boolean }, _caller, form) => {
          const topic = needTopic(id);
          if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
          if (!removing) prepareSave(input, topic, form && !form.submitted ? new Set(form.inputs.map((one) => one.path)) : undefined);
        },
        approval: ({ name, remove }) => ({ title: remove ? '移除本主题的 MCP 服务' : '保存本主题的 MCP 服务', target: name }),
        async run({ id, remove: removing, ...input }: SaveInput & { id: string; remove?: boolean }) {
          const topic = needTopic(id);
          if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
          if (removing) remove(input.name.trim(), topic);
          else save(input, topic);
          cleanSecrets(topic, sourcesFor(topic));
          await sources.refresh(topic);
        },
      }));
      ctx.effect(entry.op({
        name: 'mcp.conflict', about: '为这个主题选择本地或上游的同名 MCP 服务。',
        input: object({ id, name, choice: { type: ['string', 'null'], enum: ['keep-local', 'use-upstream', null] }, upstreamVersion: { type: 'string', description: '来源卡中显示的上游版本' } }, ['id', 'name', 'choice']),
        http: ['POST', '/api/topics/:id/mcp/conflict'], topic: 'id',
        async run({ id, name, choice, upstreamVersion }: { id: string; name: string; choice: Choice | null; upstreamVersion?: string }) {
          await sources.choose(needTopic(id), name, choice, upstreamVersion);
        },
      }));
      ctx.effect(entry.op({
        name: 'mcp.topic_sources', about: '查看这个主题各个外部 MCP 服务的生效来源、本地来源和上游来源。',
        input: object({ id }, ['id']), http: ['GET', '/api/topics/:id/mcp/sources'], agent: true, topic: 'id',
        run({ id }: { id: string }) {
          const { sources, warning } = sourcesFor(needTopic(id));
          return {
            sources: sources.map(({ name, effective, local, upstream, upstreamVersion, choice, on }) => ({
              name, effective: sourceInfo(effective), local: local ? sourceInfo(local) : null, upstream: upstream ? sourceInfo(upstream) : null, upstreamVersion, choice, on,
              text: [local && describeSource(local), upstream && describeSource(upstream)].filter(Boolean).join('\n') + describeVersion(upstreamVersion),
              state: effective.kind === 'native' ? '客户端原生' : on ? `使用${sourceLabel(effective)}` : '停用',
            })),
            ...(warning ? { warning } : {}),
          };
        },
      }));
    },
  };
}

export default mcpPlugin;
