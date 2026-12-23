import { fileURLToPath } from 'node:url';
import { address, ArgsError, array, HttpError, newId, object, OWNER_ID } from 'hostlet/sdk';
import type { Caller, ExternalPluginContext, Home, Plugin } from 'hostlet/sdk';
import {
  computeMeasured, demoteExpiredLines, emptyLines, familiesOverlap, hasVerifiedFamilyBootstrap,
  independentConfirmationCount, isQualifyingCrossFamilyObservation,
  validateFamilyTagUpdate, validateProfileWrite,
} from './rules.ts';
import { createSources, domainOfTopic, resolveHostLink } from './sources.ts';
import {
  ProfilesStore, renderProfileCaption, renderProfileCard, renderProfileDetail, renderProfileMeta, renderProfilePending, renderProfileSummary,
} from './storage.ts';
import {
  EXPIRY_CHECK_MS, RECENT_MODEL_MS, ROLES, SIGNS, WINDOW_DAYS, WINDOW_MS,
  type MemberLatestModel, type Observation, type ProfileLine, type ProfileLines,
  type ProfileRecord, type ProfilesBook, type ProfileRole, type ObservationSign,
  type SourceKind, type StoredProfileRecord, type BookRecord,
} from './types.ts';
import { runWakeupCheck } from './wakeup.ts';

const string = { type: 'string' } as const;
const number = { type: 'number' } as const;
const boolean = { type: 'boolean' } as const;

const profileLineSchema = object({
  text: { ...string, description: '结论正文（不含证据编号）' },
  role: { type: 'string', enum: [...ROLES], description: '观察角色' },
  domain: { ...string, description: '领域主题编号（可选；填写时要求引用证据同领域，省略表示跨领域通用优势）' },
  evidence: { ...array(string), description: '引用的观察记录编号列表' },
  selfDescribed: boolean,
  reason: string,
  expiredAt: { type: 'number', description: '自动降级时间。原样回传 profiles.get 里的降级行时可带上；只认与已存降级行相同的行，其余忽略' },
}, ['text']);

const profileLinesSchema = object({
  strengths: { ...array(profileLineSchema), description: '擅长（最多 3 行）' },
  cautions: { ...array(profileLineSchema), description: '注意（最多 3 行）' },
  review: { ...array(profileLineSchema), description: '待复核（过期的结论或自述）' },
});

function parseSince(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) return Number(trimmed);
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) return parsed;
  }
  throw new ArgsError(`无效的时间参数 since：${String(value)}`);
}

