import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { InstanceEvent, Member } from '../src/core/types.ts';
import { claudeAdapter } from '../src/plugins/adapter-claude/index.ts';

// A CLI that answers, then stays alive as Claude Code does while a background task of its own is still running.
const fixture = `
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
const [log, ...args] = process.argv.slice(2);
if (args.includes('--help')) process.exit(0);
for await (const _ of process.stdin) {}
const task = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
appendFileSync(log, JSON.stringify({ pid: process.pid, task: task.pid }) + '\\n');
const send = (line) => process.stdout.write(JSON.stringify(line) + '\\n');
send({ type: 'system', subtype: 'init', session_id: 'session-1' });
send({ type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'ok' }] } });
send({ type: 'result', subtype: 'success', usage: { input_tokens: 1, output_tokens: 1 } });
setTimeout(() => {}, 60000);
`;

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('a new turn ends the process tree an earlier turn left running, so the member has one CLI in the topic', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-single-'));
  const script = join(dir, 'claude.mjs'), log = join(dir, 'turns.log');
  writeFileSync(script, fixture);
  const command = `"${process.execPath}" "${script}" "${log}"`;
  const waiters = new Map<string, () => void>();
  const ended: string[] = [];
  const instance = claudeAdapter.open({
    topicId: 'topic',
    member: { id: 'clay', kind: 'agent', name: 'Clay', handle: 'clay', adapter: 'claude', options: {}, enabled: true } as Member,
    log() {},
    emit(event: InstanceEvent) {
      if (event.type === 'turn_end') {
        ended.push(`${event.turn}:${event.outcome}`);
        waiters.get(event.turn)?.();
      }
    },
  });
  const pids = () => readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { pid: number; task: number });
  t.after(async () => {
    await instance.stop({ force: true });
    try {
      for (const { pid, task } of pids()) for (const one of [pid, task]) if (alive(one)) process.kill(one, 'SIGKILL');
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const run = async (turnId: string, sessionId?: string) => {
    await instance.start({ opening: !sessionId, cwd: dir, ...(sessionId ? { sessionId } : {}), systemPrompt: '', mcpServers: [], options: { command } });
    const done = new Promise<void>((resolve) => waiters.set(turnId, resolve));
    instance.send({ turnId, text: 'hi' });
    await Promise.race([done, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('turn timeout')), 10_000).unref())]);
  };

  await run('t1');
  const [first] = pids();
  assert.ok(alive(first.pid) && alive(first.task), 'the CLI and its background task outlive the answered turn');

  await run('t2', 'session-1');
  const [, second] = pids();
  assert.ok(!alive(first.pid), 'the earlier CLI is gone once the next turn starts');
  assert.ok(!alive(first.task), 'and so is the background task it was waiting on');
  assert.ok(alive(second.pid), 'only the new turn\'s CLI is left');
  assert.equal(instance.pid, second.pid);
  assert.deepEqual(ended, ['t1:completed', 't2:completed'], 'ending the leftover CLI does not touch the finished turn');
});

test('a turn that cannot start after a leftover CLI fails with the reason instead of being lost', { skip: process.platform === 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-single-'));
  const script = join(dir, 'claude.mjs'), log = join(dir, 'turns.log');
  writeFileSync(script, fixture);
  const command = `"${process.execPath}" "${script}" "${log}"`;
  const waiters = new Map<string, (event: Extract<InstanceEvent, { type: 'turn_end' }>) => void>();
  const instance = claudeAdapter.open({
    topicId: 'topic',
    member: { id: 'clay', kind: 'agent', name: 'Clay', handle: 'clay', adapter: 'claude', options: {}, enabled: true } as Member,
    log() {},
    emit(event: InstanceEvent) {
      if (event.type === 'turn_end') waiters.get(event.turn)?.(event);
    },
  });
  t.after(async () => {
    await instance.stop({ force: true });
    try {
      for (const line of readFileSync(log, 'utf8').trim().split('\n')) {
        const { pid, task } = JSON.parse(line) as { pid: number; task: number };
        for (const one of [pid, task]) if (alive(one)) process.kill(one, 'SIGKILL');
      }
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  const run = async (turnId: string, input: { sessionId?: string; systemPrompt?: string }) => {
    await instance.start({ opening: !input.sessionId, cwd: dir, systemPrompt: '', ...input, mcpServers: [], options: { command } });
    const done = new Promise<Extract<InstanceEvent, { type: 'turn_end' }>>((resolve) => waiters.set(turnId, resolve));
    instance.send({ turnId, text: 'hi' });
    return Promise.race([done, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('turn timeout')), 10_000).unref())]);
  };

  assert.equal((await run('t1', {})).outcome, 'completed');
  // An opening longer than the system takes for arguments makes the launch itself throw (E2BIG).
  const max = Number(execFileSync('/usr/bin/getconf', ['ARG_MAX'], { encoding: 'utf8' }).trim());
  const failed = await run('t2', { sessionId: 'session-1', systemPrompt: 'x'.repeat(max) });
  assert.equal(failed.outcome, 'failed');
  assert.match(failed.error ?? '', /E2BIG/);
});
