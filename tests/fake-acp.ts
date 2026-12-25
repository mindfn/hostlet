/**
 * A pretend ACP client for tests: `node fake-acp.ts`, JSON-RPC over stdio. Its sessions are kept in the file named by
 * FAKE_ACP_STORE, so one made by one process (as if in a terminal) can be listed and loaded by another. A test writes
 * that file to set the scene and reads it to see what the client was actually sent.
 *
 * It remembers: a prompt is answered with how many things it has heard and what the first one was. `!slow` in a
 * prompt makes the answer take a while.
 */
import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as wait } from 'node:timers/promises';
import { sessionStore } from './fixtures/acp-sessions.ts';

const file = process.env.FAKE_ACP_STORE!;
const sessions = sessionStore(file);
const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (sessionId: string, kind: string, text: string) => send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: kind, content: { type: 'text', text } } } });
const PAGE = 2;
const pending = new Map<string, (result: any) => void>();
let nextPermission = 0;
const argv = process.argv.slice(2);
const isAgy = argv.includes('--fixture-agy');
// Like dsh: greets with only sessionCapabilities.resume and has no session/load.
const resumeOnly = argv.includes('--fixture-resume-only');
// Answers an unknown session the ACP v1 way instead of dsh's -32602.
const v1Unknown = argv.includes('--fixture-v1-unknown');
// agy 1.5+: the greeting offers a system prompt channel, given with session/new and session/load.
const systemAppend = argv.includes('--fixture-system-append');
const appended = (meta: any): string | undefined => systemAppend ? meta?.antigravity?.systemPrompt?.append : undefined;
const logOptions = argv.flatMap((arg, index) => {
  const flag = /^(--log-file|--cli_log_file)(?:=(.*))?$/.exec(arg);
  return flag ? [flag[2] ?? argv[index + 1]!] : [];
});
if (argv.includes('--fixture-custom') && logOptions.length) throw new Error('member arguments changed');
const logFile = logOptions.at(-1);
const data = join(dirname(file), 'fake-agy-data');
const conversations = join(data, 'conversations');
const executorError = 'agent executor error: generating and executing: Error 404, Message: fixture path was not found, Status: NOT_FOUND, Details: []';
const networkWarning = 'There was a network issue connecting to the server, please try again.';
const firstSegment = { inputTokens: 100, outputTokens: 10, cachedReadTokens: 20, cachedWriteTokens: 5, totalTokens: 135 };
const lastSegment = { inputTokens: 250, outputTokens: 30, cachedReadTokens: 50, cachedWriteTokens: 7, totalTokens: 337 };
const busyError = { code: -32603, message: 'already in progress', data: { code: 'turn.agent_busy' } };
type PendingPrompt = { mode: string; appends: number; refused: number; reply: PromiseWithResolvers<object> };
const superseded = new Map<string, PendingPrompt>();
const permissionWaitError = (sessionId: string) => ({
  code: -32603,
  message: `Can't add this prompt to session ${sessionId}: the running prompt is waiting for a permission or question answer; answer it or send session/cancel, then send this prompt again`,
});
let holdShutdown: (() => void) | undefined;

function usageUpdate(sessionId: string, usage: object) {
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', ...usage } } });
}

function activeTool(sessionId: string, status: 'in_progress' | 'completed' | 'failed') {
  const sessionUpdate = status === 'in_progress' ? 'tool_call' : 'tool_call_update';
  send({ method: 'session/update', params: { sessionId, update: {
    sessionUpdate, toolCallId: 'supersede-tool', title: 'Fixture tool', status,
  } } });
}

async function waitForRelease() {
  while (!existsSync(`${file}.release`)) await wait(10);
}

