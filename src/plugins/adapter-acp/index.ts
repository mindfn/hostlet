import { acpAdapter, type AcpClient } from '@hostlet/adapter-kit';
import type { ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import * as sdk from 'hostlet/sdk';

const GENERIC_ACP_ID = 'acp-generic';
const GENERIC_ACP_BASE: Omit<AcpClient, 'id'> = {
  title: '通用 ACP',
  memberTemplate: { name: 'ACP' },
  command: '',
  args: [],
};

function resolveGenericAcpId(
  home: Home,
  pluginId: string,
  clients: readonly AcpClient[],
  memberAdapters: readonly (string | undefined)[],
): string {
  const clientIds = new Set(clients.map((client) => client.id));
  const usedByMembers = new Set(memberAdapters.filter((id): id is string => Boolean(id)));
  const file = home.path('data', pluginId, 'generic.json');
  const binding = sdk.readJson<{ genericId: string } | undefined>(file, undefined);
  if (binding !== undefined && (typeof binding?.genericId !== 'string' || !binding.genericId.trim())) {
    throw new Error(`Invalid generic ACP registration in ${file}`);
  }
  const saved = binding?.genericId;
  if (saved && (!clientIds.has(saved) || usedByMembers.has(saved))) {
    return saved;
  }
  const taken = new Set([...clientIds, ...usedByMembers]);
  let next = GENERIC_ACP_ID;
  let suffix = 2;
  while (taken.has(next)) {
    next = `${GENERIC_ACP_ID}-${suffix}`;
    suffix++;
  }
  sdk.writeDocuments(home, [{ path: file, value: { genericId: next } }]);
  return next;
}

/** ACP clients the owner lists in settings, plus an always-available generic ACP client configured per member. */
export default function acpAdapterPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'adapter-acp',
    title: '其他 ACP 客户端',
    about: '提供始终可选的通用 ACP 客户端，并继续注册你在设置里自己加的 ACP 客户端。随宿主来的 Kimi、opencode、Gemini 各是一个插件。',
    group: '客户端',
    icon: 'robot',
    caution: '关掉后，用它的成员正在跑的回合会跑完再结束实例，空闲实例立即结束；这些成员也收不到新消息了。',
    needs: ['instances', 'members'],
    start(ctx) {
      const clients = (ext.config.get('clients') as AcpClient[] | undefined) ?? [];
      const memberAdapters = ctx.get('members').list().map((member) => member.adapter);
      const genericId = resolveGenericAcpId(home, ext.id, clients, memberAdapters);
      ctx.effect(ctx.get('instances').registerAdapter(genericId, acpAdapter(sdk, { ...GENERIC_ACP_BASE, id: genericId })));
      for (const client of clients) {
        if (client.id === genericId) {
          sdk.log(ext.id, `Custom client "${client.id}" uses the ID of an existing generic ACP member. Choose another client ID to register it.`);
          continue;
        }
        ctx.effect(ctx.get('instances').registerAdapter(client.id, acpAdapter(sdk, { ...client, args: client.args ?? [] })));
      }
      ctx.on('config.changed', ({ scope }) => { if (scope === 'plugin:adapter-acp') ext.reload(); });
    },
  };
}
