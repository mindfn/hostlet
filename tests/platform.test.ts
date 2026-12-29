import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import type { ExecFileException, ExecFileOptionsWithStringEncoding } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  canonicalPath, comparablePath, createFileLock, interactiveShell, isNativeFileName, isProcessAlive, listBrowsers, openBrowser,
  pickDirectory, pickFiles, quoteWindowsCommandArg, removePath, removePathSync, renamePath, renamePathSync,
  replaceFile, resolveCommand, revealCommand, runCommand, runCommandSync,
} from '#platform';
import { commandShim, npmShim } from './fixtures/command-shim.ts';

test('quoteWindowsCommandArg preserves spaces, trailing backslashes and cmd metacharacters and rejects unsafe cmd characters', () => {
  assert.equal(quoteWindowsCommandArg('kimi'), 'kimi');
  assert.equal(quoteWindowsCommandArg('--log-level'), '--log-level');
  assert.equal(quoteWindowsCommandArg('C:\\Temp\\fake kimi.cmd'), '"C:\\Temp\\fake kimi.cmd"');
  assert.equal(quoteWindowsCommandArg('account one'), '"account one"');
  assert.equal(quoteWindowsCommandArg(''), '""');
  assert.equal(quoteWindowsCommandArg('C:\\dir with space\\'), '"C:\\dir with space\\\\"');
  assert.equal(quoteWindowsCommandArg('a&b=c(1)^|<>'), '"a&b=c(1)^|<>"');
  for (const unsafe of ['say "hi"', '{"a":1} & calc', '%PATH%', 'line1\nline2', 'line1\rline2']) {
    assert.throws(() => quoteWindowsCommandArg(unsafe), /Windows \.cmd/);
  }
});

test('runCommand runs a command found on PATH, a Windows .cmd shim included, and rejects with what it printed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet run command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'cli.mjs');
  const pidFile = join(dir, 'pid');
  writeFileSync(script, `
    import { writeFileSync } from 'node:fs';
    const [mode, ...rest] = process.argv.slice(2);
    if (mode === 'hang') { writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(() => {}, 1000); }
    else {
      process.stdout.write('  ' + JSON.stringify({ rest, cwd: process.cwd(), mark: process.env.MARK }) + '\\n\\n  end');
      process.stderr.write('note');
      process.exitCode = Number(mode);
    }
  `);
  commandShim(dir, 'fake-cli', [script]);
  const cwd = realpathSync.native(dir);
  const options = { cwd, env: { ...process.env, PATH: `${dir}${delimiter}${process.env.PATH}`, MARK: 'yes' }, timeout: 20_000 };
  const printed = `  ${JSON.stringify({ rest: ['a b', ''], cwd, mark: 'yes' })}\n\n  end`;
  assert.deepEqual(await runCommand('fake-cli', ['0', 'a b', ''], options), { stdout: printed, stderr: 'note' });
  await assert.rejects(runCommand('fake-cli', ['3', 'a b', ''], options), { code: 3, killed: false, stdout: printed, stderr: 'note' });
  await assert.rejects(runCommand('missing-cli', [], options), { killed: false, stdout: '' });
  if (process.platform === 'win32') writeFileSync(join(dir, 'npm-cli.cmd'), npmShim('cli.mjs', 'node'));
  else commandShim(dir, 'npm-cli', [script]);
  const exact = ['store="file"', '%PATH%', '{"a":1} & calc', 'line1\nline2'];
  assert.deepEqual(JSON.parse((await runCommand('npm-cli', ['0', ...exact], options)).stdout.split('\n')[0]!).rest, exact);

  await assert.rejects(runCommand('fake-cli', ['hang'], { ...options, timeout: 3_000 }), { killed: true });
  const pid = Number(readFileSync(pidFile, 'utf8'));
  for (let left = 100; isProcessAlive(pid) && left; left--) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(isProcessAlive(pid), false, 'a timeout ends what the shim started too');
});

