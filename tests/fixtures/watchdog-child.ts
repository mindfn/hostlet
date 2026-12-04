import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [mode, record] = process.argv.slice(2) as [string, string];
if (mode === 'leaf') {
  process.on('SIGTERM', () => writeFileSync(record + '.term', 'received'));
  writeFileSync(record + '.leaf', String(process.pid));
  setInterval(() => {}, 1000);
} else {
  spawn(process.execPath, [process.argv[1]!, 'leaf', record], { stdio: 'ignore' }).unref();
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
