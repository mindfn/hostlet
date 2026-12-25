import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { addressRules } from '../src/core/address.ts';
import { CORE_I18N_PACKS } from '../src/core/i18n.ts';
import { promptFingerprintRuns } from '../src/sdk/hooks.ts';
import { testHost, mention, runSessionInit, until } from './helpers.ts';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

function leafKeys(obj: Record<string, unknown>, prefix = ''): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    const next = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object' && !Array.isArray(v)) out.push(...leafKeys(v as Record<string, unknown>, next));
    else out.push(next);
  }
  return out.sort();
}

function stripJsComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function findBareCjk(node: unknown, path = ''): string[] {
  if (typeof node === 'string') return /[一-龥]/.test(node) ? [`${path}=${node}`] : [];
  if (Array.isArray(node)) return node.flatMap((v, i) => findBareCjk(v, `${path}[${i}]`));
  if (node && typeof node === 'object') {
    const out: string[] = [];
    for (const [k, v] of Object.entries(node)) {
      if (k === 'i18n' || (k === 'name' && path === '')) continue;
      out.push(...findBareCjk(v, path ? `${path}.${k}` : k));
    }
    return out;
  }
  return [];
}

function findTRefs(node: unknown, path = ''): { path: string; key: string }[] {
  if (typeof node === 'string') return node.startsWith('t:') ? [{ path, key: node.slice(2) }] : [];
  if (Array.isArray(node)) return node.flatMap((v, i) => findTRefs(v, `${path}[${i}]`));
  if (node && typeof node === 'object') {
    const out: { path: string; key: string }[] = [];
    for (const [k, v] of Object.entries(node)) {
      if (k === 'i18n') continue;
      out.push(...findTRefs(v, path ? `${path}.${k}` : k));
    }
    return out;
  }
  return [];
}

