import assert from 'node:assert/strict';
import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { commandLine } from '@hostlet/adapter-kit';
import type { Plugin, QuotaContext } from 'hostlet/sdk';
import { echoAdapter } from './fixtures/echo-adapter.ts';
import {
  computeWindowBurn,
  parseTierMultiplier,
  quotaSampleStore,
  RETENTION_MS,
  sanitizeQuotaSample,
  type QuotaSample,
} from '../src/plugins/keys/quota-history.ts';
import { testDirectory, testHost, until } from './helpers.ts';

test('parseTierMultiplier edge cases', () => {
  assert.equal(parseTierMultiplier('5x'), 5);
  assert.equal(parseTierMultiplier('Pro · 20x monthly'), 20);
  assert.equal(parseTierMultiplier('team 2.5X'), 2.5);
  assert.equal(parseTierMultiplier('x5'), null);
  assert.equal(parseTierMultiplier('1x2'), null);
  assert.equal(parseTierMultiplier('0x'), null);
  assert.equal(parseTierMultiplier('10001x'), null);
  assert.equal(parseTierMultiplier('.5x'), null);
  assert.equal(parseTierMultiplier(null), null);
});

test('quotaSampleStore sanitizes, clamps, retains fourteen days, compacts and survives malformed lines', () => {
  const dir = testDirectory('quota-store-');
  const file = join(dir, 'samples.jsonl');
  const now = Date.now();
  const store = quotaSampleStore(file);
  const rows = [
    { at: now - 1000, account: 'a', window: 'week', usedPercent: -4 },
    { at: now, account: 'a', window: 'week', usedPercent: 140, resetsAt: now + 1000 },
    { at: now - RETENTION_MS - 1, account: 'old', window: 'week', usedPercent: 3 },
    { at: Number.NaN, account: 'bad', window: 'week', usedPercent: 3 },
  ] as QuotaSample[];
  assert.equal(store.append(rows, now), 3);
  assert.deepEqual(store.samples(now - RETENTION_MS, now).map((row) => row.usedPercent), [0, 100]);
  assert.deepEqual(store.stats(now), { count: 2, lastAt: now });
  assert.equal(store.samples(0, now).some((row) => row.account === 'old'), false, 'append prunes expired rows once compaction is due');
  const lines = readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(lines.length, 2);

  writeFileSync(file, `${JSON.stringify({ at: now - RETENTION_MS - 10, account: 'expired', window: 'w', usedPercent: 1 })}\nnot-json\n\n${JSON.stringify({ at: now - 5, account: 'kept', window: 'w', usedPercent: 2 })}\n`);
  const reopened = quotaSampleStore(file);
  assert.deepEqual(reopened.samples(0, now).map((row) => row.account), ['kept']);
  assert.equal(readFileSync(file, 'utf8').includes('expired'), false, 'startup compaction rewrites expired rows');
  appendFileSync(file, JSON.stringify({ at: 1, account: 'external-old', window: 'w', usedPercent: 3 }) + '\n');
  assert.equal(reopened.samples(0, now).some((row) => row.account === 'external-old'), true, 'disk sync does not drop rows against the wall-clock retention cutoff');
  assert.equal(sanitizeQuotaSample({ at: now, account: '', window: 'w', usedPercent: 1 }), null);
});

const at = (base: number, minutes: number) => base + minutes * 60_000;
const sample = (base: number, minutes: number, usedPercent: number, resetsAt?: number): QuotaSample => ({ at: at(base, minutes), account: 'a', window: 'w', usedPercent, ...(resetsAt ? { resetsAt } : {}) });

test('computeWindowBurn rates rising use and predicts depletion', () => {
  const now = 1_800_000_000_000;
  const result = computeWindowBurn([sample(now, -60, 20), sample(now, -30, 30), sample(now, 0, 40)], '24h', 5, now);
  assert.equal(result.currentPercent, 40);
  assert.equal(result.h1.ratePerHour, 20);
  assert.equal(result.h1.normalizedRatePerHour, 100);
  assert.equal(result.rateBasis, 'h1');
  assert.equal(result.predictionStatus, 'predicted');
  assert.equal(result.hoursToDeplete, 3);
  assert.equal(result.depletesAt, now + 3 * 3_600_000);
  assert.equal(result.points, undefined);
  const withPoints = computeWindowBurn([sample(now, -60, 20), sample(now, 0, 40)], '24h', null, now, true);
  assert.deepEqual(withPoints.points?.map((point) => [point.at, point.usedPercent]), [[now - 3_600_000, 20], [now, 40]]);
});

test('computeWindowBurn restarts deltas at quota resets and marks reset points', () => {
  const now = 1_800_000_000_000;
  const rows = [
    sample(now, -50, 80, now - 10 * 60_000),
    sample(now, -5, 10, now + 55 * 60_000),
  ];
  const result = computeWindowBurn(rows, '24h', null, now, true);
  assert.equal(result.h1.deltaPercent, 10);
  assert.equal(result.h1.elapsedMs, 5 * 60_000);
  assert.equal(result.h1.ratePerHour, 120);
  assert.equal(result.points?.[1]?.reset, true);
  assert.equal(result.resetInMs, 55 * 60_000);
});

test('computeWindowBurn ignores same-window decreases and honestly reports no consumption', () => {
  const now = 1_800_000_000_000;
  const result = computeWindowBurn([sample(now, -30, 40), sample(now, 0, 20)], '24h', null, now);
  assert.equal(result.h1.ratePerHour, 0);
  assert.equal(result.predictionStatus, 'no_consumption');
  assert.equal(result.hoursToDeplete, null);
});

