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
} as const satisfies Record<string, CapabilityGroup>;

export type CapabilityGroupId = keyof typeof CAPABILITY_GROUPS;

/** Look up a declared capability group by ID. */
export function capabilityGroup(
  id: string,
  groups: Readonly<Record<string, CapabilityGroup>> = CAPABILITY_GROUPS,
): CapabilityGroup | undefined {
  return Object.hasOwn(groups, id) ? groups[id] : undefined;
}
