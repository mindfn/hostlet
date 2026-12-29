import { createHash, randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  elsewhere, address, ArgsError, check, FROM_ELSEWHERE, HANDLED, HttpError, log, memberInput, object, operationErrorText, OWNER_ID, Phase, referenceMark, SOCKET_HOST, LISTEN_KEY_HEADER,
  findMentions, messageGist, requireTopic, withExcerpts, withFiles,
} from 'hostlet/sdk';
import type {
  Home, McpServer, Member, Message, MountedServer, Op, Plugin, RemoteSaid, Schema, Tool, ToolCaller, ToolResultNote, Tools, ToolSource,
} from 'hostlet/sdk';
import { createMcpTokenAuthority, type IssuedMcpToken } from './token.ts';

const KEY_ROTATION_CHECK_MS = 6 * 3_600_000;

type RegisteredTool = { tool: Tool; owner?: string; local?: true; coreOp?: boolean };
type MountedGroup = { handler: MountedServer; owner?: string };

export function toolsPlugin(home: Home): Plugin {
  return {
    name: 'tools',
    title: '成员工具',
    about: '通过 MCP 给成员的工具：读和发消息、查平台现状和发生过什么。每个插件的工具是它自己的一组。',
    group: '给成员的工具',
    start(ctx) {
      const entry = ctx.get('entry');
      const { db } = ctx.get('store');
      const members = ctx.get('members');
      const topics = ctx.get('topics');
      const messages = ctx.get('messages');
      const a2a = ctx.get('a2a');
      const registry = new Map<string, Map<string, RegisteredTool>>();
      const mounted = new Map<string, MountedGroup>();
      const authority = createMcpTokenAuthority(home);
      const cachedTokens = new Map<string, IssuedMcpToken>();
      const probeTokens = new Set<string>();
      ctx.phase(Phase.TOOLS_RESULT, {
        title: '宿主工具回包附注', group: '每一轮', order: 45, mode: 'pipeline', isolate: true,
        about: '向同一运行回合的宿主工具结果追加独立文本块，原结果原样发送。',
      });
      const rotationTimer = setInterval(() => {
        try {
          authority.ensureFresh();
        } catch (error) {
          ctx.runtime.onError('tools mcp key rotation', error);
        }
      }, KEY_ROTATION_CHECK_MS);
      rotationTimer.unref();
      ctx.effect(() => clearInterval(rotationTimer));

      const declared = () => entry.ops().ops.filter((op) => op.agent === true && op.tool);
      const rejectMounted = (server: string) => {
        if (mounted.has(server)) throw new Error(`MCP server already mounted: ${server}`);
      };
      // Check both registration orders at the declaration boundary without coupling entry to MCP.
      const declare = entry.op;
      entry.op = (op) => {
        if (op.agent === true && op.tool) rejectMounted(op.tool.server);
        return declare(op);
      };
      ctx.effect(() => { entry.op = declare; });
      const sourceOf = (server: string, plugin?: string, isCoreOp = false): ToolSource => {
        const name = plugin ?? (isCoreOp ? undefined : ctx.runtime.list().find((p) => p.name === server)?.name);
        if (name) {
          const info = ctx.runtime.list().find((p) => p.name === name);
          return { plugin: name, title: info?.title ?? name };
        }
        return isCoreOp ? { core: true, title: '宿主核心' } : { title: server };
      };
      /** The tools of a group: the operations declared as its tools, then what plugins registered. */
      const groupOf = (server: string, ops = declared()) => new Map<string, RegisteredTool>([
        ...ops.filter((op) => op.tool!.server === server).map((op): RegisteredTool => ({
          owner: op.plugin,
          coreOp: !op.plugin && !op.tool!.plugin,
          tool: {
            name: op.tool!.name,
            description: op.about,
            input: memberInput(op.input, op),
            plugin: op.plugin ?? op.tool!.plugin,
            ...(op.tool!.eager ? { eager: true } : {}),
            run: (args, caller) => entry.say(op.name, args, caller),
          },
        })),
        ...(registry.get(server)?.values() ?? []),
      ].map((registered) => [registered.tool.name, registered]));
      const names = (ops = declared()) => [...new Set([...registry.keys(), ...ops.map((op) => op.tool!.server), ...mounted.keys()])];
      const allowed = (topicId: string | undefined, registration: RegisteredTool | MountedGroup) =>
        topics.pluginEnabled(topicId, registration.owner);
      const visible = (group: Map<string, RegisteredTool>, topicId?: string) =>
        [...group.values()].filter((registered) => allowed(topicId, registered));
      const hasVisibleTools = (server: string, topicId?: string, ops = declared()) => {
        const mount = mounted.get(server);
        return mount ? allowed(topicId, mount) : visible(groupOf(server, ops), topicId).length > 0;
      };
      const register = (server: string, tool: Tool, owner = tool.plugin) => {
        rejectMounted(server);
        const group = registry.get(server) ?? new Map<string, RegisteredTool>();
        registry.set(server, group);
        const { name } = tool;
        if (group.has(name)) throw new Error(`tool already registered: ${server}.${name}`);
        group.set(name, { tool, owner, local: true });
        return () => {
          group.delete(name);
          if (!group.size) registry.delete(server);
        };
      };
      const mount = (server: string, handler: MountedServer, owner = handler.plugin) => {
        if (names().includes(server)) throw new Error(`MCP server already registered: ${server}`);
        mounted.set(server, { handler, owner });
        return () => { mounted.delete(server); };
      };
      // What happened on the platform, kept so a member can ask afterwards.
      db.exec('CREATE TABLE IF NOT EXISTS journal (id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, type TEXT NOT NULL, summary TEXT NOT NULL)');
      const note = (type: string, summary: string) => db.prepare('INSERT INTO journal (at, type, summary) VALUES (?, ?, ?)').run(Date.now(), type, summary);
      const tools: Tools = {
        register,
        mount,
        available(topicId, server, ...required) {
          if (!topics.uses(topicId, `tools:${server}`, true)) return false;
          const mountedGroup = mounted.get(server);
          if (mountedGroup) {
            if (!allowed(topicId, mountedGroup)) return false;
            const list = mountedGroup.handler.tools?.() ?? [];
            return required.every((name) => list.some((t) => t.name === name));
          }
          const group = groupOf(server);
          return required.every((name) => {
            const registered = group.get(name);
            return registered && allowed(topicId, registered);
          });
        },
        reservedServers() {
          return [...new Set([...names(), ...ctx.runtime.list().flatMap((plugin) => plugin.mcpServers ?? [])])];
        },
        servers(topicId) {
          const ops = declared();
          return names(ops).flatMap((server) => {
            const mountedGroup = mounted.get(server);
            const group = mountedGroup ? [] : visible(groupOf(server, ops), topicId);
            if (mountedGroup ? !allowed(topicId, mountedGroup) : !group.length) return [];
            const list = mountedGroup
              ? (mountedGroup.handler.tools?.() ?? []).map(({ name, description, inputSchema }) => ({
                name, description, inputSchema: inputSchema ?? {}, source: sourceOf(server, mountedGroup.owner),
              }))
              : group.map(({ tool: { name, description, input, plugin }, owner, coreOp }) => ({
                name, description, inputSchema: input, source: sourceOf(server, owner ?? plugin, coreOp),
              }));
            return [{ server, url: `${entry.url}/mcp/${server}`, tools: list }];
          });
        },
        async probe(server) {
          if (!names().includes(server)) throw new HttpError(404, '没有这个服务');
          const token = randomBytes(18).toString('base64url');
          probeTokens.add(token);
          const call = async (method: string, params: unknown, id?: number) => {
            const res = await postMcp(entry, server, token, JSON.stringify({ jsonrpc: '2.0', ...(id ? { id } : {}), method, params }));
            if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
            if (!id) return undefined;
            const message = JSON.parse(res.text) as { error?: { message?: string }; result?: any };
            if (message.error) throw new Error(message.error.message ?? '服务报错');
            return message.result;
          };
          try {
            await call('initialize', { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hostlet-probe', version: '0.1.0' } }, 1);
            await call('notifications/initialized', {});
            const result = await call('tools/list', {}, 2);
            return (Array.isArray(result?.tools) ? result.tools : []).map((t: any) => ({
              name: String(t.name),
              description: String(t.description ?? ''),
              ...(t.inputSchema && typeof t.inputSchema === 'object' ? { inputSchema: t.inputSchema as Record<string, unknown> } : {}),
            }));
          } finally {
            probeTokens.delete(token);
          }
        },
        recordEvent: note,
      };
      ctx.provide('tools', tools, ({ name }) => ({
        ...tools,
        register: (server: string, tool: Tool) => register(server, tool, name),
        mount: (server: string, handler: MountedServer) => mount(server, handler, name),
      }));

      const enablePlugin = (owner: string | undefined, query: string) => owner
        ? `调 topics.cap_set({ id: "plugin:${owner}", on: true }) 可启用`
        : `调 topics.caps({ query: "${query}" }) 查启用入口`;
      const disabledOwners = (server: string, topicId: string, ops = declared()) => {
        const mountedGroup = mounted.get(server);
        const owners = mountedGroup ? [mountedGroup.owner] : [...groupOf(server, ops).values()].map((registered) => registered.owner);
        return [...new Set(owners.filter((owner): owner is string => !!owner && !topics.pluginEnabled(topicId, owner)))];
      };
      const enabledServers = (topicId: string, ops = declared()) => names(ops)
        .filter((server) => topics.uses(topicId, `tools:${server}`, true) && hasVisibleTools(server, topicId, ops)).sort();
      // One cached signed token per (topic, member) while backed by the current key version.
      const serversFor = (topicId: string, member: Member): McpServer[] => {
        const ops = declared();
        const servers = enabledServers(topicId, ops);
        if (!servers.length) return [];
        const pair = `${topicId}:${member.id}`;
        let issued = cachedTokens.get(pair);
        if (!issued || !authority.isCurrent(issued)) {
          issued = authority.issue(topicId, member.id);
          cachedTokens.set(pair, issued);
        }
        return servers.map((server) => {
          const mountedGroup = mounted.get(server);
          const eager = mountedGroup
            ? mountedGroup.handler.eager
            : visible(groupOf(server, ops), topicId).flatMap(({ tool }) => tool.eager ? [tool.name] : []).sort();
          return {
            name: server,
            ...(entry.socket
              // A host on a local socket has no URL to give: the client starts the stdio bridge, which posts to the socket.
              ? { command: process.execPath, args: [BRIDGE, server], env: { HOSTLET_LISTEN: entry.socket, HOSTLET_MCP_TOKEN: issued.token, ...(entry.socketKey ? { HOSTLET_LISTEN_KEY: entry.socketKey } : {}) } }
              : { url: `${entry.url}/mcp/${server}`, headers: { Authorization: `Bearer ${issued.token}` } }),
            ...(eager === true || (Array.isArray(eager) && eager.length) ? { eager } : {}),
          };
        });
      };
      ctx.use({
        phase: Phase.SESSION_MCP,
        order: -10,
        handle(sessionCtx) {
          sessionCtx.addMcpServers(serversFor(sessionCtx.topicId, sessionCtx.member));
        },
        get: () => ({
          title: '平台自己的工具组，每组一个 MCP 地址',
          when: '这个主题启用的工具组。每次调用带着一个持久签名 token（HTTP header），说明是哪个主题、哪个成员，调用按它归属。',
        }),
      });
      // A stable endpoint can gain or lose local tools without changing its URL.
      // Remote handlers manage their own catalogue; probing them is never part of session startup.
      ctx.use({
        phase: Phase.SESSION_INPUT,
        handle(sessionCtx) {
          const ops = declared();
          const catalogue = enabledServers(sessionCtx.topicId, ops).filter((server) => !mounted.has(server)).map((server) => [
            server, visible(groupOf(server, ops), sessionCtx.topicId).map(({ tool }) => tool).sort((a, b) => a.name.localeCompare(b.name))
              .map(({ name, description, input }) => [name, description, input]),
          ]);
          const switches = new Set(topics.path(sessionCtx.topicId).flatMap(({ caps }) => Object.keys(caps)));
          const disabled = [...switches].filter((key) => key.startsWith('plugin:') && !topics.pluginEnabled(sessionCtx.topicId, key.slice('plugin:'.length))).sort();
          sessionCtx.addFingerprint('tools', createHash('sha256').update(JSON.stringify(disabled.length ? { catalogue, disabled } : catalogue)).digest('hex'));
        },
        get: () => ({
          title: '已启用工具组中的本地工具声明和主题插件开关',
          when: '在工具、参数或有效插件开关变化后按客户端策略刷新',
        }),
      });
      ctx.use({
        phase: Phase.TOPIC_CAPS,
        order: -10,   /* after skills and MCP servers: the topic page lists the groups in this order */
        handle(capsCtx) {
          const ops = declared();
          capsCtx.addCaps(tools.servers().map(({ server, tools: list }) => {
            const blocked = !hasVisibleTools(server, capsCtx.topicId, ops);
            const owners = blocked ? disabledOwners(server, capsCtx.topicId, ops) : [];
            return {
              id: `tools:${server}`, title: server, about: list.map((t) => t.name).join('、'), group: '平台工具', default: true,
              ...(blocked ? { blockedByPlugin: true } : {}),
              ...(owners.length === 1 ? { enable: { op: 'topics.cap_set', args: { id: `plugin:${owners[0]}`, on: true } } } : {}),
            };
          }));
        },
        get: () => ({
          title: '平台内置与插件注册的 MCP 工具组开关',
          when: '查询主题可用能力时',
        }),
      });

      // Streamable HTTP without a stream: answers are plain JSON, so a client asking to open one is told no.
      ctx.effect(entry.route('GET', '/mcp/:server', ({ res }) => {
        res.writeHead(405, { allow: 'POST' }).end();
        return HANDLED;
      }));
      ctx.effect(entry.route('POST', '/mcp/:server', async ({ params, body, raw, res }) => {
        const bearer = /^Bearer (.+)$/i.exec(raw.headers.authorization ?? '')?.[1] ?? '';
        const probing = probeTokens.has(bearer);
        const verified = probing || !bearer ? undefined : authority.verify(bearer);
        const who = verified?.ok ? verified.payload : undefined;
        const member = who ? members.get(who.memberId) : undefined;
        const topic = who ? topics.get(who.topicId) : undefined;
        // (Not 401: a client that is told so goes looking for a login, and there is none.)
        if (!probing && !who) {
          const reason = !raw.headers.authorization ? 'no token'
            : verified && !verified.ok && verified.reason === 'expired' ? 'expired token' : 'invalid token';
          log('mcp', `${params.server} ${body?.method ?? ''} refused: ${reason}`);
          throw new HttpError(403, '宿主的工具要带着宿主给这个实例的 token 调（Authorization: Bearer …）');
        }
        if (who && (!member || member.kind !== 'agent' || !member.enabled)) {
          log('mcp', `${params.server} ${body?.method ?? ''} refused: ${member ? `disabled member ${member.handle}` : `unknown member ${who.memberId}`}`);
          throw new HttpError(403, '这个成员已停用或不存在');
        }
        if (who && !topic) {
          log('mcp', `${params.server} ${body?.method ?? ''} refused: unknown topic ${who.topicId}`);
          throw new HttpError(403, '这个主题不存在');
        }
        const server = params.server!;
        const ops = declared();
        if (!names(ops).includes(server)) throw new HttpError(404, 'unknown MCP address');
        if (who && !topics.uses(who.topicId, `tools:${server}`, true)) {
          throw new HttpError(403, `工具组 ${server} 已安装但本主题未启用，调 topics.cap_set({ id: "tools:${server}", on: true }) 可启用`);
        }
        if (who && !hasVisibleTools(server, who.topicId, ops)) {
          const owners = disabledOwners(server, who.topicId, ops);
          throw new HttpError(403, `工具组 ${server} 的所属插件已安装但本主题未启用，${enablePlugin(owners.length === 1 ? owners[0] : undefined, server)}`);
        }
        if (probing && (Array.isArray(body) ? body : [body]).some((message) => message?.method === 'tools/call')) {
          throw new HttpError(403, '探测令牌只能读取工具清单，不能调用工具');
        }
        log('mcp', `${server} ${body?.method ?? 'batch'}${body?.params?.name ? ` ${body.params.name}` : ''} from ${probing ? 'probe' : member!.handle}`);
        const handler = mounted.get(server)?.handler;
        const accept = () => {
          res.writeHead(202).end();
          return HANDLED;
        };
        if (handler) {
          const version = raw.headers['mcp-protocol-version'];
          const activeTurn = who && a2a.live(who.topicId).find((turn) => turn.memberId === who.memberId);
          const messageId = activeTurn?.replyTo ?? activeTurn?.read.at(-1);
          const response = await handler.handle(body, who && { topicId: who.topicId, member: member!, ...(messageId ? { messageId } : {}) },
            typeof version === 'string' ? { protocolVersion: version } : {});
          const notification = typeof body?.method === 'string' && body.id === undefined;
          return notification || response === undefined ? accept() : response;
        }
        const group = groupOf(server, ops);
        if (body.id === undefined) {
          return accept();
        }
        const reply = (result: unknown) => ({ jsonrpc: '2.0', id: body.id, result });
        switch (body.method) {
          case 'initialize':
            return reply({ protocolVersion: body.params?.protocolVersion ?? '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: `hostlet-${params.server}`, version: '0.1.0' } });
          case 'tools/list':
            return reply({ tools: visible(group, who?.topicId).map(({ tool }) => ({ name: tool.name, description: tool.description, inputSchema: tool.input })) });
          case 'tools/call': {
            const name = body.params?.name;
            const registered = group.get(name);
            if (!registered) return reply({ isError: true, content: [{ type: 'text', text: `no such tool: ${name}` }] });
            if (!allowed(who?.topicId, registered)) {
              throw new HttpError(403, `工具 ${name} 的所属插件已安装但本主题未启用，${enablePlugin(registered.owner, name)}`);
            }
            const { tool, local } = registered;
            const { topicId, memberId } = who!;
            const currentTurn = () => a2a.live(topicId).find((turn) => turn.memberId === memberId);
            const activeTurn = currentTurn();
            const turnId = ctx.runtime.hasPhaseHook(Phase.TOOLS_RESULT) ? activeTurn?.turnId : undefined;
            const messageId = activeTurn?.replyTo ?? activeTurn?.read.at(-1);
            let result: { isError?: true; content: { type: 'text'; text: string }[] };
            try {
              const args = body.params?.arguments === undefined ? {} : body.params.arguments;
              if (local) {
                const problem = check(tool.input as Schema, args, '', true);
                if (problem) throw new ArgsError(tool.description ? `${problem}\n${tool.description}` : problem);
              }
              const value = await tool.run(args, { topicId, member: member!, ...(messageId ? { messageId } : {}) });
              result = { content: [{ type: 'text', text: typeof value === 'string' ? value : JSON.stringify(value, null, 2) }] };
            } catch (error) {
              result = { isError: true, content: [{ type: 'text', text: operationErrorText(error) }] };
            }
            if (turnId && currentTurn()?.turnId === turnId) {
              try {
                const notes: ToolResultNote[] = [];
                await ctx.runtime.runPipeline(Phase.TOOLS_RESULT, {
                  topicId, memberId, turnId,
                  get notes() { return notes; },
                  appendNote(note) { notes.push(note); },
                });
                if (currentTurn()?.turnId === turnId && !res.destroyed) {
                  const active = notes.filter((note) => {
                    try { return note.active?.() ?? true; }
                    catch (error) { ctx.runtime.onError('tools.result active', error); return false; }
                  });
                  for (const note of active) result.content.push({ type: 'text', text: note.text });
                  if (active.some((note) => note.finished)) {
                    let done = false;
                    const finish = (written: boolean) => {
                      if (done) return;
                      done = true;
                      const sent = written && currentTurn()?.turnId === turnId;
                      for (const note of active) {
                        try { note.finished?.(sent); }
                        catch (error) { ctx.runtime.onError('tools.result finished', error); }
                      }
                    };
                    res.once('finish', () => finish(true));
                    res.once('close', () => finish(false));
                  }
                }
              } catch (error) {
                ctx.runtime.onError('tools.result', error);
              }
            }
            return reply(result);
          }
          case 'ping':
            return reply({});
          default:
            return { jsonrpc: '2.0', id: body.id, error: { code: -32601, message: `method not found: ${body.method}` } };
        }
      }));

      ctx.on('config.changed', ({ scope, key }) => note('config', key ? `${scope} 的 ${key} 被修改` : `${scope} 被手动修改`));
      ctx.on('members.changed', ({ id, removed }) => note('members', removed ? `成员 ${id} 被移除` : `成员 ${members.get(id)?.name ?? id} 被添加或修改`));
      note('host', '宿主启动');

      const nameOf = (from: { kind: string; id: string }) =>
        from.kind === 'member' ? (members.toldName(from.id) ?? from.id) : from.kind === 'system' ? '系统' : from.id;
      const terminalNote = (m: Message) => {
        if (!m.terminal) return '';
        const reason = m.terminal.reason?.slice(0, 300);
        if (m.terminal.status === 'failed') return `（这一轮失败了，没有做完${reason ? `：${reason}` : ''}）`;
        return `（这一轮已取消${reason ? `：${reason}` : ''}）`;
      };
      /** The words of a message and its files: where they are, or, on another host, only what they are called. */
      const body = (m: Message) => {
        if (!elsewhere(m.topicId)) return withFiles(m, topics.get(m.topicId)?.dir ?? '');
        const files = m.attachments.map((path) => basename(path)).filter((name) => !m.content.includes(`[${name}]`));
        return files.length ? `${m.content}\n（附件：${files.join('、')}）`.trim() : m.content;
      };
      const line = (m: Message) => {
        const scope = Array.isArray(m.visibility) ? `，仅 ${m.visibility.map((id) => nameOf({ kind: 'member', id })).join('、')} 可见`
          : m.visibility === 'local' ? '，仅本机可见' : '';
        return `#${m.seq}（${m.id}${m.thread ? `，在 ${m.thread} 那一楼里` : ''}${m.replyTo ? `，回复 ${m.replyTo}` : ''}${scope}）[${new Date(m.createdAt).toLocaleString()}] ${nameOf(m.from)}${referenceMark(m)}: ${withExcerpts(m, body(m) + terminalNote(m))}`;
      };
      /** Read a topic living on another host, as the operation is done there for this member. */
      const readRemote = async (id: string, args: { limit: number; after?: number; before?: number; thread?: string }, { member, topicId }: ToolCaller) =>
        await entry.invoke('channel.messages', { id, ...args }, { member, topicId }) as Message[];
      const core = (tool: Tool) => ctx.effect(tools.register('hostlet', { ...tool, plugin: 'tools' }));

      core({
        name: 'topic_read', eager: true,
        description: '读当前主题的消息，每条开头的 #数字 是它的序号，括号里标出编号、所在楼和回复对象。受限消息标出仅哪些成员可见。不带参数是最近 20 条；after 是从这个序号之后往后读，before 是这个序号之前的；thread 从指定消息向前读本楼，包含该条，默认 20 条，用 before 或 after 续翻；topicId 只读别的主题（只读，不改变待读）。读取只用来查阅，不会认领发给你的待办；本轮确实办完其中某条时，用 post_message(replyTo) 精确回复它。历史也在主题目录的 channel.jsonl 里，可以直接 grep。',
        input: object({
          limit: { type: 'integer' }, after: { type: 'integer', description: '从这个序号之后往后读' }, before: { type: 'integer', description: '只要这个序号之前的' },
          thread: { type: 'string', description: '从这条消息往前读同一楼（任意消息编号 msg_…，含本条）' },
          topicId: { type: 'string', description: '读这个主题而不是当前主题（只读，不改变待读）' },
        }),
        async run({ limit = 20, after, before, thread, topicId }: { limit?: number; after?: number; before?: number; thread?: string; topicId?: string }, caller) {
          const { topicId: here, member } = caller;
          const target = topicId ?? here;
          const remote = elsewhere(requireTopic(topics, target).id);
          const history = messages.forMember(member.id);
          if (thread !== undefined && !remote) {
            const head = history.get(thread);
            if (!head || head.topicId !== target) throw new HttpError(400, `这个主题里没有 ${thread} 这一楼`);
          }
          const range = {
            limit: Math.min(limit, 100),
            ...(thread !== undefined ? { thread } : {}),
            ...(after !== undefined ? { after } : before !== undefined ? { before } : {}),
          };
          const page: ReturnType<typeof history.page> = remote ? await readRemote(target, range, caller) : history.page(target, range);
          if (target === here && !remote) {
            a2a.markSeen(here, member.id, page.map(({ id }) => id));
          }
          const first = page[0], last = page.at(-1);
          if (!first || !last) return '（没有消息）';
          const hint = thread ? [
            first.floorEarlier ? '更早还有 ' + first.floorEarlier + ' 条，用 before=' + first.seq + ' 继续。' : '',
            '往后翻用 after=' + last.seq + '。保留 thread=' + thread + '。',
          ].filter(Boolean).join('') : '';
          return [remote && FROM_ELSEWHERE, page.map(line).join('\n\n'), hint].filter(Boolean).join('\n\n');
        },
      });
      core({
        name: 'message_get',
        description: '按编号读消息的全文，一次可以读几条（任何主题的都行）。读取只用来查阅，不会认领发给你的待办；本轮确实办完其中某条时，用 post_message(replyTo) 精确回复它。',
        input: object({
          ids: { type: 'array', items: { type: 'string' } },
          topicId: { type: 'string', description: '消息所在的主题。只有主题在另一台宿主上时才要填' },
        }, ['ids']),
        async run({ ids, topicId: from }: { ids: string[]; topicId?: string }, caller) {
          const { topicId, member } = caller;
          const ask = async (from: string, id: string) => {
            const message = (await readRemote(from, { thread: id, limit: 1 }, caller)).at(-1);
            return message?.id === id ? line(message) : `${id}：没有这条消息`;
          };
          if (from !== undefined && elsewhere(requireTopic(topics, from).id)) {
            return [FROM_ELSEWHERE, ...await Promise.all(ids.map((id) => ask(from, id)))].join('\n\n');
          }
          const history = messages.forMember(member.id);
          // At work in a remote topic, an id that names nothing here is most likely one of that topic. One that names
          // something this member may not see is not sent there.
          const missing = elsewhere(topicId) && from === undefined ? messages.unseen(ids, member.id) : undefined;
          return (await Promise.all(ids.map(async (id) => {
            if (missing?.get(id) === 'missing') return `${FROM_ELSEWHERE}\n${await ask(topicId, id)}`;
            const message = history.get(id, { includeDeleted: true });
            if (!message || message.seq === null) return `${id}：没有这条消息`;
            if (message.deletedAt !== undefined) return `${message.id}：这条消息已删除`;
            if (message.topicId === topicId) a2a.markSeen(topicId, member.id, [message.id]);
            return line(message);
          }))).join('\n\n');
        },
      });
      const calls = (sent: { targets: readonly string[] }) => (sent.targets.length ? `，并叫了 ${sent.targets.map((id) => members.get(id)?.name ?? members.resolveExternal(id)?.name ?? id).join('、')}` : '');
      const sentAway = (said: RemoteSaid) => 'waiting' in said
        ? '已交给对方机主确认，同意后才会送达。' : `已发到另一台机器上的主题（${said.messageId}）${calls(said)}。`;
      core({
        name: 'post_message', eager: true,
        description: '在当前主题里另发一条消息。带 replyTo 时进被回消息的楼，若它在主线就以它开楼。若本轮已读过这条，就由这次回复认领它。省略 replyTo 时在主线平级新开话题。需要另一位成员继续处理或请机主确认时，用 targets 指定收件人，正文写清要求。省略 targets 时兼容行首 @；空名单只留知会。在本题需要等实际收件的客户端成员全部到终态再由你汇总或继续时，用 post_message(targets, gather: true)（普通行首 @ 与 post_to_topic 不会登记汇聚），确认原交办及其余默认范围项已答、已延后或允许静默后再输出 NO_REPLY；全部处理完后宿主会以一条完成回执统一唤醒你，逐人结果随回合输入送达。单纯知会可直接写在本轮正文。本轮默认回复范围都已发出时，最终只输出一行 NO_REPLY。叫另一位成员算一层接力，配置了深度上限且超出时返回错误。要发到别的主题，用 post_to_topic。',
        input: object({
          content: { type: 'string' },
          replyTo: { type: 'string', description: '要回复的消息编号（当前主题里的 msg_…）。省略时在主线平级发新话题' },
          targets: { type: 'array', items: { type: 'string' }, description: '收件人的成员 ID 或句柄，句柄可带 @。填空数组时只发知会，省略时按正文行首 @ 投递。显式指定但无人可接收时会报错。' },
          gather: { type: 'boolean', description: '等所有客户端收件人到终态。完成回执沿用原交单和所在楼的共同可见范围，只唤醒发起人。' },
        }, ['content']),
        async run({ content, replyTo, targets, gather }: { content: string; replyTo?: string; targets?: string[]; gather?: boolean }, { topicId: here, member }) {
          if (elsewhere(here)) {
            if (gather) throw new ArgsError('这个主题在另一台机器上，不支持 gather。去掉它再发，对方答复后会再叫你');
            return `${sentAway(await a2a.sendRemote({ topicId: here, from: member.id, content, replyTo, targets }))}如无补充请直接输出 NO_REPLY。`;
          }
          const sent = a2a.send({
            topicId: here, from: { kind: 'member', id: member.id }, content, replyTo, targets, gather,
            requireRecipient: Boolean(targets?.length),
          });
          const { id, thread, read } = sent.message;
          const gatherNote = gather ? '已登记汇聚，全部处理完后自动唤醒你。' : '';
          if (!thread) return `已在主线平级发出（${id}）${calls(sent)}。${gatherNote}不影响本轮原楼回复。`;
          const head = messages.forMember(member.id).get(thread);
          const excerpt = head && messageGist(head).replace(/\s+/g, ' ').trim().slice(0, 60);
          const floor = excerpt ? `「${excerpt}」那一楼（${thread}）` : `${thread} 那一楼`;
          const live = a2a.live(here).find((turn) => turn.memberId === member.id);
          const defaultRemaining = live?.read.length;
          const outsideRemaining = live ? Math.max(0, live.unclaimed.length - live.read.length) : 0;
          const remainingNote = defaultRemaining === undefined ? ''
            : (defaultRemaining === 0
              ? `默认回复范围已清空（0 条）${outsideRemaining > 0 ? `；另有 ${outsideRemaining} 条不回复，会留到下一轮` : ''}。如无补充请直接输出 NO_REPLY。`
              : `默认回复会一并结清 ${defaultRemaining} 条${outsideRemaining > 0 ? `；另有 ${outsideRemaining} 条不回复，会留到下一轮` : ''}。`);
          return `已发到${floor}，消息 ${id}${calls(sent)}。${gatherNote}` +
            (read.length ? `已认领 ${read[0]}。` : '') +
            remainingNote;
        },
      });
      /** What a member opening a floor elsewhere without recipients is told: how the topic routes, and who can take it. */
      const relayTargetsHint = (topicId: string) => {
        const topic = requireTopic(topics, topicId);
        const routing = topic.routing?.mode === 'fix'
          ? topic.routing.target === 'topic' ? '固定只发进频道（fix: topic）' : `固定交给 @${members.get(topic.routing.target)?.handle ?? members.resolveExternal(topic.routing.target)?.handle ?? topic.routing.target}（fix）`
          : '跟机主最近交谈的成员（recent）';
        const open = members.participants(topicId).filter((m) => m.canReceive).map((m) => m.handle ? '@' + m.handle : m.id);
        return `在别的主题开新楼必须用 targets 参数显式指定收件人（不从正文行首 @ 推断）。主题「${topic.title}」的投递策略是${routing}；能接收的成员：${open.join('、') || '（没有）'}。交回结果请带 replyTo。`;
      };
      ctx.effect(entry.op({
        name: 'channel.relay',
        about: '把工作发到对应主题，正文直接写任务和必要背景。开新任务时省略 replyTo（当前主题的回执也在主线另开一楼并附发起楼链接，对方交回结果时会回到这栋新楼），并必须用非空 targets 指定收件人（自己跨主题接手时把自己放进 targets，不再按正文行首 @ 推断），漏传会报错并列出目标主题的投递策略和能接收的成员。交回结果或继续已有讨论时，填目标主题里那条消息的编号（回执随本轮回复）；省略 targets 时只交回原消息的指定接收人或发送者，不可接收时直接退回且绝不回退到主题默认投递对象。完整正文保存在目标主题，当前主题留下回执。成员间投递计入接力深度（默认不限），发给人的消息不受此限制。',
        http: ['POST', '/api/topics/:topicId/relay'], agent: true, topic: 'fromTopic',
        tool: { server: 'hostlet', name: 'post_to_topic', plugin: 'tools', eager: true },
        input: object({
          topicId: { type: 'string', description: '发到哪个主题（主题编号 top_…，topic_tree 里有）' },
          replyTo: { type: 'string', description: '要回复的目标主题消息编号（msg_…），须对发送者可见。省略时在目标主题主线开新楼' },
          fromTopic: { type: 'string', description: '投递的来源主题' },
          fromThread: { type: 'string', description: '回执落在来源主题的哪栋楼（楼主消息编号）。成员在回合里投递通常不用填：省略 replyTo 时回执自动在主线新开一楼，带 replyTo 时随本轮回复' },
          content: { type: 'string', description: '交接正文。转发原消息时可填写说明。' },
          targets: { type: 'array', items: { type: 'string' }, description: '收件人的成员 ID 或句柄，句柄可带 @。成员开新楼（省略 replyTo）时必须传非空 targets（不从正文行首 @ 推断）；带 replyTo 时省略即交回原消息的指定接收人或发送者（不可接收时退回，不回退到主题默认对象）' },
          messageIds: { type: 'array', items: { type: 'string' }, minItems: 1, description: '转发来源主题里的消息。宿主按时间整理摘录和原地址' },
          summary: { type: 'string', description: '目标主题要处理的事，留在当前主题的回执中，最多保留 120 字，省略时取正文首句摘录' },
          outsideSource: { type: 'boolean', description: '要求目标在来源主题的子树以外。交接后会归档来源时填 true' },
        }, ['topicId', 'fromTopic', 'content']),
        async run({ topicId, replyTo, fromTopic, fromThread, content, targets: named, messageIds, summary, outsideSource }, caller) {
          if (!topicId) throw new Error('要说发到哪个主题（topicId）');
          if (topicId === fromTopic) throw new Error('这就是你所在的主题：在这里发用 post_message，或直接写在回复里。');
          requireTopic(topics, fromTopic);
          if (outsideSource && topics.place(topicId).some((topic) => topic.id === fromTopic)) {
            throw new HttpError(409, '目标仍在来源主题的子树内');
          }
          const memberId = caller.member?.id ?? OWNER_ID;
          if (elsewhere(topicId)) {
            // Excerpts and addresses of this host's messages would tell the other one about a topic it does not know.
            if (messageIds) throw new ArgsError('不能把消息转发到另一台机器上的主题，请把要说的写进正文');
            const said = await a2a.sendRemote({ topicId, from: memberId, content, targets: named, replyTo, fromTopic, fromThread, summary });
            return { said, targets: 'waiting' in said ? [] : [...said.targets], open: 'waiting' in said ? address.topic(topicId) : address.message(topicId, said.messageId) };
          }
          let targets = named;
          if (targets) {
            const rows = members.participants(topicId);
            targets = targets.map((ref) => members.requireId(ref, rows));
            a2a.checkTargets(topicId, targets);
          }
          // A member opening a new floor elsewhere must pass non-empty targets explicitly (no leading-@ inference).
          if (caller.member && replyTo === undefined && !targets?.length) {
            throw new ArgsError(relayTargetsHint(topicId));
          }
          if (messageIds) {
            if (!messageIds.length) throw new ArgsError('至少选择一条消息');
            const history = messages.forMember(memberId);
            const selected = [...new Set(messageIds)].map((id) => {
              const message = history.get(id);
              if (!message || message.topicId !== fromTopic || message.seq === null || message.status === 'processing') {
                throw new HttpError(404, `来源主题里找不到这条已发出的消息：${id}`);
              }
              return message;
            }).sort((a, b) => a.createdAt - b.createdAt || a.seq! - b.seq!);
            const floor = selected[0]!.thread ?? selected[0]!.id;
            if (!caller.member && fromThread === undefined && selected.every((m) => (m.thread ?? m.id) === floor) && history.get(floor)) fromThread = floor;
            if (!targets) {
              const handles = members.participants(topicId).flatMap((m) => m.handle ? [{ memberId: m.id, handle: m.handle }] : []);
              targets = findMentions(content, handles, { onUnknown: (name) => { throw new ArgsError('无效的点名：' + name); } });
              a2a.checkTargets(topicId, targets);
            }
            const forwarded = selected.map((message) => {
              const gist = messageGist(message) || message.attachments.map((file) => basename(file)).join('、') || '（无正文）';
              const excerpt = gist.replace(/\s+/gu, ' ').trim().replace(/[\\`*_<>[\]]/g, '\\$&');
              return `[${message.id}](#${address.message(fromTopic, message.id)})\n> ${excerpt}`;
            });
            content = [content.trim(), ...forwarded].filter(Boolean).join('\n\n');
            summary ??= `转发 ${selected.length} 条消息`;
          }
          const sent = a2a.send({
            topicId, from: { kind: 'member', id: memberId }, content, targets, replyTo, fromTopic, fromThread, summary, sourceIds: messageIds,
            requireRecipient: Boolean(named?.length),
          });
          return { ...sent, open: address.message(topicId, sent.message.id) };
        },
        approval: ({ topicId, summary }) => ({ title: '投递交接', target: topics.get(topicId)?.title ?? topicId, impact: summary }),
        text: (sent: { message: Message; targets: string[] } | { said: RemoteSaid }, _args, caller) => {
          if ('said' in sent) return sentAway(sent.said);
          const title = topics.get(sent.message.topicId)?.title ?? sent.message.topicId;
          const wokeAgent = !!caller.member && sent.targets.some((id) => members.get(id)?.kind === 'agent');
          const reminder = wokeAgent ? '已在目标主题触发新回合，本轮完成必要交接后请直接收尾，勿轮询目标主题。' : '';
          return `已发到主题「${title}」${calls(sent)}。${reminder}`;
        },
      }));
      core({
        name: 'defer_message',
        description: '把本轮收到且尚未认领的消息移出本轮默认回复的结清范围，退回普通待读投递。本轮结束后按普通规则自动续投（回合取消时跳过本次自动检查；也脱离本轮失败与原位重试）。触发本轮的消息不能延后。',
        input: object({
          ids: { type: 'array', items: { type: 'string' }, description: '要延后到本轮结束后处理的消息编号（msg_…）' },
        }, ['ids']),
        run({ ids }: { ids: string[] }, { topicId, member }) {
          if (elsewhere(topicId)) throw new HttpError(409, '这个主题在另一台机器上，一次只交给你一条，不能延后。做不了就在回复里说明');
          if (!ids.length) throw new Error('至少传一条要延后的消息编号（ids）');
          const { deferred, remaining, outside } = a2a.defer(topicId, member.id, ids);
          return `已将 ${deferred.join('、')} 移出本轮默认结清范围并退回普通投递（默认回复会一并结清 ${remaining} 条${outside > 0 ? `；另有 ${outside} 条在默认范围外，不回复将留待后续投递` : ''}）。继续完成当前回合，结束后按普通规则自动续投（取消时跳过本次自动检查）。`;
        },
      });
      const op = (decl: Op) => ctx.effect(entry.op(decl));
      op({
        name: 'host.events', about: '宿主上发生过什么：配置修改、成员增减、宿主启动等，最近的在前。',
        input: object({ limit: { type: 'number' } }), http: ['GET', '/api/host/events'], agent: true,
        run: ({ limit = 30 }: { limit?: number }) => db.prepare('SELECT at, type, summary FROM journal ORDER BY id DESC LIMIT ?').all(Math.min(limit, 200)) as { at: number; type: string; summary: string }[],
        text: (events: { at: number; type: string; summary: string }[]) => events.map((e) => `[${new Date(e.at).toLocaleString()}] ${e.type}: ${e.summary}`).join('\n') || '（还没有）',
      });
      op({
        name: 'host.tools', about: '宿主给成员的工具：每个工具组和组里每个工具的说明。可用 server 只看一个工具组。',
        input: object({ server: { type: 'string', description: '只看这个工具组（服务名）' } }),
        http: ['GET', '/api/tools'], agent: true,
        run({ server }: { server?: string }, caller) {
          const servers = tools.servers(caller.member ? caller.topicId : undefined);
          if (server === undefined) return servers;
          const found = servers.filter((group) => group.server === server);
          if (!found.length) throw new HttpError(404, `没有 ${server} 这个工具组（这个主题可用：${servers.map((group) => group.server).join('、') || '无'}）`);
          return found;
        },
      });
    },
  };
}

export default toolsPlugin;

/** `bin/hostlet-mcp.js`, the same relative place from the sources and from `dist/`. */
const BRIDGE = fileURLToPath(new URL('../../../bin/hostlet-mcp.js', import.meta.url));

/** Post one MCP message to the host's own `/mcp/<server>`, over TCP or the local socket it listens on. */
async function postMcp(entry: { url: string; socket?: string; socketKey?: string }, server: string, token: string, body: string): Promise<{ status: number; text: string }> {
  const path = `/mcp/${encodeURIComponent(server)}`;
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  if (!entry.socket) {
    const res = await fetch(`${entry.url}${path}`, { method: 'POST', signal: AbortSignal.timeout(10_000), headers, body });
    return { status: res.status, text: await res.text() };
  }
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath: entry.socket, agent: false, path, method: 'POST', timeout: 10_000,
      headers: { ...headers, host: SOCKET_HOST, ...(entry.socketKey ? { [LISTEN_KEY_HEADER]: entry.socketKey } : {}), 'content-length': Buffer.byteLength(body) },
    }, (res) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new Error('timed out')));
    req.on('error', reject);
    req.end(body);
  });
}
