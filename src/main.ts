import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Runtime, type Plugin } from './runtime/runtime.ts';
import { a2aPlugin } from './core/a2a.ts';
import { configPlugin } from './core/config.ts';
import { entryPlugin } from './core/entry.ts';
import { homeRoots, lockHome, prepareHome, type Home, type MigrationOptions } from './core/home.ts';
import { i18nPlugin } from './core/i18n.ts';
import { instancesPlugin } from './core/instances.ts';
import { membersPlugin } from './core/members.ts';
import { messagesPlugin } from './core/messages.ts';
import { noticesPlugin } from './core/notices.ts';
import { pushPlugin } from './core/push.ts';
import { storagePlugin } from './core/storage.ts';
import { storePlugin } from './core/store.ts';
import { topicsPlugin } from './core/topics.ts';
import { errorText, log, setLogWriter } from './core/util.ts';
import { pluginPackages } from './core/plugins/external.ts';

/** The exit code that asks whoever started the host to start it again. `bin/hostlet.js` has the same number. */
const AGAIN = 75;

export interface Host {
  runtime: Runtime;
  home: Home;
  url: string;
  /** What did not come up: plugin files that could not be read, plugins that failed or still wait. */
  problems: string[];
  stop(): Promise<void>;
}

/** Start the host: the core first, then the selected plugin packages. Dependencies decide the actual start order. */
export async function startHost(argv: readonly string[] = process.argv.slice(2), extra: Plugin[] = [], migrationOptions?: MigrationOptions): Promise<Host> {
  // The home, and the one a pending migration moves it to, are taken before anything in them is touched; the one the
  // host does not end up on is given back, and both are if this start does not come up.
  const held = new Map<string, () => void>();
  const release = () => { for (const unlock of held.values()) unlock(); held.clear(); };
  try {
    for (const root of homeRoots(argv)) held.set(root, lockHome(root));
    const home = await prepareHome(argv, migrationOptions);
    for (const [root, unlock] of held) if (root !== home.root) { unlock(); held.delete(root); }
    if (!held.size) held.set(home.root, lockHome(home.root));
    const host = await startOn(home, extra);
    const stop = host.stop;
    return { ...host, stop: () => stop().finally(release) };
  } catch (error) {
    release();
    throw error;
  }
}

async function startOn(home: Home, extra: Plugin[]): Promise<Host> {
  const stopLogging = setLogWriter(home.storage.writeLog);
  const runtime = new Runtime();
  // While the core comes up, a failure goes to the host log in full and to the terminal once, as the error startHost throws.
  let coreStarting = true;
  runtime.onError = (where, error) => log('runtime', where, error, { terminal: !coreStarting });
  const packages = pluginPackages(home, runtime);
  const core: Plugin[] = [
    storePlugin(home), pushPlugin, entryPlugin(home), configPlugin(home), i18nPlugin, noticesPlugin(home), membersPlugin(home),
    topicsPlugin(home), messagesPlugin, instancesPlugin(home), storagePlugin(home), a2aPlugin, packages.plugin,
  ];
  for (const plugin of core) await runtime.load(plugin);
  coreStarting = false;
  // A core part that did not come up leaves nothing to run on; say which and why instead of failing later on a missing service.
  const broken = runtime.list().find((p) => p.state === 'failed');
  if (broken) {
    await runtime.shutdown(true).catch(() => {});
    stopLogging();
    throw new Error(`${broken.error ?? `${broken.name} did not start`}\n(details / 详细信息: ${join(home.root, 'logs', 'host.log')})`);
  }
  let problems: string[];
  try {
    problems = await packages.load(extra);
    runtime.get('topics').purgeExpired();
    await runtime.finishStart();
  } catch (error) {
    // Nothing keeps running on a home this start gives back.
    await runtime.shutdown(true).catch(() => {});
    stopLogging();
    throw error;
  }
  const failed = runtime.list().filter((p) => p.state === 'failed' || p.state === 'waiting');
  for (const plugin of failed) {
    log('host', `plugin ${plugin.name} is ${plugin.state}`, plugin.error ?? `waiting for ${plugin.waitingFor.join(', ')}`);
    problems.push(`插件 ${plugin.name} 没起来：${plugin.error ?? `在等 ${plugin.waitingFor.join('、')}`}`);
  }
  return { runtime, home, url: runtime.get('entry').url, problems, stop: () => runtime.shutdown(true).finally(stopLogging) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = await startHost().catch((error: unknown) => {
    console.error(`hostlet could not start: ${errorText(error)}`);
    process.exit(1);
  });
  // `--check`: only find out whether the code as it is now comes up, then leave. What is wrong is printed.
  if (host.home.checkOnly) {
    for (const problem of host.problems) console.log(problem);
    await host.stop();
    process.exit(host.problems.length ? 1 : 0);
  }
  log('host', `hostlet is running at ${host.url} (data in ${host.home.root})`);
  let stopping = false;
  host.runtime._listen('host.restart', () => {
    if (stopping) return;
    stopping = true;
    void host.stop().then(() => process.exit(AGAIN));
  });
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (stopping) process.exit(1);
      stopping = true;
      void host.stop().then(() => process.exit(0));
    });
  }
}