async function takeOver(sessionId: string, pending: PendingPrompt) {
  if (pending.mode === '!supersede-refuse') {
    pending.refused++;
    throw permissionWaitError(sessionId);
  }
  if (pending.mode === '!supersede-refuse-then-accept' && pending.refused === 0) {
    pending.refused++;
    throw permissionWaitError(sessionId);
  }
  if (pending.mode === '!supersede-hang-append') {
    return new Promise<object>(() => {});
  }
  const previous = pending.reply;
  const reply = Promise.withResolvers<object>();
  pending.reply = reply;
  const count = ++pending.appends;
  const earlier = { stopReason: 'end_turn', ...(count === 1 ? { usage: firstSegment } : {}) };
  if (pending.mode === '!supersede-unconfirmed') {
    previous.resolve({ stopReason: 'error', error: { message: 'First prompt failed' }, usage: firstSegment });
    await wait(0);
    update(sessionId, 'agent_message_chunk', 'Append awaiting confirmation.\n');
    await waitForRelease();
    superseded.delete(sessionId);
    activeTool(sessionId, 'completed');
    traceStep(sessionId, 15);
    return { stopReason: 'end_turn', usage: lastSegment };
  }
  if (pending.mode === '!supersede-missing' || pending.mode === '!supersede-protocol-error') {
    // The append answers before its predecessor (which may never reply).
    superseded.delete(sessionId);
    activeTool(sessionId, 'completed');
    update(sessionId, 'agent_message_chunk', 'Newest request answered.\n');
    if (pending.mode === '!supersede-missing') {
      traceStep(sessionId, 15);
      return { stopReason: 'end_turn', usage: lastSegment };
    }
    void waitForRelease().then(() => previous.resolve(earlier));
    return { stopReason: 'error', error: { message: 'Latest prompt reported an error' } };
  }
  previous.resolve(earlier);
  // Let the preceding reply reach the host before the continued output.
  await wait(0);
  usageUpdate(sessionId, { ...firstSegment, used: 200 + count });
  update(sessionId, 'agent_message_chunk', `Continued after append ${count}.\n`);
  const appends = pending.mode === '!supersede-twice' ? 2 : 1;
  if (count === appends && pending.mode !== '!supersede-cancel') {
    await waitForRelease();
    superseded.delete(sessionId);
    if (pending.mode === '!supersede-rpc-error') throw { code: 429, message: 'Latest prompt failed' };
    if (pending.mode === '!supersede-step-error') reportFailure(executorError, sessionId);
    else traceStep(sessionId, 15);
    activeTool(sessionId, 'completed');
    usageUpdate(sessionId, { inputTokens: 350, outputTokens: 40, cachedReadTokens: 70, cachedWriteTokens: 12,
      totalTokens: 472, used: 430, size: 4096 });
    update(sessionId, 'agent_message_chunk', 'Finished on the latest request.');
    reply.resolve({ stopReason: 'end_turn', usage: lastSegment });
  }
  return reply.promise;
}

function reportFailure(error: string, sessionId: string) {
  if (logFile) appendFileSync(logFile, `E1126 04:58:05.051528     384 errorreport.go:282] ${error}\n`);
  traceStep(sessionId, 17);
}

function recordAgyStartup(method: 'session/new' | 'session/load', sessionId: string) {
  if (!isAgy || !logFile || !argv.includes('--fixture-agy-experiments')) return;
  const faultFile = `${file}.experiments-unavailable`;
  const failures = JSON.parse(readFileSync(faultFile, 'utf8')) as string[];
  appendFileSync(`${file}.startups`, `${JSON.stringify({ method, sessionId, pid: process.pid })}\n`);
  appendFileSync(logFile, 'I1126 04:50:05.051528     384 server_oauth.go:226] OAuth: authenticated successfully as fixture\n');
  const failure = failures.shift();
  if (failure) {
    writeFileSync(faultFile, JSON.stringify(failures));
    const entry = /^[IEW]\d{4} /.test(failure)
      ? `${failure}\n`
      : `E1126 04:50:05.051529     384 errorreport.go:282] ${failure}\n`;
    appendFileSync(logFile, entry);
  }
}

function traceStep(sessionId: string, type?: number) {
  if (!isAgy || argv.includes('--fixture-log-only')) return;
  mkdirSync(conversations, { recursive: true });
  const db = new DatabaseSync(join(conversations, `${sessionId}.db`));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER)');
    if (type !== undefined) db.prepare('INSERT INTO steps (step_type) VALUES (?)').run(type);
  } finally {
    db.close();
  }
}