test('computeWindowBurn omits rates under five minutes and reports insufficient samples', () => {
  const now = 1_800_000_000_000;
  const result = computeWindowBurn([sample(now, -4, 20), sample(now, 0, 30)], '24h', null, now);
  assert.equal(result.h1.ratePerHour, null);
  assert.equal(result.h1.sufficient, false);
  assert.equal(result.predictionStatus, 'insufficient_samples');
  assert.equal(result.beforeReset, null);
});

test('computeWindowBurn does not treat a full sample whose reset already passed as depleted', () => {
  const now = 1_800_000_000_000;
  const result = computeWindowBurn([sample(now, 0, 100, now - 60_000)], '24h', null, now);
  assert.equal(result.predictionStatus, 'awaiting_sample');
  assert.equal(result.currentPercent, null);
  assert.equal(result.hoursToDeplete, null);
  assert.equal(result.depletesAt, null);
  assert.equal(result.sampleCount, 1);
});

test('computeWindowBurn borrows a recent pre-window anchor for closely spaced manual samples', () => {
  const now = 1_800_000_000_000;
  const result = computeWindowBurn([
    sample(now, -70, 10),
    sample(now, -1, 20),
    sample(now, 0, 25),
  ], '24h', null, now);
  assert.equal(result.h1.samples, 2);
  assert.equal(result.h1.sufficient, true);
  assert.ok(result.h1.ratePerHour != null && result.h1.ratePerHour > 0);
  assert.equal(Math.round(result.h1.ratePerHour! * 100) / 100, 13.55);
});

test('computeWindowBurn awaits a fresh sample after reset while retaining expired history points', () => {
  const now = 1_800_000_000_000;
  const result = computeWindowBurn([
    sample(now, -30, 80, now - 60_000),
    sample(now, -10, 100, now - 60_000),
  ], '24h', null, now, true);
  assert.equal(result.currentPercent, null);
  assert.equal(result.predictionStatus, 'awaiting_sample');
  assert.equal(result.rateBasis, null);
  assert.equal(result.hoursToDeplete, null);
  assert.equal(result.depletesAt, null);
  assert.equal(result.marginMs, null);
  assert.equal(result.resetInMs, null);
  assert.equal(result.sampleCount, 2);
  assert.equal(result.points?.length, 2);
  assert.equal(result.h24.ratePerHour != null, true, 'historical readings still describe the expired window');
});

test('computeWindowBurn anchors depletion to the observation time as queries get later', () => {
  const base = 1_800_000_000_000;
  const rows = [sample(base, -60, 20), sample(base, 0, 40)];
  const first = computeWindowBurn(rows, '24h', null, base);
  const later = computeWindowBurn(rows, '24h', null, base + 10 * 60_000);
  assert.equal(first.depletesAt, base + 3 * 3_600_000);
  assert.equal(later.depletesAt, first.depletesAt);
  assert.ok(Math.abs(first.hoursToDeplete! - later.hoursToDeplete! - 1 / 6) < 1e-12);
});

test('sanitizeQuotaSample and computeWindowBurn retain reset-only windows', () => {
  const now = 1_800_000_000_000;
  const resetOnly = sanitizeQuotaSample({ at: now, account: 'a', window: 'w', resetsAt: now + 30 * 60_000 });
  assert.deepEqual(resetOnly, { at: now, account: 'a', window: 'w', resetsAt: now + 30 * 60_000 });
  assert.equal(sanitizeQuotaSample({ at: now, account: 'a', window: 'w' }), null);
  const result = computeWindowBurn([resetOnly!], '24h', null, now, true);
  assert.equal(result.currentPercent, null);
  assert.equal(result.resetsAt, now + 30 * 60_000);
  assert.equal(result.resetInMs, 30 * 60_000);
  assert.equal(result.predictionStatus, 'insufficient_samples');
  assert.deepEqual(result.points, [{ at: now, resetsAt: now + 30 * 60_000 }]);
});

test('computeWindowBurn clips borrowed anchors to the query window before the five-minute gate', () => {
  const now = 1_800_000_000_000;
  const rows = [sample(now, -79, 10), sample(now, -58, 40), sample(now, -57, 41)];
  const result = computeWindowBurn(rows, '24h', null, now);
  assert.equal(result.h1.elapsedMs, 3 * 60_000);
  assert.equal(result.h1.ratePerHour, null);
  assert.equal(result.h1.sufficient, false);
  assert.equal(result.h1.samples, 2);
  assert.equal(result.h24.elapsedMs, 22 * 60_000);
  assert.equal(Math.round(result.h24.ratePerHour! * 100) / 100, 84.55);
  assert.equal(result.h24.sufficient, true);
});

test('computeWindowBurn does not treat a later reset deadline as a reset', () => {
  const now = 1_800_000_000_000;
  const rows = [
    sample(now, -60, 30, now + 300 * 60_000),
    sample(now, 0, 40, now + 360 * 60_000),
  ];
  const result = computeWindowBurn(rows, '24h', null, now, true);
  assert.equal(result.points?.[1]?.reset, undefined);
  assert.equal(result.h1.ratePerHour, 10);
  assert.equal(result.predictionStatus, 'predicted');
});