test('runCommandSync uses the same platform command boundary for short checks', () => {
  const result = runCommandSync(process.execPath, ['-e', 'process.stdout.write(process.cwd())'], {
    cwd: process.cwd(), env: process.env, timeout: 5_000,
  });
  assert.equal(result.stdout, process.cwd());
});

test('resolveCommand starts what a Windows launcher runs, so an argument arrives as written', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet resolve command-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const npm = join(dir, 'npm global'), bin = join(dir, 'nodejs');
  mkdirSync(npm); mkdirSync(bin);
  const put = (path: string, text = '') => { writeFileSync(path, text); return path; };
  const node = put(join(bin, 'node.exe')), tool = put(join(bin, 'tool.exe'));
  put(join(bin, 'tool'), '#!/bin/sh');
  const env = { Path: 'C:\\not used', PATH: `${npm};"${bin}"`, PATHEXT: '.exe;.cmd', ComSpec: 'C:\\Windows\\cmd.exe' };
  const args = ['-c', 'store="file"', '%PATH%', 'line1\nline2', ''];
  const resolve = (command: string) => resolveCommand(command, args, env, 'win32');

  assert.deepEqual(resolveCommand('tool', args, env, 'linux'), { file: 'tool', args });
  assert.deepEqual(resolve('tool'), { file: tool, args }, 'the extensionless shell script beside it is not what Windows starts');
  assert.deepEqual(resolve('tool.exe'), { file: tool, args });
  assert.deepEqual(resolve('C:\\elsewhere\\tool.exe'), { file: 'C:\\elsewhere\\tool.exe', args });

  const script = join(npm, 'node_modules', '@demo', 'cli', 'bin', 'cli.js');
  put(join(npm, 'demo.cmd'), npmShim('node_modules\\@demo\\cli\\bin\\cli.js', 'node'));
  put(join(npm, 'demo'), '#!/bin/sh');
  assert.deepEqual(resolve('demo'), { file: node, args: [script, ...args] });
  assert.deepEqual(resolve(join(npm, 'demo.cmd')), { file: node, args: [script, ...args] });
  put(join(npm, 'flags.cmd'), npmShim('node_modules\\@demo\\cli\\bin\\cli.js', 'node', '--no-warnings --trace-exit'));
  assert.deepEqual(resolve('flags'), { file: node, args: ['--no-warnings', '--trace-exit', script, ...args] });
  put(join(npm, 'native.cmd'), npmShim('node_modules\\native\\native.exe'));
  assert.deepEqual(resolve('native'), { file: join(npm, 'node_modules', 'native', 'native.exe'), args });
  // pnpm, and npm before version 7.
  put(join(npm, 'older.cmd'), [
    '@SETLOCAL', '@IF NOT DEFINED NODE_PATH (', '  @SET "NODE_PATH=C:\\x\\node_modules"', ')', '@IF EXIST "%~dp0\\node.exe" (',
    '  "%~dp0\\node.exe"  "%~dp0\\5\\cli.js" %*', ') ELSE (', '  @SET PATHEXT=%PATHEXT:;.JS;=;%', '  node  "%~dp0\\5\\cli.js" %*', ')', '',
  ].join('\r\n'));
  assert.deepEqual(resolve('older'), { file: node, args: [join(npm, '5', 'cli.js'), ...args] });
  const beside = put(join(npm, 'node.exe'));
  assert.equal(resolve('demo').file, beside, 'a Node beside the launcher comes first');
  rmSync(beside);

  // Anything else still runs through cmd.exe, which refuses what it cannot pass on.
  put(join(npm, 'env.cmd'), `@SET MODE=x\r\n${npmShim('cli.js', 'node')}`);
  put(join(npm, 'own.cmd'), '@echo off\r\n"%NODE_EXE%" "%CLI_JS%" %*\r\n');
  put(join(npm, 'lost.cmd'), npmShim('cli.js', 'absent-runtime'));
  for (const name of ['env', 'own', 'lost']) {
    assert.deepEqual(resolveCommand(name, ['a b', 'c'], env, 'win32'), { file: env.ComSpec, args: `/d /s /c ""${join(npm, name)}.cmd" "a b" c"` });
    assert.throws(() => resolve(name), /Windows \.cmd/);
  }
  assert.deepEqual(resolveCommand('missing', ['c'], env, 'win32'), { file: env.ComSpec, args: '/d /s /c "missing c"' }, 'cmd.exe says it is missing');
  assert.throws(() => resolve('missing'), /没有找到 missing 命令/);
});

