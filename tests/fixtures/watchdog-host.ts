import assert from 'node:assert/strict';
import childProcess, { type ChildProcess } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createSessionContext } from '../../src/core/instances.ts';
import { startChild } from '../../src/core/spawn.ts';
import { Phase } from '../../src/sdk/hooks.ts';
import { startHost } from '../../src/main.ts';

const [home, mode, port = '0'] = process.argv.slice(2) as [string, string, string?];
const fixture = fileURLToPath(new URL('./watchdog-child.ts', import.meta.url));
if (mode === 'early' || mode === 'spawning') {
  const group = join(home, 'early.group');
  if (mode === 'spawning') {
    // Kill this fixture host inside startChild, as soon as the launcher has a PID.
    childProcess.spawn = new Proxy(childProcess.spawn, {
      apply(spawn, self, args) {
        const proc = Reflect.apply(spawn, self, args) as ChildProcess;
        writeFileSync(group, String(proc.pid));
        process.kill(process.pid, 'SIGKILL');
        return proc;
      },
    });
    syncBuiltinESMExports();
  }
  const child = startChild(process.execPath, [fixture, 'acp', join(home, 'early')], { cwd: home, onLine() {} });
  writeFileSync(group, String(child.pid));
  process.kill(process.pid, 'SIGKILL');
} else {
  process.env.HOSTLET_PORT = port;
  const { runtime, stop, url, problems } = await startHost(['--home', home]);
  process.once('SIGTERM', () => void stop().finally(() => process.exit(0)));
  assert.deepEqual(problems, []);
  const topic = runtime.get('topics').create({ title: 'Watchdog fixture' });
  const save = runtime.get('members').save;
  const command = (role: string) => [process.execPath, fixture, role, join(home, role)]
    .map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(' ');
  const member = save({ name: 'Watchdog ACP', adapter: 'agy', options: { command: command('acp') } });
  const runner = save({ name: 'Watchdog job runner', adapter: 'echo' });
  runtime.get('a2a').send({ topicId: topic.id, from: { kind: 'member', id: 'owner' }, targets: [member.id], content: 'Hold a turn open' });
  const sessionCtx = createSessionContext(topic, runner, 'zh');
  await runtime.runPipeline(Phase.SESSION_MCP, sessionCtx);
  const servers = sessionCtx.mcpServers;
  const mcp = servers.find(({ name }) => name === 'hostlet')!;
  const response = await fetch(mcp.url!, {
    method: 'POST', headers: { 'content-type': 'application/json', ...mcp.headers },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'job_start', arguments: { command: 'exec ' + command('job') } },
    }),
  });
  assert.equal(response.status, 200);
  const { result } = await response.json() as { result: { isError?: boolean; content: [{ text: string }] } };
  assert.notEqual(result.isError, true, result.content[0].text);
  process.send!({ url });
}