test('computeWindowBurn keeps a fixed depletion instant when the window edge clips an anchor', () => {
  const base = 1_800_000_000_000;
  const rows = [sample(base, -60, 20), sample(base, 0, 40)];
  const result = computeWindowBurn(rows, '24h', null, base + 10 * 60_000);
  assert.equal(result.h1.elapsedMs, 50 * 60_000);
  assert.equal(Math.round(result.h1.ratePerHour! * 1_000_000) / 1_000_000, 20);
  assert.equal(result.depletesAt, base + 3 * 3_600_000);
  assert.equal(result.hoursToDeplete, 3 - 1 / 6);
});

test('computeWindowBurn drops rate basis when the new window only knows its reset time', () => {
  const now = 1_800_000_000_000;
  const result = computeWindowBurn([
    sample(now, -30, 80, now - 10 * 60_000),
    sample(now, -5, 100, now - 10 * 60_000),
    { at: now, account: 'a', window: 'w', resetsAt: now + 50 * 60_000 },
  ], '24h', null, now);
  assert.equal(result.currentPercent, null);
  assert.equal(result.rateBasis, null);
  assert.equal(result.predictionStatus, 'insufficient_samples');
  assert.equal(result.resetInMs, 50 * 60_000);
  assert.equal(result.h24.ratePerHour != null, true, 'historical percentages still describe the expired window');
});

test('computeWindowBurn merges partial percent and reset observations in one timeline', () => {
  const now = 1_800_000_000_000;
  const partial = (minutes: number, usedPercent?: number, resetMinutes?: number): QuotaSample => ({
    at: at(now, minutes), account: 'a', window: 'w',
    ...(usedPercent != null ? { usedPercent } : {}),
    ...(resetMinutes != null ? { resetsAt: at(now, resetMinutes) } : {}),
  });

  const expiry = computeWindowBurn([partial(-30, 80, -5), partial(-10, 100)], '24h', null, now, true);
  assert.equal(expiry.currentPercent, null);
  assert.equal(expiry.resetsAt, at(now, -5));
  assert.equal(expiry.predictionStatus, 'awaiting_sample');
  assert.equal(expiry.depletesAt, null);
  assert.equal(expiry.hoursToDeplete, null);
  assert.equal(expiry.h1.ratePerHour, 60);

  const extension = computeWindowBurn([partial(-60, 20, -10), partial(-40, undefined, 300), partial(0, 30, 300)], '24h', null, now, true);
  assert.equal(extension.currentPercent, 30);
  assert.equal(extension.resetsAt, at(now, 300));
  assert.equal(extension.h1.ratePerHour, 10);
  assert.equal(extension.h1.elapsedMs, 60 * 60_000);
  assert.equal(extension.depletesAt, at(now, 420));
  assert.equal(extension.beforeReset, false);
  assert.equal(extension.points?.filter((point) => point.reset).length, 0);

  const rollover = computeWindowBurn([partial(-50, 90), partial(-40, undefined, -20), partial(-10, undefined, 100), partial(0, 10, 100)], '24h', null, now, true);
  assert.equal(rollover.currentPercent, 10);
  assert.equal(rollover.resetsAt, at(now, 100));
  assert.equal(rollover.h1.ratePerHour, 30);
  assert.equal(rollover.h1.elapsedMs, 20 * 60_000);
  assert.equal(rollover.predictionStatus, 'predicted');
  assert.equal(rollover.depletesAt, at(now, 180));
  assert.equal(rollover.beforeReset, false);
  assert.deepEqual(rollover.points?.filter((point) => point.reset).map((point) => [(point.at - now) / 60_000, point.usedPercent]), [[-10, undefined]]);
});

test('computeWindowBurn keeps late same-deadline samples inside the old window without overlap', () => {
  const now = 1_800_000_000_000;
  const sample = (minutes: number, usedPercent: number, resetMinutes: number): QuotaSample => ({
    at: at(now, minutes), account: 'a', window: 'w', usedPercent, resetsAt: at(now, resetMinutes),
  });

  const burn = computeWindowBurn([
    sample(-60, 90, -30),
    sample(-10, 90, -30),
    sample(0, 30, 160),
  ], '24h', null, now, true);
  assert.equal(burn.h1.elapsedMs, 60 * 60_000);
  assert.ok(burn.h1.elapsedMs <= 60 * 60_000);
  assert.ok(burn.h24.elapsedMs <= 24 * 3_600_000);
  assert.equal(burn.h1.deltaPercent, 30);
  assert.equal(burn.h1.ratePerHour, 30);
  assert.equal(Math.round(burn.hoursToDeplete! * 60), 140);
  assert.equal(burn.resetInMs, 160 * 60_000);
  assert.equal(burn.beforeReset, true);
});

test('computeWindowBurn caps elapsed time across repeated resets and delayed deadline echoes', () => {
  const now = 1_800_000_000_000;
  const sample = (minutes: number, usedPercent: number, resetMinutes: number): QuotaSample => ({
    at: at(now, minutes), account: 'a', window: 'w', usedPercent, resetsAt: at(now, resetMinutes),
  });

  const repeated = computeWindowBurn([
    sample(-60, 90, -59),
    sample(-50, 90, -59),
    sample(-40, 90, -59),
    sample(-39, 30, -38),
    sample(-30, 30, -38),
    sample(-19, 30, -38),
    sample(-18, 10, 20),
  ], '24h', null, now, true);
  assert.ok(repeated.h1.elapsedMs <= 60 * 60_000);
  assert.ok(repeated.h24.elapsedMs <= 24 * 3_600_000);

  const staleOnly = computeWindowBurn([
    sample(-60, 90, -30),
    sample(-10, 90, -30),
  ], '24h', null, now, true);
  assert.equal(staleOnly.h1.elapsedMs, 30 * 60_000);
  assert.equal(staleOnly.predictionStatus, 'awaiting_sample');
});

