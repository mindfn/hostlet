import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { errorText, HANDLED, HttpError, interactiveShell, object, packageRoot, resolveCommand, spawnEnv } from 'hostlet/sdk';
import type { CommandExit, CommandOutput, Plugin } from 'hostlet/sdk';

const REPLAY_LIMIT = 256 * 1024;
const TAIL_LIMIT = 1200;
const TAIL_LINES = 10;
const OUTPUT_QUEUE_LIMIT = 1024 * 1024;
const INPUT_LIMIT = 64 * 1024;
const OWNER_PAGE = { localPage: true, maxBody: 128 * 1024 } as const;
const PATH = '/api/topics/:id/terminal';
const require = createRequire(import.meta.url);

type Viewer = { attachment: string; res: ServerResponse };
interface Pty {
  kill(signal?: string): void;
  /** Lets go of what node-pty holds for this PTY. On Windows it keeps a worker thread and pipes after the program ends. */
  destroy(): void;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  onData(listener: (data: string) => void): void;
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void;
}
type Session = { pty: Pty; output: string; exited: Promise<CommandExit>; closing: boolean; viewer?: Viewer };
type Attached = { id: string; attachment: string };

const line = (frame: object) => `${JSON.stringify(frame)}\n`;
const ANSI_ESCAPE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

function terminalTail(output: string): string {
  const plain = output.replace(ANSI_ESCAPE, '').replace(/\r\n/g, '\n');
  const lines = plain
    .split('\n')
    .map((entry) => {
      const overwritten = entry.split('\r');
      return (overwritten.at(-1) ?? '').trimEnd();
    })
    .filter((entry) => entry.trim().length > 0);
  const joined = lines.slice(-TAIL_LINES).join('\n').trim();
  return joined.length > TAIL_LIMIT ? `…${joined.slice(-(TAIL_LIMIT - 1))}` : joined;
}

function close(session: Session): Promise<CommandExit> {
  if (!session.closing) {
    session.closing = true;
    session.pty.kill();
    const deadline = setTimeout(() => session.pty.kill('SIGKILL'), 500);
    void session.exited.then(() => clearTimeout(deadline));
  }
  return session.exited;
}

function start(command: [string, ...string[]], cwd: string, env?: NodeJS.ProcessEnv, onOutput?: CommandOutput): Session {
  const variables = spawnEnv(env);
  // Load the optional native binding only when someone opens a terminal.
  let pty: Pty;
  try {
    const { file, args } = resolveCommand(command[0], command.slice(1), variables);
    pty = require('node-pty').spawn(file, args, { cwd, env: variables, name: 'xterm-256color', cols: 80, rows: 24 });
  }
  catch (error) {
    throw new HttpError(503, `工作台终端无法启动。请检查命令路径和 npm 可选依赖 node-pty 的安装。\n${errorText(error)}`);
  }
  const done = Promise.withResolvers<CommandExit>();
  const session: Session = { pty, output: '', exited: done.promise, closing: false };
  const display = (data: string) => {
    session.output = (session.output + data).slice(-REPLAY_LIMIT);
    const viewer = session.viewer?.res;
    if (!viewer || viewer.destroyed) return;
    if (viewer.writableLength >= OUTPUT_QUEUE_LIMIT) viewer.destroy();
    else viewer.write(line({ type: 'output', data }));
  };
  pty.onData(async (data) => {
    if (session.closing) return;
    display(data);
    if (!onOutput) return;
    try { await onOutput(session.output); }
    catch (error) {
      if (!session.closing) display(`\r\n${errorText(error)}\r\n`);
    }
  });
  pty.onExit(({ exitCode, signal }) => {
    session.closing = true;
    pty.destroy();
    session.viewer?.res.end(line({ type: 'exit', code: exitCode, signal }));
    done.resolve({ code: exitCode, ...(signal !== undefined ? { signal } : {}), tail: terminalTail(session.output) });
  });
  return session;
}