test('Windows atomic replace retries transient locks, re-verifies before retry, and serializes concurrent commits', async () => {
  const errno = (code: string) => Object.assign(new Error(code), { code });
  const conflict = new Error('the file changed');
  const sleeps: number[] = [];
  let prepares = 0;
  const failures = [errno('EPERM'), errno('EBUSY'), errno('EACCES')];
  const token = await replaceFile('temp', 'target', () => ++prepares, {
    platform: 'win32',
    delays: [5, 10, 20, 40],
    sleep: async (ms) => { sleeps.push(ms); },
    rename: () => { if (failures.length) throw failures.shift()!; },
  });
  assert.equal(token, 4);
  assert.deepEqual(sleeps, [5, 10, 20]);

  let attempt = 0;
  await assert.rejects(() => replaceFile('temp', 'target', () => {
    if (++attempt === 2) throw conflict;
    return attempt;
  }, {
    platform: 'win32',
    delays: [5, 10],
    sleep: async () => {},
    rename: () => { throw errno('EPERM'); },
  }), (error) => error === conflict);
  assert.equal(attempt, 2);

  let nonWinCalls = 0;
  await assert.rejects(() => replaceFile('temp', 'target', () => ++nonWinCalls, {
    platform: 'linux',
    delays: [5, 10],
    sleep: async () => { assert.fail('non-Windows rename should not sleep'); },
    rename: () => { throw errno('EPERM'); },
  }), { code: 'EPERM' });
  assert.equal(nonWinCalls, 1);

  let exhaustedCalls = 0;
  await assert.rejects(() => replaceFile('temp', 'target', () => ++exhaustedCalls, {
    platform: 'win32',
    delays: [5, 10],
    sleep: async () => {},
    rename: () => { throw errno('EPERM'); },
  }), { code: 'EPERM' });
  assert.equal(exhaustedCalls, 3);

  const lock = createFileLock('win32');
  let disk = 'v0';
  const order: string[] = [];
  const commit = (label: string, next: string, transientEperm: boolean) => lock(
    label === 'A' ? 'C:\\Topic\\Artifacts\\Notes.md' : 'c:\\topic\\artifacts\\notes.md',
    async () => {
      order.push(`start:${label}`);
      let left = transientEperm ? 1 : 0;
      await replaceFile(`.tmp-${label}`, 'notes.md', () => {
        if (disk !== 'v0') throw conflict;
        return true;
      }, {
        platform: 'win32',
        delays: [1],
        sleep: async () => {
          order.push(`retry:${label}`);
          await new Promise((resolve) => setTimeout(resolve, 5));
        },
        rename: () => {
          if (left-- > 0) throw errno('EPERM');
          disk = next;
        },
      });
      order.push(`done:${label}`);
    },
  );

  assert.deepEqual(await Promise.allSettled([commit('A', 'vA', true), commit('B', 'vB', false)]), [
    { status: 'fulfilled', value: undefined },
    { status: 'rejected', reason: conflict },
  ]);
  assert.equal(disk, 'vA');
  assert.deepEqual(order, ['start:A', 'retry:A', 'done:A', 'start:B']);

  await assert.rejects(() => lock('C:\\Topic\\Artifacts\\Notes.md', async () => { throw new Error('boom'); }), /boom/);
  assert.equal(await lock('c:\\topic\\artifacts\\notes.md', async () => 'recovered'), 'recovered');

  // Locking several paths serializes tasks that share any of them and cannot deadlock on order.
  const multi = createFileLock('linux');
  const events: string[] = [];
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = multi(['a', 'b'], async () => {
    events.push('first:start');
    await started;
    events.push('first:end');
  });
  const second = multi(['b', 'c'], async () => { events.push('second'); });
  await Promise.resolve();
  await Promise.resolve();
  assert.deepEqual(events, ['first:start']);
  release();
  await Promise.all([first, second]);
  assert.deepEqual(events, ['first:start', 'first:end', 'second']);
});