export default function modelProfilesPlugin(home: Home, ext: ExternalPluginContext): Plugin {
  return {
    name: 'model-profiles',
    title: '模型画像',
    about: '收集各模型的实测观察与跨系列判断，维护模型和客户端画像，辅助成员派活与挑选复核人。',
    group: '成员',
    icon: 'chart',
    start(ctx) {
      ctx.when('works', (works) => works.registerTopicRecords({ name: 'data', about: '模型与客户端画像数据目录' }));   // profiles live in their topic's data/
      const a2a = ctx.get('a2a');
      const entry = ctx.get('entry');
      const members = ctx.get('members');
      const messages = ctx.get('messages');
      const familiesOf = (model: string | null | undefined) => ctx.when('models')?.familiesOf(model) ?? [];
      const topics = ctx.get('topics');

      const pluginTopic = ext.topic();
      const notifier = members.register(ctx, {
        name: '模型画像',
        handle: 'model-profiles',
        icon: 'chart',
        color: { primary: '#5b6ee1' },
      });

      const dataDir = home.path('data', ext.id);
      const store = new ProfilesStore(pluginTopic.dir, dataDir);
      const sources = createSources(store, { checkOnly: home.checkOnly });
      const sourceKinds = new Map<string, SourceKind>(sources.map((s) => [s.id, s.kind]));
      const sourcesAvailability = (): Record<string, boolean> =>
        Object.fromEntries(sources.map((s) => [s.id, s.available(ctx)]));

      const observations = store.readObservationsIndex();
      const wakeupState = store.readWakeupState();
      const latestTurnModelByMember = new Map<string, MemberLatestModel>();
      const preferredBaselineMember = new Map<string, string>();

      // Hydrate latestTurnModelByMember from existing turn observations.
      for (const obs of observations.values()) {
        if (obs.source !== 'turn' || !obs.model) continue;
        const prev = latestTurnModelByMember.get(obs.member);
        if (!prev || obs.at > prev.at) {
          latestTurnModelByMember.set(obs.member, { model: obs.model, at: obs.at });
        }
      }

      const domainLabel = (id: string) => topics.get(id)?.title ?? id;
      const normalizeModelKey = (key: string) => key.trim().toLowerCase();
      const verifiedTagsByModel = new Map<string, string[]>();
      const knownModelKeys = new Set<string>();
      let resolverPreviewOverride: { key: string; tags: string[] | undefined } | null = null;
      const syncVerifiedTags = (records: readonly StoredProfileRecord[]) => {
        verifiedTagsByModel.clear();
        knownModelKeys.clear();
        for (const record of records) {
          if (record.kind === 'model') {
            knownModelKeys.add(record.key);
            if (Array.isArray(record.verifiedFamilies) && record.verifiedFamilies.length) {
              verifiedTagsByModel.set(normalizeModelKey(record.key), [...record.verifiedFamilies]);
            }
          }
        }
      };

      /* The board row. Its domains are topic references the page names; detail (for members) is rendered on read. */
      const viewRecord = (
        record: Omit<ProfileRecord, 'meta' | 'summary' | 'detail' | 'caption' | 'card' | 'pending'>,
      ): BookRecord => {
        const clean: Omit<ProfileRecord, 'meta' | 'summary' | 'detail' | 'caption' | 'card' | 'pending'> = {
          key: record.key,
          kind: record.kind,
          ...(record.kind === 'model' ? { families: record.families ?? [] } : {}),
          ...(record.kind === 'model' && record.verifiedFamilies?.length ? { verifiedFamilies: [...record.verifiedFamilies] } : {}),
          ...(record.kind === 'model' && record.pendingFamilies ? { pendingFamilies: record.pendingFamilies } : {}),
          version: record.version,
          updatedAt: record.updatedAt,
          updatedBy: record.updatedBy,
          updatedByModel: record.updatedByModel,
          measured: record.measured,
          lines: record.lines,
        };
        return {
          ...clean, meta: renderProfileMeta(clean), summary: renderProfileSummary(clean),
          caption: renderProfileCaption(clean), card: renderProfileCard(clean), pending: renderProfilePending(clean),
        };
      };
      const describe = (row: BookRecord, bootstrapped = hasVerifiedFamilyBootstrap(verifiedTagsByModel)): ProfileRecord =>
        ({ ...row, detail: renderProfileDetail(row, domainLabel, bootstrapped) });
      const formatRecord = (
        record: Omit<ProfileRecord, 'meta' | 'summary' | 'detail' | 'caption' | 'card' | 'pending'>,
        bootstrapped = hasVerifiedFamilyBootstrap(verifiedTagsByModel),
      ): ProfileRecord => describe(viewRecord(record), bootstrapped);

      const hydrateRecord = (
        record: StoredProfileRecord,
        allObs: readonly Observation[],
        now: number,
      ): BookRecord => viewRecord({
        ...record,
        ...(record.kind === 'model' ? { families: familiesOf(record.key) } : {}),
        measured: computeMeasured(allObs, record.key, record.kind, now),
      });

      const readBook = () => store.readBook();

      const buildBook = (now = Date.now()): ProfilesBook => {
        const stored = readBook();
        const allObs = [...observations.values()];
        const avail = sourcesAvailability();
        const activeSources = Object.entries(avail).filter(([, on]) => on).length;
        const hydratedModels = stored.models
          .map((item) => hydrateRecord(item, allObs, now))
          .sort((a, b) => a.key.localeCompare(b.key));
        const hydratedClients = stored.clients
          .map((item) => hydrateRecord(item, allObs, now))
          .sort((a, b) => a.key.localeCompare(b.key));
        return {
          schemaVersion: 1,
          updatedAt: now,
          sources: avail,
          stats: [
            { l: '模型画像', v: hydratedModels.length },
            { l: '客户端画像', v: hydratedClients.length },
            { l: '观察索引', v: observations.size },
            { l: '可用来源', v: `${activeSources}/${Object.keys(avail).length}` },
          ],
          noModels: hydratedModels.length === 0,
          noClients: hydratedClients.length === 0,
          models: hydratedModels,
          clients: hydratedClients,
        };
      };

      const findRecord = (kind: 'model' | 'client', key: string) => {
        const book = readBook();
        const list = kind === 'model' ? book.models : book.clients;
        return { book, list, record: list.find((item) => item.key === key) };
      };

      const ensureActiveTopic = () => {
        const current = topics.get(pluginTopic.id);
        if (!current || current.deletedAt !== null) throw new HttpError(409, '模型画像主题不可用');
        if (current.archivedAt !== null) throw new HttpError(409, '模型画像主题已归档');
        return current;
      };

      const emitChanged = (key?: string, kind?: 'model' | 'client') => {
        ctx.runtime.emit('profiles.changed', {
          topicId: pluginTopic.id,
          ...(key ? { key } : {}),
          ...(kind ? { kind } : {}),
        });
      };

      // Resolve a member's actual model following the 2-level rule (never falls back to configured alias).
      const resolveMemberModel = (memberId: string, now = Date.now()): {
        model: string | null;
        source: 'latest_turn' | 'recent_7d' | 'configured_only';
      } => {
        const cached = latestTurnModelByMember.get(memberId);
        if (cached?.model) return { model: cached.model, source: 'latest_turn' };
        const reported = ctx.when('models')?.memberModel(memberId);
        if (reported?.model && now - reported.at <= RECENT_MODEL_MS) {
          return { model: reported.model, source: 'recent_7d' };
        }
        return { model: null, source: 'configured_only' };
      };

      const callerLiveModel = (caller: Caller): string | null => {
        if (!caller.member) return null;
        if (caller.topicId) {
          const live = a2a.live(caller.topicId).find((turn) => turn.memberId === caller.member!.id);
          if (live) return live.model ?? ctx.when('models')?.turnModel(live.turnId) ?? null;
        }
        return null;
      };

      let stopped = false;
      ctx.on('host.stopping', () => { stopped = true; });
      let wakeupTimer: NodeJS.Timeout | undefined;
      const WAKEUP_SETTLE_MS = 30_000;
      const scheduleWakeup = () => {
        if (home.checkOnly || stopped || wakeupTimer) return;
        wakeupTimer = setTimeout(() => {
          wakeupTimer = undefined;
          if (stopped) return;
          void checkWakeup().catch((error) => {
            if (!stopped) ctx.runtime.onError('model-profiles wakeup', error);
          });
        }, WAKEUP_SETTLE_MS);
        wakeupTimer.unref();
      };

      ctx.effect(() => {
        stopped = true;
        if (wakeupTimer) { clearTimeout(wakeupTimer); wakeupTimer = undefined; }
        store.close();
      });

      const recordObservations = (input: Observation | Observation[]) => {
        const items = Array.isArray(input) ? input : [input];
        if (!items.length) return;
        const changedObs: Observation[] = [];
        let shouldWake = false;

        for (const obs of items) {
          const prev = observations.get(obs.id);
          const same = prev && JSON.stringify(prev) === JSON.stringify(obs);
          if (!same) {
            observations.set(obs.id, obs);
            changedObs.push(obs);
          }
          if (obs.source === 'turn' && obs.model) {
            const latest = latestTurnModelByMember.get(obs.member);
            if (!latest || obs.at >= latest.at) {
              latestTurnModelByMember.set(obs.member, { model: obs.model, at: obs.at });
            }
            if (!knownModelKeys.has(obs.model)) {
              const ms = wakeupState.models[obs.model] ?? (wakeupState.models[obs.model] = {});
              if (!ms.baselineRequested && !ms.pendingReason) {
                ms.pendingReason = 'new_model';
                preferredBaselineMember.set(obs.model, obs.member);
                store.saveWakeupState(wakeupState);
                shouldWake = true;
              }
            }
          }
          if (sourceKinds.get(obs.source) === 'judgment' && obs.model && obs.sign !== '·' && obs.judge) {
            shouldWake = true;
          }
        }

        if (changedObs.length) {
          store.applyObservationDelta(changedObs);
        }
        if (shouldWake) scheduleWakeup();
      };

      const replaceSourceObservations = (sourceId: string, nextItems: Observation[]) => {
        const nextIds = new Set<string>();
        const changedObs: Observation[] = [];
        const deletedIds: string[] = [];
        let shouldWake = false;

        for (const obs of nextItems) {
          nextIds.add(obs.id);
          const prev = observations.get(obs.id);
          const same = prev && JSON.stringify(prev) === JSON.stringify(obs);
          if (!same) {
            observations.set(obs.id, obs);
            changedObs.push(obs);
            if (sourceKinds.get(obs.source) === 'judgment' && obs.model && obs.sign !== '·' && obs.judge) {
              shouldWake = true;
            }
          }
        }

        for (const [id, obs] of observations) {
          if (obs.source === sourceId && !nextIds.has(id)) {
            observations.delete(id);
            deletedIds.push(id);
          }
        }

        if (changedObs.length || deletedIds.length) {
          store.applyObservationDelta(changedObs, deletedIds);
        }
        if (shouldWake) scheduleWakeup();
      };

      const checkExpiry = async (now = Date.now()) => {
        const current = topics.get(pluginTopic.id);
        if (!current || current.deletedAt !== null || current.archivedAt !== null) return { demoted: [] };
        const book = readBook();
        const demoted: { key: string; kind: 'model' | 'client'; count: number }[] = [];

        const processList = (list: StoredProfileRecord[], kind: 'model' | 'client') => {
          for (let i = 0; i < list.length; i++) {
            const item = list[i]!;
            const result = demoteExpiredLines(item.lines, observations, now);
            if (!result.demoted) continue;
            const nextVersion = item.version + 1;
            list[i] = {
              ...item,
              version: nextVersion,
              updatedAt: now,
              updatedBy: 'plugin:model-profiles',
              updatedByModel: null,
              lines: result.next,
            };
            store.appendHistory({
              key: item.key,
              kind,
              version: nextVersion,
              at: now,
              by: 'plugin:model-profiles',
              byModel: null,
              lines: result.next,
            });
            demoted.push({ key: item.key, kind, count: result.demoted });
            if (kind === 'model') {
              const ms = wakeupState.models[item.key] ?? (wakeupState.models[item.key] = {});
              ms.pendingReason = 'expired';
            }
          }
        };

        processList(book.models, 'model');
        processList(book.clients, 'client');

        if (demoted.length) {
          store.saveBook(book);
          store.saveWakeupState(wakeupState);
          emitChanged();
        }
        return { demoted };
      };

      const checkWakeup = async (now = Date.now()) => runWakeupCheck({
        ctx,
        topic: pluginTopic,
        notifier,
        state: wakeupState,
        saveState: () => store.saveWakeupState(wakeupState),
        observations: () => observations,
        sourceKinds,
        modelProfile: (model) => findRecord('model', model).record,
        allModelProfiles: () => readBook().models,
        isFamilyBootstrapped: () => hasVerifiedFamilyBootstrap(verifiedTagsByModel),
        resolveMemberModel,
        preferredBaselineMember,
        isStopped: () => stopped,
      }, now);

      const rebuild = async (since = Date.now() - WINDOW_MS) => {
        observations.clear();
        latestTurnModelByMember.clear();
        for (const source of sources) {
          if (!source.available(ctx)) continue;
          const built = await source.rebuild(ctx, since);
          for (const obs of built) {
            observations.set(obs.id, obs);
            if (obs.source === 'turn' && obs.model) {
              const prev = latestTurnModelByMember.get(obs.member);
              if (!prev || obs.at > prev.at) {
                latestTurnModelByMember.set(obs.member, { model: obs.model, at: obs.at });
              }
            }
          }
        }
        store.replaceAllObservations(observations);
        emitChanged();
        return { count: observations.size, sources: sourcesAvailability() };
      };

      // Hydrate verified model family tags and register them as a model-family capability implementation.
      syncVerifiedTags(readBook().models);
      ctx.implement('model-family', (model) => (
        resolverPreviewOverride && resolverPreviewOverride.key === model
          ? resolverPreviewOverride.tags
          : verifiedTagsByModel.get(model)
      ));

      /* The board's view is pushed as it is read (one scope, no query): a profile written or a plugin changed (the
         sources it measures) pushes it again when what it shows changed. */
      const bookView = ctx.runtime.has('push') ? ctx.get('push').scoped('profiles.book', { list: () => [buildBook()] }) : undefined;
      if (bookView) for (const event of ['profiles.changed', 'plugin.changed'] as const) ctx.on(event, () => bookView.sync());

      // Start all sources.
      for (const source of sources) {
        const dispose = source.start(ctx, recordObservations, replaceSourceObservations);
        if (dispose) ctx.effect(dispose);
      }

      // Optional sources follow their services, whichever plugin provides them. A reload or a new provider replaces the instance.
      for (const service of ['review', 'plans'] as const) {
        ctx.when(service, () => {
          emitChanged();
          return () => { if (ctx.active) emitChanged(); };
        });
      }

      // Hourly expiry and deferred wakeup check (never triggers model turns by itself unless threshold met).
      if (!home.checkOnly) {
        const timer = setInterval(() => {
          void checkExpiry().then(() => checkWakeup()).catch((error) => {
            ctx.runtime.onError('model-profiles periodic check', error);
          });
        }, EXPIRY_CHECK_MS);
        timer.unref();
        ctx.effect(() => clearInterval(timer));
      }

      // Register skill and memory source.
      ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills', import.meta.url))));
      ctx.when('memory.sources', (sources) => sources.register({
        event: 'profiles.changed' as const,
        topics: () => [pluginTopic.id],
        docs(topicId: string) {
          if (topicId !== pluginTopic.id) return [];
          const book = buildBook(), bootstrapped = hasVerifiedFamilyBootstrap(verifiedTagsByModel);
          return [
            ...book.models.map((item) => ({
              id: `model:${item.key}`,
              title: `模型画像：${item.key}`,
              text: describe(item, bootstrapped).detail,
            })),
            ...book.clients.map((item) => ({
              id: `client:${item.key}`,
              title: `客户端画像：${item.key}`,
              text: describe(item, bootstrapped).detail,
            })),
          ];
        },
      }));

      ctx.provide('modelProfiles', { rebuild, checkExpiry, checkWakeup });

      // ── Operations (profiles group) ────────────────────────────────────────
      ctx.effect(entry.group('profiles', '模型画像与客户端画像：查画像、查证据、记观察、写画像与重建索引'));

      ctx.effect(entry.op({
        name: 'profiles.book',
        about: '读取完整的模型与客户端画像视图数据（实时计算实测统计与来源状态）。',
        input: object({}),
        http: ['GET', '/api/plugins/model-profiles/book'],
        run: async () => bookView ? (await bookView.read(''))[0] : buildBook(),
      }));

      ctx.effect(entry.op({
        name: 'profiles.get',
        about: '查成员或模型的画像。都不传时查调用者自己（自感知）；按成员查时返回实际模型、来源、模型画像和客户端画像。',
        input: object({
          member: { ...string, member: true, description: '成员编号或 @ 名' },
          model: { ...string, description: '直接按实际模型 ID 查询' },
        }),
        http: ['GET', '/api/plugins/model-profiles/get'],
        agent: true,
        run({ member: memberArg, model: modelArg }, caller) {
          const now = Date.now();
          if (modelArg && !memberArg) {
            const key = modelArg.trim();
            const found = findRecord('model', key).record;
            const measured = computeMeasured([...observations.values()], key, 'model', now);
            const profile = found ? formatRecord({ ...found, families: familiesOf(key), measured }) : null;
            return {
              model: key,
              families: familiesOf(key),
              profile,
              measured,
            };
          }

          const targetId = memberArg ?? caller.member?.id;
          if (!targetId) throw new ArgsError('请传入 member 或 model');
          const target = members.get(targetId);
          if (!target) throw new HttpError(404, `没有这个成员：${targetId}`);

          const resolved = resolveMemberModel(target.id, now);
          const configuredRaw = typeof target.options?.model === 'string' && target.options.model.trim()
            ? target.options.model.trim()
            : null;
          const client = target.adapter ?? null;
          const clientFound = client ? findRecord('client', client).record ?? null : null;
          const clientMeasured = client
            ? computeMeasured([...observations.values()], client, 'client', now)
            : null;
          const clientProfile = clientFound && clientMeasured
            ? formatRecord({ ...clientFound, measured: clientMeasured })
            : null;

          if (!resolved.model) {
            return {
              member: { id: target.id, name: target.name, handle: target.handle, adapter: client },
              model: null,
              modelSource: 'configured_only' as const,
              configuredModel: configuredRaw,
              configuredNote: '配置值，可能是别名',
              families: [] as string[],
              profile: null,
              client,
              clientProfile,
              clientMeasured,
            };
          }

          const modelFound = findRecord('model', resolved.model).record ?? null;
          const modelMeasured = computeMeasured([...observations.values()], resolved.model, 'model', now);
          const modelProfile = modelFound
            ? formatRecord({ ...modelFound, families: familiesOf(resolved.model), measured: modelMeasured })
            : null;
          return {
            member: { id: target.id, name: target.name, handle: target.handle, adapter: client },
            model: resolved.model,
            modelSource: resolved.source,
            families: familiesOf(resolved.model),
            profile: modelProfile,
            measured: modelMeasured,
            client,
            clientProfile,
            clientMeasured,
          };
        },
        text(result: {
          member?: { name: string; handle: string };
          model: string | null;
          modelSource?: string;
          configuredModel?: string | null;
          configuredNote?: string;
          families: string[];
          profile: ProfileRecord | null;
          client?: string | null;
          clientProfile?: ProfileRecord | null;
        }) {
          const lines: string[] = [];
          if (result.member) lines.push(`成员：${result.member.name} (@${result.member.handle})`);
          if (result.model) {
            const famText = result.families.length ? `（${result.families.join(' + ')}）` : '';
            lines.push(`实际模型：${result.model}${famText}${result.modelSource ? ` · 来源 ${result.modelSource}` : ''}`);
            lines.push(result.profile ? result.profile.detail : '（该模型尚无画像）');
          } else {
            lines.push(`实际模型：未知（${result.configuredModel ? `配置值：${result.configuredModel}，${result.configuredNote}` : '无配置值'}）`);
          }
          if (result.client) {
            lines.push('');
            lines.push(result.clientProfile ? result.clientProfile.detail : `客户端 \`${result.client}\` 尚无画像`);
          }
          return lines.join('\n');
        },
      }));

      ctx.effect(entry.op({
        name: 'profiles.evidence',
        about: '按模型或客户端列出观察记录，并返回各观察来源当前是否可用。',
        input: object({
          model: { ...string, description: '实际模型 ID' },
          client: { ...string, description: '客户端适配器名' },
          since: { description: '起始时间（毫秒时间戳或 ISO 日期）' },
          source: { ...string, description: '按来源过滤：turn / mismatch / plan / member / review' },
          limit: { ...number, description: '最多返回条数，默认 100' },
        }),
        http: ['GET', '/api/plugins/model-profiles/evidence'],
        agent: true,
        run({ model, client, since, source, limit = 100 }) {
          const modelKey = typeof model === 'string' && model.trim() ? model.trim() : null;
          const clientKey = typeof client === 'string' && client.trim() ? client.trim() : null;
          const sourceKey = typeof source === 'string' && source.trim() ? source.trim() : null;
          if (!modelKey && !clientKey && !sourceKey) throw new ArgsError('请传入 model、client 或 source');
          const sinceMs = parseSince(since);
          const cap = Math.max(1, Math.min(500, Number(limit) || 100));
          const list = [...observations.values()]
            .filter((obs) => {
              if (modelKey && obs.model !== modelKey) return false;
              if (clientKey && obs.client !== clientKey) return false;
              if (sinceMs !== undefined && obs.at < sinceMs) return false;
              if (sourceKey && obs.source !== sourceKey) return false;
              return true;
            })
            .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
            .slice(0, cap);
          return {
            model: modelKey,
            client: clientKey,
            sources: sourcesAvailability(),
            observations: list,
          };
        },
      }));

      ctx.effect(entry.op({
        name: 'profiles.observe',
        about: '成员手记一条判断类观察。必须带宿主内可打开的证据地址 link；计入门槛时需带 plan。双方模型由插件从回合记录自动取得。',
        input: object({
          member: { ...string, member: true, description: '被观察的成员编号或 @ 名' },
          role: { type: 'string', enum: [...ROLES], description: '观察角色' },
          kind: { ...string, description: '观察分类，如 过度防御、改动越界、亮点 等' },
          sign: { type: 'string', enum: [...SIGNS], description: '正面 + / 负面 - / 中性 ·' },
          link: { ...string, description: '证据地址（如 #chat-<主题>/<消息>、#plans/<编号> 或 res:...）' },
          note: { ...string, description: '观察说明正文' },
          plan: { ...string, description: '所属规划编号（作为 workId）；省略则不计入门槛' },
        }, ['member', 'role', 'kind', 'sign', 'link', 'note']),
        http: ['POST', '/api/plugins/model-profiles/observe'],
        agent: true,
        async run(args, caller) {
          ensureActiveTopic();
          const target = members.get(args.member);
          if (!target) throw new HttpError(404, `没有这个成员：${args.member}`);
          const kind = args.kind.trim();
          const note = args.note.trim();
          if (!kind) throw new ArgsError('kind 不能为空');
          if (!note) throw new ArgsError('note 不能为空');

          const resolved = await resolveHostLink(args.link, { ctx, topics, messages, entry });

          // Verify plan if supplied; require the evidence topic to match the plan's home or work topic.
          let workId: string | null = null;
          let planTopicId: string | undefined;
          if (args.plan !== undefined && args.plan.trim()) {
            const planId = args.plan.trim();
            if (!ctx.when('plans')) throw new ArgsError('规划插件未启用，无法核对 plan');
            const allPlans = await entry.invoke('plans.list', { closed: true }) as { id: string; topicId: string; at?: string }[];
            const foundPlan = allPlans.find((p) => p.id === planId);
            if (!foundPlan) throw new ArgsError(`没有这条规划：${planId}`);
            const matchesPlanTopic = !resolved.topicId
              || resolved.topicId === foundPlan.topicId
              || (!!foundPlan.at && resolved.topicId === foundPlan.at);
            workId = matchesPlanTopic ? planId : null;
            if (matchesPlanTopic) planTopicId = foundPlan.at ?? foundPlan.topicId;
          }

          // Determine observed member's model strictly from the turn that produced the linked message.
          let observedModel: string | null = null;
          if (resolved.topicId && resolved.messageId) {
            const topicTurns = a2a.turns(resolved.topicId, { limit: 200 });
            const matchedTurn = (resolved.message?.turnId
              ? a2a.turns(resolved.topicId, { turnId: resolved.message.turnId })[0]
              : undefined)
              ?? topicTurns.find((t) => t.replyId === resolved.messageId);
            if (matchedTurn) {
              if (matchedTurn.memberId !== target.id) {
                throw new ArgsError(`证据消息 ${resolved.messageId} 属于成员 ${matchedTurn.memberId} 的回合，与指定的 member（${target.id}）不符`);
              }
              observedModel = matchedTurn.model ?? null;
            }
          }

          const judgeId = caller.member?.id ?? OWNER_ID;
          const judgeModel = callerLiveModel(caller);
          const domainTopic = resolved.topicId ?? planTopicId ?? caller.topicId;
          const domain = domainTopic ? domainOfTopic(topics, domainTopic) : '';

          const obs: Observation = {
            id: `member:${newId('obs')}`,
            source: 'member',
            at: Date.now(),
            member: target.id,
            model: observedModel,
            client: target.adapter ?? null,
            role: args.role as ProfileRole,
            kind,
            sign: args.sign as ObservationSign,
            domain,
            link: resolved.canonical,
            note,
            workId,
            judge: { member: judgeId, model: judgeModel },
          };

          store.appendMemberObservation(obs);
          recordObservations(obs);
          return obs;
        },
        text: (obs: Observation) => `已记录观察 \`${obs.id}\`（模型：${obs.model ?? '未知'}，工作项：${obs.workId ?? '无，不计入门槛'}）。`,
      }));

      ctx.effect(entry.op({
        name: 'profiles.write',
        about: '更新指定模型或客户端画像的「擅长」「注意」「待复核」三栏，或为模型画像打/确认所属系列标签（families）。按版本乐观锁与跨系列规则校验，写入历史审计日志。',
        input: object({
          model: { ...string, description: '目标实际模型 ID（与 client 二选一）' },
          client: { ...string, description: '目标客户端适配器名（与 model 二选一）' },
          lines: profileLinesSchema,
          families: { ...array(string), description: '模型所属系列标签（仅 model 画像可用，支持复合模型多系列，如 ["anthropic", "cognition"]；非机主须经 2 位互不重叠的跨系列成员确认后生效）' },
          baseVersion: { ...number, description: '当前版本号（新建传 0）' },
          notice: { ...string, description: '回应的画像唤醒通知消息编号（msg_…）。写入成功后该通知列出的观察记为已审；不传时只确认本次引用的观察' },
        }, ['baseVersion']),
        http: ['POST', '/api/plugins/model-profiles/write'],
        agent: true,
        run({ model, client, lines, families, baseVersion, notice }, caller) {
          ensureActiveTopic();
          const modelKey = typeof model === 'string' && model.trim() ? model.trim() : undefined;
          const clientKey = typeof client === 'string' && client.trim() ? client.trim() : undefined;
          if ((modelKey && clientKey) || (!modelKey && !clientKey)) {
            throw new ArgsError('model 和 client 必须二选一');
          }
          if (lines === undefined && families === undefined) {
            throw new ArgsError('lines 和 families 不能同时为空');
          }
          const kind: 'model' | 'client' = modelKey ? 'model' : 'client';
          if (kind === 'client' && families !== undefined) {
            throw new ArgsError('客户端画像不支持设置 families');
          }
          const key = (modelKey ?? clientKey)!;
          const now = Date.now();

          const callerId = caller.member?.id ?? OWNER_ID;
          const callerModel = caller.member
            ? (callerLiveModel(caller) ?? resolveMemberModel(caller.member.id, now).model)
            : null;

          const noticeId = typeof notice === 'string' && notice.trim() ? notice.trim() : undefined;
          const answered = noticeId ? wakeupState.models[key]?.notices?.[noticeId] : undefined;
          if (noticeId) {
            if (kind !== 'model') throw new ArgsError('notice 只用于模型画像');
            if (lines === undefined) throw new ArgsError('回应通知要传 lines：审过这一批后写入的三栏（不改就原样传回），只打系列标签时不要带 notice');
            if (!answered) throw new ArgsError(`通知 ${noticeId} 不是模型 ${key} 待回应的画像唤醒通知`);
            if (now - answered.at > WINDOW_MS) throw new ArgsError(`通知 ${noticeId} 已超过 ${WINDOW_DAYS} 天，不能再凭它写回；不带 notice 写入只确认引用的观察`);
            // Anyone eligible to judge this model may answer a notice, so handed-over work can be settled; the
            // recipient stays the delivery record and the write is attributed to whoever actually wrote it.
            if (callerId !== OWNER_ID) {
              const targetFamilies = familiesOf(key);
              const callerFamilies = familiesOf(callerModel);
              const self = !!callerModel && callerModel.trim().toLowerCase() === key.trim().toLowerCase();
              if (self || !callerFamilies.length || !targetFamilies.length || familiesOverlap(callerFamilies, targetFamilies)) {
                throw new ArgsError(`回应通知 ${noticeId} 需要调用者当前模型与 ${key} 的系列都已核实且互不重叠`);
              }
            }
          }

          const { book, list, record: current } = findRecord(kind, key);
          const inputLines: ProfileLines = lines !== undefined
            ? {
              strengths: (lines.strengths ?? []) as ProfileLine[],
              cautions: (lines.cautions ?? []) as ProfileLine[],
              review: (lines.review ?? []) as ProfileLine[],
            }
            : (current?.lines ?? emptyLines());

          const validated = validateProfileWrite({
            kind,
            key,
            lines: inputLines,
            baseVersion,
            current,
            observations,
            sourceKinds,
            familiesOf: (m) => familiesOf(m),
            callerId,
            callerModel,
            now,
            keepLines: lines === undefined,
          });

          const familyTag = kind === 'model'
            ? validateFamilyTagUpdate({
              key,
              inputFamilies: families,
              current,
              bootstrapped: hasVerifiedFamilyBootstrap(verifiedTagsByModel),
              familiesOf: (m) => familiesOf(m),
              callerId,
              callerModel,
              now,
            })
            : undefined;

          // Compute effective families and bootstrap state without mutating verifiedTagsByModel until saveBook succeeds.
          let effectiveFamilies: string[] | undefined;
          let nextBootstrapped = hasVerifiedFamilyBootstrap(verifiedTagsByModel);
          if (kind === 'model') {
            const norm = normalizeModelKey(key);
            const nextTags = familyTag?.verifiedFamilies?.length ? [...familyTag.verifiedFamilies] : undefined;
            const nextVerifiedMap = new Map(verifiedTagsByModel);
            if (nextTags) nextVerifiedMap.set(norm, nextTags);
            else nextVerifiedMap.delete(norm);
            nextBootstrapped = hasVerifiedFamilyBootstrap(nextVerifiedMap);
            resolverPreviewOverride = { key: norm, tags: nextTags };
            try {
              effectiveFamilies = familiesOf(key);
            } finally {
              resolverPreviewOverride = null;
            }
          }

          const nextVersion = (current?.version ?? 0) + 1;
          const storedRecord: StoredProfileRecord = {
            key,
            kind,
            ...(kind === 'model' && familyTag?.verifiedFamilies?.length ? { verifiedFamilies: familyTag.verifiedFamilies } : {}),
            ...(kind === 'model' && familyTag?.pendingFamilies ? { pendingFamilies: familyTag.pendingFamilies } : {}),
            version: nextVersion,
            updatedAt: now,
            updatedBy: callerId,
            updatedByModel: callerModel,
            lines: validated,
          };
          const measured = computeMeasured([...observations.values()], key, kind, now);
          const nextRecord = formatRecord({
            ...storedRecord,
            ...(kind === 'model' ? { families: effectiveFamilies } : {}),
            measured,
          }, nextBootstrapped);

          const idx = list.findIndex((item) => item.key === key);
          if (idx >= 0) list[idx] = storedRecord;
          else list.push(storedRecord);

          store.saveBook(book);
          if (kind === 'model') {
            knownModelKeys.add(key);
            const norm = normalizeModelKey(key);
            if (familyTag?.verifiedFamilies?.length) {
              verifiedTagsByModel.set(norm, [...familyTag.verifiedFamilies]);
            } else {
              verifiedTagsByModel.delete(norm);
            }
          }
          store.appendHistory({
            key,
            kind,
            version: nextVersion,
            at: now,
            by: callerId,
            byModel: callerModel,
            lines: validated,
            ...(kind === 'model' ? {
              families: effectiveFamilies,
              ...(familyTag?.verifiedFamilies?.length ? { verifiedFamilies: familyTag.verifiedFamilies } : {}),
              ...(familyTag?.pendingFamilies ? { pendingFamilies: familyTag.pendingFamilies } : {}),
            } : {}),
          });

          if (kind === 'model') {
            const ms = wakeupState.models[key] ?? (wakeupState.models[key] = {});
            if (lines !== undefined) {
              const targetFamilies = effectiveFamilies ?? familiesOf(key);
              const callerFamilies = familiesOf(callerModel);
              const isSelfModel = !!callerModel && callerModel.trim().toLowerCase() === key.trim().toLowerCase();
              const isCrossFamilyOrOwner = callerId === OWNER_ID || (
                !isSelfModel
                && callerFamilies.length > 0
                && targetFamilies.length > 0
                && !familiesOverlap(callerFamilies, targetFamilies)
              );
              if (isCrossFamilyOrOwner) {
                const cutoff = now - WINDOW_MS;
                ms.lastRewrittenAt = now;
                // Reviewed = what the answered notice showed plus what this write cites; nothing the writer never saw.
                const seen = new Set([
                  ...(ms.reviewedEvidenceIds ?? []),
                  ...(answered?.ids ?? []),
                  ...validated.strengths.flatMap((line) => line.evidence),
                  ...validated.cautions.flatMap((line) => line.evidence),
                ]);
                ms.reviewedEvidenceIds = [...observations.values()]
                  .filter((obs) => seen.has(obs.id) && isQualifyingCrossFamilyObservation(obs, {
                    model: key,
                    targetFamilies,
                    familiesOf: (m) => familiesOf(m),
                    sourceKinds,
                    cutoff,
                  }))
                  .map((obs) => obs.id);
                if (noticeId && ms.notices) {
                  delete ms.notices[noticeId];
                  if (!Object.keys(ms.notices).length) delete ms.notices;
                }
                delete ms.pendingReason;
                delete ms.pendingEvidenceIds;
              } else if (ms.pendingReason === 'new_model') {
                delete ms.pendingReason;
                delete ms.pendingEvidenceIds;
              }
              ms.baselineRequested = true;
            }
            if (!familyTag?.pendingFamilies) {
              delete ms.lastFamilyWokeAt;
              delete ms.lastFamilyWokeStage;
            }
            store.saveWakeupState(wakeupState);
            if (familyTag?.pendingFamilies) scheduleWakeup();
          }

          emitChanged(key, kind);
          return nextRecord;
        },
        text: (record: ProfileRecord) => {
          const bits = [`已更新${record.kind === 'model' ? '模型' : '客户端'}画像 \`${record.key}\`（v${record.version}）`];
          if (record.kind === 'model') {
            if (record.families?.length) bits.push(`已生效系列：${record.families.join(' + ')}`);
            if (record.pendingFamilies) {
              const count = independentConfirmationCount(record.pendingFamilies.confirmers, hasVerifiedFamilyBootstrap(verifiedTagsByModel));
              bits.push(`待确认系列：${record.pendingFamilies.families.join(' + ')}（${count}/2）`);
            }
          }
          return `${bits.join('；')}。`;
        },
      }));

      ctx.effect(entry.op({
        name: 'profiles.rebuild',
        about: '从各可用观察来源的原始记录重建观察索引并重算实测统计。默认补回近 14 天的数据。',
        input: object({
          since: { description: '起始时间（毫秒时间戳或 ISO 日期，默认 14 天前）' },
        }),
        http: ['POST', '/api/plugins/model-profiles/rebuild'],
        agent: true,
        async run({ since }) {
          const sinceMs = parseSince(since) ?? (Date.now() - WINDOW_MS);
          return rebuild(sinceMs);
        },
        text: ({ count, sources: avail }: { count: number; sources: Record<string, boolean> }) =>
          `索引重建完成：共 ${count} 条观察记录（可用来源：${Object.entries(avail).filter(([, on]) => on).map(([k]) => k).join('、')}）。`,
      }));
    },
  };
}
