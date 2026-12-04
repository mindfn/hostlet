import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startChild } from '../src/core/spawn.ts';
import { startRpc } from '@hostlet/adapter-kit';

test('a request sent after the peer exited reports the exit instead of waiting', { timeout: 2000 }, async () => {
  const peer = startRpc(process.execPath, ['-e', 'process.exit(17)'], {
    cwd: process.cwd(),
    startChild,
    tagged: true,
    onNotification() {},
    onRequest() {},
  });
  await peer.child.exited;
  await assert.rejects(peer.request('session/prompt'), /process exited \(code 17\)/);
});