test('computeWindowBurn attributes late reports to their own windows and keeps boundary increases', () => {
  const now = 1_800_000_000_000;
  const sample = (minutes: number, usedPercent: number, resetMinutes: number): QuotaSample => ({
    at: at(now, minutes), account: 'a', window: 'w', usedPercent, resetsAt: at(now, resetMinutes),
  });

  const rising = computeWindowBurn([
    sample(-60, 50, -30),
    sample(-20, 60, -30),
    sample(-10, 70, -30),
    sample(0, 30, 95),
  ], '24h', null, now, true);
  assert.equal(rising.h1.elapsedMs, 60 * 60_000);
  assert.equal(rising.h1.deltaPercent, 50);
  assert.equal(rising.h1.ratePerHour, 50);
  assert.ok(Math.abs((rising.depletesAt! - now) / 60_000 - 84) < 0.01);
  assert.equal(rising.beforeReset, true);

  const boundaryDip = computeWindowBurn([
    sample(-60, 50, -30),
    sample(-20, 70, -30),
    sample(-15, 65, -30),
    sample(-10, 70, -30),
  ], '24h', null, now, true);
  assert.equal(boundaryDip.h1.deltaPercent, 20);

  const afterNew = computeWindowBurn([
    sample(-60, 90, -30),
    sample(-20, 10, 100),
    sample(-10, 90, -30),
  ], '24h', null, now, true);
  assert.equal(afterNew.currentPercent, 10);
  assert.equal(afterNew.resetsAt, at(now, 100));
  assert.equal(afterNew.predictionStatus, 'predicted');
  assert.ok(afterNew.h1.elapsedMs <= 60 * 60_000);

  const afterNewThenFresh = computeWindowBurn([
    sample(-60, 90, -30),
    sample(-20, 10, 100),
    sample(-10, 90, -30),
    sample(0, 30, 100),
  ], '24h', null, now, true);
  assert.equal(afterNewThenFresh.currentPercent, 30);
  assert.equal(afterNewThenFresh.resetsAt, at(now, 100));
  assert.deepEqual(afterNewThenFresh.points?.filter((point) => point.reset).map((point) => (point.at - now) / 60_000), [-20]);
  assert.deepEqual(afterNewThenFresh.points?.map((point) => [(point.at - now) / 60_000, point.usedPercent ?? null, point.reset === true]), [
    [-60, 90, false],
    [-30, 90, false],
    [-20, 10, true],
    [0, 30, false],
  ]);
  assert.equal(afterNewThenFresh.h1.elapsedMs, 60 * 60_000);
  assert.equal(afterNewThenFresh.h1.deltaPercent, 30);

  const lateIncreaseAfterNew = computeWindowBurn([
    sample(-60, 50, -30),
    sample(-20, 10, 100),
    sample(-10, 70, -30),
    sample(0, 30, 100),
  ], '24h', null, now, true);
  assert.equal(lateIncreaseAfterNew.h1.elapsedMs, 60 * 60_000);
  assert.equal(lateIncreaseAfterNew.h1.deltaPercent, 50);
  assert.deepEqual(lateIncreaseAfterNew.points?.filter((point) => point.reset).map((point) => (point.at - now) / 60_000), [-20]);
});

test('computeWindowBurn reports depleted windows and whether depletion beats reset', () => {
  const now = 1_800_000_000_000;
  const depleted = computeWindowBurn([sample(now, -30, 90, now + 30 * 60_000), sample(now, 0, 100, now + 30 * 60_000)], '24h', null, now);
  assert.equal(depleted.predictionStatus, 'depleted');
  assert.equal(depleted.hoursToDeplete, 0);
  assert.equal(depleted.beforeReset, true);

  const slow = computeWindowBurn([sample(now, -60, 10, now + 30 * 60_000), sample(now, 0, 20, now + 30 * 60_000)], '24h', null, now);
  assert.equal(slow.predictionStatus, 'predicted');
  assert.equal(slow.beforeReset, false);
  assert.equal(slow.marginMs! < 0, true);
});

interface BurnState {
  delay?: number;
  calls: (QuotaContext | undefined)[];
}

function burnFixture(state: BurnState): Plugin {
  return {
    name: 'adapter-burn-fixture',
    needs: ['instances'],
    start(ctx) {
      ctx.effect(ctx.get('instances').registerAdapter('burnfix', {
        ...echoAdapter,
        title: 'Burn Fixture',
        command: 'burnfix',
        quotaAccountEnv: ['PROFILE'],
        quotaOptionsKey: (options) => ({
          command: commandLine(options.command, 'burnfix'),
          ...(options.mode !== undefined ? { mode: options.mode } : {}),
        }),
        account: {
          env: (dir) => ({ PROFILE: dir }),
          methods: [
            { id: 'login', name: 'Login', login: [process.execPath, '-e', ''] },
            { id: 'token', name: 'Token', token: { label: 'Token', env: (dir, token) => ({ PROFILE: dir, PROFILE_TOKEN: token }) } },
          ],
        },
        async quota(context) {
          state.calls.push(context);
          if (state.delay) await new Promise((resolve) => setTimeout(resolve, state.delay));
          if (context?.options?.mode === 'fail') throw new Error('fixture quota failure');
          if (context?.options?.mode === 'reset-only') return [{ label: '仅重置窗口', resetsAt: Date.now() + 3_600_000 }];
          if (context?.options?.mode === 'cached') return [{ label: 'Cached window', usedPercent: 50, cachedAt: Date.now() - 1000 }];
          if (context?.key) return [{ label: 'API 窗口', usedPercent: 25, resetsAt: Date.now() + 3_600_000 }];
          if (context?.env?.PROFILE_TOKEN) return [{ label: '账号窗口', usedPercent: 40, resetsAt: Date.now() + 3_600_000 }];
          if (context?.memberEnv?.PROFILE) {
            return [{ label: '本机窗口', usedPercent: context.memberEnv.PROFILE.endsWith('work') ? 30 : 60 }];
          }
          return [{ label: '本机窗口', usedPercent: 10, resetsAt: Date.now() + 3_600_000 }];
        },
      }));
    },
  };
}