const terminal: Plugin = {
  name: 'terminal',
  title: '工作台终端',
  about: '从控制台打开主题目录里的交互终端。',
  group: '界面',
  icon: 'terminal',
  start(ctx) {
    const entry = ctx.get('entry');
    const topics = ctx.get('topics');
    const sessions = new Map<string, Session>();
    // Dispose after the routes are removed, so a closing plugin cannot receive another open request.
    ctx.effect(async () => { await Promise.all([...sessions.values()].map(close)); });
    ctx.on('topic.updated', ({ topic }) => {
      const session = sessions.get(topic.id);
      if (session && (topic.deletedAt || topic.archivedAt !== null)) void close(session);
    });

    const activeTopic = (id: string) => {
      const topic = topics.get(id);
      if (!topic || topic.deletedAt) throw new HttpError(404, '没有这个主题');
      if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
      return topic;
    };
    ctx.effect(entry.group('terminal', '机主的主题工作台终端。'));
    ctx.effect(entry.op({
      name: 'terminal.open', about: '启动主题目录里的交互终端，已有活跃会话时继续使用。',
      input: object({ id: { type: 'string' } }, ['id']), http: ['POST', `${PATH}/open`], ...OWNER_PAGE,
      run({ id }: { id: string }) {
        const topic = activeTopic(id);
        const prior = sessions.get(id);
        if (prior?.closing) throw new HttpError(409, '终端正在结束');
        if (prior) return;
        const session = start(interactiveShell(), topic.dir);
        sessions.set(id, session);
        void session.exited.then(() => sessions.delete(id));
      },
    }));
    function transport(path: string, prefix: string, sessionFor: (id: string) => Session | undefined, attach: (id: string) => Session | undefined) {
      const attached = ({ id, attachment }: Attached) => {
        const session = sessionFor(id);
        if (!session || session.closing || session.viewer?.attachment !== attachment || session.viewer.res.destroyed) {
          throw new HttpError(409, '终端连接已失效');
        }
        return session;
      };

      ctx.effect(entry.route('POST', `${path}/stream`, ({ params, res }) => {
        const id = params.id!;
        const session = attach(id);
        if (!session || session.closing) {
          res.writeHead(204, { 'cache-control': 'no-store' }).end();
          return HANDLED;
        }
        const previous = session.viewer;
        const viewer = { attachment: randomUUID(), res };
        session.viewer = viewer;
        previous?.res.end();
        res.once('close', () => { if (session.viewer === viewer) delete session.viewer; });
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store' });
        res.write(line({ type: 'ready', attachment: viewer.attachment, output: session.output }));
        return HANDLED;
      }, OWNER_PAGE));

      const attachment = { id: { type: 'string' }, attachment: { type: 'string' } } as const;
      ctx.effect(entry.op({
        name: `${prefix}input`, about: '把原样键入的数据写到当前终端连接。',
        input: object({ ...attachment, data: { type: 'string' } }, ['id', 'attachment', 'data']),
        http: ['POST', `${path}/input`], ...OWNER_PAGE,
        run(args: Attached & { data: string }) {
          if (Buffer.byteLength(args.data) > INPUT_LIMIT) throw new HttpError(413, '一次最多输入 64 KB');
          attached(args).pty.write(args.data);
        },
      }));
      ctx.effect(entry.op({
        name: `${prefix}resize`, about: '按当前终端连接的窗口大小调整终端的行列。',
        input: object({ ...attachment, cols: { type: 'integer' }, rows: { type: 'integer' } }, ['id', 'attachment', 'cols', 'rows']),
        http: ['POST', `${path}/resize`], ...OWNER_PAGE,
        run(args: Attached & { cols: number; rows: number }) {
          if (args.cols < 2 || args.cols > 1000 || args.rows < 1 || args.rows > 500) throw new HttpError(400, '终端尺寸超出范围');
          attached(args).pty.resize(args.cols, args.rows);
        },
      }));
      ctx.effect(entry.op({
        name: `${prefix}close`, about: '结束当前连接的交互终端。', input: object(attachment, ['id', 'attachment']),
        http: ['POST', `${path}/close`], ...OWNER_PAGE, run: (args: Attached) => close(attached(args)),
      }));
    }
    transport(PATH, 'terminal.', (id) => sessions.get(id), (id) => { activeTopic(id); return sessions.get(id); });

    // A plugin chooses the command on the server. The owner attaches before the PTY starts, so even a quick exit is visible.
    const commands = new Map<string, { session?: Session; attach(): Session; close(): Promise<void> }>();
    ctx.provide('terminal', {
      command(command, cwd, env, onOutput) {
        const id = randomUUID();
        const done = Promise.withResolvers<CommandExit>();
        const finished = (exit: CommandExit) => { commands.delete(id); done.resolve(exit); };
        const entry = {
          session: undefined as Session | undefined,
          attach() {
            if (!entry.session) {
              try {
                entry.session = start(command, cwd, env, onOutput);
              } catch (error) {
                finished({ code: null, tail: errorText(error) });
                throw error;
              }
              void entry.session.exited.then(finished);
            }
            return entry.session;
          },
          async close() {
            if (entry.session) await close(entry.session);
            else finished({ code: null, tail: '' });
          },
        };
        commands.set(id, entry);
        return { path: `/api/terminals/${id}`, exited: done.promise, close: entry.close };
      },
    });
    ctx.effect(async () => { await Promise.all([...commands.values()].map((entry) => entry.close())); });
    transport('/api/terminals/:id', 'terminal.command_', (id) => commands.get(id)?.session, (id) => commands.get(id)?.attach());

    const xterm = packageRoot('@xterm/xterm', import.meta.url);
    const fit = packageRoot('@xterm/addon-fit', import.meta.url);
    for (const [prefix, dir] of Object.entries({ xterm: join(xterm, 'lib'), fit: join(fit, 'lib'), css: join(xterm, 'css') })) {
      ctx.effect(entry.files(`/terminal/lib/${prefix}/`, dir));
    }
  },
};

export default terminal;
