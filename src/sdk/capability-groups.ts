import type { LocalizedText } from '../core/config-schema.ts';

export type CapabilityCardinality = 'unique' | 'multiple';

/** A host-level capability group declared by the SDK and implemented by plugins via `plugin.yaml`. */
export interface CapabilityGroup {
  readonly id: string;
  readonly cardinality: CapabilityCardinality;
  readonly title: LocalizedText;
  readonly description?: LocalizedText;
}

/**
 * Capability groups recognized by the host.
 * A `unique` group keeps exactly one implementation enabled whenever at least one implementation is installed;
 * a `multiple` group allows any number of implementations to run side by side.
 */
export const CAPABILITY_GROUPS = {
  adapter: {
    id: 'adapter',
    cardinality: 'multiple',
    title: { default: '客户端适配器', translations: { zh: '客户端适配器', en: 'Client Adapters' } },
    description: {
      default: '接入成员客户端适配器，允许多个实现同时启用。',
      translations: {
        zh: '接入成员客户端适配器，允许多个实现同时启用。',
        en: 'Provides member client adapters; multiple implementations can run side by side.',
      },
    },
  },
  memory: {
    id: 'memory',
    cardinality: 'unique',
    title: { default: '记忆引擎', translations: { zh: '记忆引擎', en: 'Memory' } },
    description: {
      default: '提供记忆检索、索引与笔记消费能力；同一时刻恰好启用一个实现。',
      translations: {
        zh: '提供记忆检索、索引与笔记消费能力；同一时刻恰好启用一个实现。',
        en: 'Provides memory search, indexing, and note consumption; exactly one implementation is active at a time.',
      },
    },
  },
  'permission-prompt': {
    id: 'permission-prompt',
    cardinality: 'unique',
    title: { default: '回合权限确认', translations: { zh: '回合权限确认', en: 'Turn Permission Prompt' } },
    description: {
      default: '向机主展示回合内的权限确认请求；同一时刻恰好启用一个实现。',
      translations: {
        zh: '向机主展示回合内的权限确认请求；同一时刻恰好启用一个实现。',
        en: 'Prompts the owner for in-turn permission confirmations; exactly one implementation is active at a time.',
      },
    },
  },
  'model-family': {
    id: 'model-family',
    cardinality: 'multiple',
    title: { default: '模型家族解析', translations: { zh: '模型家族解析', en: 'Model Family Resolvers' } },
    description: {
      default: '按模型名解析所属模型系列，允许多个解析器共同参与。',
      translations: {
        zh: '按模型名解析所属模型系列，允许多个解析器共同参与。',
        en: 'Resolves model identifiers into family tags; multiple resolvers can contribute together.',
      },
    },
  },
  'key-provider': {
    id: 'key-provider',
    cardinality: 'multiple',
    title: { default: '凭据库', translations: { zh: '凭据库', en: 'Credential Stores' } },
    description: {
      default: '按成员选的凭据编号解析 API 密钥或账号登录；每个实现只管自己命名空间里的编号，可多个并存。',
      translations: {
        zh: '按成员选的凭据编号解析 API 密钥或账号登录；每个实现只管自己命名空间里的编号，可多个并存。',
        en: 'Resolves the API key or account login a member names; each implementation owns the ids in its own namespace, and several can run side by side.',
      },
    },
  },
  viewer: {
    id: 'viewer',
    cardinality: 'multiple',
    title: { default: '产物查看器', translations: { zh: '产物查看器', en: 'Work Viewers' } },
    description: {
      default: '打开和渲染特定类型的主题产物与文件，允许多个查看器并存。',
      translations: {
        zh: '打开和渲染特定类型的主题产物与文件，允许多个查看器并存。',
        en: 'Opens and renders specific work or file types; multiple viewers can run side by side.',
      },
    },
  },
} as const satisfies Record<string, CapabilityGroup>;

export type CapabilityGroupId = keyof typeof CAPABILITY_GROUPS;

/** Look up a declared capability group by ID. */
export function capabilityGroup(
  id: string,
  groups: Readonly<Record<string, CapabilityGroup>> = CAPABILITY_GROUPS,
): CapabilityGroup | undefined {
  return Object.hasOwn(groups, id) ? groups[id] : undefined;
}
