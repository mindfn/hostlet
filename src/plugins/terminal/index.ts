import { randomUUID } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { createRequire } from 'node:module';
import { statSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { apiPath, ArgsError, errorText, HANDLED, HttpError, interactiveShell, object, packageRoot, resolveCommand, spawnEnv } from 'hostlet/sdk';
import type { CommandExit, CommandOutput, CommandTerminal, Plugin } from 'hostlet/sdk';

const REPLAY_LIMIT = 256 * 1024;
const TAIL_LIMIT = 1200;
const TAIL_LINES = 10;
const OUTPUT_QUEUE_LIMIT = 1024 * 1024;
const INPUT_LIMIT = 64 * 1024;
const HEARTBEAT_MS = 25_000;
const OWNER_PAGE = { localPage: true, maxBody: 128 * 1024 } as const;
const PATH = '/api/topics/:id/terminal';
const RUN_LIMIT = 2000;
/** What a card cannot show as it runs: control and format characters (zero-width, bidi), line breaks, spaces other than U+0020. */
const UNSEEN = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]|(?! )\p{Zs}/u;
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
/** `typed`: someone sent it input (an answer xterm gives to a terminal query included). */
type Session = { pty: Pty; output: string; exited: Promise<CommandExit>; closing: boolean; typed: boolean; viewer?: Viewer };
/** How a PTY is started: an executable with its arguments, or on Windows a command line as it is. */
type Launch = (env: NodeJS.ProcessEnv) => { file: string; args: string[] | string };
const argv = (command: [string, ...string[]]): Launch => (env) => resolveCommand(command[0], command.slice(1), env);
/** One command line for the user's own shell, read with the startup files the workbench shell reads. */
const shellLine = (text: string): Launch => (env) => {
  const [file, ...flags] = interactiveShell(env);
  return process.platform === 'win32' ? { file, args: `/d /s /c "${text}"` } : { file, args: [...flags, '-c', text] };
};
const clip = (text: string) => (text.length > 60 ? `${text.slice(0, 59)}…` : text);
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

