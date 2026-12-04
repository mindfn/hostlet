#!/usr/bin/env node
import assert from 'node:assert/strict';
import { appendFileSync } from 'node:fs';
import { createServer } from 'node:http';

const token = 'fixture-kimi-web-token';
const startArgs = ['web', '--no-open', '--port', '0', '--host', '127.0.0.1', '--log-level', 'silent'];
const args = process.argv.slice(2);
const webAt = args.indexOf('web');
assert.ok(webAt === 0 || webAt === 1);
assert.deepEqual(args.slice(webAt), startArgs);
const account = webAt === 1 ? args[0] : undefined;

const mode = process.env.HOSTLET_TEST_KIMI_MODE;
const managed = mode === 'other-managed' ? 'managed:other' : 'managed:kimi-code';
const trace = process.env.HOSTLET_TEST_KIMI_TRACE!;
const record = (event: string) => appendFileSync(trace, `${process.pid} ${event}\n`);
record('start');

if (mode === 'exit') {
  process.stderr.write(`Startup failed: Bearer ${token}\n`);
  process.exit(1);
}
if (mode === 'no-banner' || mode === 'wrapped' || mode === 'wrapped-stall-usage') process.on('SIGTERM', () => {});

const server = createServer((req, res) => {
  assert.equal(req.method, 'GET');
  assert.equal(req.headers.authorization, `Bearer ${token}`);
  record(req.url!);
  let data: unknown;
  switch (req.url) {
    case '/api/v1/auth':
      data = { managed_provider: { name: managed, status: mode === 'logged-out' ? 'unauthenticated' : 'authenticated' } };
      break;
    case '/api/v1/config':
      data = {
        default_model: 'oauth-model',
        models: {
          'oauth-model': { provider: mode === 'custom-default' ? 'custom' : managed },
          'local-model': { provider: 'custom' },
        },
      };
      break;
    case '/api/v1/oauth/usage?provider=managed%3Akimi-code':
      if (mode === 'stall-usage' || mode === 'wrapped-stall-usage') return;
      data = mode === 'upstream-error'
        ? { kind: 'error', message: `Upstream rejected Bearer ${token}`, status: 401 }
        : {
            kind: 'ok',
            quota: {
              usages: mode === 'longest-first' ? {
                limit5h: { usedRatio: 0.2 },
                limit7d: { usedRatio: 0.3 },
                monthTotal: { usedRatio: 0.4 },
              } : {
                limit5h: { usedRatio: account === 'account one' ? 0.11 : account === 'account two' ? 0.22 : 0.2452, resetAt: '2026-11-24T07:40:21Z' },
                limit7d: { usedRatio: 0.9514, resetAt: '2026-11-27T14:40:20Z' },
                monthTotal: { usedRatio: 1.4, resetAt: 'invalid' },
                monthCode: { usedRatio: -0.2 },
                futureWindow: { usedRatio: '0.25', resetAt: '2026-12-01T00:00:00Z' },
              },
              extraUsage: null,
            },
          };
      break;
    default:
      res.writeHead(404).end();
      return;
  }
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ code: 0, msg: 'success', data }));
});
server.listen(0, '127.0.0.1', () => {
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  if (mode !== 'no-banner') {
    process.stdout.write(`  Local:    http://127.0.0.1:${address.port}/#token=${token}\n`);
  }
  record(`port ${address.port}`);
  record('listening');
});