async function addKey(url: string) {
  const response = await fetch(`${url}/api/keys`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Burn provider', protocol: 'openai', apiKey: 'fixture-secret' }),
  });
  assert.equal(response.status, 200);
  return (await response.json() as { id: string }).id;
}

test('local account rows and quota history share resolved login identities without exposing the environment', async (t) => {
  const state: BurnState = { calls: [] };
  let h = await testHost(undefined, [burnFixture(state)]);
  t.after(() => h.close());
  process.env.HOSTLET_TEST_QUOTA_WORK = '/private/profiles/work';
  t.after(() => { delete process.env.HOSTLET_TEST_QUOTA_WORK; });
  const save = (name: string, env: Record<string, string>, enabled = true) =>
    h.members.save({ name, adapter: 'burnfix', options: { command: ' burnfix ' }, env, enabled });
  const local = save('Local', { LOG_LEVEL: 'verbose' });
  const alias = save('Alias', { PROFILE: '/private/profiles/work', LOG_LEVEL: 'quiet' }, false);
  const work = save('Work', { PROFILE: '${HOSTLET_TEST_QUOTA_WORK}' });
  const personal = save('Personal', { PROFILE: '/private/profiles/personal' });
  const bad = save('Invalid', { PROFILE: '${HOSTLET_TEST_QUOTA_MISSING}' });
  const list = async (url: string) => {
    const response = await fetch(url + '/api/keys/accounts/local');
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.doesNotMatch(body, /\/private\/profiles|HOSTLET_TEST_QUOTA|LOG_LEVEL/);
    return (JSON.parse(body) as { adapter: string; key: string; rep: string; members: string[] }[]).filter((row) => row.adapter === 'burnfix');
  };
  const rows = await list(h.host.url);
  assert.deepEqual(rows.map(({ members, rep }) => [members, rep]), [
    [[local.id], local.id], [[alias.id, work.id], work.id], [[personal.id], personal.id], [[bad.id], bad.id],
  ]);
  assert.equal(rows[0]!.key, 'burnfix');
  assert.equal(new Set(rows.map(({ key }) => key)).size, 4);
  const [defaultKey, workKey, personalKey, badKey] = rows.map(({ key }) => key);
  const entry = h.host.runtime.get('entry');
  const sample = await entry.invoke('keys.quota_sample', {}) as { sampledAccounts: number; errors: { account: string }[] };
  assert.equal(sample.sampledAccounts, 3);
  assert.deepEqual(sample.errors.map(({ account }) => account), [badKey]);
  assert.equal(state.calls.length, 3);

  const keyFile = join(h.home, 'secrets', 'quota-account-ids.key');
  if (process.platform !== 'win32') assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  await h.close(true);
  h = await testHost(h.home, [burnFixture(state)]);
  assert.deepEqual(await list(h.host.url), rows);
  const burn = await h.host.runtime.get('entry').invoke('keys.quota_burn', {}) as any;
  for (const [key, percent] of [[defaultKey, 10], [workKey, 30], [personalKey, 60]]) {
    const row = burn.accounts.find((account: any) => account.key === key);
    assert.equal(row.windows['本机窗口'].currentPercent, percent);
    assert.equal(row.hostletUsage.attribution, 'unattributed_multi_account');
  }
});

