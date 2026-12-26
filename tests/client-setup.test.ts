import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  compareSemver, githubLatestRelease, homebrewLatestVersion, inspectInstallSource, isUpdateAvailable,
  npmLatestVersion, parseSemver, shellCommand,
} from '@hostlet/adapter-kit';
import { agyClientSetup } from '../src/plugins/adapter-agy/index.ts';
import { claudeClientSetup } from '../src/plugins/adapter-claude/index.ts';
import { codexClientSetup } from '../src/plugins/adapter-codex/index.ts';
import { kimiClientSetup } from '../src/plugins/adapter-kimi/index.ts';
import { opencodeClientSetup } from '../src/plugins/adapter-opencode/index.ts';
import { resolveCommand } from '../src/sdk/index.ts';
import { commandShim, npmShim } from './fixtures/command-shim.ts';
import { plainFetch, testHost, until } from './helpers.ts';

function post(url: string, body = {}) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
}

test('a plugin reads a client catalog with the host environment under its own, a Windows .cmd client included', async (t) => {
  const { catalogOutput } = await import('hostlet/adapter-kit');
  const dir = mkdtempSync(join(tmpdir(), 'hostlet catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'cli.mjs');
  writeFileSync(script, `
    if (process.argv[2] === 'fail') { console.error('secret-in-output'); process.exit(1); }
    console.log(JSON.stringify([process.argv.slice(2), process.env.CATALOG_MARK, process.env.CATALOG_DROP ?? null]));
  `);
  commandShim(dir, 'catalog-cli', [script]);
  process.env.CATALOG_DROP = 'host';
  t.after(() => { delete process.env.CATALOG_DROP; });
  const env = { PATH: `${dir}${delimiter}${process.env.PATH}`, CATALOG_MARK: 'account', CATALOG_DROP: undefined };
  assert.deepEqual(JSON.parse(await catalogOutput('catalog-cli', ['models', 'list'], env)), [['models', 'list'], 'account', null]);
  await assert.rejects(catalogOutput('catalog-cli', ['fail'], env), (error: Error) => !error.message.includes('secret-in-output'));
});

test('semver comparison, prerelease gating, and install-source detection handle real CLI formats', async (t) => {
  assert.equal(parseSemver('codex-cli 0.177.4')?.normalized, '0.177.4');
  assert.equal(parseSemver('2.1.347 (Claude Code)')?.normalized, '2.1.347');
  assert.equal(parseSemver('opencode v2.5.1')?.normalized, '2.5.1');
  assert.equal(parseSemver('0.2.2-rc.5')?.normalized, '0.2.2-rc.5');

  assert.ok((compareSemver('0.178.0', '0.177.4') ?? 0) > 0);
  assert.ok((compareSemver('0.2.2', '0.2.2-rc.5') ?? 0) > 0);
  assert.ok((compareSemver('0.2.2-rc.6', '0.2.2-rc.5') ?? 0) > 0);

  assert.equal(isUpdateAvailable('codex-cli 0.177.4', '0.178.0'), true);
  assert.equal(isUpdateAvailable('2.1.347 (Claude Code)', '2.1.347'), false);
  assert.equal(isUpdateAvailable('0.2.2', '0.2.3-rc.1'), false, 'stable installs ignore prerelease updates');
  assert.equal(isUpdateAvailable('0.2.2-rc.5', '0.2.2-rc.6'), true, 'prerelease installs catch newer prereleases');
  assert.equal(isUpdateAvailable('0.2.2-rc.5', '0.2.2'), true, 'prerelease installs catch promoted stable releases');

  const dir = mkdtempSync(join(tmpdir(), 'client-setup-src-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const caskBin = join(dir, 'Caskroom', 'claude-code@latest', '2.1.347', 'claude');
  const cellarBin = join(dir, 'Cellar', 'opencode', '2.5.1', 'bin', 'opencode');
  const npmBin = join(dir, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'bin.js');
  const binDir = join(dir, 'bin');
  mkdirSync(join(dir, 'Caskroom', 'claude-code@latest', '2.1.347'), { recursive: true });
  mkdirSync(join(dir, 'Cellar', 'opencode', '2.5.1', 'bin'), { recursive: true });
  mkdirSync(join(dir, 'lib', 'node_modules', '@deepseek-ai', 'dsh'), { recursive: true });
  mkdirSync(binDir, { recursive: true });
  for (const file of [caskBin, cellarBin, npmBin]) writeFileSync(file, '', { mode: 0o755 });
  symlinkSync(caskBin, join(binDir, 'claude'));
  symlinkSync(cellarBin, join(binDir, 'opencode'));
  symlinkSync(npmBin, join(binDir, 'dsh'));

  const posix = (command: string) => inspectInstallSource(command, resolveCommand, { PATH: binDir }, 'darwin');
  assert.deepEqual([posix('claude')?.kind, posix('claude')?.packageName], ['homebrew-cask', 'claude-code@latest']);
  assert.deepEqual([posix('opencode')?.kind, posix('opencode')?.packageName], ['homebrew-formula', 'opencode']);
  assert.deepEqual([posix('dsh')?.kind, posix('dsh')?.packageName], ['npm', '@deepseek-ai/dsh']);
  assert.equal(posix('absent'), undefined);

  // On Windows a global npm command is a `.cmd` launcher in the prefix, not a link into the package.
  const prefix = join(dir, 'npm');
  const put = (path: string, text = '') => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text); };
  for (const file of ['opencode-ai/bin/opencode', '@anthropic-ai/claude-code/bin/claude.exe', '.pnpm/kimi@1/node_modules/kimi/cli.js']) {
    put(join(prefix, 'node_modules', ...file.split('/')));
  }
  for (const file of ['node.exe', 'agy.exe']) put(join(prefix, file));
  put(join(prefix, 'opencode.cmd'), npmShim('node_modules\\opencode-ai\\bin\\opencode', 'node'));
  put(join(prefix, 'claude.cmd'), npmShim('node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe'));
  put(join(prefix, 'kimi.cmd'), npmShim('node_modules\\.pnpm\\kimi@1\\node_modules\\kimi\\cli.js', 'node'));
  put(join(prefix, 'own.cmd'), '@echo off\r\necho hi\r\n');
  const windows = (command: string) => inspectInstallSource(command, resolveCommand, { PATH: prefix, PATHEXT: '.exe;.cmd' }, 'win32');
  assert.deepEqual([windows('opencode')?.kind, windows('opencode')?.packageName], ['npm', 'opencode-ai']);
  assert.deepEqual([windows('claude')?.kind, windows('claude')?.packageName], ['npm', '@anthropic-ai/claude-code']);
  assert.equal(windows('kimi')?.kind, 'other', 'npm would install a second copy beside the one pnpm manages');
  assert.equal(windows('agy')?.kind, 'other');
  assert.equal(windows('own'), undefined);
  assert.equal(windows('absent'), undefined);

  // Verify built-in adapter install/upgrade declarations respect install source and OS.
  assert.deepEqual(
    (await codexClientSetup.upgrade!({ platform: 'darwin', source: { kind: 'homebrew-cask', binaryPath: '/opt/homebrew/bin/codex', realPath: '/opt/homebrew/Caskroom/codex/0.177.4/bin/codex', packageName: 'codex' } }))?.command,
    ['brew', 'upgrade', '--cask', 'codex'],
  );
  assert.deepEqual(
    (await claudeClientSetup.upgrade!({ platform: 'darwin', source: { kind: 'homebrew-cask', binaryPath: '/opt/homebrew/bin/claude', realPath: caskBin, packageName: 'claude-code@latest' } }))?.command,
    ['brew', 'upgrade', '--cask', 'claude-code@latest'],
  );
  assert.deepEqual(
    (await claudeClientSetup.upgrade!({ platform: 'darwin', source: { kind: 'other', binaryPath: '/usr/local/bin/claude', realPath: '/usr/local/bin/claude' } }))?.command,
    ['claude', 'update'],
  );
  assert.deepEqual(
    (await opencodeClientSetup.upgrade!({ platform: 'darwin', source: { kind: 'homebrew-formula', binaryPath: '/opt/homebrew/bin/opencode', realPath: cellarBin, packageName: 'opencode' } }))?.command,
    ['brew', 'upgrade', 'opencode'],
  );
  assert.deepEqual(
    (await agyClientSetup.upgrade!({ platform: 'darwin', source: { kind: 'homebrew-cask', binaryPath: '/opt/homebrew/bin/agy', realPath: '/opt/homebrew/Caskroom/antigravity-cli/1.5.30/agy', packageName: 'antigravity-cli' } }))?.command,
    ['brew', 'upgrade', '--cask', 'antigravity-cli'],
  );
  assert.deepEqual(
    (await agyClientSetup.upgrade!({ platform: 'darwin', source: { kind: 'other', binaryPath: '/Users/x/.local/bin/agy', realPath: '/Users/x/.local/bin/agy' } }))?.command,
    ['agy', 'update'],
  );
  assert.match((await agyClientSetup.install!({ platform: 'darwin' }))?.summary ?? '', /antigravity\.google\/cli\/install\.sh/);
  assert.match((await agyClientSetup.install!({ platform: 'win32' }))?.summary ?? '', /antigravity\.google\/cli\/install\.ps1/);
  assert.deepEqual(
    (await kimiClientSetup.upgrade!({ platform: 'darwin', source: { kind: 'other', binaryPath: '/Users/x/.kimi-code/bin/kimi', realPath: '/Users/x/.kimi-code/bin/kimi' } }))?.command,
    ['kimi', 'upgrade'],
  );
  assert.deepEqual(shellCommand('linux', 'echo hi'), ['bash', '-lc', 'echo hi']);
  assert.equal(shellCommand('win32', 'echo hi')[0], 'powershell');
});

test('npmLatestVersion and githubLatestRelease parse mock registry responses cleanly', async (t) => {
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/%40demo%2Fcli/latest') {
      res.end(JSON.stringify({ version: '1.2.0' }));
      return;
    }
    if (req.url === '/-/package/%40demo%2Fcli/dist-tags') {
      res.end(JSON.stringify({ latest: '1.1.0', next: '1.2.0-rc.4' }));
      return;
    }
    if (req.url === '/formula/opencode.json') {
      res.end(JSON.stringify({ versions: { stable: '2.5.1' } }));
      return;
    }
    if (req.url === '/cask/antigravity-cli.json') {
      res.end(JSON.stringify({ version: '1.6.2,5833254750781440' }));
      return;
    }
    if (req.url === '/repos/demo/cli/releases/latest') {
      res.end(JSON.stringify({ tag_name: 'v2.4.0', html_url: 'https://github.com/demo/cli/releases/tag/v2.4.0' }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const base = `http://127.0.0.1:${port}`;

  assert.deepEqual(
    await npmLatestVersion('@demo/cli', { currentVersion: '1.1.0', registry: base }),
    { current: '1.1.0', latest: '1.2.0', releaseUrl: 'https://www.npmjs.com/package/@demo/cli' },
  );
  assert.deepEqual(
    await npmLatestVersion('@demo/cli', { currentVersion: '1.2.0-rc.2', registry: base }),
    { current: '1.2.0-rc.2', latest: '1.2.0-rc.4', releaseUrl: 'https://www.npmjs.com/package/@demo/cli' },
  );
  assert.deepEqual(
    await githubLatestRelease('demo/cli', { currentVersion: 'opencode v2.3.9', apiBase: base }),
    { current: '2.3.9', latest: '2.4.0', releaseUrl: 'https://github.com/demo/cli/releases/tag/v2.4.0' },
  );

  // Homebrew reports what it ships, not what upstream released (a cask's ",build" suffix dropped).
  assert.equal(await homebrewLatestVersion({ name: 'opencode' }, { currentVersion: 'opencode v2.5.1', api: base }), undefined);
  assert.deepEqual(
    await homebrewLatestVersion({ name: 'antigravity-cli', cask: true }, { currentVersion: '1.6.1', api: base }),
    { current: '1.6.1', latest: '1.6.2', releaseUrl: 'https://formulae.brew.sh/cask/antigravity-cli' },
  );
});

test('each built-in upgrade command is checked against its own channel', () => {
  const at = (kind: 'homebrew-formula' | 'homebrew-cask' | 'npm' | 'other', packageName?: string) =>
    ({ kind, binaryPath: '/b', realPath: '/r', ...(packageName ? { packageName } : {}) });
  const platform = 'darwin' as const;
  const plans = [
    [opencodeClientSetup, at('homebrew-formula', 'opencode'), 'brew upgrade opencode'],
    [opencodeClientSetup, at('other'), 'opencode upgrade'],
    [opencodeClientSetup, at('npm', 'opencode-ai'), 'npm install -g opencode-ai@latest'],
    [claudeClientSetup, at('homebrew-cask', 'claude-code@latest'), 'brew upgrade --cask claude-code@latest'],
    [claudeClientSetup, at('other'), 'claude update'],
    [codexClientSetup, at('homebrew-cask', 'codex'), 'brew upgrade --cask codex'],
    [codexClientSetup, at('other'), 'npm install -g @openai/codex@latest'],
    [kimiClientSetup, at('other'), 'kimi upgrade'],
    [agyClientSetup, at('homebrew-cask', 'antigravity-cli'), 'brew upgrade --cask antigravity-cli'],
    [agyClientSetup, at('other'), 'agy update'],
  ] as const;
  for (const [setup, source, summary] of plans) {
    const plan = setup.upgrade!({ platform, source }) as { summary: string; latest?: unknown };
    assert.equal(plan.summary, summary);
    assert.equal(typeof plan.latest, 'function', `${summary} names where its newest version comes from`);
  }
});

test('built-in adapters expose clientSetup and clientCheckUpdate operations in unified config projection', async () => {
  const t = await testHost();
  try {
    for (const id of ['adapter-codex', 'adapter-claude', 'adapter-opencode', 'adapter-agy', 'adapter-kimi']) {
      const res = await fetch(`${t.host.url}/api/config?scope=plugin:${id}`);
      assert.equal(res.status, 200);
      const body = await res.json() as { groups: { scope: string; fields: { key: string; kind: string; registration?: string; available?: boolean; actions?: { id: string; resultRender?: string }[] }[] }[] };
      const fields = body.groups.find((g) => g.scope === `plugin:${id}`)?.fields ?? [];
      assert.equal(fields.some((f) => f.registration === 'runtime'), false, `${id} should not register runtime fields in system settings`);
      assert.equal(fields.some((f) => f.key === 'clientCheckUpdate'), false, `${id} merges check into single clientSetup operation`);
      const setup = fields.find((f) => f.key === 'clientSetup');
      assert.equal(setup?.kind, 'operation', `${id} declares clientSetup`);
      assert.equal(setup?.registration, 'manifest', `${id} clientSetup lives on plugin detail page`);
      assert.equal(setup?.available, true, `${id} clientSetup is available`);
      assert.equal(setup?.actions?.[0]?.id, 'check', `${id} defaults to check action`);
      assert.equal(setup?.actions?.find((a) => a.id === 'upgrade')?.resultRender, 'terminal');
    }
  } finally {
    await t.close();
  }
});

test('every manifest operation control of a running built-in plugin is wired to that plugin\'s own endpoints', async () => {
  const t = await testHost();
  try {
    const body = await (await fetch(`${t.host.url}/api/config`)).json() as { groups: { scope: string; fields: { key: string; kind: string; registration?: string; available?: boolean }[] }[] };
    const controls = body.groups.flatMap((g) => g.fields.filter((f) => f.kind === 'operation' && f.registration === 'manifest').map((f) => ({ scope: g.scope, ...f })));
    assert.ok(controls.length >= 5, 'built-in adapters declare their client controls');
    for (const control of controls) assert.equal(control.available, true, `${control.scope}.${control.key} names an operation its plugin registers`);
    const acp = body.groups.find((g) => g.scope === 'plugin:adapter-acp');
    assert.equal(acp?.fields.some((f) => f.key === 'clientSetup') ?? false, false, 'adapters without a local CLI opt out');
  } finally {
    await t.close();
  }
});

test('client-setup probes silently with cooldown, keeps PTY running after dialog detach, and posts completion/failure notices', { skip: process.platform === 'win32' }, async () => {
  const t = await testHost();
  const dir = mkdtempSync(join(tmpdir(), 'client-setup-e2e-'));
  const stateFile = join(dir, 'state.json');
  const pkgDir = join(dir, 'adapter-demo');
  mkdirSync(pkgDir, { recursive: true });
  const writeState = (s: { installed: boolean; version: string; latest: string | null; failCheck?: boolean; script: string }) => {
    writeFileSync(stateFile, JSON.stringify(s));
  };
  const okScript = join(dir, 'ok.mjs');
  const failScript = join(dir, 'fail.mjs');
  const marker = join(dir, 'upgraded.txt');
  writeFileSync(okScript, `
    import { writeFileSync } from 'node:fs';
    console.log('UPGRADE_STARTED');
    setTimeout(() => {
      writeFileSync(${JSON.stringify(marker)}, 'done');
      console.log('UPGRADE_FINISHED');
      process.exit(0);
    }, 300);
  `);
  writeFileSync(failScript, `
    console.error('UPGRADE_BOOM_LINE');
    process.exit(3);
  `);
  const checkLog = join(dir, 'checks.log');
  writeState({ installed: true, version: '1.0.0', latest: '1.1.0', script: okScript });

  writeFileSync(join(pkgDir, 'plugin.yaml'), `pluginId: adapter-demo
version: 0.1.0
name: DemoCLI
implements: [adapter]
runtime:
  entrypoint: index.ts
configuration:
  - key: clientSetup
    kind: operation
    label: 客户端版本与升级
    target: []
    status:
      method: adapter_demo.client_status
    actions:
      - id: check
        label: 检查更新
        render: button
        resultRender: status
        action:
          method: adapter_demo.client_check
      - id: upgrade
        label: 升级客户端
        render: button
        resultRender: terminal
        action:
          method: adapter_demo.client_upgrade
      - id: install
        label: 安装客户端
        render: button
        resultRender: terminal
        action:
          method: adapter_demo.client_install
      - id: progress
        label: 查看终端进度
        render: button
        resultRender: terminal
        action:
          method: adapter_demo.client_progress
      - id: unavailable
        label: 重新检测
        render: button
        resultRender: status
        action:
          method: adapter_demo.client_status
`);
  writeFileSync(join(pkgDir, 'index.ts'), `
    import { appendFileSync, readFileSync } from 'node:fs';
    import { createClientSetup, isUpdateAvailable } from 'hostlet/adapter-kit';
    import * as sdk from 'hostlet/sdk';
    const stateFile = ${JSON.stringify(stateFile)};
    const checkLog = ${JSON.stringify(checkLog)};
    const readState = () => JSON.parse(readFileSync(stateFile, 'utf8'));
    export default function (home, ext) {
      return {
        name: 'adapter-demo',
        title: 'DemoCLI',
        start(ctx) {
          const detect = async () => {
            const s = readState();
            return s.installed ? { installed: true, version: s.version } : { installed: false, note: '没有找到 demo-cli 命令' };
          };
          ctx.implement('adapter', {
            name: 'demo',
            adapter: {
              title: 'DemoCLI',
              detect,
              open() { throw new Error('unused'); },
            },
          });
          const client = createClientSetup(ctx, {
            host: sdk,
            home,
            ext,
            id: 'demo',
            title: 'DemoCLI',
            command: 'demo-cli',
            detect,
            setup: {
              startupDelayMs: 10,
              cooldownMs: 60_000,
              install: () => ({ command: [process.execPath, readState().script], summary: 'install demo-cli' }),
              upgrade: () => ({
                command: [process.execPath, readState().script], summary: 'upgrade demo-cli',
                async latest({ currentVersion }) {
                  appendFileSync(checkLog, '1\\n');
                  const s = readState();
                  if (s.failCheck) throw new Error('offline');
                  if (s.latest && isUpdateAvailable(currentVersion, s.latest)) {
                    return { current: currentVersion, latest: s.latest };
                  }
                  return undefined;
                },
              }),
            },
          });
          // The plugin owns its endpoints: names and paths match its own plugin.yaml, not anything the kit decides.
          const entry = ctx.when('entry');
          const base = '/api/plugins/adapter-demo/client/';
          ctx.effect(entry.op({ name: 'adapter_demo.client_status', about: 'status', http: ['POST', base + 'status'], run: client.status }));
          ctx.effect(entry.op({ name: 'adapter_demo.client_install', about: 'install', http: ['POST', base + 'install'], localPage: true, run: client.install }));
          ctx.effect(entry.op({ name: 'adapter_demo.client_upgrade', about: 'upgrade', http: ['POST', base + 'upgrade'], localPage: true, run: client.upgrade }));
          ctx.effect(entry.op({ name: 'adapter_demo.client_progress', about: 'progress', http: ['POST', base + 'progress'], localPage: true, run: client.progress }));
          ctx.effect(entry.op({ name: 'adapter_demo.client_check', about: 'check', http: ['POST', base + 'check'], run: client.check }));
        },
      };
    }
  `);

  const checkCount = () => {
    try { return readFileSync(checkLog, 'utf8').trim().split('\n').filter(Boolean).length; }
    catch { return 0; }
  };

  try {
    const entry = t.host.runtime.get('entry');
    await entry.invoke('host.plugin_install', { source: { kind: 'local-directory', path: pkgDir } });

    // 1. Passive startup check fires once and emits grouped inbox notice pointing to plugin detail page.
    await until(() => checkCount() === 1, 'initial passive update check');
    const notices = t.host.runtime.get('notices');
    await until(() => notices.list().some((n) => n.key === 'client-update:demo'), 'client-update notice');
    const updateNotice = notices.list().find((n) => n.key === 'client-update:demo')!;
    assert.deepEqual(updateNotice.group, {
      key: 'client-update',
      title: '客户端更新',
      titleI18n: { key: 'host.notice.groups.clientUpdate' },
    });
    assert.deepEqual(updateNotice.i18n, {
      key: 'host.notice.clients.updateAvailable',
      args: { name: 'DemoCLI', current: '1.0.0', latest: '1.1.0' },
    });
    assert.equal(updateNotice.open, 'plugins/adapter-demo');
    assert.match(updateNotice.text, /1\.0\.0 → 1\.1\.0/);

    // Status exposes upgrade step directly once an update is cached.
    const cachedStatus = await (await post(`${t.host.url}/api/plugins/adapter-demo/client/status`)).json() as { step: string; label: string };
    assert.equal(cachedStatus.step, 'upgrade');
    assert.match(cachedStatus.label, /1\.0\.0 → 1\.1\.0/);

    // 2. Reload within cooldown window must NOT trigger another network check.
    await entry.invoke('host.plugin_reload', { name: 'adapter-demo' });
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(checkCount(), 1, 'reload inside cooldown skips redundant probe');

    // 3. Manual check bypasses cooldown; errors stay on check step, updates morph step to upgrade.
    writeState({ installed: true, version: '1.0.0', latest: '1.1.0', failCheck: true, script: okScript });
    const manualErrRes = await post(`${t.host.url}/api/plugins/adapter-demo/client/check`);
    assert.equal(manualErrRes.status, 200);
    assert.equal(checkCount(), 2);
    const manualErr = await manualErrRes.json() as { state: string; step: string; label: string };
    assert.equal(manualErr.state, 'error');
    assert.equal(manualErr.step, 'check');
    assert.match(manualErr.label, /未能获取最新版本/);

    writeState({ installed: true, version: '1.0.0', latest: '1.1.0', script: okScript });
    const manualFound = await (await post(`${t.host.url}/api/plugins/adapter-demo/client/check`)).json() as { state: string; step: string; label: string };
    assert.equal(manualFound.state, 'done');
    assert.equal(manualFound.step, 'upgrade');
    assert.match(manualFound.label, /1\.0\.0 → 1\.1\.0 · 将执行：upgrade demo-cli/);

    // 4. Owner-only & localPage guard blocks non-local origin and agent callers.
    assert.equal((await plainFetch(`${t.host.url}/api/plugins/adapter-demo/client/upgrade`, { method: 'POST', headers: { origin: 'http://elsewhere.example' } })).status, 403);
    const member = t.members.save({ name: 'Agent', handle: 'agent', adapter: 'echo' });
    const topic = t.topics.create({ title: 'Guard' });
    await assert.rejects(
      entry.invoke('adapter_demo.client_upgrade', {}, { member, topicId: topic.id }),
      { status: 403 },
    );

    // 5. Launch upgrade -> returns terminal render; duplicate click returns same path; detaching stream leaves PTY running!
    const pushedAdapters: { op: string; items?: { name: string; detected: { installed: boolean; version?: string } }[] }[] = [];
    const unwatchAdapters = t.watchPush('adapters', (change) => pushedAdapters.push(change as typeof pushedAdapters[number]));
    const beforeAdapters = await (await fetch(`${t.host.url}/api/adapters`)).json() as { name: string; detected: { installed: boolean; version?: string } }[];
    assert.deepEqual(beforeAdapters.find((a) => a.name === 'demo')?.detected, { installed: true, version: '1.0.0' });
    pushedAdapters.length = 0;

    const upRes1 = await post(`${t.host.url}/api/plugins/adapter-demo/client/upgrade`);
    assert.equal(upRes1.status, 200);
    const up1 = await upRes1.json() as { state: string; step: string; render: string; data: { path: string; title: string; note: string } };
    assert.equal(up1.render, 'terminal');
    assert.match(up1.data.path, /^\/api\/terminals\//);

    const upRes2 = await post(`${t.host.url}/api/plugins/adapter-demo/client/progress`);
    assert.equal(upRes2.status, 200);
    const up2 = await upRes2.json() as { data: { path: string } };
    assert.equal(up2.data.path, up1.data.path, 're-clicking while running re-attaches to same terminal');

    // Attach to start the PTY, wait for first output, then detach (closing the dialog) before exit!
    const streamRes = await post(`${t.host.url}${up1.data.path}/stream`);
    assert.equal(streamRes.status, 200);
    const reader = streamRes.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    while (!buf.includes('UPGRADE_STARTED')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += value;
    }
    assert.match(buf, /UPGRADE_STARTED/);
    // Simulate closing the modal while upgrade is still running!
    await reader.cancel();
    writeState({ installed: true, version: '1.1.0', latest: '1.1.0', script: okScript });

    // Background process finishes, withdraws update notice, posts completion receipt, pushes updated adapter detection, and returns status to default check step.
    await until(() => notices.list().some((n) => n.key === 'client-setup:demo' && n.text.includes('升级完成')), 'background completion notice');
    await until(
      () => pushedAdapters.some((c) => c.items?.some((i) => i.name === 'demo' && i.detected.installed && i.detected.version === '1.1.0')),
      'detached terminal completion pushes fresh adapter detection',
    );
    const afterAdapters = await (await fetch(`${t.host.url}/api/adapters`)).json() as { name: string; detected: { installed: boolean; version?: string } }[];
    assert.deepEqual(afterAdapters.find((a) => a.name === 'demo')?.detected, { installed: true, version: '1.1.0' });
    unwatchAdapters();
    assert.equal(notices.list().some((n) => n.key === 'client-update:demo'), false, 'stale update notice is withdrawn after upgrade');
    const doneNotice = notices.list().find((n) => n.key === 'client-setup:demo')!;
    assert.equal(doneNotice.open, 'plugins/adapter-demo');
    const postUpgrade = await (await post(`${t.host.url}/api/plugins/adapter-demo/client/status`)).json() as { step: string; label: string };
    assert.equal(postUpgrade.step, 'check', 'returns to default check step once up to date');
    assert.match(postUpgrade.label, /当前版本：1\.1\.0（升级完成：1\.0\.0 → 1\.1\.0）/);
    assert.doesNotMatch(postUpgrade.label, /发现新版本/);

    // 6. Failure after detaching posts failure notice with stripped tail output.
    writeState({ installed: true, version: '1.1.0', latest: '1.1.0', script: failScript });
    const failRes = await post(`${t.host.url}/api/plugins/adapter-demo/client/upgrade`);
    const failBody = await failRes.json() as { data: { path: string } };
    const failStream = await post(`${t.host.url}${failBody.data.path}/stream`);
    assert.equal(failStream.status, 200);
    await failStream.body!.cancel();
    await until(() => notices.list().some((n) => n.key === 'client-setup:demo' && n.text.includes('退出码 3')), 'background failure notice');
    const failNotice = notices.list().find((n) => n.key === 'client-setup:demo')!;
    assert.equal(failNotice.open, 'plugins/adapter-demo');
    assert.match(failNotice.text, /UPGRADE_BOOM_LINE/);

    // 6b. A clean upgrade that changes nothing re-checks at once: if the source can't reach the cached "latest" (a
    // Homebrew formula behind upstream), the control returns to check instead of offering the same no-op again.
    writeState({ installed: true, version: '1.1.0', latest: '1.2.0', script: okScript });
    const stale = await (await post(`${t.host.url}/api/plugins/adapter-demo/client/check`)).json() as { step: string };
    assert.equal(stale.step, 'upgrade');
    writeState({ installed: true, version: '1.1.0', latest: '1.1.0', script: okScript });
    const noopRes = await (await post(`${t.host.url}/api/plugins/adapter-demo/client/upgrade`)).json() as { data: { path: string } };
    const noopStream = await post(`${t.host.url}${noopRes.data.path}/stream`);
    await noopStream.body!.cancel();
    let settled = { step: '', label: '' };
    for (const start = Date.now(); settled.step !== 'check' && Date.now() - start < 10_000;) {
      settled = await (await post(`${t.host.url}/api/plugins/adapter-demo/client/status`)).json() as typeof settled;
      if (settled.step !== 'check') await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.equal(settled.step, 'check', 'no-op upgrade returns to check');
    assert.match(settled.label, /已是当前安装来源可获得的最新版本：1\.1\.0/);
    assert.equal(notices.list().some((n) => n.key === 'client-update:demo'), false, 'stale update notice withdrawn');

    // 7. Missing client shows install step, and completing install after closing the terminal window pushes installed: true.
    writeState({ installed: false, version: '', latest: null, script: okScript });
    const statusRes = await post(`${t.host.url}/api/plugins/adapter-demo/client/status`);
    const statusBody = await statusRes.json() as { step: string; label: string };
    assert.equal(statusBody.step, 'install');
    assert.match(statusBody.label, /install demo-cli/);

    const installPushes: { op: string; items?: { name: string; detected: { installed: boolean; version?: string } }[] }[] = [];
    const unwatchInstall = t.watchPush('adapters', (change) => installPushes.push(change as typeof installPushes[number]));
    await fetch(`${t.host.url}/api/adapters?fresh=true`);
    installPushes.length = 0;
    const installRes = await post(`${t.host.url}/api/plugins/adapter-demo/client/install`);
    assert.equal(installRes.status, 200);
    const installBody = await installRes.json() as { data: { path: string } };
    const installStream = await post(`${t.host.url}${installBody.data.path}/stream`);
    assert.equal(installStream.status, 200);
    await installStream.body!.cancel();
    writeState({ installed: true, version: '1.2.0', latest: '1.2.0', script: okScript });
    await until(
      () => installPushes.some((c) => c.items?.some((i) => i.name === 'demo' && i.detected.installed && i.detected.version === '1.2.0')),
      'detached install pushes newly installed version to adapters collection',
    );
    unwatchInstall();
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await t.close();
  }
});
