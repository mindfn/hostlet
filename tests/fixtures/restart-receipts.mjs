import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [scenario, root, data] = process.argv.slice(2);
const head = (dir) => execFileSync('git', ['-C', dir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' }).trim();
const statusLine = (text) => text.split('\n').find((line) => line.startsWith('核心提交：'));
process.env.HOSTLET_PORT = '0';
process.env.HOSTLET_SUPERVISED = '1';
process.env.HOSTLET_LOG = 'silent';
let host;

async function api(method, suffix = '', body) {
  const res = await fetch(host.url + '/api/host/restart' + suffix, {
    method, headers: { origin: host.url, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const result = await res.json();
  assert.equal(res.status, 200, JSON.stringify(result));
  return result;
}

async function operations() {
  const member = host.runtime.get('members').save({ name: 'Review', handle: 'review', adapter: 'codex' });
  const topic = host.runtime.get('topics').create({ title: 'Review receipts' });
  const servers = [];
  await host.runtime.runPipeline('session.mcp', {
    topicId: topic.id, topic, member, lang: 'zh',
    systemPrompt: null,
    get mcpServers() { return servers; },
    addMcpServers(items) { servers.push(...items); },
    extraFingerprints: { prompt: [], tools: [], model: [], options: [] },
    addFingerprint() {},
  });
  const endpoint = servers.find((server) => server.name === 'hostlet');
  return async (name, args) => {
    const res = await fetch(endpoint.url, {
      method: 'POST', headers: { ...endpoint.headers, origin: host.url, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'host_invoke', arguments: { name, args } } }),
    });
    const json = await res.json();
    assert.ok(json.result?.content?.[0], JSON.stringify(json));
    return { failed: json.result.isError === true, text: json.result.content[0].text };
  };
}

async function completion(note) {
  let receipt;
  for (let i = 0; i < 200 && !receipt; i++) {
    receipt = host.runtime.get('notices').list().find((notice) => notice.text.startsWith('宿主重启好了') && notice.text.includes(note));
    if (!receipt) await delay(40);
  }
  assert.ok(receipt, 'completion of ' + note);
  return receipt;
}

try {
  if (scenario === 'docs-dirty') writeFileSync(join(root, 'docs/review-dirty-start.md'), 'Dirty at startup, committed later.\n');
  const entry = scenario.startsWith('install') ? 'dist/main.js' : 'src/main.ts';
  const { startHost } = await import(pathToFileURL(join(root, entry)).href);
  host = await startHost(['--home', data]);
  assert.equal(host.problems.length, 0, host.problems.join('\n'));
  assert.notEqual(new URL(host.url).port, '4170');
  if (scenario === 'queue') {
    await api('POST', '', { check: false, note: 'first-review-request' });
    await api('POST', '/choose', { choice: 'idle' });
    await host.stop();
    host = await startHost(['--home', data]);
    await api('POST', '', { check: false, note: 'second-review-request' });
    const receipt = await completion('first-review-request');
    const { waiting } = await api('GET');
    assert.equal(waiting.askers[0].note, 'second-review-request');
    const line = statusLine(receipt.text);
    assert.ok(line?.includes('重启已排队'), receipt.text);
  } else if (scenario === 'docs-dirty') {
    assert.equal(host.home.codeCommitClean, false);
    execFileSync('git', ['-C', root, 'add', '--', 'docs/review-dirty-start.md']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Receipt fixture', '-c', 'user.email=receipt@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Commit the startup documentation']);
    const invoke = await operations();
    const reload = await invoke('host.plugin_reload', { name: 'background' });
    assert.equal(reload.failed, false, reload.text);
    assert.equal(statusLine(reload.text), `核心提交：运行中 ${host.home.codeCommit}+changes；磁盘 ${head(root)}。`);
  } else if (scenario === 'docs') {
    const boot = head(root);
    assert.equal(boot, host.home.codeCommit);
    assert.equal(host.home.codeCommitClean, true);
    writeFileSync(join(root, 'docs/review-receipt-only.md'), 'A documentation-only change in this disposable clone.\n');
    writeFileSync(join(root, 'scripts/bench-receipt-only.mjs'), '// Benchmark script not loaded by the running host.\n');
    writeFileSync(join(root, 'site/receipt-only.html'), '<p>Static site page.</p>\n');
    writeFileSync(join(root, '.github/receipt-only.yml'), 'name: receipt-only\n');
    appendFileSync(join(root, 'README.md'), '\n<!-- non-runtime receipt check -->\n');
    execFileSync('git', ['-C', root, 'add', '--', 'docs/review-receipt-only.md', 'scripts/bench-receipt-only.mjs', 'site/receipt-only.html', '.github/receipt-only.yml', 'README.md']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Receipt fixture', '-c', 'user.email=receipt@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Add non-runtime files in the receipt fixture']);
    const invoke = await operations();
    const reload = await invoke('host.plugin_reload', { name: 'background' });
    assert.equal(reload.failed, false, reload.text);
    const restart = await invoke('host.restart', { note: 'scope check' });
    assert.equal(restart.failed, true, restart.text);
    assert.match(restart.text, /本次差异只涉及宿主运行时不加载的文件/);
    assert.equal(statusLine(reload.text), `核心提交：运行中 ${boot}；磁盘 ${head(root)}。`);
    assert.equal((await api('GET')).waiting, null);
  } else if (scenario === 'install') {
    const path = join(root, 'package.json');
    const installed = JSON.parse(readFileSync(path, 'utf8'));
    const invoke = await operations();
    const reload = await invoke('host.plugin_reload', { name: 'background' });
    assert.equal(reload.failed, false, reload.text);
    assert.equal(statusLine(reload.text), `核心提交：运行中 ${installed.version}；磁盘 ${installed.version}。`);
    const newVersion = '0.1.0-review.6';
    writeFileSync(path, JSON.stringify({ ...installed, version: newVersion }, null, 2) + '\n');
    await api('POST', '', { check: false, note: 'seed review queue' });
    const queued = await invoke('host.restart', { note: 'verify installed version' });
    assert.equal(queued.failed, false, queued.text);
    const queuedLine = statusLine(queued.text);
    assert.ok(queuedLine?.includes(`运行中 ${installed.version}；磁盘 ${newVersion}；`), queued.text);
  } else if (scenario === 'install-seed') {
    const path = join(root, 'package.json');
    const installed = JSON.parse(readFileSync(path, 'utf8'));
    writeFileSync(join(root, '.receipt-previous-version'), installed.version);
    writeFileSync(path, JSON.stringify({ ...installed, version: '0.1.0-review.6' }, null, 2) + '\n');
    await api('POST', '', { check: false, note: 'previous-installed-version' });
    await api('POST', '/choose', { choice: 'idle' });
    assert.ok(existsSync(join(host.home.root, 'data', 'ops', 'pending.json')));
  } else if (scenario === 'install-return') {
    const previous = readFileSync(join(root, '.receipt-previous-version'), 'utf8');
    const receipt = await completion('previous-installed-version');
    assert.ok(receipt.text.includes(`重启前是：${previous}`), receipt.text);
    assert.ok(receipt.text.includes('核心提交：运行中 0.1.0-review.6；磁盘 0.1.0-review.6；重启未排队'), receipt.text);
  } else if (scenario === 'missing-export') {
    const boot = head(root);
    const invoke = await operations();
    const pluginPath = join(root, 'src/plugins/background/index.ts');
    appendFileSync(join(root, 'src/sdk/index.ts'), '\nexport const receiptReviewExport = true;\n');
    writeFileSync(pluginPath, "import { receiptReviewExport } from 'hostlet/sdk';\nvoid receiptReviewExport;\n" + readFileSync(pluginPath, 'utf8'));
    execFileSync('git', ['-C', root, 'add', 'src/sdk/index.ts', 'src/plugins/background/index.ts']);
    execFileSync('git', ['-C', root, '-c', 'user.name=Receipt fixture', '-c', 'user.email=receipt@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'Use a new SDK export in background']);
    await api('POST', '', { check: false, note: 'new SDK on disk' });
    const result = await invoke('host.plugin_reload', { name: 'background' });
    assert.ok(result.failed, result.text);
    assert.match(result.text, /receiptReviewExport/);
    const { waiting } = await api('GET');
    assert.equal(waiting.phase, 'pending');
    assert.equal(statusLine(result.text), `核心提交：运行中 ${boot}；磁盘 ${head(root)}。`);
  } else {
    throw new Error('unknown scenario ' + scenario);
  }
} finally {
  if (host) await host.stop();
}