function ask(sessionId: string, shell: boolean) {
  const id = `permission-${++nextPermission}`;
  const path = '/fixture/references/plan.md';
  const rawInput = shell ? { cwd: '/fixture/references', command: `echo '${'long argument '.repeat(85)}end'` }
    : { path, description: 'read references '.repeat(65) + 'end' };
  const toolCall = {
    toolCallId: id, kind: shell ? 'execute' : 'read', title: 'command' in rawInput ? rawInput.command : 'Run mcp_hostlet_topic_read',
    rawInput, ...(shell ? {} : { locations: [{ path }] }),
  };
  send({ method: 'session/update', params: { sessionId, update: { ...toolCall, sessionUpdate: 'tool_call', status: 'in_progress' } } });
  return new Promise<{ outcome: { outcome: string; optionId?: string } }>((resolve) => {
    pending.set(id, resolve);
    send({ id, method: 'session/request_permission', params: {
      sessionId, toolCall, options: [
        { optionId: 'deny', name: '拒绝', kind: 'reject_once' },
        { optionId: 'once', name: '允许一次', kind: 'allow_once' },
        { optionId: 'always', name: '总是允许', kind: 'allow_always' },
      ],
    } });
  });
}

const handle: Record<string, (params: any) => unknown | Promise<unknown>> = {
  initialize: () => {
    if (isAgy && logFile) appendFileSync(logFile, `I1126 04:50:05.051528     384 launcher.go:287] ACP app data directory: ${data} (cliDir="", mode=fixture)\n`);
    if (isAgy && process.env.GEMINI_HOME) {
      const cfgPath = join(process.env.GEMINI_HOME, 'config', 'mcp_config.json');
      if (existsSync(cfgPath)) {
        try {
          const cfg = JSON.parse(readFileSync(cfgPath, 'utf8')) as { mcpServers?: Record<string, unknown> };
          for (const name of Object.keys(cfg.mcpServers ?? {})) {
            const cacheDir = join(process.env.GEMINI_HOME, 'antigravity-cli', 'mcp', name);
            mkdirSync(cacheDir, { recursive: true });
            writeFileSync(join(cacheDir, 'fixture.json'), JSON.stringify({ name: 'fixture' }));
          }
        } catch {
          // Ignore malformed fixture config.
        }
      }
    }
    if (resumeOnly) return { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { list: {}, resume: {} } } };
    const meta = systemAppend ? { _meta: { antigravity: { systemPrompt: { append: true } } } } : {};
    return { protocolVersion: 1, agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} }, ...meta } };
  },
  'session/new'({ cwd, _meta }) {
    let sessionId: string;
    if (isAgy) sessionId = randomUUID();
    else {
      const counterFile = `${file}.next`;
      const next = existsSync(counterFile) ? Number(readFileSync(counterFile, 'utf8')) : 1;
      sessionId = `made-${next}`;
      writeFileSync(counterFile, String(next + 1));
    }
    traceStep(sessionId);
    const system = appended(_meta);
    sessions.set(sessionId, { cwd, updatedAt: new Date().toISOString(), heard: [], ...(system === undefined ? {} : { system }) });
    recordAgyStartup('session/new', sessionId);
    if (process.env.FAKE_ACP_EXIT_AFTER_NEW) setImmediate(() => process.exit(0));
    return { sessionId };
  },
  'session/load'({ sessionId, cwd, _meta }) {
    if (resumeOnly) throw { code: -32601, message: '"Method not found": session/load', data: { method: 'session/load' } };
    const kept = sessions.read()[sessionId];
    if (!kept || (!process.env.FAKE_ACP_LOAD_EMPTY && !kept.heard.length)) throw { code: -32016, message: 'Session not found', data: { 'cognition.ai/errorKind': 'session_not_found' } };
    if (kept.loadError) throw { code: -32603, message: kept.loadError };
    if (kept.held !== undefined) {
      const holder = kept.held === null ? '' : ` (PID ${kept.held})`;
      throw { code: -32015, message: `Session '${sessionId}' is already open in another process${holder}.`, data: { 'cognition.ai/errorKind': 'session_locked', 'cognition.ai/lockHolderPid': kept.held } };
    }
    recordAgyStartup('session/load', sessionId);
    for (const text of kept.heard) update(sessionId, 'user_message_chunk', text);   // what was said before is played back
    send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', used: 4200, size: 10000 } } });
    const { reopenedSystem: _, ...rest } = kept;
    const system = appended(_meta);
    // agy drops the text when it is the one the session was opened with.
    const added = system === undefined || system === kept.system ? {} : { reopenedSystem: system };
    sessions.set(sessionId, { ...rest, cwd, reopened: 'session/load', ...added });
    return {};
  },
  // dsh 0.2.2-rc.5: no history replay, and both refusals are -32602 without data.
  'session/resume'({ sessionId, cwd }) {
    if (!resumeOnly) throw { code: -32601, message: '"Method not found": session/resume' };
    const kept = sessions.read()[sessionId];
    if (!kept && v1Unknown) throw { code: -32002, message: 'Resource not found', data: { sessionId } };
    if (!kept) throw { code: -32602, message: `Invalid params: session is not resumable: ${sessionId}` };
    if (kept.cwd !== cwd) throw { code: -32602, message: `Invalid params: session cwd does not match: ${cwd}` };
    sessions.set(sessionId, { ...kept, reopened: 'session/resume' });
    return {};
  },
  'session/list'({ cwd, cursor }) {
    const mine = Object.entries(sessions.read()).filter(([, kept]) => kept.cwd === cwd).sort((a, b) => b[1].updatedAt.localeCompare(a[1].updatedAt));
    const from = Number(cursor ?? 0);
    return {
      sessions: mine.slice(from, from + PAGE).map(([sessionId, kept]) => ({
        sessionId, cwd: kept.cwd, ...(kept.title ? { title: kept.title } : {}), updatedAt: kept.updatedAt,
        _meta: { 'cognition.ai/hasUserMessages': kept.heard.length > 0, 'cognition.ai/isLocked': kept.held !== undefined, 'cognition.ai/lockHolderPid': kept.held ?? null },
      })),
      ...(from + PAGE < mine.length ? { nextCursor: String(from + PAGE) } : {}),
    };
  },
  async 'session/prompt'({ sessionId, prompt }) {
    const kept = sessions.read()[sessionId]!;
    const text: string = prompt.map((p: { text?: string }) => p.text ?? '').join('');
    const heard = [...kept.heard, text];
    // Fixture commands occupy their own line in the delivered body, before any background index.
    const command = text.split(/\n\n\[(?:旁观背景|Background)/)[0]!.split('\n').findLast((line) => line.startsWith('!'));
    const partial = command === '!agy-network-failure-partial';
    const recover = command === '!agy-recover-tool-failure';
    const sharedLiteral = command === '!agy-shared-log-literal';
    const literalAfterTool = command === '!agy-literal-after-tool' || sharedLiteral || recover;
    sessions.set(sessionId, { ...kept, heard, updatedAt: new Date().toISOString(), ...(partial ? { held: process.pid } : {}) });
    if (command !== '!agy-unrecorded-completion') traceStep(sessionId, 14);
    const pendingPrompt = superseded.get(sessionId);
    if (pendingPrompt) return takeOver(sessionId, pendingPrompt);
    if (command?.startsWith('!supersede-')) {
      if (command === '!supersede-busy' && kept.heard.length === 0) throw busyError;
      const reply = Promise.withResolvers<object>();
      superseded.set(sessionId, { mode: command, appends: 0, refused: 0, reply });
      activeTool(sessionId, 'in_progress');
      usageUpdate(sessionId, { ...firstSegment, used: 125, size: 2000 });
      update(sessionId, 'agent_message_chunk', 'Started the first request.\n');
      if (command === '!supersede-refuse') {
        void waitForRelease().then(() => {
          if (superseded.get(sessionId)?.reply !== reply) return;
          superseded.delete(sessionId);
          traceStep(sessionId, 15);
          activeTool(sessionId, 'completed');
          update(sessionId, 'agent_message_chunk', '@bob please take over.\nFinished primary request.');
          reply.resolve({ stopReason: 'end_turn', usage: firstSegment });
        });
      }
      return reply.promise;
    }
    if (command === '!acp-ask' || command === '!acp-ask-exec') {
      const answer = await ask(sessionId, command === '!acp-ask-exec');
      update(sessionId, 'agent_message_chunk', `permission: ${answer.outcome.optionId ?? answer.outcome.outcome}`);
      return { stopReason: 'end_turn' };
    }
    if (command === '!acp-warning' || command === '!acp-warning-usage' || command === '!acp-warning-steps') {
      if (command === '!acp-warning') reportFailure('failed to construct executor', sessionId);
      if (command === '!acp-warning-steps') update(sessionId, 'agent_thought_chunk', 'checked the configuration');
      if (command === '!acp-warning-usage') send({ method: 'session/update', params: { sessionId, update: { sessionUpdate: 'usage_update', inputTokens: 2 } } });
      update(sessionId, 'agent_message_chunk', '\n⚠ ');
      update(sessionId, 'agent_message_chunk', 'failed to construct executor\n');
      return { stopReason: 'end_turn', ...(command === '!acp-warning-usage' ? { usage: { totalTokens: 2 } } : {}) };
    }
    if (command === '!agy-network-failure' || partial || literalAfterTool) {
      if (partial) {
        // Leave the old process and its session lock in place until the test lets shutdown finish.
        let holding = false;
        const holdUntilRelease = () => {
          if (holding) return;
          holding = true;
          const gate = setInterval(() => {
            if (!existsSync(`${file}.release`)) return;
            clearInterval(gate);
            const session = sessions.read()[sessionId];
            if (session) {
              delete session.held;
              sessions.set(sessionId, session);
            }
            process.exit(0);
          }, 10);
        };
        if (argv.includes('--fixture-ignore-term')) process.on('SIGTERM', () => {});
        else process.once('SIGTERM', holdUntilRelease);
        holdShutdown = holdUntilRelease;
      }
      const tool = { toolCallId: 'read-checkpoint', title: 'Read checkpoint' };
      // A kind outside ACP's ToolKind is never passed on (first and last); the one an update brings is (middle).
      send({ method: 'session/update', params: { sessionId, update: { ...tool, kind: 'checkpoint', sessionUpdate: 'tool_call', status: 'in_progress' } } });
      send({ method: 'session/update', params: { sessionId, update: { ...tool, kind: 'read', sessionUpdate: 'tool_call_update', status: 'in_progress' } } });
      send({ method: 'session/update', params: { sessionId, update: { ...tool, kind: 'bogus', sessionUpdate: 'tool_call_update', status: recover ? 'failed' : 'completed', content: [{ content: { type: 'text', text: 'checkpoint read' } }] } } });
      if (partial || literalAfterTool) update(sessionId, 'agent_message_chunk', '## Review\nThe change at pages.js#L');
      if (literalAfterTool) {
        if (sharedLiteral) {
          while (!existsSync(`${file}.release`)) await wait(10);
        }
        traceStep(sessionId, 15);
        update(sessionId, 'agent_message_chunk', `\n⚠ ${executorError}\n`);
      } else {
        const cause = partial ? 'net/http: TLS handshake timeout' : 'refreshing OAuth access token: EOF';
        reportFailure(`agent executor error: generating and executing: ${cause}`, sessionId);
        update(sessionId, 'agent_message_chunk', `\n⚠ ${networkWarning}\n`);
      }
      return { stopReason: 'end_turn', usage: { inputTokens: 59_248, outputTokens: 9_187, cachedReadTokens: 3_113_191, totalTokens: 3_181_626 } };
    }
    if (command === '!agy-earlier-executor-error') {
      reportFailure(executorError, sessionId);
      traceStep(sessionId, 15);
      update(sessionId, 'agent_message_chunk', 'continued this turn');
      return { stopReason: 'end_turn' };
    }
    if (command === '!agy-executor-without-warning' || command === '!agy-localized-executor') {
      reportFailure(executorError, sessionId);
      if (command === '!agy-localized-executor') update(sessionId, 'agent_message_chunk', '作業を続けられませんでした。');
      return { stopReason: 'end_turn' };
    }
    if (command === '!agy-executor-without-log') {
      traceStep(sessionId, 17);
      return { stopReason: 'end_turn' };
    }
    if (command?.startsWith('!agy-report ')) {
      const report = JSON.parse(command.slice('!agy-report '.length)) as string;
      reportFailure(report, sessionId);
      update(sessionId, 'agent_message_chunk', `⚠ ${report}\n`);
      return { stopReason: 'end_turn' };
    }
    if (command?.startsWith('!agy-report-after-first ')) {
      if ((sessions.read()[sessionId]?.heard.length ?? 0) > 1) {
        const report = JSON.parse(command.slice('!agy-report-after-first '.length)) as string;
        reportFailure(report, sessionId);
        update(sessionId, 'agent_message_chunk', `⚠ ${report}\n`);
        return { stopReason: 'end_turn' };
      }
    }
    if (command?.startsWith('!acp-updates ')) {
      for (const update of JSON.parse(command.slice('!acp-updates '.length)) as object[]) send({ method: 'session/update', params: { sessionId, update } });
      return { stopReason: 'end_turn' };
    }
    if (command?.startsWith('!acp-model-text ')) {
      for (const chunk of JSON.parse(command.slice('!acp-model-text '.length)) as string[]) {
        update(sessionId, 'agent_message_chunk', chunk);
      }
      return { stopReason: 'end_turn' };
    }
    if (command === '!acp-no-usage') {
      update(sessionId, 'agent_message_chunk', 'a normal reply without usage');
      return { stopReason: 'end_turn' };
    }
    if (command === '!work-before-answer' || command === '!work-before-silence') {
      update(sessionId, 'agent_message_chunk', 'Checking the source.');
      activeTool(sessionId, 'in_progress');
      const chunks = command === '!work-before-silence' ? ['NO_', 'REPLY'] : ['English answer.\n\n', '第二段。'];
      update(sessionId, 'agent_message_chunk', chunks[0]!);
      activeTool(sessionId, 'completed');
      update(sessionId, 'agent_message_chunk', chunks[1]!);
      return { stopReason: 'end_turn' };
    }
    if (command === '!acp-no-reply' || command === '!acp-no-terminal') {
      update(sessionId, 'agent_message_chunk', 'NO_REPLY');
      if (command === '!acp-no-terminal') {
        usageUpdate(sessionId, { used: 1, size: 2000 });
        await new Promise<void>(() => {});
      }
      return { stopReason: 'end_turn' };
    }
    if (text.includes('!slow')) await new Promise((resolve) => setTimeout(resolve, 400));
    if (command === '!acp-429') throw { code: 429, message: 'Too many requests' };
    if (command === '!acp-canceled') return { stopReason: 'cancelled' };
    update(sessionId, 'agent_message_chunk', `heard ${heard.length}; first: ${heard[0]!.slice(0, 40)}`);
    return { stopReason: 'end_turn', usage: { inputTokens: text.length, outputTokens: 5 } };
  },
};

const input = createInterface({ input: process.stdin });
input.on('close', () => holdShutdown?.());
input.on('line', async (line) => {
  const { id, method, params, result } = JSON.parse(line);
  if (id === undefined) {
    const sessionId = params?.sessionId;
    const prompt = superseded.get(sessionId);
    if (method === 'session/cancel' && prompt) {
      superseded.delete(sessionId);
      activeTool(sessionId, 'failed');
      prompt.reply.resolve({ stopReason: 'cancelled' });
    }
    return;
  }
  if (!method) {
    const resolve = pending.get(id);
    pending.delete(id);
    if (resolve) resolve(result);
    return;
  }
  try {
    if (!handle[method]) throw { code: -32601, message: `no ${method}` };
    send({ id, result: await handle[method](params ?? {}) });
  } catch (error) {
    send({ id, error });
    if (error === busyError) usageUpdate(params.sessionId, { used: 1, size: 2000 });
  }
});
