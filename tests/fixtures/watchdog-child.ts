import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, record] = process.argv.slice(2) as [string, string];
const launch = (role: string, options: { detached?: boolean; env?: NodeJS.ProcessEnv } = {}) =>
  spawn(process.execPath, [process.argv[1]!, role, record], { stdio: 'ignore', ...options }).unref();

if (mode === 'leaf') {
  process.on('SIGTERM', () => writeFileSync(record + '.term', 'received'));
  writeFileSync(record + '.leaf', String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'detached-leaf') {
  process.on('SIGTERM', () => {});
  writeFileSync(record + '.detached', String(process.pid));
  // Model a worker stuck synchronously without spending CPU on a busy loop.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
} else if (mode === 'orphaning-parent') {
  launch('detached-leaf', { detached: true });
} else if (mode === 'unmarked-parent') {
  launch('detached-leaf', { detached: true });
  writeFileSync(record + '.detached-parent', String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'nested-host') {
  const { startChild } = await import('../../src/core/spawn.ts');
  // macOS hides the shell's environment. The same-group leaf deliberately has no spawn ID either.
  startChild('/bin/sh', ['-c', `
    printf '%s' "$$" > "$3.leader"
    "$1" "$2" orphaning-parent "$3"
    /usr/bin/env -i "$1" "$2" leaf "$3" &
    wait
  `, 'fixture', process.execPath, process.argv[1]!, record], { cwd: process.cwd(), onLine() {} });
  setInterval(() => {}, 1000);
} else {
  launch('leaf');
  if (mode === 'unmarked') launch('unmarked-parent', { detached: true, env: {} });
  else launch('orphaning-parent');
  writeFileSync(record + '.leader', String(process.pid));
  if (mode === 'acp') {
    createInterface({ input: process.stdin }).on('line', (line) => {
      const request = JSON.parse(line);
      if (request.method === 'session/prompt') return; // Leave the real A2A turn in flight.
      const result = request.method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: {} }
        : { sessionId: 'watchdog-fixture' };
      console.log(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
    });
    // Closing the RPC pipes alone should not terminate the fixture after a host crash.
  }
  setInterval(() => {}, 1000);
}