function hasKey(dict: Record<string, unknown> | undefined, dotKey: string): boolean {
  let cur: unknown = dict;
  for (const seg of dotKey.split('.')) {
    if (!cur || typeof cur !== 'object' || !(seg in cur)) return false;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return typeof cur === 'string';
}

test('host.lang config drives /api/i18n, structured notice i18n, HttpError i18n, and agent system prompts', async () => {
  const t = await testHost();
  try {
    const base = t.host.url;
    const i18nRes = await (await fetch(`${base}/api/i18n`)).json();
    assert.equal(i18nRes.lang, 'zh');
    assert.deepEqual(i18nRes.supported, ['zh', 'en']);
    assert.ok(i18nRes.packs.zh.host.notice);
    assert.ok(i18nRes.packs.en.host.notice);

    // Trigger a real backend notice (disabling the global default member) while host.lang is 'zh'
    const a = t.members.save({ name: 'Alpha', handle: 'alpha', adapter: 'echo' });
    const b = t.members.save({ name: 'Beta', handle: 'beta', adapter: 'echo' });
    t.config.set('settings', 'a2a.defaultMember', a.id);
    t.members.save({ ...a, enabled: false });

    const notices = await (await fetch(`${base}/api/notices`)).json();
    const defNotice = notices.find((n: { key?: string }) => n.key === 'a2a:default-member');
    assert.ok(defNotice?.i18n, 'default-member notice should carry structured i18n');
    const i18n = t.host.runtime.get('i18n');
    assert.match(i18n.render(defNotice.i18n, defNotice.text, 'zh'), /Alpha.*已停用.*Beta/);
    assert.match(i18n.render(defNotice.i18n, defNotice.text, 'en'), /Alpha.*disabled.*Beta/);

    // Verify structured HttpError i18n payload on a real API error
    const errRes = await fetch(`${base}/api/topics/top_missing/turns/msg_none/retry`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ turnId: 'turn_none' }),
    });
    assert.equal(errRes.status, 404);
    const errBody = await errRes.json();
    assert.deepEqual(errBody.i18n, { key: 'host.err.topicNotFound' });
    assert.equal(i18n.render(errBody.i18n, errBody.error, 'en'), 'Topic not found');

    // Verify agent session.init prompt reflects host.lang in zh, then in en after switching config
    const topic = t.topics.create({ title: 'Lang Test' });
    const sessionParts = async () => promptFingerprintRuns((await runSessionInit(t.host.runtime, { topicId: topic.id, member: b })).systemPrompt.snapshot())
      .map(([plugin, value]) => ({ plugin, value }));
    const zhParts = await sessionParts();
    const promptZh = zhParts.find(p => p.plugin === 'prompt')!.value;
    assert.match(String(promptZh), /你是 Hostlet 成员 Beta \(@beta\)。文档与摘要短署名是「Beta \(@beta\)」。/);
    assert.doesNotMatch(String(promptZh), /各主题中使用同一个成员身份/);
    assert.equal(promptZh.split('\n')[0], '你是 Hostlet 成员 Beta (@beta)。文档与摘要短署名是「Beta (@beta)」。');
    assert.match(promptZh, /环境锚点：.*lang=zh（默认用简体中文回复，随用户或上下文切换）/);
    const { paths } = await (await fetch(`${base}/api/host/status`)).json() as { paths: Record<string, string> };
    assert.equal(paths.codeRoot, join(import.meta.dirname, '..'));
    assert.equal(paths.codeMode, 'source');
    const location = `cwd ${topic.dir} | host ${paths.codeRoot} (${paths.codeMode}) home ${paths.home} logs ${paths.hostLog}`;
    assert.ok(promptZh.split('\n')[2]!.endsWith(location));
    assert.match(zhParts.find(p => p.plugin === 'plans')!.value, /原消息出处登记规划/);
    assert.match(String(promptZh), /先读归属主题的 summary\.md（无本地文件工具用 topic_about\(\{id\}\)）和现行设计或约定/);
    assert.match(String(promptZh), /共享状态与预期不符时，先用 topic_read 查本主题近期消息/);
    assert.match(String(promptZh), /回到归属主题.*沿用原楼.*按职责分别交办.*在各自主题内修改/);
    assert.match(String(promptZh), /阶段结论、现行约定和产物留在归属主题.*在用户发起请求的那一楼回复结果/);
    assert.ok(String(promptZh).includes(addressRules('zh')));

    const putRes = await fetch(`${base}/api/config`, {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ scope: 'settings', updates: { 'host.lang': 'en' } }),
    });
    assert.equal(putRes.status, 200);
    assert.equal(i18n.lang(), 'en');

    const i18nEn = await (await fetch(`${base}/api/i18n`)).json();
    assert.equal(i18nEn.lang, 'en');

    const enParts = await sessionParts();
    const promptEn = enParts.find(p => p.plugin === 'prompt')!.value;
    assert.match(String(promptEn), /You are Hostlet member Beta \(@beta\)\. Sign shared work as "Beta \(@beta\)"\./);
    assert.doesNotMatch(String(promptEn), /same identity across topics/i);
    assert.equal(promptEn.split('\n')[0], 'You are Hostlet member Beta (@beta). Sign shared work as "Beta (@beta)".');
    assert.match(promptEn, /Environment:.*lang=en \(Default to English/);
    assert.ok(promptEn.split('\n')[2]!.endsWith(location));
    const plans = enParts.find(p => p.plugin === 'plans')!.value;
    assert.match(plans, /original message\.\nKeep the same plan ID.*receipt/);
    assert.doesNotMatch(plans, /[一-龥]/);
    assert.match(String(promptEn), /Platform Guide:/);
    assert.match(String(promptEn), /read the owning topic's summary\.md \(use topic_about\(\{id\}\) without local file tools\) and current design or agreements/);
    assert.match(String(promptEn), /first use topic_read to check recent messages across this topic/);
    assert.match(String(promptEn), /in the owning topic.*existing thread.*hand each part to the responsible topic and make the changes there/);
    assert.match(String(promptEn), /deliverables in the owning topic.*in the thread where the user made the request/);
    assert.ok(String(promptEn).includes(addressRules('en')));
    assert.match(addressRules('en'), /#<route>\[\/<id>\].*#chat-<topic>.*#chat-<topic>\/<message>.*#<page>\[\/<id>\]/);
    assert.match(addressRules('en'), /res:<kind>\/<owner>\/<path>.*res:topic\/<topic>\/<path>.*res:ref\/<ref>\/<path>.*res:work\/<topic>\/<work>/);
    assert.match(addressRules('en'), /Bare canonical addresses auto-render as clickable titles; use \[label\]\(address\) for custom text/);
    assert.doesNotMatch(addressRules('en'), /[一-龥]/);
    const enHooks = await (await fetch(`${base}/api/hooks`)).json() as { name: string; by: { plugin: string; content?: string }[] }[];
    const enPromptPreview = enHooks.find((group) => group.name === 'session.init')?.by.find((entry) => entry.plugin === 'prompt')?.content ?? '';
    assert.ok(enPromptPreview.includes(addressRules('en')));
    assert.match(String(promptEn), /members\.prompt_set.*rules.*persona/);
    assert.doesNotMatch(String(promptEn).split('\n').find((line) => line.includes('members.prompt_set')) ?? '', /[一-龥]/);
    assert.match(enPromptPreview, /members\.prompt_set.*rules.*persona/);
    for (const [pieces, wording] of [[zhParts, /当前状态的快照/], [enParts, /snapshot/i]] as const) {
      const platform = pieces.find(p => p.plugin === 'prompt')!.value;
      assert.match(platform, /topics\.caps.*host\.plugin_catalog.*host-self-sense.*hostlet-plugin-dev.*host-ops/);
      assert.match(platform, /members\.prompt_set.*rules.*persona/);
      const contract = pieces.find(p => p.plugin === 'topic-tools')!.value;
      assert.equal(contract.split('\n').length, 2);
      assert.match(contract, wording);
      for (const entry of ['summary.md', 'topic_summary', 'artifacts/', 'attachments/', 'tmp/', 'topic-tidy']) {
        assert.equal(contract.split(entry).length - 1, 1, entry);
      }
      assert.doesNotMatch(contract, /node_modules|worktree|存储清理|storage cleanup/i);
    }

    // Verify turn.init framing and context refresh switch to English too
    t.say(topic.id, `${mention('beta')} hello`);
    await until(() => t.a2a.turns(topic.id)[0]?.status === 'completed', 'echo turn');
    t.topics.setSummary(topic.id, 'English summary body');
    t.say(topic.id, `${mention('beta')} again`);
    await until(() => t.a2a.turns(topic.id).length === 2 && t.a2a.turns(topic.id)[0]?.status === 'completed', 'second echo turn');
    const refreshed = t.turnInput(t.a2a.turns(topic.id)[0]);
    assert.match(refreshed, /Topic context changed: Updated Current topic summary/, refreshed);
    assert.doesNotMatch(refreshed, /English summary body/);
  } finally {
    await t.close();
  }
});