function start(launch: Launch, cwd: string, env?: NodeJS.ProcessEnv, onOutput?: CommandOutput): Session {
  // node-pty tells a missing directory only as exit code 1, as if the command had failed: it is said before starting.
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new HttpError(409, `工作目录不在了：${cwd}`);
  const variables = spawnEnv(env);
  // Load the optional native binding only when someone opens a terminal.
  let pty: Pty;
  try {
    const { file, args } = launch(variables);
    pty = require('node-pty').spawn(file, args, { cwd, env: variables, name: 'xterm-256color', cols: 80, rows: 24 });
  }
  catch (error) {
    throw new HttpError(503, `工作台终端无法启动。请检查命令路径和 npm 可选依赖 node-pty 的安装。\n${errorText(error)}`);
  }
  const done = Promise.withResolvers<CommandExit>();
  const session: Session = { pty, output: '', exited: done.promise, closing: false, typed: false };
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
    const viewers = new Set<ServerResponse>();
    const beat = setInterval(() => {
      for (const res of viewers) {
        if (res.destroyed || res.writableEnded) viewers.delete(res);
        else if (res.writableLength < OUTPUT_QUEUE_LIMIT) res.write(line({ type: 'beat' }));
      }
    }, HEARTBEAT_MS);
    beat.unref();
    // Dispose after the routes are removed, so a closing plugin cannot receive another open request.
    ctx.effect(async () => {
      clearInterval(beat);
      viewers.clear();
      await Promise.all([...sessions.values()].map(close));
    });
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
        const session = start(argv(interactiveShell()), topic.dir);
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
        if (previous) {
          viewers.delete(previous.res);
          previous.res.end();
        }
        viewers.add(res);
        res.once('close', () => {
          viewers.delete(res);
          if (session.viewer === viewer) delete session.viewer;
        });
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
          'x-accel-buffering': 'no',
        });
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
          const session = attached(args);
          session.typed = true;
          session.pty.write(args.data);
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
    type Command = { session?: Session; failed?: string; attach(): Session; close(): Promise<void> };
    const commands = new Map<string, Command>();
    const newCommand = (launch: Launch, cwd: string, env?: NodeJS.ProcessEnv, onOutput?: CommandOutput): { one: Command; terminal: CommandTerminal } => {
      const id = randomUUID();
      const done = Promise.withResolvers<CommandExit>();
      const finished = (exit: CommandExit) => { commands.delete(id); done.resolve(exit); };
      const one: Command = {
        attach() {
          if (!one.session) {
            try {
              one.session = start(launch, cwd, env, onOutput);
            } catch (error) {
              one.failed = errorText(error);
              finished({ code: null, tail: one.failed });
              throw error;
            }
            void one.session.exited.then(finished);
          }
          return one.session;
        },
        async close() {
          if (one.session) await close(one.session);
          else finished({ code: null, tail: '' });
        },
      };
      commands.set(id, one);
      return { one, terminal: { path: apiPath('/api/terminals/:id', { id }), exited: done.promise, close: one.close } };
    };
    ctx.provide('terminal', {
      command: (command, cwd, env, onOutput) => newCommand(argv(command), cwd, env, onOutput).terminal,
    });

    /*
     * A command a member asks the owner to run in a terminal of their own, approved on its card. `why`: what ended it
     * that is not the command's own doing. `gone`: its card or topic is no more, so nothing is written back.
     */
    type Run = { topicId: string; card: string; command: string; one: Command; why?: string; gone?: true };
    const runs = new Set<Run>();
    let stopping = false;
    ctx.on('host.stopping', () => { stopping = true; });
    const end = (pick: (run: Run) => boolean, why: string | undefined) => {
      for (const run of runs) {
        if (!pick(run)) continue;
        if (why === undefined) run.gone = true;
        else run.why ??= why;
        void run.one.close();
      }
    };
    ctx.on('topic.updated', ({ topic }) => {
      if (topic.deletedAt) end((run) => run.topicId === topic.id, '主题已删除');
      else if (topic.archivedAt !== null) end((run) => run.topicId === topic.id, '主题已归档');
    });
    ctx.on('topic.purged', ({ topicIds }) => end((run) => topicIds.includes(run.topicId), undefined));
    ctx.on('message.deleted', ({ id }) => end((run) => run.card === id, undefined));
    ctx.when('restart', (restart) => restart.registerBusy(() => [...runs]
      .filter((run) => run.one.session && !run.one.session.closing)
      .map((run) => `机主的终端里正在执行「${clip(run.command)}」`)));

    const visible = (what: string, value: string) => {
      if (UNSEEN.test(value)) throw new ArgsError(`${what}里有控制字符、换行或看不见的字符，卡上显示的会和执行的不一样`);
    };
    ctx.effect(entry.op({
      name: 'terminal.run',
      about: '请机主在本机终端里执行一条要本人输入的命令，比如要输密码、二次验证码或去浏览器授权的 npm login、npm publish、ssh-copy-id。机主批准后可在控制台（本机或已配对的远程设备）打开终端，命令在里面运行，机主直接在终端里输入。结束后结果写回审批卡：「已执行」就是退出码 0；失败写明退出码或信号，只有运行期间终端没收到过任何输入才附最后几行输出。不需要机主输入的命令自己执行。',
      input: object({
        topicId: { type: 'string' },
        command: { type: 'string', description: `一行命令，用机主本机账号的 shell 执行。首尾不能有空白，不能有换行、控制字符或看不见的字符，最长 ${RUN_LIMIT} 字` },
        cwd: { type: 'string', description: '工作目录的绝对路径，省略时用主题目录' },
      }, ['topicId', 'command']),
      http: ['POST', '/api/terminal/run'], topic: 'topicId', agent: 'approve', loosen: 'owner', localPage: true,
      validate({ topicId, command, cwd }: { topicId: string; command: string; cwd?: string }) {
        if (!command.trim()) throw new ArgsError('命令不能是空的');
        if (command.length > RUN_LIMIT) throw new ArgsError(`命令最长 ${RUN_LIMIT} 字`);
        if (command !== command.trim()) throw new ArgsError('命令首尾不能有空白');
        visible('命令', command);
        activeTopic(topicId);
        if (cwd === undefined) return;
        visible('工作目录', cwd);
        if (!isAbsolute(cwd)) throw new ArgsError('工作目录要写绝对路径');
        if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) throw new ArgsError(`没有这个目录：${cwd}`);
      },
      approval: ({ topicId, command, cwd }: { topicId: string; command: string; cwd?: string }) => ({
        title: '在本机终端执行命令', target: command,
        impact: `工作目录：${cwd ?? topics.get(topicId)?.dir ?? ''}。用你的本机账号运行，可以在终端里输入密码或验证码`,
      }),
      async run({ topicId, command, cwd }: { topicId: string; command: string; cwd?: string }, caller) {
        const card = caller.approvalCard;
        if (!card) throw new HttpError(409, '这条命令只能经审批卡由机主批准后执行');
        const cards = ctx.when('cards');
        if (!cards) throw new HttpError(409, '请先启用卡片插件');
        const topic = activeTopic(topicId);
        const { one, terminal } = newCommand(shellLine(command), cwd ?? topic.dir);
        const run: Run = { topicId, card, command, one };
        runs.add(run);
        try {
          try {
            cards.report(card, { live: { render: 'terminal', data: { path: terminal.path, title: clip(command), note: '第一次打开终端时开始执行' } } });
          } catch (error) {
            await terminal.close();
            throw error;
          }
          const exit = await terminal.exited;
          // The host is going away, or the card is: the outcome is said after the restart, or not at all.
          if (stopping || run.gone) return new Promise<never>(() => {});
          if (one.failed !== undefined) throw new Error(`命令没能启动：${one.failed}`);
          if (!one.session) throw new Error(`${run.why ?? '终端已关闭'}，命令没有执行`);
          if (exit.code === 0 && !exit.signal) return;
          const how = exit.signal ? `被信号 ${exit.signal} 结束` : `退出码 ${exit.code}`;
          const said = run.why ? `${run.why}，命令在运行中被结束（${how}），可能只执行了一部分` : `命令${exit.signal ? how : `失败，${how}`}`;
          // Anything typed may be echoed back, and its echo can come at any time: then none of the output is told.
          const tail = one.session.typed ? '。运行期间终端收到过输入，不附输出' : exit.tail ? `。最后几行输出：\n${exit.tail}` : '';
          throw new Error(said + tail);
        } finally {
          runs.delete(run);
        }
      },
    }));
    ctx.effect(async () => {
      for (const run of runs) run.why ??= '终端插件已停用';
      await Promise.all([...commands.values()].map((one) => one.close()));
    });
    transport('/api/terminals/:id', 'terminal.command_', (id) => commands.get(id)?.session, (id) => commands.get(id)?.attach());

    const xterm = packageRoot('@xterm/xterm', import.meta.url);
    const fit = packageRoot('@xterm/addon-fit', import.meta.url);
    for (const [prefix, dir] of Object.entries({ xterm: join(xterm, 'lib'), fit: join(fit, 'lib'), css: join(xterm, 'css') })) {
      ctx.effect(entry.files(`/terminal/lib/${prefix}/`, dir));
    }
  },
};

export default terminal;
