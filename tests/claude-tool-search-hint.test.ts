import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { InstanceEvent, Member, StartInput } from '../src/core/types.ts';
import { claudeAdapter } from '../src/plugins/adapter-claude/index.ts';

const fixture = `
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
const [log, snapshot, ...args] = process.argv.slice(2);
if (args.includes('--help')) {
  process.stdout.write('Usage: claude [options]\\n  --system-prompt-snapshot <on|off>\\n');
  process.exit(0);
}
for await (const _ of process.stdin) {}
const value = (name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
const append = value('--append-system-prompt') ?? '';
const off = value('--system-prompt-snapshot') === 'off';
const resumed = args.includes('--resume');
const previous = existsSync(snapshot) ? readFileSync(snapshot, 'utf8') : null;
let effective;
if (off) { effective = append; if (previous !== null) rmSync(snapshot, { force: true }); }
else if (resumed && previous !== null) effective = previous;
else { effective = append; writeFileSync(snapshot, append); }
const match = /ToolSearch\\("select:([^"]+)"\\)/.exec(effective);
appendFileSync(log, JSON.stringify({ off, resumed, pid: process.pid, session: value('--resume') ?? null, text: effective,
  tools: match ? match[1].split(',').length : 0 }) + '\\n');
const session = value('--resume') ?? 'session-1';
const send = (line) => process.stdout.write(JSON.stringify(line) + '\\n');
send({ type: 'system', subtype: 'init', session_id: session });
send({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'ok' }] } });
send({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } });
// The CLI can still be alive after emitting its result; the bounded timeout lets old code clean it up eventually.
setTimeout(() => {}, 7000);
`;

test('a resumed session drops tools of servers that are no longer mounted, even without a host opening', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-hint-'));
  const script = join(dir, 'claude.mjs'), log = join(dir, 'turns.log'), snapshot = join(dir, 'snapshot');
  writeFileSync(script, fixture);
  const command = `"${process.execPath}" "${script}" "${log}" "${snapshot}"`;
  // Shaped as the host serves them: each names the eager tools the topic can see.
  const hostlet = { name: 'hostlet', url: 'http://127.0.0.1:1/mcp/hostlet', eager: ['host_invoke', 'post_message', 'post_to_topic', 'topic_read'] };
  const plans = { name: 'plans', url: 'http://127.0.0.1:1/mcp/plans', eager: ['plan_list', 'plan_note', 'plan_set', 'plan_start'] };

  let sessionId = '';
  const waiters = new Map<string, () => void>();
  const ended: string[] = [];
  const instance = claudeAdapter.open({
    topicId: 'topic',
    member: { id: 'clay', kind: 'agent', name: 'Clay', handle: 'clay', adapter: 'claude', options: {}, enabled: true } as Member,
    log() {},
    emit(event: InstanceEvent) {
      if (event.type === 'session') sessionId = event.id;
      if (event.type === 'turn_end') {
        ended.push(event.outcome);
        waiters.get(event.turn)?.();
      }
    },
  });
  t.after(async () => {
    await instance.stop({ force: true });
    rmSync(dir, { recursive: true, force: true });
  });
  const start = (servers: StartInput['mcpServers']) => instance.start({
    opening: !sessionId, cwd: dir, ...(sessionId ? { sessionId } : {}), systemPrompt: '', mcpServers: servers, options: { command },
  });
  const run = async (turnId: string) => {
    const done = new Promise<void>((resolve) => waiters.set(turnId, resolve));
    instance.send({ turnId, text: 'hi' });
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([done, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('turn timeout')), 10_000);
      })]);
    } finally {
      clearTimeout(timer);
      waiters.delete(turnId);
    }
  };

  await start([hostlet, plans]);
  await run('t1');
  await start([plans]);
  await run('t2');
  await start([]);
  await run('t3');

  const turns = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.deepEqual(turns.map((turn) => turn.tools), [9, 4, 0], 'the system prompt follows the mounted servers, not a snapshot from the first turn');
  assert.deepEqual(turns.map((turn) => turn.off), [true, true, false], 'the switch follows the opening; the emptied turn only resumes');
  assert.deepEqual(turns.map((turn) => turn.resumed), [false, true, true], 'later turns continue the same session');
  assert.deepEqual(turns.slice(1).map((turn) => turn.session), [sessionId, sessionId]);

  // A session made outside the host recorded its own opening; resuming it with no host opening must keep that one.
  writeFileSync(snapshot, 'NATIVE_OPENING');
  await start([]);
  await run('t4');
  const native = readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line)).at(-1);
  assert.equal(native.off, false, 'no opening of ours means no switch');
  assert.equal(native.text, 'NATIVE_OPENING', 'the native session keeps the opening it had');
  assert.deepEqual(ended, ['completed', 'completed', 'completed', 'completed']);
  await instance.stop({ force: true });
  for (const { pid } of [...turns, native]) assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});