test('i18n dictionaries maintain 1:1 zh/en key parity and PDL declarations use t: refs without bare CJK', () => {
  for (const [ns, pack] of Object.entries(CORE_I18N_PACKS)) {
    assert.deepEqual(leafKeys(pack.en), leafKeys(pack.zh), `CORE_I18N_PACKS.${ns} zh/en key mismatch`);
  }

  const theme = JSON.parse(readFileSync(join(ROOT, 'console/theme/theme.json'), 'utf8')) as {
    pdl: unknown;
    i18n: { zh: Record<string, unknown>; en: Record<string, unknown> };
  };
  const hostDictZh = Object.fromEntries(Object.entries(CORE_I18N_PACKS).map(([ns, p]) => [ns, p.zh]));
  const hostDictEn = Object.fromEntries(Object.entries(CORE_I18N_PACKS).map(([ns, p]) => [ns, p.en]));
  const themeZh = { ...theme.i18n.zh, ...hostDictZh };
  const themeEn = { ...theme.i18n.en, ...hostDictEn };
  assert.deepEqual(leafKeys(theme.i18n.en), leafKeys(theme.i18n.zh), 'theme.json zh/en key mismatch');
  assert.deepEqual(findBareCjk(theme.pdl, 'pdl'), [], 'theme.json pdl must not contain bare CJK text');
  for (const ref of findTRefs(theme.pdl, 'pdl')) {
    assert.ok(hasKey(themeZh, ref.key), `theme.json missing zh key for ${ref.path}: t:${ref.key}`);
    assert.ok(hasKey(themeEn, ref.key), `theme.json missing en key for ${ref.path}: t:${ref.key}`);
  }

  const pluginsDir = join(ROOT, 'src/plugins');
  for (const plugin of readdirSync(pluginsDir)) {
    const pdlPath = join(pluginsDir, plugin, 'console/pdl.json');
    let raw: string;
    try { raw = readFileSync(pdlPath, 'utf8'); } catch { continue; }
    const doc = JSON.parse(raw) as {
      ns?: string;
      i18n?: { zh?: Record<string, unknown>; en?: Record<string, unknown> };
    };
    const ns = doc.ns || plugin;
    assert.ok(doc.i18n?.zh && doc.i18n?.en, `${plugin}/console/pdl.json must declare i18n.zh and i18n.en`);
    assert.deepEqual(leafKeys(doc.i18n.en), leafKeys(doc.i18n.zh), `${plugin}/console/pdl.json zh/en key mismatch`);
    assert.deepEqual(findBareCjk(doc), [], `${plugin}/console/pdl.json must not contain bare CJK text outside i18n`);
    const mergedZh = { ...theme.i18n.zh, [ns]: doc.i18n.zh };
    const mergedEn = { ...theme.i18n.en, [ns]: doc.i18n.en };
    for (const ref of findTRefs(doc)) {
      assert.ok(hasKey(mergedZh, ref.key), `${plugin}/console/pdl.json missing zh key for ${ref.path}: t:${ref.key}`);
      assert.ok(hasKey(mergedEn, ref.key), `${plugin}/console/pdl.json missing en key for ${ref.path}: t:${ref.key}`);
    }
  }
});

