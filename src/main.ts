import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Runtime, type Plugin } from './runtime/runtime.ts';
import { a2aPlugin } from './core/a2a.ts';
import { configPlugin } from './core/config.ts';
import { proxyPlugin } from './core/proxy.ts';
import { entryPlugin } from './core/entry.ts';
import { prepareHome, type Home, type MigrationOptions } from './core/home.ts';
import { i18nPlugin } from './core/i18n.ts';
import { instancesPlugin } from './core/instances.ts';
import { membersPlugin } from './core/members.ts';
import { messagesPlugin } from './core/messages.ts';
import { migrate, MigrationsPending } from './core/migrations.ts';
import { noticesPlugin } from './core/notices.ts';
import { pushPlugin } from './core/push.ts';
import { homePlugin } from './core/storage.ts';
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
  /** What did not come up: plugin files that could not be read, plugins that failed. */
  problems: string[];
  stop(): Promise<void>;
}

/** Start the host: the core first, then the selected plugin packages. Enabled plugins start together. */
export async function startHost(argv: readonly string[] = process.argv.slice(2), extra: Plugin[] = [], migrationOptions?: MigrationOptions): Promise<Host> {
  const { home, release } = await prepareHome(argv, migrationOptions);
  const stopLogging = setLogWriter(home.storage.writeLog);
  const runtime = new Runtime();
  let stopping: Promise<void> | undefined;
  const stop = () => stopping ??= runtime.shutdown(true).finally(stopLogging).finally(release);
  try {
    // `--check` got here because nothing is left to convert.
    if (!home.checkOnly) migrate(home);
    const problems = await startServices(home, runtime, extra);
    return { runtime, home, url: runtime.get('entry').url, problems, stop };
  } catch (error) {
    await stop().catch(() => {});
    throw error;
  }
}

async function startServices(home: Home, runtime: Runtime, extra: Plugin[]) {
  // While the core comes up, a failure goes to the host log in full and to the terminal once, as the error startHost throws.
  let coreStarting = true;
  runtime.onError = (where, error) => log('runtime', where, error, { terminal: !coreStarting });
  const packages = pluginPackages(home, runtime);
  const core: Plugin[] = [
    storePlugin(home), pushPlugin, entryPlugin(home), configPlugin(home), proxyPlugin, i18nPlugin, noticesPlugin(home), membersPlugin(home),
    topicsPlugin(home), messagesPlugin, instancesPlugin(home), homePlugin(home), a2aPlugin, packages.plugin,
  ];
  for (const plugin of core) await runtime.load(plugin);
  coreStarting = false;
  // A core part that did not come up leaves nothing to run on; say which and why instead of failing later on a missing service.
  const broken = runtime.list().find((p) => p.state === 'failed');
  if (broken) {
    throw new Error(`${broken.error ?? `${broken.name} did not start`}\n(details / 详细信息: ${join(home.root, 'logs', 'host.log')})`);
  }
  const problems = await packages.load(extra);
  runtime.get('topics').purgeExpired();
  await runtime.finishStart(packages.recoverReadyFailures);
  const failed = runtime.list().filter((p) => p.state === 'failed');
  for (const plugin of failed) {
    log('host', `plugin ${plugin.name} is ${plugin.state}`, plugin.error);
    problems.push(`插件 ${plugin.name} 没起来：${plugin.error ?? '启动失败'}`);
  }
  return problems;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const host = await startHost().catch((error: unknown) => {
    if (error instanceof MigrationsPending) {
      console.log(`数据来自旧版本，正常启动时会先自动升级这 ${error.steps.length} 项，本次检查没有改动任何文件：`);
      for (const step of error.steps) console.log(`- ${step}`);
      process.exit(0);
    }
    console.error(`hostlet could not start: ${errorText(error)}`);
    process.exit(1);
  });
  // `--check`: only find out whether the code as it is now comes up, then leave. What is wrong is printed.
  if (host.home.checkOnly) {
    for (const problem of host.problems) console.log(problem);
    await host.stop();
    process.exit(host.problems.length ? 1 : 0);
  }
  // One Ctrl+C arrives here several times: from the terminal, and again from bin/hostlet.js and from npm, which pass on
  // the one they got. What follows within a second is the same request; a later one is the owner not wanting to wait.
  let asked: number | undefined;
  let exitCode = 0;
  let stopping: Promise<void> | undefined;
  const stopAndExit = (code: number) => {
    // A normal stop requested while a restart is still winding down cancels the keeper restart. The first request wins
    // only until another explicit stop arrives, which is what the desktop shell uses when the owner clicks Quit.
    exitCode = code;
    if (!stopping) {
      stopping = host.stop().then(() => process.exit(exitCode), (error) => {
        console.error(`hostlet could not stop cleanly: ${errorText(error)}`);
        process.exit(1);
      });
    }
    return stopping;
  };
  host.runtime._listen('host.stop', () => {
    // A desktop quit wins over a restart already in progress. Keep the marker so a later restart event
    // cannot hand the keeper an AGAIN exit code after the owner has asked to quit.
    asked ??= performance.now();
    void stopAndExit(0);
  });
  host.runtime._listen('host.restart', () => void stopAndExit(asked === undefined ? AGAIN : 0));
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.on(signal, () => {
      if (asked === undefined) {
        asked = performance.now();
        void stopAndExit(0);
      } else if (performance.now() - asked > 1000) process.exit(1);
    });
  }
  log('host', `hostlet is running at ${host.url} (data in ${host.home.root})`);
}
