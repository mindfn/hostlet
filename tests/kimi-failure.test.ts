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
  return { env: { KIMI_CODE_HOME: home }, wire };
}

test('Kimi: a spent quota reported as end_turn is an account failure in Kimi\'s own words', async (t) => {
  const { env, wire } = kimiSession(t);
  const watch = watchKimiFailure();
  // A failure from an earlier turn is not this turn's.
  appendFileSync(wire, line(quotaEnded));
  const check = watch(sessionId, env)!;
  appendFileSync(wire, line({ type: 'turn.prompt', agentId: 'main', turnId: 1 }) + line({ ...quotaEnded, turnId: 1 }));
  assert.deepEqual(await check(), { error: quotaMessage, failure: 'account' });

  const next = watch(sessionId, env)!;
  appendFileSync(wire, line({ type: 'turn.ended', agentId: 'main', turnId: 2, reason: 'completed' }));
  assert.equal(await next(), undefined);
});

test('Kimi: the turn record lands after end_turn; without one the turn stands as reported', async (t) => {
  const { env, wire } = kimiSession(t);
  const check = watchKimiFailure()(sessionId, env)!;
  setTimeout(() => appendFileSync(wire, line(quotaEnded)), 120);
  assert.deepEqual(await check(), { error: quotaMessage, failure: 'account' });

  const quiet = watchKimiFailure(100)(sessionId, env)!;
  assert.equal(await quiet(), undefined);
  // A session with no record at all answers at once.
  assert.equal(await watchKimiFailure()('session_unknown', env)!(), undefined);
});

test('Kimi: the session record is found under the KIMI_CODE_HOME the process was started with', async (t) => {
  const { env, wire } = kimiSession(t);
  const elsewhere = mkdtempSync(join(tmpdir(), 'hostlet-kimi-home-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const watch = watchKimiFailure(100);
  const other = watch(sessionId, { KIMI_CODE_HOME: elsewhere })!;
  const started = watch(sessionId, env)!;
  appendFileSync(wire, line(quotaEnded));
  assert.equal(await other(), undefined);
  assert.deepEqual(await started(), { error: quotaMessage, failure: 'account' });

  assert.equal(kimiHome({ KIMI_CODE_HOME: '/accounts/a/.kimi-code', HOME: '/home/lang' }), '/accounts/a/.kimi-code');
  assert.equal(kimiHome({ KIMI_CODE_HOME: undefined, HOME: '/home/lang' }), join('/home/lang', '.kimi-code'));
});

test('Kimi: failure records are classified by their code, name, status and wrapped cause', () => {
  assert.equal(kimiFailure(quotaEnded.error), 'account');
  assert.equal(kimiFailure({ code: 'compaction.failed', name: 'Error2', message: `APIProviderQuotaExhaustedError: ${quotaMessage}`,
    cause: { code: 'provider.api_error', name: 'APIProviderQuotaExhaustedError', details: { statusCode: 429 } } }), 'account');
  assert.equal(kimiFailure({ code: 'provider.api_error', name: 'APIStatusError', details: { statusCode: 429 } }), 'account');
  assert.equal(kimiFailure({ code: 'provider.auth_error', name: 'APIStatusError', details: { statusCode: 403 } }), 'account');
  assert.equal(kimiFailure({ code: 'provider.connection_error', name: 'APIConnectionError' }), 'network');
  assert.equal(kimiFailure({ code: 'internal', name: 'OAuthConnectionError' }), 'network');
  assert.equal(kimiFailure({ code: 'provider.api_error', name: 'APIStatusError', details: { statusCode: 503 } }), 'provider');
  assert.equal(kimiFailure({ code: 'provider.api_error', name: 'ChatProviderError', message: 'Mixed JSON Schema enum or const types are not supported' }), undefined);
});

test('Kimi: an unclassified failed turn still fails with its own message', async (t) => {
  const { env, wire } = kimiSession(t);
  const check = watchKimiFailure()(sessionId, env)!;
  const message = 'Mixed JSON Schema enum or const types are not supported by Kimi tool schemas.';
  appendFileSync(wire, line({ type: 'turn.ended', agentId: 'main', reason: 'failed', error: { code: 'provider.api_error', name: 'ChatProviderError', message } }));
  assert.equal(await check(), message);
});