test('Windows path rename/remove retries transient locks with async and sync backoff', async () => {
  const errno = (code: string) => Object.assign(new Error(code), { code });
  const asyncSleeps: number[] = [];
  let prepares = 0;
  const renameFailures = [errno('EPERM'), errno('EBUSY'), errno('EACCES')];
  await renamePath('from', 'to', {
    platform: 'win32', delays: [5, 10, 20, 40], sleep: async (ms) => { asyncSleeps.push(ms); },
    prepare: () => { prepares++; },
    rename: () => { if (renameFailures.length) throw renameFailures.shift()!; },
  });
  assert.equal(prepares, 4);
  assert.deepEqual(asyncSleeps, [5, 10, 20]);

  const conflict = new Error('target exists');
  let prepareCalls = 0;
  const conflictSleeps: number[] = [];
  await assert.rejects(() => renamePath('from', 'to', {
    platform: 'win32', delays: [5, 10], sleep: async (ms) => { conflictSleeps.push(ms); },
    prepare: () => { if (++prepareCalls === 2) throw conflict; },
    rename: () => { throw errno('EPERM'); },
  }), (error) => error === conflict);
  assert.equal(prepareCalls, 2);
  assert.deepEqual(conflictSleeps, [5]);

  let posixCalls = 0;
  await assert.rejects(() => renamePath('from', 'to', {
    platform: 'linux', delays: [5], sleep: async () => { assert.fail('non-Windows rename should not sleep'); },
    rename: () => { posixCalls++; throw errno('EPERM'); },
  }), { code: 'EPERM' });
  assert.equal(posixCalls, 1);

  let deterministicCalls = 0;
  await assert.rejects(() => renamePath('from', 'to', {
    platform: 'win32', delays: [5], sleep: async () => { assert.fail('ENOENT is not transient'); },
    rename: () => { deterministicCalls++; throw errno('ENOENT'); },
  }), { code: 'ENOENT' });
  assert.equal(deterministicCalls, 1);

  const removeFlags: { recursive: boolean; force: boolean }[] = [];
  const removeSleeps: number[] = [];
  const removeFailures = [errno('EPERM'), errno('ENOTEMPTY')];
  await removePath('dir', {
    recursive: true, force: true, platform: 'win32', delays: [1, 2, 3], sleep: async (ms) => { removeSleeps.push(ms); },
    remove: async (_path, flags) => { removeFlags.push(flags); if (removeFailures.length) throw removeFailures.shift()!; },
  });
  assert.deepEqual(removeFlags, [{ recursive: true, force: true }, { recursive: true, force: true }, { recursive: true, force: true }]);
  assert.deepEqual(removeSleeps, [1, 2]);

  let exhausted = 0;
  await assert.rejects(() => removePath('dir', {
    platform: 'win32', delays: [1, 2], sleep: async () => {},
    remove: async () => { exhausted++; throw errno('EPERM'); },
  }), { code: 'EPERM' });
  assert.equal(exhausted, 3);

  const changed = new Error('target changed');
  let removePrepares = 0, removeAttempts = 0;
  await assert.rejects(() => removePath('file', {
    platform: 'win32', delays: [1, 2], sleep: async () => {},
    prepare: () => { if (++removePrepares === 2) throw changed; },
    remove: async () => { removeAttempts++; throw errno('EBUSY'); },
  }), (error) => error === changed);
  assert.equal(removeAttempts, 1);
  assert.equal(removePrepares, 2);

  // Removal conditions can be re-measured asynchronously; the async revision stops retries just like a sync one.
  const asyncChanged = new Error('async target changed');
  let asyncPrepares = 0, asyncAttempts = 0;
  await assert.rejects(() => removePath('file', {
    platform: 'win32', delays: [1, 2], sleep: async () => {},
    prepare: async () => {
      await Promise.resolve();
      if (++asyncPrepares === 2) throw asyncChanged;
    },
    remove: async () => { asyncAttempts++; throw errno('EBUSY'); },
  }), (error) => error === asyncChanged);
  assert.equal(asyncAttempts, 1);
  assert.equal(asyncPrepares, 2);

  let asyncRemoveAttempts = 0;
  await removePath('file', {
    platform: 'win32', delays: [1, 2], sleep: async () => {},
    prepare: async () => { await Promise.resolve(); },
    remove: async () => { if (++asyncRemoveAttempts === 1) throw errno('EBUSY'); },
  });
  assert.equal(asyncRemoveAttempts, 2);

  const syncSleeps: number[] = [];
  let syncRenames = 0;
  renamePathSync('from', 'to', {
    platform: 'win32', delays: [5, 10],
    sleep: (ms) => { syncSleeps.push(ms); },
    rename: () => { if (++syncRenames === 1) throw errno('EPERM'); },
  });
  assert.deepEqual(syncSleeps, [5]);
  assert.equal(syncRenames, 2);

  let syncRemovals = 0;
  const syncFlags: { recursive: boolean; force: boolean }[] = [];
  removePathSync('dir', {
    recursive: true, force: true, platform: 'win32', delays: [5],
    sleep: (ms) => { syncSleeps.push(ms); },
    remove: (_path, flags) => { syncFlags.push(flags); if (++syncRemovals === 1) throw errno('EBUSY'); },
  });
  assert.deepEqual(syncFlags, [{ recursive: true, force: true }, { recursive: true, force: true }]);
  assert.deepEqual(syncSleeps, [5, 5]);

  assert.throws(() => renamePathSync('from', 'to', {
    platform: 'linux', delays: [5], sleep: () => { assert.fail('non-Windows sync rename should not sleep'); },
    rename: () => { throw errno('EPERM'); },
  }), { code: 'EPERM' });
});

