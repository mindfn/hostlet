import { copyFileSync, cpSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

function packageDir(home: string, name: string) {
  const dir = join(home, 'plugins', name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, type: 'module', peerDependencies: { hostlet: '*' } }));
  return { name, dir, entry: join(dir, 'index.ts') };
}

function useSdk(source: string) {
  return source
    .replace(/^(import .* from ')(?:\.\.\/)+(?:core|runtime|sdk)\/[^'\n]+';$/gm, "$1hostlet/sdk';")
    .replace("declare module '../../runtime/runtime.ts'", "declare module 'hostlet/sdk'");
}

function consoleNamespace(dir: string, from: string, to: string) {
  const path = join(dir, 'console', 'pdl.json');
  const fragment = readFileSync(path, 'utf8');
  writeFileSync(path, fragment.replaceAll(`plugin:${from}/`, `plugin:${to}/`));
}

/** Stage the same two packages for the built-host test or a tarball installation. */
export function installSdkSamples(home: string) {
  const plans = packageDir(home, 'external-plans');
  const baseEcho = packageDir(home, 'external-echo-base');
  const echo = packageDir(home, 'external-echo');
  const source = fileURLToPath(new URL('../../src/plugins/plans/', import.meta.url));

  // Use the complete plans implementation, changing only its SDK entry points and package registration.
  const entry = useSdk(readFileSync(join(source, 'index.ts'), 'utf8'))
    .replace("name: 'plans',", `name: '${plans.name}',`)
    .replaceAll("plugin: 'plans'", 'plugin: ctx.name')
    .replace('  start(ctx) {', "  start(ctx) {\n    ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills/', import.meta.url))));");
  writeFileSync(plans.entry, (entry.includes("import { fileURLToPath } from 'node:url';") ? '' : "import { fileURLToPath } from 'node:url';\n") + entry);
  for (const file of ['dependencies.ts', 'progress.ts', 'acceptance.ts', 'blocked.ts', 'ledger.ts', 'action-cards.ts', 'migrate.ts', 'external-check.ts']) {
    writeFileSync(join(plans.dir, file), useSdk(readFileSync(join(source, file), 'utf8')));
  }

  writeFileSync(join(plans.dir, 'plugin.yaml'), `pluginId: ${plans.name}\nconsole: console/\n`);
  cpSync(join(source, 'console'), join(plans.dir, 'console'), { recursive: true });
  consoleNamespace(plans.dir, 'plans', plans.name);

  const skill = `---
name: ${plans.name}
description: 用规划工具记录以后要做的事。
---

用 \`plan_note\` 记录标题和出处。用 \`plan_list\` 查看进度，用 \`plan_start\` 开始，用 \`plan_set\` 更新状态。
`;
  const skillDir = join(plans.dir, 'skills', plans.name);
  mkdirSync(skillDir, { recursive: true });
  const skillFile = join(skillDir, 'SKILL.md');
  writeFileSync(skillFile, skill);

  writeFileSync(join(baseEcho.dir, 'plugin.yaml'), `pluginId: ${baseEcho.name}\nimplements: [adapter]\n`);
  writeFileSync(baseEcho.entry, `import { configuredContextWindow } from 'hostlet/adapter-kit';
import { newId, type Adapter, type Plugin } from 'hostlet/sdk';

const adapter: Adapter = {
  title: 'Base external echo',
  applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
  open(ctx) {
    return {
      async start({ sessionId, options }) {
        configuredContextWindow(options);
        return sessionId ?? newId('base-echo');
      },
      send({ turnId, text }) {
        const say = text.split(/\\r?\\n/).find((line) => line.startsWith('!say '))?.slice(5).trim() || 'Base external echo';
        ctx.emit({ type: 'text', turn: turnId, delta: say });
        ctx.emit({ type: 'turn_end', turn: turnId, outcome: 'completed' });
      },
      async interrupt() {},
      answer() {},
      async stop() {},
    };
  },
};

export default {
  name: '${baseEcho.name}',
  start(ctx) {
    ctx.implement('adapter', { name: 'echo', adapter });
  },
} satisfies Plugin;
`);

  writeFileSync(join(echo.dir, 'plugin.yaml'), `pluginId: ${echo.name}\nimplements: [adapter]\n`);
  writeFileSync(echo.entry, `import { writeFileSync } from 'node:fs';
import { quotaEnvironment } from 'hostlet/adapter-kit';
import { newId, type Adapter, type Plugin } from 'hostlet/sdk';

const adapter: Adapter = {
  title: 'External echo',
  applies: { tools: 'live', prompt: 'live', model: 'live', options: 'live' },
  open(ctx) {
    return {
      async start({ sessionId }) { return sessionId ?? newId('external'); },
      send({ turnId }) {
        void quotaEnvironment;
        ctx.emit({ type: 'text', turn: turnId, delta: 'Hello from the external adapter' });
        ctx.emit({ type: 'turn_end', turn: turnId, outcome: 'completed' });
      },
      async interrupt() {},
      answer() {},
      async stop() { writeFileSync(new URL('./stopped.txt', import.meta.url), ctx.member.id); },
    };
  },
};

export default {
  name: '${echo.name}',
  start(ctx) {
    ctx.implement('adapter', { name: 'echo', adapter });
  },
} satisfies Plugin;
`);
  return { plans: { ...plans, skill, skillFile }, baseEcho, echo };
}

/** Keep fts-tree's own modules and assets together while replacing its imports of host modules. */
export function installSdkMemoryAndBridge(home: string) {
  const memory = packageDir(home, 'external-memory');
  const memorySource = fileURLToPath(new URL('../../src/plugins/fts-tree/', import.meta.url));
  cpSync(memorySource, memory.dir, { recursive: true });
  for (const file of readdirSync(memory.dir, { recursive: true, encoding: 'utf8' }).filter((name) => name.endsWith('.ts'))) {
    const path = join(memory.dir, file);
    writeFileSync(path, useSdk(readFileSync(path, 'utf8')));
  }
  const entry = readFileSync(memory.entry, 'utf8')
    .replace("name: 'fts-tree',", `name: '${memory.name}',`)
    .replace("plugin: 'fts-tree'", 'plugin: ctx.name')
    .replace(/id: 'fts-tree'/g, `id: '${memory.name}'`);
  writeFileSync(memory.entry, entry);
  const manifestPath = join(memory.dir, 'plugin.yaml');
  writeFileSync(manifestPath, readFileSync(manifestPath, 'utf8').replace(/^pluginId: fts-tree$/m, `pluginId: ${memory.name}`));
  consoleNamespace(memory.dir, 'fts-tree', memory.name);

  const bridge = packageDir(home, 'external-stdio-bridge');
  const bridgeSource = fileURLToPath(new URL('./sdk-stdio-bridge/', import.meta.url));
  const child = join(bridge.dir, 'child');
  copyFileSync(join(bridgeSource, 'index.ts.txt'), bridge.entry);
  cpSync(join(bridgeSource, 'child'), child, { recursive: true });
  return { memory, bridge: { ...bridge, child } };
}