test('console/app and built-in plugin view.mjs contain no hardcoded CJK strings and reference valid i18n keys', () => {
  const theme = JSON.parse(readFileSync(join(ROOT, 'console/theme/theme.json'), 'utf8')) as {
    i18n: { zh: Record<string, unknown>; en: Record<string, unknown> };
  };
  const hostDictZh = Object.fromEntries(Object.entries(CORE_I18N_PACKS).map(([ns, p]) => [ns, p.zh]));
  const hostDictEn = Object.fromEntries(Object.entries(CORE_I18N_PACKS).map(([ns, p]) => [ns, p.en]));
  const appDictZh = { ...theme.i18n.zh, ...hostDictZh };
  const appDictEn = { ...theme.i18n.en, ...hostDictEn };

  const stringLitCjk = /(["'`])(?:\\.|(?!\1)[^\\\n])*[一-龥](?:\\.|(?!\1)[^\\\n])*\1/g;

  const appDir = join(ROOT, 'console/app');
  for (const file of readdirSync(appDir).filter((f) => f.endsWith('.js'))) {
    const code = stripJsComments(readFileSync(join(appDir, file), 'utf8'));
    const leaks = code.match(stringLitCjk) || [];
    assert.deepEqual(leaks, [], `console/app/${file} contains hardcoded CJK string literals`);
    for (const [, key] of code.matchAll(/\btc\(\s*'([^']+)'\s*[,)]/g)) {
      assert.ok(hasKey(appDictZh, key), `console/app/${file} references missing zh key: ${key}`);
      assert.ok(hasKey(appDictEn, key), `console/app/${file} references missing en key: ${key}`);
    }
  }

  const pluginsDir = join(ROOT, 'src/plugins');
  for (const plugin of readdirSync(pluginsDir)) {
    const viewPath = join(pluginsDir, plugin, 'console/view.mjs');
    let raw: string;
    try { raw = readFileSync(viewPath, 'utf8'); } catch { continue; }
    const code = stripJsComments(raw);
    const leaks = code.match(stringLitCjk) || [];
    assert.deepEqual(leaks, [], `src/plugins/${plugin}/console/view.mjs contains hardcoded CJK string literals`);
    const pdlPath = join(pluginsDir, plugin, 'console/pdl.json');
    const doc = JSON.parse(readFileSync(pdlPath, 'utf8')) as {
      ns?: string;
      i18n: { zh: Record<string, unknown>; en: Record<string, unknown> };
    };
    const ns = doc.ns || plugin;
    const mergedZh = { ...appDictZh, [ns]: doc.i18n.zh };
    const mergedEn = { ...appDictEn, [ns]: doc.i18n.en };
    for (const [, key] of code.matchAll(/\b(?:ui\.t|t|tr)\(\s*'([a-zA-Z0-9_.]+)'\s*[,)]/g)) {
      const localKey = `${ns}.${key}`;
      assert.ok(hasKey(mergedZh, localKey) || hasKey(mergedZh, key), `${plugin}/view.mjs missing zh key: ${key}`);
      assert.ok(hasKey(mergedEn, localKey) || hasKey(mergedEn, key), `${plugin}/view.mjs missing en key: ${key}`);
    }
  }
});