test('renamePath and removePath use the host filesystem by default', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-platform-paths-'));
  try {
    const source = join(dir, 'source.txt'), target = join(dir, 'target.txt');
    writeFileSync(source, 'moved');
    await renamePath(source, target);
    assert.equal(existsSync(source), false);
    assert.equal(readFileSync(target, 'utf8'), 'moved');
    await removePath(target);
    assert.equal(existsSync(target), false);
    await removePath(dir, { recursive: true, force: true });
    assert.equal(existsSync(dir), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('concurrent renamePath to the same target rejects the loser before overwriting it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hostlet-platform-collision-'));
  try {
    const a = join(dir, 'a.txt'), b = join(dir, 'b.txt'), z = join(dir, 'z.txt');
    writeFileSync(a, 'a');
    writeFileSync(b, 'b');
    const conflict = new Error('target exists');
    const rename = (from: string) => renamePath(from, z, {
      prepare: () => { if (existsSync(z)) throw conflict; },
    });
    const results = await Promise.allSettled([rename(a), rename(b)]);
    assert.equal(results[0].status, 'fulfilled');
    assert.equal(results[1].status, 'rejected');
    assert.equal((results[1] as PromiseRejectedResult).reason, conflict);
    assert.equal(readFileSync(z, 'utf8'), 'a');
    assert.equal(readFileSync(b, 'utf8'), 'b');
    assert.equal(existsSync(a), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('desktop handlers receive the right arguments to reveal a file or open a file or directory', () => {
  const folder = '/path with spaces';
  const file = `${folder}/文档.txt`;
  assert.deepEqual(revealCommand('darwin', file, false), { command: 'open', args: ['-R', file] });
  assert.deepEqual(revealCommand('darwin', file, true), { command: 'open', args: [file] });
  assert.deepEqual(revealCommand('darwin', folder, true), { command: 'open', args: [folder] });

  const winFolder = 'C:\\path with spaces';
  const winFile = `${winFolder}\\文档, final.txt`;
  const options = { windowsVerbatimArguments: true };
  assert.deepEqual(revealCommand('win32', winFile, false), { command: 'explorer.exe', args: [`/select,"${winFile}"`], options });
  assert.deepEqual(revealCommand('win32', winFile, true), { command: 'explorer.exe', args: [`"${winFile}"`], options });
  assert.deepEqual(revealCommand('win32', winFolder, true), { command: 'explorer.exe', args: [`"${winFolder}"`], options });

  assert.deepEqual(revealCommand('linux', file, false), { command: 'xdg-open', args: [folder] });
  assert.deepEqual(revealCommand('linux', file, true), { command: 'xdg-open', args: [file] });
  assert.deepEqual(revealCommand('linux', folder, true), { command: 'xdg-open', args: [folder] });
});

test('comparablePath gives every spelling of one path the same form on each OS', () => {
  const windows = (path: string) => comparablePath(path, { base: 'Q:\\Data\\topics', platform: 'win32' });
  for (const path of [
    'Q:\\tmp\\Data\\plans.json', 'q:/TMP/data//plans.json', 'Q:\\\\tmp\\\\Data\\\\plans.json',
    '\\tmp\\Data\\plans.json', '/tmp/data/plans.json', '/q/tmp/data/plans.json', '/Q/tmp/data/plans.json',
  ]) assert.equal(windows(path), 'q:/tmp/data/plans.json', path);
  assert.equal(windows('/r/tmp/data'), 'r:/tmp/data');
  assert.equal(windows('/c'), 'q:/c', 'a switch or a folder with one letter is not a drive');
  assert.equal(windows('..\\Top_A\\plans.json'), '../top_a/plans.json');
  assert.equal(windows('.\\channel.jsonl'), './channel.jsonl');
  for (const platform of ['darwin', 'linux'] as const) {
    const posix = (path: string) => comparablePath(path, { base: '/data', platform });
    assert.equal(posix('/My\\ Data//Plans.json'), '/My Data/Plans.json');
    assert.equal(posix('/c/data'), '/c/data');
    assert.equal(posix('../top_a/plans.json'), '../top_a/plans.json');
  }
});

test('canonicalPath resolves lexical segments and uses the deepest existing physical ancestor', () => {
  const root = mkdtempSync(join(tmpdir(), 'hostlet-canonical-path-'));
  try {
    const real = join(root, 'real');
    mkdirSync(real);
    const link = join(root, 'link');
    if (process.platform !== 'win32') {
      symlinkSync(real, link, 'dir');
      assert.equal(canonicalPath(join(link, '..', 'link', 'new.txt')), join(realpathSync.native(real), 'new.txt'));
      const literalBackslashes = join(root, 'a\\ b.txt');
      writeFileSync(literalBackslashes, 'literal');
      assert.equal(canonicalPath(literalBackslashes), join(realpathSync.native(root), 'a\\ b.txt'));
    } else {
      assert.equal(canonicalPath(join(root, '.', 'real', '..', 'new.txt')), join(realpathSync.native(root), 'new.txt'));
    }
    assert.equal(canonicalPath('C:\\Topic\\..\\Topic\\File', { platform: 'win32', base: 'D:\\work' }), 'C:\\Topic\\File');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('comparablePath resolves a Windows root-relative single-letter folder under the base drive', () => {
  const windows = (path: string, base = 'D:\\a\\hostlet\\topics') => comparablePath(path, { base, platform: 'win32' });
  assert.equal(windows('\\a\\hostlet\\topics\\x'), 'd:/a/hostlet/topics/x');
  assert.equal(windows('\\q\\tmp\\data', 'D:\\work'), 'd:/q/tmp/data');
  assert.equal(windows('//a/hostlet/topics/x'), 'd:/a/hostlet/topics/x');
  assert.equal(windows('/a\\hostlet\\topics\\x'), 'd:/a/hostlet/topics/x');
  assert.equal(windows('/a/hostlet/topics/x'), 'a:/hostlet/topics/x');
  for (const platform of ['darwin', 'linux'] as const) {
    assert.equal(comparablePath('\\a\\hostlet\\topics\\x', { base: '/data', platform }), '/a/hostlet/topics/x');
  }
});

test('comparablePath drops trailing slashes except on roots', () => {
  const windows = (path: string) => comparablePath(path, { base: 'Q:\\Data\\topics', platform: 'win32' });
  assert.equal(windows('Q:\\tmp\\Data\\'), 'q:/tmp/data');
  assert.equal(windows('/q/tmp/Data/'), 'q:/tmp/data');
  assert.equal(windows('..\\Top_A\\'), '../top_a');
  assert.equal(windows('Q:\\'), 'q:/');
  assert.equal(windows('/q/'), 'q:/');
  assert.equal(windows('Q:'), 'q:');
  for (const platform of ['darwin', 'linux'] as const) {
    const posix = (path: string) => comparablePath(path, { base: '/data', platform });
    assert.equal(posix('/data/'), '/data');
    assert.equal(posix('/data///'), '/data');
    assert.equal(posix('/'), '/');
    assert.equal(posix('///'), '/');
  }
});

test('file names and interactive shells follow the local OS rules', () => {
  for (const platform of ['darwin', 'win32', 'linux'] as const) {
    assert.equal(isNativeFileName('文档 & note.txt', { platform }), true);
    assert.equal(isNativeFileName('file/subpath', { platform }), false);
    assert.equal(isNativeFileName('invalid\0name', { platform }), false);
  }
  for (const name of ['stream:name', 'trailing.', 'space ', 'path\\part']) {
    assert.equal(isNativeFileName(name, { platform: 'win32' }), false);
    assert.equal(isNativeFileName(name, { platform: 'linux' }), true);
  }
  assert.equal(isNativeFileName('COM1.txt', { platform: 'win32', rejectDeviceNames: true }), false);
  assert.equal(isNativeFileName('COM1.txt', { platform: 'linux', rejectDeviceNames: true }), true);

  assert.deepEqual(interactiveShell({ ComSpec: 'alternate.exe', SHELL: '/bin/zsh' }, 'win32'), ['alternate.exe']);
  assert.deepEqual(interactiveShell({}, 'win32'), ['cmd.exe']);
  assert.deepEqual(interactiveShell({ SHELL: '/bin/zsh' }, 'darwin'), ['/bin/zsh', '-i']);
  assert.deepEqual(interactiveShell({}, 'linux'), ['/bin/sh', '-i']);
});

test('native browser discovery and launch pass paths and URLs to their desktop handler', async ({ mock }) => {
  const item = { id: 'browser-id', label: 'Browser', target: 'browser target' };
  let reply = JSON.stringify([item]);
  const run = mock.method(childProcess, 'execFile', ((_command: string, _args: string[], _options: ExecFileOptionsWithStringEncoding,
    done: (error: ExecFileException | null, stdout: string) => void) => done(null, reply)) as typeof childProcess.execFile);

  const html = resolve('console/index.html');
  assert.deepEqual(await listBrowsers(html, 'darwin'), [item]);
  assert.equal(run.mock.calls.at(-1)!.arguments[0], '/usr/bin/osascript');
  assert.equal((run.mock.calls.at(-1)!.arguments[1] as string[]).at(-1), html);
  assert.deepEqual(await listBrowsers(html, 'win32'), [item]);
  assert.equal(run.mock.calls.at(-1)!.arguments[0], 'powershell.exe');

  reply = '';
  const url = new URL('https://example.invalid/?a=1&b=two');
  await openBrowser(url, item.target, 'darwin');
  assert.deepEqual(run.mock.calls.at(-1)!.arguments.slice(0, 2), ['/usr/bin/open', ['-b', item.target, url.href]]);
  await openBrowser(url, item.target, 'linux');
  assert.deepEqual(run.mock.calls.at(-1)!.arguments.slice(0, 2), ['gio', ['launch', item.target, url.href]]);
  await openBrowser(url, item.target, 'win32');
  const [command, args, options] = run.mock.calls.at(-1)!.arguments;
  assert.equal(command, 'powershell.exe');
  assert.match(args?.at(-1) ?? '', /Start-Process -FilePath \$env:HOSTLET_BROWSER_APP/);
  assert.equal(options?.env?.HOSTLET_BROWSER_APP, item.target);
  assert.equal(options?.env?.HOSTLET_BROWSER_URL, url.href);
});

test('directory picker uses an existing parent and distinguishes cancellation from a missing Linux picker', async ({ mock }) => {
  const selected = process.cwd();
  const candidate = join(selected, 'package.json', 'child');
  let error: ExecFileException | null = null;
  let reply = selected + '\n';
  const run = mock.method(childProcess, 'execFile', ((command: string, _args: string[], _options: ExecFileOptionsWithStringEncoding,
    done: (error: ExecFileException | null, stdout: string) => void) => {
    const failure = command === 'zenity' ? error : null;
    done(failure, reply);
  }) as typeof childProcess.execFile);

  assert.equal(await pickDirectory('Pick folder', candidate, 'win32'), selected);
  const [command, args, options] = run.mock.calls.at(-1)!.arguments;
  const script = args?.at(-1) ?? '';
  assert.equal(command, 'powershell.exe');
  assert.ok(args?.includes('-STA'));
  assert.equal(options?.env?.HOSTLET_PICK_INITIAL, selected);
  assert.match(script, /\$owner = New-Object System\.Windows\.Forms\.Form -Property @\{ TopMost = \$true \}/);
  assert.match(script, /\$dialog\.ShowDialog\(\$owner\)/);
  assert.match(script, /\$dialog\.Dispose\(\)/);
  assert.match(script, /\$owner\.Dispose\(\)/);
  assert.doesNotMatch(script, /Add-Type\b.*-TypeDefinition|GetForegroundWindow/);

  error = Object.assign(new Error('zenity missing'), { code: 'ENOENT' });
  assert.equal(await pickDirectory('Pick folder', candidate, 'linux'), selected);
  assert.deepEqual(run.mock.calls.at(-1)!.arguments.slice(0, 2), ['kdialog', ['--getexistingdirectory', selected, '--title', 'Pick folder']]);

  error = Object.assign(new Error('cancelled'), { code: 1 });
  assert.equal(await pickDirectory('Pick folder', candidate, 'linux'), null);
  assert.equal(run.mock.callCount(), 4);
  reply = '';
  assert.equal(await pickDirectory('Pick folder', candidate, 'darwin'), null);
});

test('Windows file picker owns OpenFileDialog to an in-process TopMost form and handles selection and cancellation', async ({ mock }) => {
  let reply = '["C:\\\\work\\\\a.png","C:\\\\work\\\\b.md"]\n';
  const run = mock.method(childProcess, 'execFile', ((_command: string, _args: string[], _options: ExecFileOptionsWithStringEncoding,
    done: (error: ExecFileException | null, stdout: string) => void) => {
    done(null, reply);
  }) as typeof childProcess.execFile);

  assert.deepEqual(await pickFiles('Choose files', true, '.png, .md, invalid', 'win32'), ['C:\\work\\a.png', 'C:\\work\\b.md']);
  const [command, args, options] = run.mock.calls.at(-1)!.arguments;
  const script = args?.at(-1) ?? '';
  assert.equal(command, 'powershell.exe');
  assert.ok(args?.includes('-STA'));
  assert.equal(options?.env?.HOSTLET_PICK_TITLE, 'Choose files');
  assert.equal(options?.env?.HOSTLET_PICK_MULTIPLE, 'true');
  assert.equal(options?.env?.HOSTLET_PICK_FILTER, '*.png;*.md|*.png;*.md');
  assert.match(script, /New-Object System\.Windows\.Forms\.OpenFileDialog/);
  assert.match(script, /\$owner = New-Object System\.Windows\.Forms\.Form -Property @\{ TopMost = \$true \}/);
  assert.match(script, /\$dialog\.ShowDialog\(\$owner\)/);
  assert.match(script, /\$dialog\.Dispose\(\)/);
  assert.match(script, /\$owner\.Dispose\(\)/);
  assert.doesNotMatch(script, /Add-Type\b.*-TypeDefinition|GetForegroundWindow/);

  reply = '   ';
  assert.deepEqual(await pickFiles('Choose files', false, '', 'win32'), []);
});