test('keys quota burn operations sample accounts, expose member-readable burn data and keep tiers owner-managed', async (t) => {
  const state: BurnState = { calls: [] };
  const h = await testHost(undefined, [burnFixture(state)]);
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const topic = h.topics.create({ title: 'Burn' });
  const local = h.members.save({ name: 'Local', handle: 'localburn', adapter: 'burnfix' });
  const failing = h.members.save({ name: 'Failing', adapter: 'burnfix', options: { command: 'burnfix fail', mode: 'fail' } });
  const keyId = await addKey(h.host.url);
  const keyed = h.members.save({ name: 'Keyed', handle: 'keyedburn', adapter: 'burnfix', key: keyId });
  const caller = { member: local, topicId: topic.id };

  const signedIn = await entry.invoke('keys.account_add', { adapter: 'burnfix', name: 'Signed in', method: 'token', token: 'in-token' }) as { id: string };
  const signedOut = await entry.invoke('keys.account_add', { adapter: 'burnfix', name: 'Signed out', method: 'token', token: 'out-token' }) as { id: string };
  await entry.invoke('keys.account_logout', { id: signedOut.id });

  await assert.rejects(entry.invoke('keys.tier_set', { key: signedIn.id, tier: '5x' }, caller), /不给成员|控制台/);
  const tier = await entry.invoke('keys.tier_set', { key: signedIn.id, tier: 'Pro 5x' }) as { multiplier: number };
  assert.equal(tier.multiplier, 5);
  assert.deepEqual(await entry.invoke('keys.tiers', {}, caller), { [signedIn.id]: 'Pro 5x' });

  const events: unknown[] = [];
  const unwatch = h.watchPush('keys.quota_changed', (payload) => events.push(payload));
  const result = await entry.invoke('keys.quota_sample', {}, caller) as { sampledAccounts: number; writtenSamples: number; errors: { account: string }[] };
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].account, 'burnfix:burnfix fail');
  assert.equal(result.sampledAccounts, 3, 'signed-in managed, local default and API-key accounts are sampled');
  assert.equal(result.writtenSamples, 3);
  assert.equal(events.length, 1);
  assert.equal(state.calls.some((context) => context?.env?.PROFILE_TOKEN === 'in-token'), true);
  assert.equal(state.calls.some((context) => context?.env?.PROFILE_TOKEN === 'out-token'), false, 'signed-out accounts are skipped');
  assert.equal(state.calls.some((context) => context?.key?.apiKey === 'fixture-secret'), true);
  unwatch();

  const burn = await entry.invoke('keys.quota_burn', {}, caller) as any;
  assert.equal(burn.normalizationScope, 'same-provider-window');
  assert.equal(burn.externalConsumption, 'cannot_isolate');
  const burnOp = entry.ops().ops.find((op) => op.name === 'keys.quota_burn') as any;
  assert.match(burnOp.about, /Hostlet 客户端实记对照/);
  assert.match(burnOp.input.properties.range.description, /Hostlet 实记账单对照的时间范围/);
  assert.doesNotMatch(burnOp.input.properties.range.description, /仅 includePoints/);
  assert.equal(burn.retentionDays, 14);
  assert.ok(burn.schedule?.id, 'the schedule registration is visible');
  assert.equal(burn.accounts.some((account: any) => account.key === signedOut.id), true, 'listed signed-out accounts are present with empty windows');
  const managed = burn.accounts.find((account: any) => account.key === signedIn.id);
  assert.equal(managed.tier, 'Pro 5x');
  assert.equal(managed.multiplier, 5);
  assert.equal(managed.windows['账号窗口'].predictionStatus, 'insufficient_samples');
  assert.equal(managed.windows['账号窗口'].points, undefined);
  const keyedRow = burn.accounts.find((account: any) => account.key === keyId);
  assert.equal(keyedRow.apiKey, true);
  assert.equal(keyedRow.members.includes(keyed.id), true);

  const pointed = await entry.invoke('keys.quota_burn', { includePoints: true, range: '7d' }, caller) as any;
  assert.equal(pointed.range, '7d');
  assert.equal(pointed.accounts.find((account: any) => account.key === signedIn.id).windows['账号窗口'].points.length, 1);
  assert.equal(pointed.hostletUsage.range, '7d');

  const slimResponse = await fetch(h.host.url + '/api/keys/quotas/burn?range=7d&includePoints=true&includeUsage=false&now=' + pointed.now);
  assert.equal(slimResponse.status, 200);
  const slim = await slimResponse.json() as any;
  assert.equal(Object.hasOwn(slim, 'hostletUsage'), false);
  assert.equal(slim.accounts.some((account: any) => Object.hasOwn(account, 'hostletUsage')), false);
  assert.deepEqual(slim.accounts.find((account: any) => account.key === signedIn.id).windows,
    pointed.accounts.find((account: any) => account.key === signedIn.id).windows);

  const said = JSON.parse(String(await entry.say('keys.quota_burn', {}, caller))) as any;
  assert.equal(said.accounts.find((account: any) => account.key === keyId).members[0], '@keyedburn');

  state.delay = 40;
  const callsBefore = state.calls.length;
  const [one, two] = await Promise.all([
    entry.invoke('keys.quota_sample', {}, caller),
    entry.invoke('keys.quota_sample', {}, caller),
  ]) as [{ writtenSamples: number }, { writtenSamples: number }];
  assert.equal(one, two, 'concurrent samples share one in-flight result');
  assert.equal(state.calls.length - callsBefore, 3, 'the three healthy accounts are sampled once each; the failed account is in backoff');
  state.delay = 0;

  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'disable' });
  assert.equal((await entry.invoke('keys.quota_burn', {}, caller) as any).schedule, null);
  await entry.invoke('host.plugin_switch', { name: 'schedule', action: 'enable' });
  await until(() => h.host.runtime.has('schedule'), 'schedule service to return');
  assert.ok((await entry.invoke('keys.quota_burn', {}, caller) as any).schedule?.id);

  await entry.invoke('keys.remove', { id: signedIn.id });
  assert.equal((await entry.invoke('keys.tiers', {}) as Record<string, string>)[signedIn.id], undefined);
  assert.equal(existsSync(join(h.home, 'plugins', 'keys', 'quota-samples.jsonl')), true);
  await h.close();
});


