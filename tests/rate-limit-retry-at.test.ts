import assert from 'node:assert/strict';
import { test } from 'node:test';
import { upstreamRateLimited, upstreamRetryAt, type AcpClient } from '@hostlet/adapter-kit';
import { acpFailure, acpRetryAt } from '../packages/adapter-kit/src/acp.ts';
import { parseAgyRetryAt } from '../src/plugins/adapter-agy/terminal.ts';

test('upstreamRetryAt reads absolute and relative structured retry metadata', () => {
  const now = 1_700_000_000_000;
  assert.equal(upstreamRetryAt({ resetAt: 1_700_000_100 }, now), 1_700_000_100_000);
  assert.equal(upstreamRetryAt({ resetAt: '1700000100' }, now), 1_700_000_100_000);
  assert.equal(upstreamRetryAt({ resetAt: '1700000100000' }, now), 1_700_000_100_000);
  assert.equal(upstreamRetryAt({ resets_at: 1_700_000_100_000 }, now), 1_700_000_100_000);
  assert.equal(upstreamRetryAt({ retryAt: '2999-01-01T00:00:00.000Z' }, now), Date.parse('2999-01-01T00:00:00.000Z'));
  assert.equal(upstreamRetryAt({ retryAfterMs: 250 }, now), now + 250);
  assert.equal(upstreamRetryAt({ retry_after_ms: '250.5' }, now), Math.trunc(now + 250.5));
  assert.equal(upstreamRetryAt({ retryAfter: 2 }, now), now + 2_000);
  assert.equal(upstreamRetryAt({ retry_after: '2.5' }, now), now + 2_500);
  assert.equal(upstreamRetryAt({ retryAfter: '2999-01-01T00:00:00.000Z' }, now), Date.parse('2999-01-01T00:00:00.000Z'));
  assert.equal(upstreamRetryAt({ headers: { 'Retry-After-Ms': '125' } }, now), now + 125);
  assert.equal(upstreamRetryAt({ headers: { 'retry-after': '3' } }, now), now + 3_000);
  assert.equal(upstreamRetryAt({ headers: { 'Retry-After': 'Tue, 01 Jan 2999 00:00:00 GMT' } }, now), Date.parse('2999-01-01T00:00:00Z'));
  assert.equal(upstreamRetryAt({ retryAfter: -1 }, now), undefined);
  assert.equal(upstreamRetryAt('resets tomorrow', now), undefined);
});

test('parseAgyRetryAt reads only resource-exhausted reset durations', () => {
  const now = 1_700_000_000_000;
  const prefix = 'agent executor error: generating and executing: transport error (ResourceExhausted, HTTP 429): ';
  assert.equal(parseAgyRetryAt(prefix + 'rate limit. Resets in 103h15m47s', now), now + ((103 * 60 + 15) * 60 + 47) * 1000);
  assert.equal(parseAgyRetryAt(prefix + 'rate limit. Resets in 3h31m58s', now), now + ((3 * 60 + 31) * 60 + 58) * 1000);
  assert.equal(parseAgyRetryAt(prefix + 'rate limit. Resets in 45s', now), now + 45_000);
  assert.equal(parseAgyRetryAt('agent executor error: generating and executing: transport error (NotFound, HTTP 404): "ResourceExhausted, HTTP 429 Resets in 3h31m58s"', now), undefined);
  assert.equal(parseAgyRetryAt(prefix + 'rate limit with no reset', now), undefined);
});

