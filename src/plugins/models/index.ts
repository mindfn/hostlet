import type { ModelFamilyResolver, ModelsService, Plugin } from 'hostlet/sdk';

const FAMILY_TAG_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;

function normalizeModel(model: string | null | undefined): string {
  return typeof model === 'string' ? model.trim().toLowerCase() : '';
}

function normalizeTag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const tag = raw.trim().toLowerCase();
  return FAMILY_TAG_RE.test(tag) ? tag : null;
}

export default function modelsPlugin(): Plugin {
  return {
    name: 'models',
    title: '模型系列',
    about: '查询回合上报、成员配置与最近回合模型，并通过已注册的运行时画像标签识别所属系列。',
    group: '成员',
    needs: ['a2a', 'members'],
    start(ctx) {
      const a2a = ctx.get('a2a');
      const members = ctx.get('members');
      const resolvers = new Set<ModelFamilyResolver>();
      ctx.effect(() => resolvers.clear());

      const familiesOf = (model: string | null | undefined): string[] => {
        const normalized = normalizeModel(model);
        if (!normalized) return [];
        const found = new Set<string>();
        for (const resolver of resolvers) {
          const extra = resolver(normalized);
          if (!extra) continue;
          for (const item of extra) {
            const tag = normalizeTag(item);
            if (tag) found.add(tag);
          }
        }
        return [...found].sort();
      };

      const service: ModelsService = {
        familiesOf,
        memberModel: (memberId) => a2a.lastModel(memberId),
        turnModel: (turnId) => a2a.turnModel(turnId),
        effectiveModel(memberId, turnId) {
          const reported = turnId ? service.turnModel(turnId)?.trim() : '';
          if (reported) return reported;
          const raw = members.get(memberId)?.options?.model;
          const configured = typeof raw === 'string' ? raw.trim() : '';
          if (configured) return configured;
          const recent = service.memberModel(memberId)?.model?.trim();
          return recent || null;
        },
        registerFamilyResolver: (resolver) => {
          resolvers.add(resolver);
          return () => { resolvers.delete(resolver); };
        },
      };
      ctx.provide('models', service);
    },
  };
}