test('keys quota sampling persists reset-only windows and plugin reload waits for an in-flight sample', async (t) => {
  const state: BurnState = { calls: [], delay: 80 };
  const h = await testHost(undefined, [burnFixture(state)]);
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  h.members.save({ name: 'Reset only', adapter: 'burnfix', options: { command: 'burnfix reset', mode: 'reset-only' } });
  h.members.save({ name: 'Cached', adapter: 'burnfix', options: { command: 'burnfix cached', mode: 'cached' } });
  const sampling = entry.invoke('keys.quota_sample', {}) as Promise<{ writtenSamples: number }>;
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(state.calls.length > 0, true, 'the sample is in flight before reload starts');
  const reload = entry.invoke('host.plugin_reload', { name: 'keys' });
  const [sampled] = await Promise.all([sampling, reload]);
  assert.equal(sampled.writtenSamples, 1);
  const burn = await entry.invoke('keys.quota_burn', { includePoints: true }) as any;
  const row = burn.accounts.find((account: any) => account.key === 'burnfix:burnfix reset');
  assert.ok(row, 'the reloaded keys plugin immediately sees the newly written account');
  const window = row.windows['仅重置窗口'];
  assert.equal(window.currentPercent, null);
  assert.equal(window.predictionStatus, 'insufficient_samples');
  assert.equal(typeof window.resetsAt, 'number');
  assert.equal(window.resetInMs > 0, true);
  assert.deepEqual(window.points.map((point: any) => [point.usedPercent, typeof point.resetsAt]), [[undefined, 'number']]);
  await h.close();
});

test('keys quota burn compares Hostlet usage only at client scope and refuses multi-account attribution', async (t) => {
  const state: BurnState = { calls: [] };
  const h = await testHost(undefined, [burnFixture(state)]);
  t.after(() => h.close());
  const entry = h.host.runtime.get('entry');
  const member = h.members.save({ name: 'Local', adapter: 'burnfix' });
  const topic = h.topics.create({ title: 'Usage' });
  const db = h.host.runtime.get('store').db;
  const now = Date.now();
  db.prepare('INSERT INTO sessions (topic_id, member_id, session_id, adapter, updated_at) VALUES (?, ?, ?, ?, ?)')
    .run(topic.id, member.id, 'usage-session', 'burnfix', now);
  const bill = db.prepare(`INSERT INTO a2a_turns
    (id, topic_id, member_id, status, origin, reply_id, started_at, ended_at, session_id, model, trace, usage)
    VALUES (?, ?, ?, ?, 'host', ?, ?, ?, ?, ?, ?, ?)`);
  const usage = { inputTokens: 100, outputTokens: 20, cachedReadTokens: 40, cachedWriteTokens: 5 };
  bill.run('usage-1', topic.id, member.id, 'completed', 'reply', now - 20_000, now - 10_000, 'usage-session', 'fixture', JSON.stringify({ parts: [], read: [] }), JSON.stringify(usage));
  bill.run('usage-2', topic.id, member.id, 'completed', 'reply', now - 19_000, now - 9_000, 'usage-session', 'fixture', JSON.stringify({ parts: [], read: [] }), JSON.stringify(usage));

  const first = await entry.invoke('keys.quota_burn', {}) as any;
  assert.equal(first.hostletUsage.range, '24h');
  assert.equal(first.hostletUsage.attributionScope, 'client_only');
  assert.equal(first.hostletUsage.externalConsumption, 'cannot_isolate');
  assert.equal(first.hostletUsage.total.turns, 2);
  const client = first.hostletUsage.byClient.burnfix;
  assert.equal(client.turns, 2);
  assert.equal(client.inputTokens, 200);
  assert.equal(client.outputTokens, 40);
  assert.equal(client.cachedReadTokens, 80);
  assert.equal(client.cachedWriteTokens, 10);
  assert.equal(client.cacheHitRate, 0.4);
  assert.deepEqual(client.coverage, { any: 2, inputTokens: 2, outputTokens: 2, cachedReadTokens: 2, cachedWriteTokens: 2, cacheHitRate: 2 });
  assert.equal(client.attribution, 'client_single_account');
  const local = first.accounts.find((account: any) => account.key === 'burnfix');
  assert.equal(local.hostletUsage.attribution, 'client_single_account');
  assert.equal(local.hostletUsage.turns, 2);
  assert.equal(local.hostletUsage.inputTokens, 200);
  assert.equal(local.hostletUsage.coverage.any, 2);

  const secondAccount = await entry.invoke('keys.account_add', { adapter: 'burnfix', name: 'Second', method: 'token', token: 'second-token' }) as { id: string };
  const multi = await entry.invoke('keys.quota_burn', {}) as any;
  assert.equal(multi.hostletUsage.byClient.burnfix.turns, 2, 'the client aggregate remains visible');
  assert.equal(multi.hostletUsage.byClient.burnfix.attribution, 'unattributed_multi_account');
  for (const key of ['burnfix', secondAccount.id]) {
    const account = multi.accounts.find((row: any) => row.key === key);
    assert.equal(account.hostletUsage.attribution, 'unattributed_multi_account');
    assert.equal(account.hostletUsage.turns, null);
    assert.equal(account.hostletUsage.clientAccountCount, 2);
  }
  assert.equal(multi.externalConsumption, 'cannot_isolate');
  await h.close();
});