test('ACP uses retry metadata only when the upstream error is a confirmed rate limit', () => {
  const now = 1_700_000_000_000;
  const client = { id: 'acp-test', title: 'ACP test', command: 'acp-test', args: [] } satisfies AcpClient;
  const invalidKey = {
    code: -32603, message: 'Invalid API key',
    data: { status: 401, code: 'invalid_api_key', headers: { 'Retry-After': '1' } },
  };
  assert.equal(acpFailure(client, invalidKey), 'account');
  assert.equal(acpRetryAt(client, invalidKey, now), undefined);

  const tooMany = { code: -32603, message: 'Too many requests', data: { status: 429, headers: { 'Retry-After': '1' } } };
  assert.equal(acpFailure(client, tooMany), 'account');
  assert.equal(acpRetryAt(client, tooMany, now), now + 1000);

  const coded = { code: -32603, message: 'Rate limited', data: { code: 'rate_limit_exceeded', retry_after: 2 } };
  assert.equal(acpFailure(client, coded), 'account');
  assert.equal(acpRetryAt(client, coded, now), now + 2000);
  assert.equal(upstreamRateLimited({ statusCode: 429 }), true);
  assert.equal(upstreamRateLimited({ type: 'RESOURCE_EXHAUSTED' }), true);
  assert.equal(upstreamRateLimited({ code: 'other', type: 'rate_limit' }), true);
  assert.equal(upstreamRateLimited({ code: 'insufficient_quota' }), false);
  assert.equal(upstreamRateLimited({ code: 'billing_error' }), false);

  const hook = { ...client, retryAt: () => now + 5_000 } satisfies AcpClient;
  assert.equal(acpRetryAt(hook, invalidKey, now), now + 5_000, 'a client-specific retryAt hook remains trusted');
});

test('ACP failure hooks can inspect the sanitized RPC envelope while legacy hooks keep working', () => {
  const data = { vendor: 'fixture' };
  const limited = { code: -32001, message: 'Model window is full', data };
  const unavailable = { code: -32001, message: 'Upstream down', data };
  const client: AcpClient = {
    id: 'fixture', title: 'fixture', command: 'fixture', args: [],
    failure(data, error) {
      if (error?.data) assert.strictEqual(data, error.data);
      else assert.deepEqual(data, {});
      return error?.code === -32001 && error.message === 'Model window is full' ? 'account' : 'provider';
    },
  };
  assert.equal(acpFailure(client, limited), 'account');
  assert.equal(acpFailure(client, unavailable), 'provider');
  assert.equal(acpFailure(client, { ...limited, data: { ...data, service: 'command' } }), undefined);
  assert.equal(acpFailure(client, { code: -32001, message: 'Model window is full' }), 'account',
    'an error without data still reaches the client hook, with an empty data object and its envelope');
  assert.equal(acpFailure(client, { code: -32000, message: 'Upstream down', data }), 'account');
  assert.equal(acpFailure({ ...client, failure: () => undefined }, { code: -32603, message: 'Too many requests', data: { status: 429 } }), 'account',
    'an empty client result still falls back to generic upstream classification');

  let seen: { code?: unknown; message?: string; data?: unknown } | undefined;
  const envelopeProbe: AcpClient = {
    ...client,
    failure(_data, error) {
      seen = error;
      return 'provider';
    },
  };
  assert.equal(acpFailure(envelopeProbe, { code: -32001, message: 42, data }), 'provider');
  assert.deepEqual(seen, { code: -32001, message: undefined, data });

  const legacy: AcpClient = {
    id: 'legacy', title: 'legacy', command: 'legacy', args: [],
    failure(data) {
      return data.kind === 'fixture-limit' ? 'account' : undefined;
    },
  };
  assert.equal(acpFailure(legacy, { code: -32001, message: 'legacy', data: { kind: 'fixture-limit' } }), 'account');
  assert.equal(acpFailure(legacy, { code: -32603, message: 'Internal error' }), undefined,
    'a one-argument hook sees an empty object for an error without data, and generic classification stays empty');

  // dsh: a missing credential is a bare -32603 that only the client can read from its message.
  const signedOut: AcpClient = {
    id: 'signed-out', title: 'signed-out', command: 'signed-out', args: [],
    failure: (_data, error) => (error?.code === -32603 && /api key/i.test(error.message ?? '') ? 'account' : undefined),
  };
  assert.equal(acpFailure(signedOut, { code: -32603, message: 'Missing API key' }), 'account');
  assert.equal(acpFailure(signedOut, { code: -32603, message: 'Internal error' }), undefined);
  assert.equal(acpFailure(signedOut, { code: -32603, message: 'Overloaded', data: { status: 503 } }), 'provider',
    'standard classification still applies when the client hook is silent');
});
