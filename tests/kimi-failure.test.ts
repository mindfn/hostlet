import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { kimiFailure, kimiHome, watchKimiFailure } from '../src/plugins/adapter-kimi/failure.ts';

const sessionId = 'session_9cdec242-aaea-46a4-ba28-5c49709481b5';
const quotaMessage = "You've reached your 5-hour usage limit. Your quota will reset when the current 5-hour window ends. To continue now, purchase extra usage or upgrade your plan: https://www.kimi.com/settings/subscription?tab=quota";
// Recorded from Kimi 2.8.1 on a spent account: ACP answered `end_turn`, the session record kept this.
const quotaEnded = {
  type: 'turn.ended', agentId: 'main', turnId: 0, reason: 'failed',
  error: {
    code: 'provider.api_error', message: quotaMessage, name: 'APIProviderQuotaExhaustedError',
    details: { requestId: null, statusCode: 429, traceId: '6167dfb3f486dcacb9f76a782ad3e452' }, retryable: false,
  },
  durationMs: 445, continuation: 'none', time: 1797062833477,
};
const line = (record: object) => `${JSON.stringify(record)}\n`;

function kimiSession(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'hostlet-kimi-failure-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, 'sessions', 'wd_project_1ec2e819f854', sessionId, 'agents', 'main');
  mkdirSync(dir, { recursive: true });
  const wire = join(dir, 'wire.jsonl');
  writeFileSync(wire, line({ type: 'metadata', protocol_version: '1.5' }));
  return { home, wire };
}

test('Kimi: a spent quota reported as end_turn is an account failure that waits for the reset', async (t) => {
  const { home, wire } = kimiSession(t);
  const reset = Date.now() + 2 * 3_600_000;
  let asked = 0;
  const watch = watchKimiFailure(home, async () => (asked++, reset));
  // A failure from an earlier turn is not this turn's.
  appendFileSync(wire, line(quotaEnded));
  const check = watch(sessionId)!;
  appendFileSync(wire, line({ type: 'turn.prompt', agentId: 'main', turnId: 1 }) + line({ ...quotaEnded, turnId: 1 }));
  assert.deepEqual(await check(), { error: quotaMessage, failure: 'account', retryAt: reset });
  assert.equal(asked, 1);

  const next = watch(sessionId)!;
  appendFileSync(wire, line({ type: 'turn.ended', agentId: 'main', turnId: 2, reason: 'completed' }));
  assert.equal(await next(), undefined);
  assert.equal(asked, 1);
});

test('Kimi: the turn record may land after end_turn; a missing reset time leaves the retry to the host', async (t) => {
  const { home, wire } = kimiSession(t);
  const check = watchKimiFailure(home, async () => { throw new Error('quota unavailable'); })(sessionId)!;
  setTimeout(() => appendFileSync(wire, line(quotaEnded)), 120);
  assert.deepEqual(await check(), { error: quotaMessage, failure: 'account' });

  // Without a record of its own the turn stands as reported, at once when the session has no record at all.
  const quiet = watchKimiFailure(home, async () => undefined, 100)(sessionId)!;
  assert.equal(await quiet(), undefined);
  assert.equal(await watchKimiFailure(home, async () => undefined)('session_unknown')!(), undefined);
});

test('Kimi: failure records are classified by their code, name, status and wrapped cause', () => {
  const limited = { failure: 'account', limited: true };
  assert.deepEqual(kimiFailure(quotaEnded.error), limited);
  assert.deepEqual(kimiFailure({ code: 'compaction.failed', name: 'Error2', message: `APIProviderQuotaExhaustedError: ${quotaMessage}`,
    cause: { code: 'provider.api_error', name: 'APIProviderQuotaExhaustedError', details: { statusCode: 429 } } }), limited);
  assert.deepEqual(kimiFailure({ code: 'provider.api_error', name: 'APIStatusError', details: { statusCode: 429 } }), limited);
  // An auth refusal stays an account failure, with no reset to wait for.
  assert.deepEqual(kimiFailure({ code: 'provider.auth_error', name: 'APIStatusError', details: { statusCode: 403 } }), { failure: 'account' });
  assert.deepEqual(kimiFailure({ code: 'provider.connection_error', name: 'APIConnectionError' }), { failure: 'network' });
  assert.deepEqual(kimiFailure({ code: 'internal', name: 'OAuthConnectionError' }), { failure: 'network' });
  assert.deepEqual(kimiFailure({ code: 'provider.api_error', name: 'APIStatusError', details: { statusCode: 503 } }), { failure: 'provider' });
  assert.equal(kimiFailure({ code: 'provider.api_error', name: 'ChatProviderError', message: 'Mixed JSON Schema enum or const types are not supported' }), undefined);
});

test('Kimi: only a turn stopped by a usage limit asks when the account resets', async (t) => {
  const { home, wire } = kimiSession(t);
  let asked = 0;
  const check = watchKimiFailure(home, async () => (asked++, Date.now() + 3_600_000))(sessionId)!;
  const message = '403 Forbidden';
  appendFileSync(wire, line({ type: 'turn.ended', agentId: 'main', reason: 'failed',
    error: { code: 'provider.auth_error', name: 'APIStatusError', message, details: { statusCode: 403 } } }));
  assert.deepEqual(await check(), { error: message, failure: 'account' });
  assert.equal(asked, 0);
});

test('Kimi: an unclassified failed turn still fails with its own message', async (t) => {
  const { home, wire } = kimiSession(t);
  const check = watchKimiFailure(home, async () => undefined)(sessionId)!;
  const message = 'Mixed JSON Schema enum or const types are not supported by Kimi tool schemas.';
  appendFileSync(wire, line({ type: 'turn.ended', agentId: 'main', reason: 'failed', error: { code: 'provider.api_error', name: 'ChatProviderError', message } }));
  assert.equal(await check(), message);
});

test('Kimi: the home follows KIMI_CODE_HOME, then the home directory', () => {
  assert.equal(kimiHome({ KIMI_CODE_HOME: '/accounts/a/.kimi-code', HOME: '/home/lang' }), '/accounts/a/.kimi-code');
  assert.equal(kimiHome({ HOME: '/home/lang' }), join('/home/lang', '.kimi-code'));
});