test('adapter quota cache shares stable account identities and invalidates on member and credential changes', async (t) => {
  const state: BurnState = { calls: [] };
  const h = await testHost(undefined, [burnFixture(state)]);
  t.after(() => h.close());
  process.env.BURNFIX_BASE_PROFILE = '/base';
  t.after(() => { delete process.env.BURNFIX_BASE_PROFILE; });
  const entry = h.host.runtime.get('entry');
  const quota = (args: Record<string, unknown>) => entry.invoke('members.adapter_quota', args);
  const httpQuota = async (member: string) => {
    const response = await fetch(`${h.host.url}/api/adapters/burnfix/quota?member=${encodeURIComponent(member)}`);
    assert.equal(response.status, 200);
    return response.json();
  };
  const calls = () => state.calls.length;

  const keyA = await addKey(h.host.url);
  const keyB = await addKey(h.host.url);
  const keyRemove = await addKey(h.host.url);
  const keyedA = h.members.save({ name: 'Keyed A', adapter: 'burnfix', key: keyA, options: { command: 'burnfix', display: 'a' } });
  const keyedB = h.members.save({ name: 'Keyed B', adapter: 'burnfix', key: keyA, options: { command: ' "burnfix" ', display: 'b' } });
  const keyedEnv = h.members.save({ name: 'Keyed env', adapter: 'burnfix', key: keyA, env: { EXTRA_SELECTOR: 'different' } });
  const localBase = h.members.save({ name: 'Local base', adapter: 'burnfix' });
  const localRepeat = h.members.save({ name: 'Local repeat', adapter: 'burnfix', env: { BURNFIX_BASE_PROFILE: '/base' } });
  const localSame = h.members.save({ name: 'Local same', adapter: 'burnfix', env: { PROFILE: '/same' } });
  const localSameAlias = h.members.save({ name: 'Local same alias', adapter: 'burnfix', options: { command: ' "burnfix" ', display: 'ignored' }, env: { PROFILE: '/same' } });
  const localOther = h.members.save({ name: 'Local other', adapter: 'burnfix', env: { PROFILE: '/other' } });
  const localCommand = h.members.save({ name: 'Local command', adapter: 'burnfix', options: { command: 'burnfix other' }, env: { PROFILE: '/same' } });

  let at = calls();
  await httpQuota(keyedA.id);
  assert.equal(calls(), at + 1);
  await quota({ name: 'burnfix', member: keyedB.id });
  await quota({ name: 'burnfix', key: keyA });
  assert.equal(calls(), at + 1, 'distinct members and a direct key read share the same managed credential identity');

  await quota({ name: 'burnfix', member: keyedEnv.id });
  assert.equal(calls(), at + 2, 'a member environment override selects another cache identity');
  await quota({ name: 'burnfix', key: keyB });
  assert.equal(calls(), at + 3, 'another credential is another cache identity');

  at = calls();
  await httpQuota(localBase.id);
  await quota({ name: 'burnfix', member: localRepeat.id });
  assert.equal(calls(), at + 1, 'explicitly repeating the process environment does not fragment a local login');

  at = calls();
  await httpQuota(localSame.id);
  await quota({ name: 'burnfix', member: localSameAlias.id });
  assert.equal(calls(), at + 1, 'equivalent local command and environment contexts share one identity');
  await quota({ name: 'burnfix', member: localOther.id });
  assert.equal(calls(), at + 2, 'a different overriding login environment does not share it');
  await quota({ name: 'burnfix', member: localCommand.id });
  assert.equal(calls(), at + 3, 'a different effective command does not share it');

  at = calls();
  h.members.save({ name: 'Unrelated echo', adapter: 'echo' });
  await quota({ name: 'burnfix', key: keyA });
  assert.equal(calls(), at, 'saving an unrelated member preserves an unchanged account snapshot');

  at = calls();
  h.members.save({ id: keyedB.id, key: keyB });
  await quota({ name: 'burnfix', key: keyA });
  assert.equal(calls(), at, 'rebinding a member preserves the old account for its other users');

  at = calls();
  await quota({ name: 'burnfix', member: keyedB.id });
  assert.equal(calls(), at, 'the rebound member now uses the second account’s existing snapshot');
  await entry.invoke('keys.save', { id: keyB, apiKey: 'changed-secret' });
  await quota({ name: 'burnfix', key: keyB });
  assert.equal(calls(), at + 1, 'mutating a credential invalidates its cached quota');
  assert.equal(state.calls.at(-1)?.key?.apiKey, 'changed-secret');

  at = calls();
  await quota({ name: 'burnfix', key: keyRemove });
  assert.equal(calls(), at + 1);
  await entry.invoke('keys.remove', { id: keyRemove });
  await assert.rejects(quota({ name: 'burnfix', key: keyRemove }), /所选密钥或账号不在了/);
  assert.equal(calls(), at + 1, 'removing a credential invalidates instead of serving its deleted identity');

  at = calls();
  const manual = await entry.invoke('keys.quota_sample', {}) as { sampledAccounts: number };
  assert.ok(manual.sampledAccounts > 0);
  assert.ok(calls() > at, 'a manual sample forces real provider reads even when ordinary results are warm');
  at = calls();
  await quota({ name: 'burnfix', member: keyedA.id });
  assert.equal(calls(), at, 'the member read after a manual sample hits the snapshot it backfilled');

  const tasks = await entry.invoke('schedule.tasks', {}) as { id: string; key?: string }[];
  const scheduled = tasks.find((task) => task.key === 'keys.quota_sample');
  assert.ok(scheduled, 'the quota sampler schedule is registered');
  at = calls();
  await entry.invoke('schedule.run', { id: scheduled.id });
  assert.ok(calls() > at, 'a scheduled sample also forces real provider reads');
  at = calls();
  await quota({ name: 'burnfix', member: keyedA.id });
  assert.equal(calls(), at, 'the member read after a scheduled sample hits the snapshot it backfilled');
});
