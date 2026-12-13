import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:net';
import { test } from 'node:test';
// @ts-expect-error The desktop shell is plain JavaScript without types.
import { tcpListeners } from '../packages/desktop/listening.mjs';

const failure = (status: number, stdout = '', stderr = '') => Object.assign(new Error(`exit ${status}`), { status, stdout, stderr });

test('the desktop smoke check tells no listener, a listener and a failed query apart', () => {
  // lsof: nothing found is status 1 with empty streams; a listener is reported; anything else is a failure.
  assert.deepEqual(tcpListeners([1], { platform: 'darwin', exec: () => { throw failure(1); } }), []);
  assert.deepEqual(tcpListeners([1], { platform: 'darwin', exec: () => 'p1\nf5\nn127.0.0.1:4170\n' }), ['127.0.0.1:4170']);
  assert.throws(() => tcpListeners([1], { platform: 'darwin', exec: () => { throw failure(1, '', 'lsof: unsupported option'); } }));
  assert.throws(() => tcpListeners([1], { platform: 'darwin', exec: () => { throw Object.assign(new Error('spawn lsof ENOENT'), { code: 'ENOENT' }); } }));
  // PowerShell stops on any error, so a failed query never reads as none.
  let script = '';
  assert.deepEqual(tcpListeners([7, 8], { platform: 'win32', exec: (_command: string, args: string[]) => { script = args.at(-1)!; return '\r\n'; } }), []);
  assert.match(script, /^\$ErrorActionPreference = 'Stop'; /);
  assert.match(script, /@\(7,8\)/);
  assert.deepEqual(tcpListeners([7], { platform: 'win32', exec: () => '127.0.0.1:61000\r\n' }), ['127.0.0.1:61000']);
  assert.throws(() => tcpListeners([7], { platform: 'win32', exec: () => { throw failure(1, '', 'Get-NetTCPConnection : Access denied'); } }));
  assert.throws(() => tcpListeners([], { platform: 'win32', exec: () => '' }));
});

test('the real query sees a listener of this process', { skip: process.platform === 'linux' }, async (suite) => {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  suite.after(() => { server.close(); });
  const port = (server.address() as { port: number }).port;
  const exec = (command: string, args: string[]) => execFileSync(command, args, { encoding: 'utf8' });
  assert.ok(tcpListeners([process.pid], { exec }).some((one: string) => one.endsWith(`:${port}`)));
});
