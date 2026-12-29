import { existsSync, watch, type FSWatcher } from 'node:fs';
import { basename, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { address, array, describeCondition, elsewhere, errorText, HttpError, ltext, newId, object, OWNER_ID, Phase, quotaWindowsFor, runCommand, runCommandSync, visibleTo } from 'hostlet/sdk';
import type { Answered, Caller, ConsumerOutcome, ExternalPluginContext, Home, Lang, Message, NewCard, Op, Plugin, QuotaWindow, Schema, Sender, Topic } from 'hostlet/sdk';
import {
  ACTION_CARD,
  actionCardData,
  actionCardPart,
  MAX_CONTINUE_EXTENSIONS,
  PlanActionIndex,
  type ActionCardPart,
  type PlanActionTier,
} from './action-cards.ts';
import {
  actionContextLines,
  activityKinds,
  activityReasons,
  assigneeOf,
  blockedClaimContent,
  dispatchTargetArchived,
  formatElapsed,
  laterReadiness,
  parseIsoTime,
  planArchived,
  planOwnerOf,
  planProgress,
  plansAttentionPacks,
  requestTopic,
  resolveDeliveryPlace,
  sharedVisibility,
  topicAudience,
  watchPlanProgress,
  type Observation,
  type PlanActionSpec,
  type PlanSignals,
  type ProgressTracker,
} from './progress.ts';
import { migratePlansV2OnStart } from './migrate.ts';
import { answeredBlockedWait, blockedPlanWaits, receivedHandoff, type BlockedWait } from './blocked.ts';
import { planMentions, namedPlan, planRefs, prerequisitePath, withPrerequisites } from './dependencies.ts';
import { acceptanceInput, acceptanceLine, acceptanceOutput, checkAcceptance, checkInput, CLEAN_COMMIT, CONSOLE_PLUGIN, consoleVersion, directoryDigest, directoryDigestAsync, directoryDigestCached, effective, fetchConsoleAssetsDigest, guardOwnerItems, staleChecks, targetText, unmet, visibleAcceptance, withAcceptance, type Acceptance, type AcceptanceEnv, type CheckReceipt, type Running } from './acceptance.ts';
import { PlanLedger, readBookFile } from './ledger.ts';
import {
  checkIntervalMs,
  externalCheckInputSchema,
  externalCheckOutputSchema,
  formatCheckError,
  isExternalWaiting,
  isMemberWaiting,
  isPermanentCheckError,
  MAX_CONSECUTIVE_CHECK_FAILURES,
  parseExternalCheck,
  runExternalCheckOp,
  type ExternalCheckInput,
  type ExternalCheckSpec,
  type ExternalWaiting,
  type MemberWaiting,
  type Waiting,
} from './external-check.ts';
export { isExternalWaiting, isMemberWaiting };
export type { ExternalWaiting, MemberWaiting, Waiting };

const stepKinds = ['noted', 'started', 'done', 'dropped', 'reopened', 'retitled', 'moved', 'mentioned', 'suspended', 'resumed', 'waiting', 'continued', 'reminded', 'checked', 'acceptanceAsked', 'sourceCorrected'] as const;
/** One thing that happened to a plan: who, when, where it was said (the address of a message) and, in words, why. */
export interface Step {
  at: number;
  by: string;
  what: typeof stepKinds[number];
  assignee?: string;
  waitingOn?: string;
  waitingCheck?: string;
  where?: string;
  why?: string;
  check?: CheckReceipt;
}

interface Dispatch {
  mode: 'new' | 'existing';
  topic?: string;
  parent?: string;
  member?: string;
}
/** Why an automatic start waits: the member's quota, its slots, an unavailable member, a failed try or unavailable credentials. */
type AutoHold = { reason: 'quota' | 'busy' | 'unavailable' | 'retry' | 'credential'; member?: string; until?: number };
type AutoTurn = { home: Topic; plan: Plan; memberId: string; rule: 'ready' | 'due'; quotaPercent: number };
type StartOptions = { topic?: string; title?: string; member?: string; parent?: string };
type DocumentSource = { resource: string; section?: string };

/**
 * A deferred task or an accepted change. The original request, handoff and receipt stay in their
 * conversations. The plan records its state and links back to those messages.
 */
export interface Plan {
  id: string;
  title: string;
  from: { message?: string; doc?: DocumentSource };
  state: 'later' | 'doing' | 'done' | 'dropped';
  /** The topic it is done in, or was. */
  at?: string;
  /** Explicit responsible member (editable; set on start/reassignment). */
  assignee?: string;
  dispatch?: Dispatch;
  pinned?: boolean;
  description?: string;
  trigger?: string;
  when?: string;
  dependencies?: string;
  /** Monotonic handoff version counter for `waiting`. */
  waitSeq?: number;
  waiting?: Waiting;
  /** What has to be seen to call it done, and who looks; all passed before it can be done. */
  acceptance?: Acceptance[];
  /** The temporary acceptance statement for the owner (a topic file under tmp/): what to expect, the steps, what each shows. */
  statement?: string;
  /** Oldest first; the first is its being noted. */
  trail: Step[];
}

const LABEL: Record<Plan['state'], string> = { later: '记着', doing: '在做', done: '做完', dropped: '不做了' };
const stringValue = { type: 'string' } as const;
const numberValue = { type: 'number' } as const;
const memberValue = { type: 'string', member: true } as const;
const textDetails = ['description', 'trigger', 'when', 'dependencies'] as const;
const detailFields = {
  description: { type: 'string', description: '目标、交付内容和已知条件' },
  trigger: { type: 'string', description: '触发条件' },
  when: { type: 'string', description: '什么时候做（ISO 日期时间），空字符串清空' },
  dependencies: { type: 'string', description: '依赖事项或规划地址' },
  prerequisites: { ...array(stringValue), description: '前置规划编号列表；替换依赖说明里的规划引用，空列表清除' },
} satisfies Record<string, Schema>;
const dispatchField = {
  ...object({
    mode: { type: 'string', enum: ['new', 'existing'], description: '新建子主题，或在已有主题继续' },
    topic: { type: 'string', description: 'existing 时的承接主题编号' },
    parent: { type: 'string', description: 'new 时的父主题编号，省略沿用规划归属' },
    member: { type: 'string', member: true, description: '承接成员，省略沿用主题的分派规则' },
  }, ['mode']),
  description: '预设的执行安排；执行时才创建主题和交办',
};
const docField = {
  ...object({
    resource: { type: 'string', description: '文档资源地址，如 res:topic/top_…/summary.md' },
    section: { type: 'string', description: '章节标题或定位文字' },
  }, ['resource']),
  description: '文档出处',
};
const waitingInput = {
  ...object({
    on: { type: 'string', member: true, description: '在等的成员或机主（与 check 二选一）' },
    accept: { type: 'boolean', description: '仅 on 为机主且交付全部完成、无待选事项时填 true 发「确认结项」卡；中途确认勿填' },
    check: externalCheckInputSchema,
    why: { type: 'string', description: '在等什么，一句话' },
    until: { type: 'string', description: '预期恢复或超时时间（ISO）；等外部条件省略不催办' },
  }, ['why']),
  type: ['object', 'null'],
  description: '声明卡点（等人 on / 等外部 check 二选一）；null 清除。中途等机主请先发提问卡并填 where，勿填 accept',
} satisfies Schema;
type Details = Pick<Plan, typeof textDetails[number]> & { prerequisites?: string[] };
function editDetails(plan: Plan, input: Details) {
  for (const key of textDetails) {
    if (input[key] === undefined) continue;
    const value = input[key].trim();
    // The number of a plan and nothing else is that plan.
    if (value) plan[key] = key === 'dependencies' && /^plan_[a-z0-9]+$/.test(value) ? namedPlan(value) : value;
    else delete plan[key];
  }
}
/* A source document as data: the page names its topic; url is there only while the original can be opened. */
const sourceDocOutput = object({
  resource: stringValue, section: stringValue, topicId: stringValue, path: stringValue, url: stringValue, unavailable: { type: 'boolean' },
}, ['resource']);
const planFields = {
  ...detailFields, dispatch: dispatchField, sourceDeleted: { type: 'boolean' },
  jump: object({ kind: { type: 'string', enum: ['acceptance', 'card', 'current', 'handoff', 'receipt', 'source', 'document', 'work', 'home'] }, url: stringValue }, ['kind', 'url']),
  createdBy: memberValue,
  handler: memberValue,
  laterBucket: { type: 'string', enum: ['ready', 'conditions', 'parked'] },
  id: stringValue, title: stringValue, from: object({ message: stringValue, doc: docField }),
  messageSource: object({ from: object({ kind: stringValue, id: memberValue }, ['kind', 'id']), excerpt: stringValue, url: stringValue }, ['from', 'excerpt']),
  documentSource: sourceDocOutput,
  state: { type: 'string', enum: Object.keys(LABEL) },
  at: stringValue, pinned: { type: 'boolean' },
  trail: array(object({
    at: numberValue, by: memberValue, where: stringValue, why: stringValue, assignee: memberValue, waitingOn: memberValue, waitingCheck: stringValue,
    what: { type: 'string', enum: stepKinds },
  }, ['at', 'by', 'what'])),
  topicId: stringValue,
  linked: {
    ...array(object({ id: stringValue, title: stringValue, state: stringValue }, ['id', 'title', 'state'])),
    description: '依赖事项和经过理由里提到的规划，现在的标题和状态',
  },
  waiting: object({ on: memberValue, accept: { type: 'boolean' }, check: externalCheckOutputSchema, why: stringValue, since: numberValue, seq: numberValue, until: numberValue, where: stringValue }, ['why', 'since']),
  acceptance: acceptanceOutput, statement: stringValue,
  statementSource: sourceDocOutput,
  assignee: memberValue, ready: { type: 'boolean' }, due: { type: 'boolean' }, lastWorkAt: numberValue,
  escalation: object({ level: numberValue, lastAt: numberValue }, ['level', 'lastAt']),
  activity: object({
    kind: { type: 'string', enum: activityKinds }, reason: { type: 'string', enum: activityReasons }, detail: stringValue,
  }, ['kind', 'reason']),
  autoHold: {
    ...object({
      reason: { type: 'string', enum: ['quota', 'busy', 'unavailable', 'retry', 'credential'] },
      member: memberValue, until: numberValue,
    }, ['reason']),
    description: '自动开工条件已满足但暂缓：quota 额度受限、busy 成员在做条数已满、unavailable 成员不可用、retry 上次交办失败后退避、credential 凭据暂不可用；until 是下次复查时间',
  },
  summary: { type: 'boolean', description: '列表摘要视图标记：精简经过并省去详细正文，展开或编辑时按单条接口读取全文' },
} satisfies Record<string, Schema>;
const requiredPlan = ['id', 'title', 'from', 'state', 'createdBy', 'trail', 'topicId', 'jump', 'prerequisites'] as const;
const planOutput = object(planFields, requiredPlan);
const lineageFields = ['id', 'title', 'state', 'topicId', 'at', 'prerequisites', 'from', 'messageSource', 'documentSource'] as const;
const HISTORY_PAGE = 20, HISTORY_LIMIT = 100;

const OPEN: Plan['state'][] = ['later', 'doing'];
const link = (label: string, to: string) => `[${label.replace(/\[/g, '［').replace(/\]/g, '］').replace(/\s+/g, ' ')}](#${to})`;
const planAddress = (plan: Plan) => address.item('plans', plan.id);
const planLink = (plan: Plan) => link(`「${plan.title}」`, planAddress(plan));
const ACCEPTANCE_CARD = 'approval.plan-acceptance';
/** The single item of a card on which the owner confirms a whole delivery rather than checking items one by one. */
const CONFIRM_ITEM = 'confirm';
const acceptancePlace = (plan: Plan) => plan.trail.findLast(({ what }) => what === 'acceptanceAsked')?.where;
type AcceptancePart = Extract<Message['parts'][number], { type: 'card' }>;
const acceptancePart = (message?: Message) => message?.parts.find((part): part is AcceptancePart => part.type === 'card' && part.kind === ACCEPTANCE_CARD);
const WHEN = '延后要做的事，以及机主在对话里提出、当轮接下的代码、界面、配置或文档改动，接手时用 plan_note 带原消息出处登记；当轮开工可传 state: "doing"。纯问答、闲聊、临时排查、已知限制、明说不做的和等人回答的问题不记。';

/**
 * Plans: what the topics put off. A plan is kept in the folder of the topic that raised it (`plans.json`), noted
 * by the members themselves; every topic's are listed together for whoever arranges the work. Starting one hands
 * it to a topic (a new one under its own, or one there is); the topic that does it marks it done when it wraps
 * up. Nothing is deleted: what was dropped stays, with where that was decided.
 */
export const plansPlugin = (hostHome: Home, ext: ExternalPluginContext): Plugin => ({
  name: 'plans',
  title: '规划',
  about: '记录待做和当轮接下的改动，保留出处、承接主题与交付回执。各主题的规划可一起查看和安排。',
  group: '给成员的工具',
  start(ctx) {
    ctx.when('works', (works) => works.registerTopicRecords({ name: 'plans.json', about: '主题规划条目与验收状态' }));
    const { sender } = ctx.get('members').register(ctx, { name: '规划', handle: 'plans', icon: 'bookmark', color: { primary: '#3b7caf' } });
    const topics = ctx.get('topics');
    const members = ctx.get('members');
    const messages = ctx.get('messages');
    const a2a = ctx.get('a2a');
    const entry = ctx.get('entry');
    const works = () => {
      const service = ctx.when('works');
      if (!service) throw new HttpError(409, '请先启用素材插件');
      return service;
    };
    const i18n = ctx.get('i18n');
    ctx.effect(i18n.register('plansAttention', plansAttentionPacks));
    const tr = (key: string, args?: Record<string, unknown>) => i18n.render(ltext(`plansAttention.${key}`, args));
    const attentionMs = Number(ext.config.get('stallMinutes')) * 60_000;
    ctx.on('config.changed', ({ scope, key }) => { if (scope === 'plugin:plans' && key === 'stallMinutes') ext.reload(); });
    // Deployment targets follow the process's startup revision and each plugin's last successful load.
    const repoDir = fileURLToPath(new URL('../../..', import.meta.url));
    const hasGitRepo = existsSync(join(repoDir, '.git'));
    const ancestorsByTip = new Map<string, Map<string, string[]>>();
    const inflightAncestors = new Map<string, Promise<void>>();
    const prewarmAncestors = (tip: string): Promise<void> => {
      if (!hasGitRepo || !CLEAN_COMMIT.test(tip) || ancestorsByTip.has(tip)) return Promise.resolve();
      const pending = inflightAncestors.get(tip);
      if (pending) return pending;
      const job = runCommand('git', ['--no-optional-locks', 'rev-list', tip], {
        cwd: repoDir, timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
      }).then(({ stdout }) => {
        const byPrefix7 = new Map<string, string[]>();
        for (const line of stdout.split('\n')) {
          const sha = line.trim();
          if (sha.length < 7) continue;
          const prefix = sha.slice(0, 7);
          const list = byPrefix7.get(prefix);
          if (list) list.push(sha);
          else byPrefix7.set(prefix, [sha]);
        }
        if (ancestorsByTip.size >= 32) ancestorsByTip.clear();
        ancestorsByTip.set(tip, byPrefix7);
      }).catch(() => {
        // Non-git or unknown tip: fall back to on-demand check if ever queried.
      }).finally(() => {
        inflightAncestors.delete(tip);
      });
      inflightAncestors.set(tip, job);
      return job;
    };
    const ancestryCache = new Map<string, boolean>();
    const isAncestor = (older: string, newer: string): boolean => {
      if (older === newer) return true;
      if (!hasGitRepo) return false;
      const indexed = ancestorsByTip.get(newer);
      if (indexed) {
        if (older.length < 7) return false;
        return !!indexed.get(older.slice(0, 7))?.some((sha) => sha.startsWith(older));
      }
      const key = `${older}..${newer}`;
      const cached = ancestryCache.get(key);
      if (cached !== undefined) return cached;
      let ancestor = false;
      try {
        runCommandSync('git', ['--no-optional-locks', 'merge-base', '--is-ancestor', older, newer], { cwd: repoDir, timeout: 2_000 });
        ancestor = true;
      } catch {
        ancestor = false;
      }
      if (ancestryCache.size >= 512) ancestryCache.clear();
      ancestryCache.set(key, ancestor);
      return ancestor;
    };
    const running: Running = { host: entry.url, commit: hostHome.codeId, plugins: {}, isAncestor };
    let runningEpoch = 0;
    const bumpRunning = () => { runningEpoch++; };
    const localConsoleAssetsDir = fileURLToPath(new URL('../../../console', import.meta.url));
    const localConsoleServerDir = fileURLToPath(new URL('../console', import.meta.url));
    let consoleStarted = false;
    let consoleServerHash: string | undefined;
    let consoleWatcher: FSWatcher | undefined;
    let consoleWatchTimer: NodeJS.Timeout | undefined;
    let consoleDigestRunning = false;
    let consoleDigestAgain = false;
    const stopConsoleWatcher = () => {
      clearTimeout(consoleWatchTimer);
      consoleWatchTimer = undefined;
      consoleWatcher?.close();
      consoleWatcher = undefined;
    };
    /**
     * Only an open plan with a console acceptance target needs the served assets' version; until then nothing is hashed or
     * watched. A plans install without the console folder beside it reads the version over HTTP when the plugin starts, as before.
     */
    const localConsoleAssets = existsSync(localConsoleAssetsDir);
    const consoleNeeded = () => !localConsoleAssets || ledger.hasOpenConsoleTarget();
    const refreshConsoleAssetsAsync = async () => {
      if (cardsStopped || !consoleStarted) return;
      if (consoleDigestRunning) {
        consoleDigestAgain = true;
        return;
      }
      consoleDigestRunning = true;
      try {
        do {
          consoleDigestAgain = false;
          const assetsHash = await directoryDigestAsync(localConsoleAssetsDir, 12);
          if (cardsStopped || !consoleStarted) return;
          const live = consoleVersion(assetsHash, consoleServerHash);
          if (!live || live === running.plugins[CONSOLE_PLUGIN]) continue;
          running.plugins[CONSOLE_PLUGIN] = live;
          bumpRunning();
          resetStale();
          queueAcceptanceCards(ledger.bookIds());
        } while (consoleDigestAgain && !cardsStopped && consoleStarted);
      } catch (error) {
        ctx.runtime.onError('plans console assets watch', error);
      } finally {
        consoleDigestRunning = false;
      }
    };
    const ensureConsoleWatcher = () => {
      if (cardsStopped || hostHome.checkOnly || !consoleStarted || consoleWatcher || !existsSync(localConsoleAssetsDir)) return;
      try {
        consoleWatcher = watch(localConsoleAssetsDir, { recursive: true }, (_event, filename) => {
          if (cardsStopped || !consoleStarted) return;
          if (filename && basename(String(filename)) === '.DS_Store') return;
          clearTimeout(consoleWatchTimer);
          consoleWatchTimer = setTimeout(() => {
            consoleWatchTimer = undefined;
            void refreshConsoleAssetsAsync();
          }, 50).unref();
        });
        consoleWatcher.on('error', () => stopConsoleWatcher());
      } catch {
        stopConsoleWatcher();
      }
    };
    const readLocalConsoleVersion = (): string | undefined =>
      consoleVersion(directoryDigestCached(localConsoleAssetsDir, 12), consoleServerHash);
    const readRunning = async (consoleReloaded = false) => {
      if (cardsStopped) return;
      try {
        const list = await entry.invoke('host.plugins', {}) as { name: string; state: string; version?: string | null; external?: boolean; code?: string }[];
        if (cardsStopped) return;
        // While plans itself is starting during a hot reload, runtime still reports its state as 'waiting' until start() settles.
        const started = list.filter((one) => one.state === 'started' || (one.name === 'plans' && one.state === 'starting'));
        const consoleInfo = started.find((one) => one.name === CONSOLE_PLUGIN);
        const becameStarted = !!consoleInfo && !consoleStarted;
        consoleStarted = !!consoleInfo;
        if (!consoleStarted) {
          consoleServerHash = undefined;
          stopConsoleWatcher();
        }
        // Built-ins report the revision they loaded. External plugins use their own versions and console tracks live assets.
        const plugins: Record<string, string | undefined> = {};
        const cleanTips = new Set<string>();
        if (running.commit && CLEAN_COMMIT.test(running.commit)) cleanTips.add(running.commit);
        for (const one of started) {
          if (one.name === CONSOLE_PLUGIN) {
            if (running.plugins[CONSOLE_PLUGIN]) plugins[CONSOLE_PLUGIN] = running.plugins[CONSOLE_PLUGIN];
            continue;
          }
          const ver = one.external ? one.version ?? undefined : one.code ? `host@${one.code}` : undefined;
          plugins[one.name] = ver;
          if (!one.external && one.code && CLEAN_COMMIT.test(one.code)) cleanTips.add(one.code);
        }
        running.plugins = plugins;
        bumpRunning();
        if (cleanTips.size) void Promise.all([...cleanTips].map(prewarmAncestors));
        if (consoleStarted && (becameStarted || consoleReloaded)) {
          // The server side is a handful of files and is read as loaded; the served assets are hashed when a target needs them.
          consoleServerHash = await directoryDigestAsync(localConsoleServerDir, 8);
          if (cardsStopped || !consoleStarted) return;
          delete running.plugins[CONSOLE_PLUGIN];
          bumpRunning();
        }
        if (!consoleNeeded()) {
          // A version is only kept while it is watched: drop both until a console target asks again.
          stopConsoleWatcher();
          if (CONSOLE_PLUGIN in running.plugins) {
            delete running.plugins[CONSOLE_PLUGIN];
            bumpRunning();
          }
        } else if (consoleStarted && !running.plugins[CONSOLE_PLUGIN]) {
          const assetsHash = await directoryDigestAsync(localConsoleAssetsDir, 12);
          if (cardsStopped || !consoleStarted) return;
          const live = consoleVersion(assetsHash, consoleServerHash) ?? consoleVersion(await fetchConsoleAssetsDigest(entry.url));
          if (cardsStopped || !consoleStarted) return;
          running.plugins[CONSOLE_PLUGIN] = live ?? (consoleInfo?.code ? `host@${consoleInfo.code}` : undefined);
          bumpRunning();
        }
        if (consoleStarted && consoleNeeded()) ensureConsoleWatcher();
      } catch (error) {
        ctx.runtime.onError('plans running versions', error);
      }
    };
    let consoleSnapshot: string | undefined;
    const unwatchedConsoleVersion = () => {
      if (consoleSnapshot === undefined) {
        consoleSnapshot = readLocalConsoleVersion() ?? '';
        queueMicrotask(() => { consoleSnapshot = undefined; });
      }
      return consoleSnapshot || undefined;
    };
    const hasConsoleTarget = (items?: readonly { target?: { plugin?: string } }[]) =>
      !!items?.some((item) => item.target?.plugin?.trim() === CONSOLE_PLUGIN);   // the same trim as the saved target
    /** Read the served console version now. `force` when the caller is about to add a console target the ledger does not hold yet. */
    const syncConsoleVersion = (force = false): boolean => {
      if (!consoleStarted || (!force && !consoleNeeded())) return false;
      // The watcher follows saved targets (see plans.changed): a write that fails validation leaves nothing running.
      if (consoleNeeded()) ensureConsoleWatcher();
      const live = readLocalConsoleVersion();
      if (!live || live === running.plugins[CONSOLE_PLUGIN]) return false;
      running.plugins[CONSOLE_PLUGIN] = live;
      bumpRunning();
      resetStale();
      queueAcceptanceCards(ledger.bookIds());
      return true;
    };

    const need = (id: unknown): Topic => {
      const topic = topics.get(String(id ?? ''));
      if (!topic || topic.deletedAt) throw new Error(`没有这个主题：${String(id ?? '')}`);
      if (elsewhere(topic.id)) throw new HttpError(409, `「${topic.title}」在另一台宿主上，本机的规划不能记到那里，也不能交到那里做`);
      return topic;
    };
    const active = (topic: Topic) => {
      if (topic.archivedAt !== null) throw new HttpError(409, '主题已归档');
      return topic;
    };
    /** Whether a plan can be given to somebody: an agent, or a member of another host that takes part by itself. */
    const takesWork = (id: string, topicId?: string) => {
      const local = members.get(id);
      if (local) return local.kind === 'agent' && local.enabled && members.canReceive(id);
      return !!topicId && members.participants(topicId).some((p) => p.id === id && p.kind === 'external' && p.canReceive);
    };
    const checkAssignee = (id?: string, topic?: Topic) => {
      if (!id) return;
      if (!takesWork(id, topic?.id)) throw new Error(`没有可承接的成员：${id}`);
      if (topic && !a2a.worksIn(topic.id, id)) throw new Error(`成员 ${members.get(id)?.name ?? id} 不在主题「${topic.title}」的成员里`);
    };
    const checkedDispatch = (dispatch: Dispatch) => {
      if (dispatch.mode === 'existing') {
        if (dispatch.parent || !dispatch.topic) throw new Error('请选择执行时要继续的主题');
        checkAssignee(dispatch.member, active(need(dispatch.topic)));
      } else {
        if (dispatch.topic) throw new Error('新开子主题时请填写父主题');
        if (dispatch.parent) active(need(dispatch.parent));
        checkAssignee(dispatch.member);
      }
      return dispatch;
    };
    const ledger = new PlanLedger(topics, hostHome.path('data', 'plans', 'starts.json'));
    const actionIndex = new PlanActionIndex(ctx, sender);
    if (!hostHome.checkOnly) {
      migratePlansV2OnStart({
        ctx,
        ledger,
        patrolFile: hostHome.path('data', 'plans', 'patrol.json'),
        backupDir: hostHome.path('data', 'plans', 'backups'),
      });
    }
    const bookOf = (topic: Topic) => ledger.bookOf(topic);
    const everywhere = () => ledger.all();
    const receipts = () => ledger.receipts();
    const writeReceipts = (items: Parameters<PlanLedger['writeReceipts']>[0]) => ledger.writeReceipts(items);
    type Receipt = ReturnType<typeof receipts>[number];
    type MessageMeta = {
      topicId: string;
      from: Sender;
      excerpt: string;
      visibility: Message['visibility'];
      deleted: boolean;
      pendingAcceptance: boolean;
      pendingCard: boolean;
    };
    const routingCache = new Map<string, { visibility: Message['visibility'] } | null>();
    const messageMetaCache = new Map<string, MessageMeta | null>();
    const docSourceCache = new Map<string, { resource: string; topicId: string; valid: boolean }>();
    let topicEpoch = 0;
    let memberEpoch = 0;
    let docEpoch = 0;
    /* What a view reads from topics and members: not titles or names, which the page and members' text look up. */
    const topicMetaSig = (t: Topic) =>
      `${t.parentId ?? ''}\0${t.archivedAt ?? ''}\0${t.deletedAt ?? ''}\0${JSON.stringify(t.members ?? null)}\0${JSON.stringify(t.refs ?? null)}`;
    const topicMetaSigs = new Map<string, string>();
    for (const t of topics.all()) topicMetaSigs.set(t.id, topicMetaSig(t));
    const computeMembersSig = () =>
      [...members.list(), ...members.people()].map((m) => `${m.id}:${m.kind}`).sort().join('\n');
    let membersSig = computeMembersSig();
    type CachedViewEntry = {
      plan: Plan;
      homeId: string;
      topicEpoch: number;
      memberEpoch: number;
      docEpoch: number;
      runningEpoch: number;
      hasDoc: boolean;
      hasAcceptance: boolean;
      hasConsoleAcceptance: boolean;
      closed: boolean;
      assignee: string | undefined;
      base: Record<string, unknown>;
    };
    const summaryViewCache = new Map<string, CachedViewEntry>();
    const fullViewCache = new Map<string, CachedViewEntry>();
    const viewsByMessageId = new Map<string, Set<string>>();
    const messagesByPlanId = new Map<string, Set<string>>();
    let activeMsgRecorder: Set<string> | undefined;
    const clearPlanMessageRefs = (planId: string) => {
      const ids = messagesByPlanId.get(planId);
      if (!ids) return;
      for (const msgId of ids) {
        const plans = viewsByMessageId.get(msgId);
        if (!plans) continue;
        plans.delete(planId);
        if (!plans.size) viewsByMessageId.delete(msgId);
      }
      messagesByPlanId.delete(planId);
    };
    const recordPlanMessages = (planId: string, recorded: Set<string>) => {
      if (!recorded.size) return;
      let existing = messagesByPlanId.get(planId);
      if (!existing) {
        existing = new Set();
        messagesByPlanId.set(planId, existing);
      }
      for (const msgId of recorded) {
        existing.add(msgId);
        let plans = viewsByMessageId.get(msgId);
        if (!plans) {
          plans = new Set();
          viewsByMessageId.set(msgId, plans);
        }
        plans.add(planId);
      }
    };
    const evictPlanViews = (planId: string) => {
      summaryViewCache.delete(planId);
      fullViewCache.delete(planId);
      clearPlanMessageRefs(planId);
    };
    const evictViewsByMessage = (msgId: string) => {
      const plans = viewsByMessageId.get(msgId);
      if (!plans) return;
      for (const planId of [...plans]) evictPlanViews(planId);
    };
    const clearAllViewCaches = () => {
      summaryViewCache.clear();
      fullViewCache.clear();
      viewsByMessageId.clear();
      messagesByPlanId.clear();
    };
    const evictDocResource = (resource?: string) => {
      if (!resource) return;
      docEpoch++;
      for (const [key, entry] of docSourceCache) {
        if (entry.resource === resource || ctx.when('works')?.resourceWithin(entry.resource, resource as Parameters<ReturnType<typeof works>['resourceWithin']>[1])) docSourceCache.delete(key);
      }
    };
    let syncPlans = () => {};
    ctx.on('topic.updated', ({ topic, tree, trashChanged }) => {
      const nextSig = topicMetaSig(topic);
      const prevSig = topicMetaSigs.get(topic.id);
      if (prevSig !== nextSig) topicMetaSigs.set(topic.id, nextSig);
      if (trashChanged?.length) {
        ledger.syncTrash(trashChanged);
        for (const id of trashChanged) {
          const t = topics.get(id);
          if (t) topicMetaSigs.set(id, topicMetaSig(t));
          else topicMetaSigs.delete(id);
        }
        topicEpoch++;
        docEpoch++;
        const set = new Set(trashChanged);
        for (const [key, entry] of docSourceCache) if (set.has(entry.topicId)) docSourceCache.delete(key);
        syncPlans();
      } else if ((prevSig !== undefined && prevSig !== nextSig) || (tree && (tree.archiveDelta !== 0 || tree.oldParent !== null))) {
        topicEpoch++;
        if (tree?.archiveDelta) {
          docEpoch++;
          for (const [key, entry] of docSourceCache) if (entry.topicId === topic.id) docSourceCache.delete(key);
        }
        syncPlans();
      } else if (tree?.archiveDelta) {
        docEpoch++;
        for (const [key, entry] of docSourceCache) if (entry.topicId === topic.id) docSourceCache.delete(key);
      }
    });
    ctx.on('topic.purged', ({ topicIds }) => {
      ledger.purgeTopics(topicIds);
      for (const id of topicIds) topicMetaSigs.delete(id);
      topicEpoch++;
      docEpoch++;
      routingCache.clear();
      messageMetaCache.clear();
      docSourceCache.clear();
      clearAllViewCaches();
      syncPlans();
    });
    ctx.on('members.changed', () => {
      const next = computeMembersSig();
      if (next !== membersSig) {
        membersSig = next;
        memberEpoch++;
        syncPlans();
      }
    });
    ctx.on('message.appended', ({ message }) => {
      routingCache.delete(message.id);
      messageMetaCache.delete(message.id);
      evictViewsByMessage(message.id);
      const data = actionCardData(actionCardPart(message));
      if (data) {
        evictPlanViews(data.plan);
        syncPlans();
      }
    });
    ctx.on('message.changed', ({ message }) => {
      routingCache.delete(message.id);
      messageMetaCache.delete(message.id);
      evictViewsByMessage(message.id);
      const data = actionCardData(actionCardPart(message));
      if (data) evictPlanViews(data.plan);
      syncPlans();
    });
    ctx.on('message.deleted', ({ id }) => {
      routingCache.delete(id);
      messageMetaCache.delete(id);
      evictViewsByMessage(id);
      syncPlans();
    });
    /**
     * Start receipts, kept apart from the books. An intent ({ plan, since }) is written before anything is created or sent;
     * if that write fails, nothing goes out. After the handoff, its record (topic and step) is added; once the plan's book
     * holds the step, the receipt goes. Every way of starting a plan reads it first: a recorded handoff is recorded in the
     * plan; an intent without a record is resolved from the messages since — the handoff found there is recorded, and when
     * there is none the intent is dropped. So a handoff that went out is recorded, never sent again.
     */
    const receiptOf = (plan: Plan) => receipts().find((item) => item.plan === plan.id);
    /** A topic fixed to an outside member or its channel names nobody here who can take the work. */
    const fixedAgent = (topic?: Topic) => {
      const target = topic?.routing?.mode === 'fix' ? topic.routing.target : undefined;
      return target && members.get(target)?.kind === 'agent' ? target : undefined;
    };
    const fixedElsewhere = (topic: Topic) => `主题「${topic.title}」的投递策略固定交给 ${topic.routing?.mode === 'fix' ? topic.routing.target : ''}，不是可以承接的本机成员，请用 member 指定承接的本机成员`;
    const dropReceipt = (id: string) => {
      try { writeReceipts(receipts().filter((item) => item.plan !== id)); } catch (error) { ctx.runtime.onError('plans start receipt ' + id, error); }
    };
    /**
     * The handoff an intent left: the start message for this plan in the topic it went to (or, for a new topic, in a topic
     * created under the parent since), sent since the intent. Read from those topics only, so other talk about the plan
     * cannot hide it.
     */
    const handoffSince = (plan: Plan, receipt: Receipt) => {
      const history = messages.forMember(OWNER_ID);
      const places = receipt.topic ? [receipt.topic]
        : receipt.parent ? topics.children(receipt.parent).filter((topic) => topic.createdAt >= receipt.since).map((topic) => topic.id) : [];
      for (const place of places) {
        for (const head of history.heads(place, receipt.since).toReversed()) {
          if (!head.content.startsWith('开始做一条规划：「') || !head.content.includes(`（${plan.id}）`)) continue;
          const assignee = head.to.find((id) => takesWork(id, place));
          const step: Step = { at: head.createdAt, by: head.from.id, what: 'started', where: address.message(place, head.id),
            ...(assignee ? { assignee } : {}), ...receipt.stamp };
          return { at: place, step };
        }
      }
      return undefined;
    };
    /** A handoff that went out for this plan and is not in its record yet, from its receipt or found from its intent. */
    const pendingStart = (plan: Plan) => {
      const receipt = receiptOf(plan);
      if (!receipt) return undefined;
      if (plan.trail.some((step) => step.what === 'started' && (receipt.step ? step.at === receipt.step.at && step.where === receipt.step.where : step.at >= receipt.since))) {
        dropReceipt(plan.id);
        return undefined;
      }
      const sent = receipt.step && receipt.at ? { at: receipt.at, step: receipt.step } : handoffSince(plan, receipt);
      if (!sent) dropReceipt(plan.id);   // the intent was written, the handoff never went out
      return sent;
    };
    /**
     * Writes a handoff that went out into the plan. A decision taken after it (done, dropped, a later start or return to
     * noted) stands: the handoff then only joins the record at its time.
     */
    const recordStart = (plan: Plan, sent: { at: string; step: Step }) => {
      const later = plan.trail.some((step) => step.at > sent.step.at && ['done', 'dropped', 'reopened', 'started', 'suspended'].includes(step.what));
      if (later || plan.state === 'done' || plan.state === 'dropped') {
        const index = plan.trail.findIndex((step) => step.at > sent.step.at);
        plan.trail.splice(index < 0 ? plan.trail.length : index, 0, sent.step);
        return false;
      }
      plan.state = 'doing';
      plan.at = sent.at;
      if (sent.step.assignee) plan.assignee = sent.step.assignee;
      delete plan.waiting;
      plan.trail.push(sent.step);
      return true;
    };
    const save = (books: [Topic, Plan[]][], workTopics: (string | undefined)[] = []) => {
      const affected = new Set(workTopics.filter((id): id is string => !!id));
      ledger.writeBooks(books);
      for (const [topic] of books) affected.add(topic.id);
      const pending = receipts();
      if (pending.length) {
        const kept = pending.filter((item) => !item.step || !books.some(([, items]) => items.some((plan) => plan.id === item.plan
          && plan.trail.some((step) => step.what === 'started' && step.at === item.step!.at && step.where === item.step!.where))));
        if (kept.length !== pending.length) writeReceipts(kept);
      }
      ctx.runtime.emit('plans.changed', { topicIds: [...affected] });
      syncPlans();
    };
    const replace = (home: Topic, before: Plan, next: Plan, target = home) => {
      const items = bookOf(home);
      const books: [Topic, Plan[]][] = target.id === home.id
        ? [[home, items.map((p) => p.id === next.id ? next : p)]]
        : [[target, [...bookOf(target), next]], [home, items.filter((p) => p.id !== next.id)]];
      save(books, [before.at, next.at]);
      if (before.state !== next.state || before.assignee !== next.assignee || before.at !== next.at
        || before.waiting?.seq !== next.waiting?.seq || !!before.waiting !== !!next.waiting || before.when !== next.when) {
        const cards = ctx.when('cards');
        if (cards) {
          for (const msg of actionIndex.pendingFor(next.id)) {
            try {
              cards.close(msg.id, tr('outcome.superseded'), { reason: 'superseded' });
            } catch (error) {
              ctx.runtime.onError('plans close action card ' + msg.id, error);
            }
          }
        }
      }
      if (before.title !== next.title || before.at !== next.at) {
        ctx.runtime.emit('address.changed', { addresses: [address.item('plans', next.id)] });
      }
    };
    function editPrerequisites(plan: Plan, args: Details, before?: Plan) {
      if (args.dependencies === undefined && args.prerequisites === undefined) return;
      const text = plan.dependencies ?? '';
      const refs = args.prerequisites ?? planRefs(text);
      const current = new Set(planRefs(before?.dependencies ?? ''));
      const added = [...new Set(refs)].filter((id) => !current.has(id));
      if (added.length) {
        const plans = ledger.planMap();
        for (const id of added) {
          const path = prerequisitePath(plans, id, plan.id);
          if (path) {
            const cycle = [plan.id, ...path].map((key) => key === plan.id ? plan.title : plans.get(key)?.title ?? key);
            throw new HttpError(409, `规划不能互相等待：${cycle.join(' → ')}`);
          }
          if (args.prerequisites && !plans.has(id)) throw new HttpError(400, `没有这条前置规划：${id}`);
        }
      }
      if (args.prerequisites === undefined) return;
      const dependencies = withPrerequisites(text, refs);
      if (dependencies) plan.dependencies = dependencies;
      else delete plan.dependencies;
    }
    ctx.provide('plans', {
      source(id) {
        const found = ledger.get(id);
        if (!found) return;
        const { plan } = found;
        const assignment = plan.trail.findLast((step) => step.what === 'started' && step.where)?.where;
        return { ...plan.from, ...(assignment ? { assignment } : {}) };
      },
    });
    ctx.when('console', (registry) => registry.registerLabels(async ({ addresses }) => {
      const prefix = address.page('plans') + '/';
      const labels: Record<string, string> = {}, there = new Set<string>();
      for (const href of addresses) {
        const at = elsewhere(href);
        if (at && href.startsWith(`${at.topicId}/${prefix}`)) there.add(at.topicId);
        const found = href.startsWith(prefix) && ledger.get(href.slice(prefix.length));
        if (found) labels[href] = found.plan.title;
      }
      await Promise.all([...there].map(async (topic) => {
        const plans = await entry.invoke('plans.list', { topic, closed: true }).catch(() => []) as Plan[];
        for (const { id, title } of plans) if (addresses.has(id)) labels[id] = title;
      }));
      return labels;
    }));
    const find = (id: unknown) => {
      const found = ledger.get(String(id));
      if (!found) throw new HttpError(404, `没有这条规划：${String(id)}`);
      return found;
    };
    const who = (caller: Caller) => caller.member?.id ?? OWNER_ID;
    const nameOf = (id: string) => members.get(id)?.name ?? members.resolveExternal(id)?.name ?? id;
    /** The same for agents to read, who are told which of them are outsiders. */
    const toldOf = (id: string) => members.toldName(id) ?? id;
    const pathText = (id: string) => topics.path(id).map((t) => t.title).join(' › ');
    const messageAt = (id: unknown, memberId?: string) => {
      const message = (memberId ? messages.forMember(memberId) : messages).get(String(id));
      if (!message) throw new Error(`没有这条消息：${String(id)}`);
      return address.message(message.topicId, message.id);
    };
    const liveOf = (caller: Caller) => (caller.member && caller.topicId ? a2a.live(caller.topicId).find((turn) => turn.memberId === caller.member!.id) : undefined);
    /** Where a plan comes from: what was given; else, for a member, the message its turn answers. */
    const checkedDoc = ({ resource, section }: DocumentSource): DocumentSource => {
      if (ctx.when('works')?.parseResource(resource)?.kind !== 'topic') throw new HttpError(400, '文档出处要填写规范的主题资源地址');
      const text = section?.trim();
      return { resource, ...(text ? { section: text } : {}) };
    };
    const canonicalResource = (resource: string) => {
      const value = resource.trim();
      // A path written as it reads (with spaces or Chinese) is taken in its canonical, encoded form.
      if (ctx.when('works')?.parseResource(value)) return value;
      const [prefix, owner, ...rest] = value.split('/');
      try { return [prefix, owner, ...rest.map(encodeURIComponent)].join('/'); }
      catch { return value; }
    };
    const checkedStatement = (resource: string) => {
      const value = canonicalResource(resource);
      if (ctx.when('works')?.parseResource(value)?.kind !== 'topic') throw new HttpError(400, '验收声明要填写主题文件的资源地址，如 res:topic/top_…/tmp/验收声明.md');
      return value;
    };
    const sourceOf = (args: { message?: string; doc?: DocumentSource }, caller: Caller): Plan['from'] => {
      const live = liveOf(caller);
      const answered = args.message ?? (args.doc ? undefined : live?.replyTo);
      if (!answered && !args.doc) throw new Error('要说出处：message 填消息编号，或 doc 填文档资源地址和可选章节');
      return { ...(answered ? { message: messageAt(answered) } : {}), ...(args.doc ? { doc: checkedDoc(args.doc) } : {}) };
    };
    /** Where something about a plan was decided: the message named; else the reply the member is writing. */
    const decidedAt = (where: string | undefined, caller: Caller) => {
      const live = liveOf(caller);
      return where ? messageAt(where, who(caller)) : live ? address.message(live.topicId, live.messageId) : undefined;
    };
    const sourceId = (from: Plan['from']) => from.message?.split('/')[1];
    const sourceMessage = (from: Plan['from']) => {
      const id = sourceId(from);
      return id ? messages.get(id, { includeDeleted: true }) : undefined;
    };
    const messageMeta = (id: string): MessageMeta | null => {
      activeMsgRecorder?.add(id);
      if (messageMetaCache.has(id)) return messageMetaCache.get(id)!;
      const msg = messages.stored(id, { includeDeleted: true });
      if (!msg) {
        if (messageMetaCache.size >= 50_000) messageMetaCache.clear();
        messageMetaCache.set(id, null);
        return null;
      }
      const words = msg.content.replace(/\s+/g, ' ').trim();
      const meta: MessageMeta = {
        topicId: msg.topicId,
        from: msg.from,
        excerpt: words.length > 40 ? `${words.slice(0, 40)}…` : words,
        visibility: msg.visibility,
        deleted: msg.deletedAt !== undefined,
        pendingAcceptance: acceptancePart(msg)?.state === 'pending',
        pendingCard: msg.parts.some((part) => part.type === 'card' && part.kind !== ACCEPTANCE_CARD && part.kind !== ACTION_CARD && part.state === 'pending'),
      };
      if (messageMetaCache.size >= 50_000) messageMetaCache.clear();
      messageMetaCache.set(id, meta);
      if (routingCache.size >= 50_000) routingCache.clear();
      routingCache.set(id, { visibility: msg.visibility });
      return meta;
    };
    const storedVisibility = (id: string): { visibility: Message['visibility'] } | null => {
      activeMsgRecorder?.add(id);
      if (routingCache.has(id)) return routingCache.get(id)!;
      const found = messages.storedRouting(id);
      const entry = found ? { visibility: found.visibility } : null;
      if (routingCache.size >= 50_000) routingCache.clear();
      routingCache.set(id, entry);
      return entry;
    };
    const messageLabel = (message: ReturnType<typeof sourceMessage>) => {
      if (!message || message.deletedAt !== undefined) return '（原消息已删除）';
      const words = message.content.replace(/\s+/g, ' ').trim();
      return `${message.from.kind === 'member' ? nameOf(message.from.id) : message.from.id}：「${words.length > 40 ? `${words.slice(0, 40)}…` : words}」`;
    };
    type SourceDoc = { resource: string; section?: string; topicId?: string; path?: string; url?: string; unavailable?: true };
    const documentSource = ({ resource, section }: DocumentSource): SourceDoc => {
      const ref = ctx.when('works')?.parseResource(resource);
      const topic = ref?.kind === 'topic' ? topics.get(ref.topicId) : undefined;
      const label: SourceDoc = { resource, ...(section ? { section } : {}), ...(ref?.kind === 'topic' ? { topicId: ref.topicId, path: ref.path } : {}) };
      const locator = section ? { text: section } : undefined;
      if (!topic || topic.deletedAt !== null) return { ...label, unavailable: true };
      const cacheKey = `${resource}\0${section ?? ''}`;
      let cached = docSourceCache.get(cacheKey);
      if (!cached || cached.topicId !== topic.id) {
        const valid = !!works().open(topic, resource, locator);
        if (docSourceCache.size >= 5_000) docSourceCache.clear();
        cached = { resource, topicId: topic.id, valid };
        docSourceCache.set(cacheKey, cached);
      }
      if (!cached.valid) return { ...label, unavailable: true };
      const source = encodeURIComponent(JSON.stringify({ resource, locator })).replace(/[!'()*]/g, (c) => '%' + c.charCodeAt(0).toString(16));
      return { ...label, url: `${address.topic(topic.id)}?source=${source}` };
    };
    /* Members' text names what the pushed rows leave to the page: topics, members and sources. */
    const docLabel = (doc: SourceDoc) =>
      (doc.topicId ? `${topics.get(doc.topicId)?.title ?? doc.topicId} › ${doc.path}` : doc.resource)
      + (doc.section ? `「${doc.section}」` : '') + (doc.unavailable ? '（原件不可用）' : '');
    const sourceText = (plan: { from: Plan['from']; messageSource?: { from: Sender; excerpt: string }; sourceDeleted?: boolean; documentSource?: SourceDoc }) => [
      plan.messageSource ? `${plan.messageSource.from.kind === 'member' ? toldOf(plan.messageSource.from.id) : plan.messageSource.from.id}：「${plan.messageSource.excerpt}」`
        : plan.from.message ? '（原消息已删除）' : '',
      plan.documentSource ? docLabel(plan.documentSource) : '',
    ].filter(Boolean).join('　');
    const placeText = (plan: { at?: string }) => {
      const place = plan.at ? topics.get(plan.at) : undefined;
      return place ? `「${place.title}」（${place.id}）` : '';
    };
    const readerFor = (viewer?: string) => viewer ? messages.forMember(viewer) : messages;
    const admitted = (topicId: string, viewer?: string) => viewer ? a2a.worksIn(topicId, viewer) : !topics.get(topicId)?.members?.length;
    const readableTopic = (id: string, viewer?: string) => topics.get(id)?.deletedAt === null && admitted(id, viewer);
    const availableMessage = (url?: string, viewer?: string) => {
      if (!url) return false;
      const [chat, id] = url.split('/');
      const topicId = chat!.slice(5);
      if (!id || !readableTopic(topicId, viewer)) return false;
      const meta = messageMeta(id);
      return meta?.topicId === topicId && !meta.deleted && visibleTo(meta.visibility, viewer ?? null, members.isLocal);
    };
    const hasPendingWaitCard = (plan: Plan, viewer = OWNER_ID): boolean => {
      if (!isMemberWaiting(plan.waiting) || !plan.waiting.where) return false;
      if (!availableMessage(plan.waiting.where, viewer)) return false;
      const msgId = plan.waiting.where.split('/')[1];
      return !!(msgId && messageMeta(msgId)?.pendingCard);
    };
    /**
     * Only formal owner acceptance/closeout transfers `handler` to the owner and emits a plans card:
     * - `'structured'`: unmet acceptance items exist, all are `by: 'owner'`, and all target versions are known.
     * - `'confirm'`: caller explicitly declared `waiting.accept: true` (whole-delivery closeout confirmation).
     * Mid-task owner waits (with or without a pending ask_choice/approval card) stay owned by the assignee.
     */
    const ownerAcceptanceMode = (plan: Plan): 'structured' | 'confirm' | undefined => {
      const owner = planOwnerOf(plan);
      if (plan.state !== 'doing' || !isMemberWaiting(plan.waiting) || plan.waiting.on !== owner) return undefined;
      if (hasPendingWaitCard(plan, owner)) return undefined;
      const pending = unmet(plan.acceptance, running);
      const versions = pending.map(({ target }) => target?.plugin ? running.plugins[target.plugin] : target ? running.commit : null);
      if (pending.length > 0 && pending.every((item) => item.by === 'owner') && !versions.includes(undefined)) {
        return 'structured';
      }
      if (plan.waiting.accept === true) return 'confirm';
      return undefined;
    };
    const isOwnerAcceptance = (plan: Plan): boolean => ownerAcceptanceMode(plan) !== undefined;
    /**
     * Where the plan stands now: the latest message on it by whoever holds it (the assignee, or the one it waits for),
     * the wait it declared, or the reminder about it; failing those, the handoff. The source stays in the source.
     */
    const currentPlace = (plan: Plan, working: Topic, assignee: string | undefined, viewer?: string) => {
      const since = plan.trail.findLast((s) => s.what === 'started')?.at ?? 0;
      const waited = plan.waiting ? plan.trail.findLast((s) => s.what === 'waiting') : undefined;
      const waitWhere = plan.waiting?.where ?? waited?.where;
      // A declared wait points where it was asked, even in another topic; nothing said later in passing moves it.
      if (waitWhere && availableMessage(waitWhere, viewer)) return { what: 'waiting' as const, where: waitWhere };
      // Whoever declared the wait asked the question there: their word on it counts too.
      const holders = new Set([assignee, isMemberWaiting(plan.waiting) ? plan.waiting.on : undefined, waited?.by].filter(Boolean));
      const here = address.topic(working.id) + '/';
      const steps = plan.trail.filter((s) => s.at >= since && s.where?.startsWith(here) && (
        s.what === 'started' || s.what === 'continued' || s.what === 'reminded' || (s.what === 'mentioned' && holders.has(s.by))));
      return steps.findLast((s) => availableMessage(s.where, viewer));
    };
    const jumpTo = (home: Topic, plan: Plan, working: Topic | undefined, source?: string, document?: string, assignee?: string, viewer?: string) => {
      const owner = planOwnerOf(plan);
      const floor = plan.trail.findLast((s) => s.what === 'started')?.where;
      const card = acceptancePlace(plan);
      const receipt = plan.state === 'done' && plan.trail.findLast((s) => s.what === 'done')?.where;
      if (receipt && receipt === card && availableMessage(receipt, viewer)) return { kind: 'acceptance', url: receipt };
      const actionMsg = actionIndex.pendingForViewer(plan.id, viewer ?? OWNER_ID);
      const actionWhere = actionMsg ? address.message(actionMsg.topicId, actionMsg.id) : undefined;
      if (plan.state === 'doing' && working?.deletedAt === null) {
        const cardId = card?.split('/')[1];
        const cardMeta = cardId ? messageMeta(cardId) : null;
        if (isMemberWaiting(plan.waiting) && plan.waiting.on === owner && card?.startsWith(address.topic(working.id) + '/')
          && availableMessage(card, viewer) && cardMeta?.pendingAcceptance) return { kind: 'acceptance', url: card };
        const waitWhere = plan.waiting?.where;
        const waitId = waitWhere?.split('/')[1];
        if (waitWhere && waitId && availableMessage(waitWhere, viewer) && messageMeta(waitId)?.pendingCard) {
          return { kind: 'card', url: waitWhere };
        }
        if (actionWhere && availableMessage(actionWhere, viewer)) return { kind: 'card', url: actionWhere };
        const now = currentPlace(plan, working, assignee, viewer);
        if (now && now.what !== 'started') return { kind: now.where === card && cardMeta?.pendingAcceptance ? 'acceptance' : 'current', url: now.where! };
      }
      if ((plan.state === 'later' || plan.state === 'doing') && actionWhere && availableMessage(actionWhere, viewer)) {
        return { kind: 'card', url: actionWhere };
      }
      if (working?.deletedAt === null && floor?.startsWith(address.topic(working.id) + '/') && availableMessage(floor, viewer)) return { kind: 'handoff', url: floor };
      if (receipt && availableMessage(receipt, viewer)) return { kind: 'receipt', url: receipt };
      if (source) return { kind: 'source', url: source };
      if (document) return { kind: 'document', url: document };
      return working && readableTopic(working.id, viewer) ? { kind: 'work', url: address.topic(working.id) } : { kind: 'home', url: address.topic(home.id) };
    };
    const noted = (plan: Plan) => plan.trail[0]!;
    const closedAt = (plan: Plan) => (plan.trail.findLast((step) => step.what === plan.state) ?? plan.trail.at(-1)!).at;
    const summaryProgressSteps = new Set<Step['what']>(['noted', 'started', 'done', 'dropped', 'reopened']);
    const compactTrail = (trail: Step[], state: Plan['state']): Step[] => {
      if (trail.length <= 2) return trail;
      const keep = new Set<number>([0]);
      const addLast = (pred: (step: Step) => boolean) => {
        for (let i = trail.length - 1; i >= 0; i--) {
          if (pred(trail[i]!)) { keep.add(i); break; }
        }
      };
      addLast((s) => summaryProgressSteps.has(s.what));
      addLast((s) => s.what === state);
      addLast((s) => s.what === 'sourceCorrected');
      addLast((s) => s.what === 'waiting');
      return [...keep].sort((a, b) => a - b).map((i) => trail[i]!);
    };
    /** A plan as it is listed: with the topic it is kept in, its source in a few words, and how the topic that does it stands. */
    const viewOf = (topic: Topic, stored: Plan, signals?: PlanSignals, viewer?: string, opts?: { summary?: boolean }) => {
      const summary = !!opts?.summary;
      const syncUnwatchedConsole = () => {
        const live = unwatchedConsoleVersion();
        const prev = running.plugins[CONSOLE_PLUGIN];
        if (live !== prev) {
          if (live) running.plugins[CONSOLE_PLUGIN] = live;
          else delete running.plugins[CONSOLE_PLUGIN];
          bumpRunning();
        }
      };
      const cacheable = viewer === OWNER_ID && !stored.waiting;
      const viewCache = summary ? summaryViewCache : fullViewCache;
      const isClosed = !OPEN.includes(stored.state);
      const cached = cacheable ? viewCache.get(stored.id) : undefined;
      if (cached && cached.plan === stored && cached.homeId === topic.id
        && cached.topicEpoch === topicEpoch && cached.memberEpoch === memberEpoch
        && ((!cached.hasDoc && !cached.hasAcceptance) || cached.docEpoch === docEpoch)) {
        if (cached.hasConsoleAcceptance && consoleStarted && localConsoleAssets && !consoleNeeded()) syncUnwatchedConsole();
        if (!cached.hasAcceptance || cached.runningEpoch === runningEpoch) {
          if (cached.closed && isClosed) return cached.base as ReturnType<typeof buildView>;
          const resolvedAssignee = signals ? signals.assignee : assigneeOf(stored);
          if (!cached.closed && !isClosed && cached.assignee === resolvedAssignee) {
            const laterFallback = stored.state === 'later' && !signals?.laterBucket
              ? laterReadiness(stored, ledger.doneIds()) : undefined;
            return {
              ...cached.base,
              ...signals,
              ...(laterFallback ? { laterBucket: laterFallback.bucket, ...(laterFallback.ready ? { ready: true as const } : {}), ...(laterFallback.due ? { due: true as const } : {}) } : {}),
              ...(resolvedAssignee ? { assignee: resolvedAssignee } : {}),
              ...(stored.state === 'later' && autoHeld.has(stored.id) ? { autoHold: { ...autoHeld.get(stored.id)! } } : {}),
              ...(stored.state === 'doing' && resolvedAssignee ? { handler: resolvedAssignee } : {}),
            } as ReturnType<typeof buildView>;
          }
        }
      }
      const buildView = () => {
        const recorded = cacheable ? new Set<string>() : undefined;
        const prevRecorder = activeMsgRecorder;
        if (recorded) activeMsgRecorder = recorded;
        try {
          // A shared plan may point at a smaller review audience. Its history and jump use that same audience.
          const scopes = new Map<string, boolean>();
          const permits = (where: string) => {
            if (!scopes.has(where)) {
              const [chat, id] = where.split('/');
              const routing = id ? storedVisibility(id) : null;
              scopes.set(where, !!routing && readableTopic(chat!.slice(5), viewer) && visibleTo(routing.visibility, viewer, members.isLocal));
            }
            return scopes.get(where)!;
          };
          const filterStep = (step: Step): Step => {
            if (step.where && !permits(step.where)) {
              const { check, where, why, waitingOn, waitingCheck, ...metadata } = step;
              return metadata;
            }
            if (!step.check) return step;
            const { check, ...visible } = step;
            return visible;
          };
          // In summary mode for non-doing plans, jumpTo only needs started/acceptanceAsked/done, so skip routing checks on old mentions.
          const trailSource = summary && stored.state !== 'doing'
            ? (() => {
                const keep = new Set<number>([0]);
                const addLast = (pred: (s: Step) => boolean) => {
                  for (let i = stored.trail.length - 1; i >= 0; i--) {
                    if (pred(stored.trail[i]!)) { keep.add(i); break; }
                  }
                };
                addLast((s) => summaryProgressSteps.has(s.what));
                addLast((s) => s.what === stored.state);
                addLast((s) => s.what === 'started');
                addLast((s) => s.what === 'acceptanceAsked');
                addLast((s) => s.what === 'done');
                addLast((s) => s.what === 'sourceCorrected');
                addLast((s) => s.what === 'waiting');
                return [...keep].sort((a, b) => a - b).map((i) => stored.trail[i]!);
              })()
            : stored.trail;
          const plan: Plan = { ...stored, trail: trailSource.map(filterStep) };
          // Only redact waiting when it points to a real existing message outside the viewer's audience.
          // Missing/404 placeholder pointers never silence the plan's waiting declaration.
          const waitWhere = stored.waiting?.where ?? stored.trail.findLast((s) => s.what === 'waiting')?.where;
          const waitMsgId = waitWhere?.split('/')[1];
          const privateWait = !!(waitWhere && waitMsgId && storedVisibility(waitMsgId) && !permits(waitWhere));
          if (stored.waiting && privateWait) delete plan.waiting;
          const visibleResource = (resource: string) => {
            const ref = ctx.when('works')?.parseResource(resource);
            if (!ref) return false;
            if (ref.kind !== 'ref') return readableTopic(ref.topicId, viewer);
            return [topic.id, plan.at].some((id) => id && readableTopic(id, viewer) && topics.refsOf(id).some((dir) => dir.refId === ref.refId));
          };
          plan.from = {
            ...(stored.from.message && permits(stored.from.message) ? { message: stored.from.message } : {}),
            ...(stored.from.doc && visibleResource(stored.from.doc.resource) ? { doc: stored.from.doc } : {}),
          };
          if (plan.statement && !visibleResource(plan.statement)) delete plan.statement;
          const place = plan.at ? topics.get(plan.at) : undefined;
          const source = sourceId(plan.from);
          const rawMeta = source ? messageMeta(source) : null;
          const visibleSource = rawMeta && visibleTo(rawMeta.visibility, viewer ?? null, members.isLocal) ? rawMeta : undefined;
          const shownSource = plan.from.message && visibleSource && !visibleSource.deleted ? visibleSource : undefined;
          const url = shownSource && topics.get(shownSource.topicId)?.deletedAt === null ? plan.from.message : undefined;
          const doc = plan.from.doc && documentSource(plan.from.doc);
          const assignee = signals ? signals.assignee : assigneeOf(plan);
          const jump = jumpTo(topic, plan, place, url, doc?.url, assignee, viewer);
          const { waiting, acceptance, description, waitSeq: _waitSeq, ...savedBase } = plan;
          const exposedTrail = summary ? compactTrail(plan.trail, plan.state) : plan.trail;
          const exposeAcceptance = acceptance && (!summary || OPEN.includes(plan.state));
          const hasConsoleAcc = !!(exposeAcceptance && hasConsoleTarget(acceptance));
          // A closed plan's console item is judged on the served version too. Without an open target nothing watches the
          // assets, so the version is read for this read (one listing shares one reading).
          if (hasConsoleAcc && consoleStarted && localConsoleAssets && !consoleNeeded()) syncUnwatchedConsole();
          const visibleEvidence = (value: string) => {
            // Text and external links inherit their check's audience. Hostlet references also require access to the original.
            let target = /^\[[^\]]*\]\(<?([^>]+?)>?\)$/.exec(value)?.[1] ?? value;
            if (/^https?:\/\//i.test(target) || target.startsWith('/api/') || target.startsWith('/works/')) {
              const hostUrl = new URL(entry.url);
              const url = URL.parse(target, hostUrl);
              if (!url) return false;
              const localName = url.hostname === hostUrl.hostname || ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
              if (!localName || url.protocol !== hostUrl.protocol || url.port !== hostUrl.port) return true;
              const [, , group, topicId, part, messageId] = url.pathname.split('/');
              if (group === 'topics' && topicId) {
                if (!readableTopic(topicId, viewer)) return false;
                if (part === 'messages' && messageId && !availableMessage(address.message(topicId, messageId), viewer)) return false;
              }
              const resource = url.searchParams.get('resource');
              if (resource && !visibleResource(canonicalResource(resource))) return false;
              const sourceTopic = url.searchParams.get('topic');
              if (sourceTopic && !readableTopic(sourceTopic, viewer)) return false;
              if (!url.hash.startsWith('#chat-')) return true;
              target = url.hash;
            }
            target = target.replace(/^#/, '');
            const away = elsewhere(target);
            if (away) return readableTopic(away.topicId, viewer);
            if (target.startsWith('res:')) return visibleResource(canonicalResource(target));
            if (target.startsWith('chat-')) {
              const [location, query] = target.split('?', 2);
              const [chat, message] = location!.split('/');
              if (!readableTopic(chat!.slice(5), viewer) || (message && !availableMessage(location, viewer))) return false;
              const source = new URLSearchParams(query).get('source');
              if (source === null) return true;
              try {
                const resource = JSON.parse(source)?.resource;
                return typeof resource === 'string' && visibleResource(canonicalResource(resource));
              } catch { return false; }
            }
            if (target.startsWith('msg_')) {
              const msg = messageMeta(target);
              return !!msg && availableMessage(address.message(msg.topicId, target), viewer);
            }
            if (isAbsolute(target)) {
              const path = relative(hostHome.topicsDir, target);
              if (path && !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep)) return readableTopic(topics.ofFolder(path.split(sep)[0]!)?.id ?? '', viewer);
            }
            return true;
          };
          const visibleWaitWhere = waiting?.where && permits(waiting.where) ? waiting.where : undefined;
          const exposedWaiting: Waiting | undefined = !waiting ? undefined
            : isExternalWaiting(waiting)
              ? {
                  check: {
                    op: waiting.check.op,
                    ...(waiting.check.args ? { args: waiting.check.args } : {}),
                    when: waiting.check.when,
                    ...(waiting.check.failWhen ? { failWhen: waiting.check.failWhen } : {}),
                    onMet: waiting.check.onMet ?? 'done',
                    everyMinutes: waiting.check.everyMinutes ?? 5,
                    ...(waiting.check.label ? { label: waiting.check.label } : {}),
                    ...(waiting.check.urlPath ? { urlPath: waiting.check.urlPath } : {}),
                    ...(waiting.check.url ? { url: waiting.check.url } : {}),
                    by: waiting.check.by,
                  },
                  why: waiting.why,
                  since: waiting.since,
                  seq: waiting.seq ?? 1,
                  ...(waiting.until !== undefined ? { until: waiting.until } : {}),
                  ...(visibleWaitWhere ? { where: visibleWaitWhere } : {}),
                }
              : {
                  on: waiting.on,
                  ...(waiting.accept === true ? { accept: true as const } : {}),
                  why: waiting.why,
                  since: waiting.since,
                  seq: waiting.seq ?? 1,
                  ...(waiting.until !== undefined ? { until: waiting.until } : {}),
                  ...(visibleWaitWhere ? { where: visibleWaitWhere } : {}),
                };
          const base = {
            ...savedBase,
            createdBy: noted(plan).by,
            ...(description !== undefined && !summary ? { description } : {}),
            trail: exposedTrail,
            prerequisites: planRefs(plan.dependencies ?? ''),
            // One judgment everywhere: the board, the handoff, the turn and done read the same effective state.
            ...(exposeAcceptance ? { acceptance: visibleAcceptance(acceptance, stored.trail, running, permits, visibleEvidence) } : {}),
            ...(exposedWaiting ? { waiting: exposedWaiting } : {}),
            topicId: topic.id, jump,
            ...(shownSource ? { messageSource: { from: shownSource.from, excerpt: shownSource.excerpt, ...(url ? { url } : {}) } } : {}),
            ...(plan.from.message && (!visibleSource || visibleSource.deleted) ? { sourceDeleted: true } : {}),
            ...(doc ? { documentSource: doc } : {}),
            ...(plan.statement ? { statementSource: documentSource({ resource: plan.statement }) } : {}),
            ...(summary ? { summary: true } : {}),
          };
          const laterFallback = plan.state === 'later' && !signals?.laterBucket
            ? laterReadiness(plan, ledger.doneIds()) : undefined;
          const owner = planOwnerOf(plan);
          const handler = plan.state === 'doing'
            ? (plan.waiting
              ? (isMemberWaiting(plan.waiting)
                ? (plan.waiting.on === owner ? (ownerAcceptanceMode(plan) ? owner : assignee) : plan.waiting.on)
                : undefined)
              : assignee)
            : undefined;
          const fullView = {
            ...base,
            ...signals,
            ...(laterFallback ? { laterBucket: laterFallback.bucket, ...(laterFallback.ready ? { ready: true as const } : {}), ...(laterFallback.due ? { due: true as const } : {}) } : {}),
            ...(assignee ? { assignee } : {}),
            ...(plan.state === 'later' && autoHeld.has(plan.id) ? { autoHold: { ...autoHeld.get(plan.id)! } } : {}),
            // Who currently holds the ball: derived from waiting?.on ?? assignee (never stored separately).
            ...(handler ? { handler } : {}),
          };
          if (cacheable) {
            const otherCache = summary ? fullViewCache : summaryViewCache;
            const otherEntry = otherCache.get(stored.id);
            if (otherEntry && otherEntry.plan !== stored) otherCache.delete(stored.id);
            if (!otherCache.has(stored.id) && (!cached || cached.plan !== stored)) clearPlanMessageRefs(stored.id);
            if (recorded) recordPlanMessages(stored.id, recorded);
            viewCache.set(stored.id, {
              plan: stored,
              homeId: topic.id,
              topicEpoch,
              memberEpoch,
              docEpoch,
              runningEpoch,
              hasDoc: !!(stored.from.doc || stored.statement),
              hasAcceptance: !!exposeAcceptance,
              hasConsoleAcceptance: hasConsoleAcc,
              closed: isClosed,
              assignee: isClosed ? undefined : assignee,
              base: isClosed ? fullView : base,
            });
          }
          return fullView;
        } finally {
          activeMsgRecorder = prevRecorder;
        }
      };
      return buildView();
    };
    /** Its view, with what the plans it mentions are called now: a page holds the open ones only, and names change. */
    const view = (...args: Parameters<typeof viewOf>) => {
      const shown = viewOf(...args);
      const refs = new Set([shown.dependencies, ...shown.trail.map((step) => step.why)].flatMap((text) => text ? planMentions(text) : []));
      const linked = [...refs].flatMap((id) => {
        const plan = ledger.get(id)?.plan;
        return plan ? [{ id, title: plan.title, state: plan.state }] : [];
      });
      return linked.length ? { ...shown, linked } : shown;
    };
    type View = ReturnType<typeof viewOf> & { linked?: { id: string; title: string; state: Plan['state'] }[] };
    const order = (a: Plan, b: Plan) => Number(!!b.pinned) - Number(!!a.pinned) || noted(a).at - noted(b).at;

    // What this plugin says itself is not a mention of the plans it names.
    let own = false;
    const quietly = <T>(fn: () => T): T => {
      const was = own;
      own = true;
      try {
        return fn();
      } finally {
        own = was;
      }
    };
    const wakeAssigneeOnReturn = (plan: Plan, byId: string, reason?: string) => {
      const assignee = assigneeOf(plan);
      if (!assignee || assignee === byId || !plan.at) return;
      const work = topics.get(plan.at);
      if (!work || work.archivedAt !== null || work.deletedAt !== null) return;
      const member = members.get(assignee);
      if (!member?.enabled || !members.acceptsDelivery(assignee) || !a2a.worksIn(work.id, assignee)) return;
      const whyLine = reason?.trim() ? `（${reason.trim()}）` : '';
      try {
        quietly(() => a2a.send({
          topicId: work.id, from: sender, targets: [assignee], requireRecipient: true,
          content: `@${member.handle} 规划${planLink(plan)}的等待已由 ${nameOf(byId)} 结束${whyLine}，请继续推进。`,
        }));
      } catch (error) {
        ctx.runtime.onError('plans return wake ' + plan.id, error);
      }
    };
    // The channel card is the handoff and receipt. The plan only keeps its address and the results of its checks.
    const acceptanceCard = (home: Topic, plan: Plan): NewCard | undefined => {
      const mode = ownerAcceptanceMode(plan);
      if (!mode || !plan.at || !isMemberWaiting(plan.waiting)) return;
      const work = topics.get(plan.at);
      if (home.archivedAt !== null || home.deletedAt !== null || work?.archivedAt !== null || work.deletedAt !== null) return;
      const pending = unmet(plan.acceptance, running);
      const statement = plan.statement && documentSource({ resource: plan.statement }).url;
      const assignee = assigneeOf(plan);
      const versions = pending.map(({ target }) => target?.plugin ? running.plugins[target.plugin] : target ? running.commit : null);
      const owner = planOwnerOf(plan);
      const request = plan.waiting.where && availableMessage(plan.waiting.where, owner) ? plan.waiting.where : undefined;
      if (mode === 'confirm') {
        // Every item still open is on the card, and its exact wording is in the card data: a changed item is a new revision.
        const open = pending;
        return {
          kind: ACCEPTANCE_CARD, title: `确认结项 · ${plan.title}`, by: assignee,
          body: [
            planLink(plan),
            `要你确认：${plan.waiting.why}`,
            request && link('打开交单', request),
            statement && link('打开验收声明', statement),
            open.length ? `还有 ${open.length} 项验收未通过，确认结项即由你直接放行：\n${open.map((item) => `- ${acceptanceLine(item, running)}`).join('\n')}` : '',
          ].filter(Boolean).join('\n\n'),
          items: [{ id: CONFIRM_ITEM, title: plan.waiting.why, fields: [
            ...(assignee ? [{ label: '负责人', value: nameOf(assignee) }] : []),
            { label: '等你自', value: new Date(plan.waiting.since).toISOString().slice(0, 16).replace('T', ' ') },
          ] }],
          data: { plan: plan.id, since: plan.waiting.since, seq: plan.waiting.seq ?? 1, confirm: true, open: open.map((item) => acceptanceLine(item, running)) },
          approve: '确认结项', reject: '答复并交回负责人',
        };
      }
      return {
        kind: ACCEPTANCE_CARD, title: `结项验收 · ${plan.title}`, by: assignee,
        body: [planLink(plan), plan.waiting.why, statement && link('打开验收声明', statement)].filter(Boolean).join('\n\n'),
        items: pending.map((item, index) => ({
          id: item.id, title: item.result,
          fields: [{ label: '入口', value: item.entry }, { label: '操作', value: item.action },
            ...(item.target ? [{ label: '验收环境', value: `${targetText(item.target)} · ${versions[index]}` }] : [])],
        })),
        data: { plan: plan.id, since: plan.waiting.since, seq: plan.waiting.seq ?? 1, versions },
        approve: '验收通过并结项', reject: '退回继续处理',
      };
    };
    const fromPlans = (message: Message) => message.from.kind === sender.kind && message.from.id === sender.id;
    const sameAcceptanceCard = (card: AcceptancePart, next: NewCard) =>
      card.title === next.title && card.body === next.body && card.by === next.by
      && isDeepStrictEqual(card.data, next.data) && isDeepStrictEqual(card.items, next.items);
    const cardPlan = (card: AcceptancePart) => typeof card.data?.plan === 'string' ? ledger.get(card.data.plan) : undefined;
    const acceptanceResult = (approved?: boolean, done = '验收通过，规划已结项') => ({ ok: true, text: approved ? done : '已退回，规划继续进行' });
    const useAcceptanceAnswer = ({ message, answer }: Answered) => {
      syncConsoleVersion();
      const card = acceptancePart(message)!;
      const located = cardPlan(card);
      const where = address.message(message.topicId, message.id);
      const applied = located?.plan.trail.some((step) => step.where === where && step.at === answer.at && step.by === answer.by
        && step.what === (answer.approved ? 'done' : 'continued'));
      if (applied) return acceptanceResult(answer.approved, card.data?.confirm === true ? '已确认结项' : undefined);
      const asked = located && acceptanceCard(located.topic, located.plan);
      if (!located || answer.by !== planOwnerOf(located.plan) || !asked || acceptancePlace(located.plan) !== where || !sameAcceptanceCard(card, asked)) {
        return { ok: false, text: '规划或验收环境已更新，请查看当前的结项验收' };
      }
      const { topic, plan } = located;
      const next: Plan = { ...plan, trail: [...plan.trail] };
      const step = { at: answer.at, by: answer.by, where };
      const confirm = asked.data?.confirm === true;
      for (const { id } of confirm ? [] : asked.items!) {
        const { items, item, receipt } = checkAcceptance(next.acceptance!, { id: id!, state: answer.approved ? 'passed' : 'failed', note: answer.text },
          { id: answer.by, owner: true }, running, answer.at);
        next.acceptance = items;
        next.trail.push({ ...step, what: 'checked', check: receipt, why: acceptanceLine(item) });
      }
      if (!confirm && answer.approved && unmet(next.acceptance, running).length) return { ok: false, text: '还有待验收项，请查看当前的结项验收' };
      const released = confirm && answer.approved ? unmet(next.acceptance, running).length : 0;
      delete next.waiting;
      if (answer.approved) next.state = 'done';
      const doneWhy = confirm ? (released ? `机主确认结项（放行 ${released} 项未通过验收项）` : '机主确认结项') : '机主验收通过';
      next.trail.push({ ...step, what: answer.approved ? 'done' : 'continued', why: answer.approved ? doneWhy : (answer.text?.trim() ? `${confirm ? '机主答复并交回' : '机主退回'}：${answer.text.trim()}` : confirm ? '机主交回负责人' : '机主退回验收') });
      replace(topic, plan, next);
      return acceptanceResult(answer.approved, confirm ? (released ? `已确认结项，放行 ${released} 项未通过验收项` : '已确认结项') : undefined);
    };
    const syncAcceptanceCard = (home: Topic, plan: Plan) => {
      const cards = ctx.when('cards');
      if (!cards) return;
      const owner = planOwnerOf(plan);
      const wanted = acceptanceCard(home, plan);
      const previous = cards.get(acceptancePlace(plan)?.split('/')[1] ?? '');
      const card = previous && fromPlans(previous) ? acceptancePart(previous) : undefined;
      // Finish an answer saved just before a reload interrupted delivery to the plan.
      if (previous && card?.state === 'answered' && card.answer && !card.outcome && wanted && sameAcceptanceCard(card, wanted)) {
        const outcome = useAcceptanceAnswer({ message: previous, card, answer: card.answer });
        if (outcome.ok) {
          cards.report(previous.id, { outcome, ...(card.by ? { tell: [card.by] } : {}) });
          return;
        }
      }
      if (card?.state === 'pending') {
        if (wanted && previous!.topicId === plan.at) {
          if (!sameAcceptanceCard(card, wanted)) cards.update(previous!.id, wanted);
          return;
        }
        const legacyConfirm = card.data?.confirm === true
          && plan.state === 'doing'
          && isMemberWaiting(plan.waiting)
          && plan.waiting.on === owner
          && plan.waiting.accept !== true
          && !hasPendingWaitCard(plan, owner);
        cards.close(
          previous!.id,
          legacyConfirm
            ? '规则已更新：中途等机主不再自动发「确认结项」卡，已清除旧等待并交回负责人'
            : '规划已更新，当前无需在这张卡上验收',
          { reason: 'superseded' },
        );
        if (legacyConfirm) {
          const reason = '旧规则自动发出的「确认结项」卡已关闭，请改发提问卡（ask_choice / 审批卡）并绑 where，或确认全部完成后显式传 waiting.accept: true 交验';
          const next: Plan = {
            ...plan,
            trail: [...plan.trail, {
              at: Date.now(), by: sender.id, what: 'continued',
              where: address.message(previous!.topicId, previous!.id),
              why: reason,
            }],
          };
          delete next.waiting;
          replace(home, plan, next);
          wakeAssigneeOnReturn(next, sender.id, reason);
          return;
        }
      }
      if (!wanted) return;
      const work = plan.at!;
      const reply = plan.trail.findLast((step) => (step.what === 'waiting' || step.what === 'started')
        && step.where?.startsWith(address.topic(work) + '/') && availableMessage(step.where))?.where?.split('/')[1];
      const replyMessage = reply ? messages.stored(reply) : undefined;
      const fromThread = replyMessage && replyMessage.topicId === work ? (replyMessage.thread ?? replyMessage.id) : undefined;
      const sent = cards.pending({ topicId: work, from: sender }).find((one) => acceptancePart(one)?.data?.plan === plan.id)
        ?? quietly(() => cards.send({ topicId: work, from: sender, to: [owner], card: wanted, ...(fromThread ? { fromThread } : {}) }));
      const where = address.message(work, sent.id);
      replace(home, plan, { ...plan, trail: [...plan.trail, { what: 'acceptanceAsked', by: sender.id, at: sent.createdAt, where }] });
    };
    const cardBooks = new Set<string>();
    let cardsQueued = false, cardsStopped = false, versionsRead = false;
    const queueAcceptanceCards = (ids: Iterable<string>) => {
      if (!versionsRead || cardsStopped || !ctx.when('cards')) return;
      for (const id of ids) cardBooks.add(id);
      if (cardsQueued) return;
      cardsQueued = true;
      queueMicrotask(() => {
        cardsQueued = false;
        if (cardsStopped) return;
        const books = [...cardBooks];
        cardBooks.clear();
        for (const id of books) {
          const home = topics.get(id);
          if (!home) continue;
          for (const plan of bookOf(home)) {
            if (!acceptancePlace(plan) && !(isMemberWaiting(plan.waiting) && plan.waiting.on === OWNER_ID)) continue;
            try { syncAcceptanceCard(home, plan); } catch (error) { ctx.runtime.onError('plans acceptance card ' + plan.id, error); }
          }
        }
      });
    };
    ctx.effect(() => {
      cardsStopped = true;
      stopConsoleWatcher();
      clearAllViewCaches();
    });
    ctx.on('plans.changed', ({ topicIds }) => {
      // The watcher lives exactly as long as a saved open console target: start it with the first, stop it with the last.
      if (consoleWatcher && !consoleNeeded()) {
        stopConsoleWatcher();
        if (CONSOLE_PLUGIN in running.plugins) {
          delete running.plugins[CONSOLE_PLUGIN];
          bumpRunning();
        }
      } else if (!consoleWatcher && consoleStarted && localConsoleAssets && consoleNeeded()) {
        ensureConsoleWatcher();
        void refreshConsoleAssetsAsync();
      }
      queueAcceptanceCards(topicIds);
    });
    ctx.on('topic.updated', ({ topic, tree, trashChanged }) => {
      if (!tree?.archiveDelta && !trashChanged?.length) return;
      const changed = trashChanged ?? [topic.id];
      const related = ledger.booksTouching(changed);
      queueAcceptanceCards([...changed, ...related]);
    });
    /** The topic that raised a plan knows what became of it: a change made from elsewhere leaves a line in its channel, which wakes nobody. */
    const tell = (home: Topic, caller: Caller, text: string, where?: string) => {
      if (caller.member && caller.topicId === home.id) return;
      const history = readerFor(who(caller));
      const id = where?.split('/')[1] ?? liveOf(caller)?.messageId;
      const source = id ? history.get(id) : undefined;
      if (id && !source) return;
      const floor = source?.thread ? history.get(source.thread) : source;
      if (source && !floor) return;
      const visibility = sharedVisibility([source?.visibility, floor?.visibility,
        source && source.topicId !== home.id ? topicAudience(ctx.runtime, source.topicId) : undefined], members.isLocal);
      quietly(() => messages.publish({ topicId: home.id, from: sender, content: text, threadable: false, visibility }));
    };
    // A message that names a plan (its id) is part of what happened to it, unless the trail points at that message already.
    ctx.on('message.appended', ({ message }) => {
      if (own) return;
      const named = new Set(message.content.match(/(?<!\/topic\/top_[a-z0-9]+\/plans\/)plan_[a-z0-9]+(?!\w)/g) ?? []);
      if (!named.size) return;
      const where = address.message(message.topicId, message.id);
      const byTopic = new Map<string, { topic: Topic; hits: Set<string> }>();
      const workTopics: (string | undefined)[] = [];
      for (const id of named) {
        const found = ledger.get(id);
        if (!found || found.plan.trail.some((step) => step.where === where)) continue;
        let bucket = byTopic.get(found.topic.id);
        if (!bucket) {
          bucket = { topic: found.topic, hits: new Set() };
          byTopic.set(found.topic.id, bucket);
        }
        bucket.hits.add(id);
        workTopics.push(found.plan.at);
      }
      if (!byTopic.size) return;
      const at = Date.now();
      const books: [Topic, Plan[]][] = [];
      for (const { topic, hits } of byTopic.values()) {
        const nextItems = bookOf(topic).map((plan) => hits.has(plan.id)
          ? { ...plan, trail: [...plan.trail, { at, by: message.from.id, what: 'mentioned' as const, where }] }
          : plan);
        books.push([topic, nextItems]);
      }
      if (books.length) save(books, workTopics);
    });

    ctx.on('resource.changed', (change) => {
      evictDocResource(change.resource);
      if (change.kind === 'moved') evictDocResource(change.nextResource);
      if (change.kind === 'updated') return;
      const books: [Topic, Plan[]][] = [];
      const affected = new Set<string>();
      for (const topic of topics.all()) {
        const items = topic.deletedAt === null ? bookOf(topic) : readBookFile(topic);
        let moved = false;
        const nextItems = items.map((plan) => {
          const doc = plan.from.doc;
          const matchesDoc = !!(doc && ctx.when('works')?.resourceWithin(doc.resource, change.resource));
          const matchesStatement = !!(plan.statement && ctx.when('works')?.resourceWithin(plan.statement, change.resource));
          if (!matchesDoc && !matchesStatement) return plan;
          affected.add(topic.id);
          if (plan.at) affected.add(plan.at);
          if (change.kind === 'moved' && matchesDoc && doc) {
            moved = true;
            return { ...plan, from: { ...plan.from, doc: { ...doc, resource: change.nextResource + doc.resource.slice(change.resource.length) } } };
          }
          return plan;
        });
        if (moved) books.push([topic, nextItems]);
      }
      if (books.length) save(books, [...affected]);
      else if (affected.size) {
        ctx.runtime.emit('plans.changed', { topicIds: [...affected] });
        syncPlans();
      }
    });

    function handoff(home: Topic, plan: Plan, caller: Caller, memberId?: string, from?: Sender, recipient?: string, note?: string) {
      const sources: string[] = [];
      if (plan.from.message) {
        const url = plan.from.message;
        sources.push(`${link(messageLabel(sourceMessage(plan.from)), url)}，消息编号 ${url.split('/')[1]}，用 message_get 读全文`);
      }
      if (plan.from.doc) {
        const doc = documentSource(plan.from.doc);
        sources.push(`${doc.url ? link(docLabel(doc), doc.url) : docLabel(doc)}，资源地址 ${plan.from.doc.resource}`);
      }
      // What earlier rounds already did on this plan: the new assignee reads them instead of redoing them.
      const startedBefore = plan.trail.findLast((step) => step.what === 'started' && (step.assignee || step.where));
      // Located the way the board jumps, with the owner's access; a link goes in only when the actual recipient
      // works in that topic and can read the message — when in doubt, no link.
      const working = plan.at ? topics.get(plan.at) : undefined;
      const follower = assigneeOf(plan) ?? plan.assignee ?? plan.trail.findLast(({ what }) => what === 'started')?.assignee;
      const now = startedBefore && working?.deletedAt === null ? currentPlace(plan, working, follower, OWNER_ID) : undefined;
      const progress = now && now.what !== 'started' ? now : undefined;
      const legible = (where?: string) => {
        if (!where) return false;
        const [chat, id] = where.split('/');
        if (!id) return false;
        // Named delivery: the recipient is known — the link goes in when they work there and can read it.
        if (recipient) return a2a.worksIn(chat!.slice(5), recipient) && !!messages.forMember(recipient).get(id);
        // Unnamed delivery goes to whoever A2A picks in the topic: only a message anyone there can read is linked —
        // the message carries no visibility restriction and its topic has no members list of its own.
        const message = messages.get(id);
        return !!message && visibleTo(message.visibility, null) && topicAudience(ctx.runtime, chat!.slice(5)) === undefined;
      };
      const followup = startedBefore
        ? `- 此前跟进：${startedBefore.assignee ? nameOf(startedBefore.assignee) : '未知成员'}${legible(startedBefore.where) ? `，最近交办 ${link('交办', startedBefore.where!)}` : ''}${progress?.where && legible(progress.where) ? `，最近进展 ${link('进展', progress.where)}` : ''}；先读原楼和最近交单再动手，避免重做。`
        : undefined;
      // Non-member dispatches (action cards, board actions, auto-start) speak as `plans` rather than impersonating
      // the owner so background work floors do not turn into owner-headed conversations. `threadable: true` keeps
      // replies in the handoff floor, and `answerTo` routes direct owner replies on the head straight to the assignee.
      const passed = !from && caller.member && members.channelFor(caller.member.id);
      const actualFrom: Sender = from ?? (caller.member && !passed ? { kind: 'member', id: caller.member.id } : sender);
      const pluginHandoff = actualFrom.kind === 'member' && actualFrom.id === sender.id;
      const targets = pluginHandoff ? (memberId ? [memberId] : []) : memberId ? [memberId] : undefined;
      return {
        from: actualFrom,
        ...(pluginHandoff ? { threadable: true } : {}),
        ...(targets !== undefined ? { targets, requireRecipient: true } : {}),
        ...(pluginHandoff && memberId ? { parts: [{ type: 'text' as const, text: '', answerTo: memberId }] } : {}),
        ...(caller.member && !passed ? { fromTopic: caller.topicId! } : {}),
        content: [
          `开始做一条规划：「${plan.title}」（${plan.id}）`,
          ...(passed ? [`- 交办人：${toldOf(who(caller))}`] : []),
          `- 它记在主题「${pathText(home.id)}」（${home.id}）里。`,
          ...(followup ? [followup] : []),
          ...(note?.trim() ? [`- 补充说明：${note.trim()}`] : []),
          ...(plan.description ? [`- 任务：${plan.description}`] : []),
          ...(plan.trigger ? [`- 触发条件：${plan.trigger}`] : []),
          ...(plan.dependencies ? [`- 依赖：${plan.dependencies}`] : []),
          `- 出处：${sources.join('；')}`,
          ...(plan.statement ? [`- 临时验收声明：${plan.statement}`] : []),
          ...(unmet(plan.acceptance, running).length ? [`- 验收项（全部通过才能标 done，结果用 plan_set 的 check 记录）：`, ...unmet(plan.acceptance, running).map((item) => `  - ${acceptanceLine(item, running)}`)] : []),
          `- 等别人复核或答复时用 plan_set 的 waiting: { on, why } 声明，恢复时填 waiting: null；中途需机主确认或做选择时，自行发 ask_choice / 审批卡并用 where 绑到该卡（职责仍在负责人，不发结项卡）；仅交付全部完成、前后一致且无待机主选择事项时，才传 waiting: { on, why, accept: true } 交验结项（仅剩结构化机主验收项时自动发验收卡）。`,
          `- 合入或上线验收后，用 plan_set 回写同一条 #${planAddress(plan)} 为 done，where 填验收回执消息编号。先不做就改回 later 并写原因；放弃用 dropped 写原因。`,
        ].join('\n'),
      };
    }

    function assign(plan: Plan, target: Topic, caller: Caller, delivery?: ReturnType<typeof handoff>, stamp?: Pick<Step, 'by' | 'why'>) {
      active(target);
      // A member can take it on in its current topic, or explicitly hand it to another member there.
      const self = !!caller.member && target.id === caller.topicId && !delivery?.targets;
      let sent: ReturnType<typeof a2a.send> | undefined;
      try {
        sent = delivery && !self ? quietly(() => a2a.send({ topicId: target.id, ...delivery })) : undefined;
      } catch (error) {
        dropReceipt(plan.id);
        throw error;
      }
      const where = sent ? address.message(target.id, sent.message.id) : self ? decidedAt(undefined, caller) : undefined;
      const assignee = sent?.targets.find((id) => takesWork(id, target.id)) ?? (self ? caller.member!.id : undefined);
      if (!assignee) {
        dropReceipt(plan.id);
        throw new HttpError(400, '进入进行中需要明确负责成员（请指定承接成员或由承接成员本人接手）');
      }
      plan.state = 'doing';
      plan.at = target.id;
      plan.assignee = assignee;
      delete plan.waiting;
      const step: Step = { at: Date.now(), by: who(caller), what: 'started', ...(where ? { where } : {}), assignee, ...stamp };
      plan.trail.push(step);
      if (sent) {
        try {
          writeReceipts([...receipts().filter((item) => item.plan !== plan.id), { plan: plan.id, since: step.at, at: target.id, step }]);
        } catch (error) {
          ctx.runtime.onError('plans start receipt ' + plan.id, error);   // the intent stays: the handoff is found from it
        }
      } else dropReceipt(plan.id);
      return { where, woke: (sent?.targets ?? []).map(nameOf) };
    }

    const liveVisibilityOf = (caller: Caller) => {
      const live = liveOf(caller);
      return live ? messages.storedRouting(live.messageId)?.visibility : undefined;
    };
    /** Single-source local agent resolution before sending a plan handoff into an existing topic. */
    const resolveExistingTarget = (target: Topic, caller: Caller, memberId?: string, onError?: () => void): string | undefined => {
      try {
        active(target);
        checkAssignee(memberId, target);
      } catch (error) {
        onError?.();
        throw error;
      }
      if (memberId) return memberId;
      if (caller.member && target.id === caller.topicId) return undefined;
      const visibility = liveVisibilityOf(caller);
      if (target.routing?.mode === 'fix') {
        const fixed = a2a.handoffRecipient(target.id, { kind: 'agent', visibility });
        if (!fixed) {
          onError?.();
          throw new Error(fixedElsewhere(target));
        }
        return fixed;
      }
      const resolved = a2a.handoffRecipient(target.id, {
        kind: 'agent', visibility, ...(caller.member ? { fallback: caller.member.id } : {}),
      });
      if (!resolved) {
        onError?.();
        throw new HttpError(409, '没有可见且能接收此消息的成员。请指定可在该主题接手的成员。');
      }
      return resolved;
    };

    function launch(home: Topic, plan: Plan, caller: Caller, options: StartOptions, from?: Sender, stamp?: Pick<Step, 'by' | 'why'>, note?: string) {
      // Already handed off, not yet recorded: record that handoff instead of sending another.
      const sent = pendingStart(plan);
      const recorded = sent && topics.get(sent.at);
      if (sent && recorded) {
        if (recordStart(plan, sent)) return { target: recorded, created: false, where: sent.step.where, woke: [] as string[] };
        // A later decision outranks the old handoff: it joins the record, and this start goes ahead.
      }
      if (options.topic && options.parent) throw new Error('topic 与 parent 只能选一个');
      // The arrangement fills what this start leaves open. Its member always does. A title asks for a new topic, under the
      // arranged parent if there is one; a named topic or parent replaces the arranged destination.
      const preset = plan.dispatch;
      const existing = options.topic || (options.parent || options.title ? undefined : preset?.topic);
      const memberId = options.member || preset?.member;
      const parentId = options.parent ?? (options.topic ? undefined : preset?.parent);
      // The intent goes down before anything is created or sent: where it goes and why. If it cannot be written, nothing goes out.
      writeReceipts([...receipts().filter((item) => item.plan !== plan.id), {
        plan: plan.id, since: Date.now(), ...(existing ? { topic: existing } : { parent: parentId ?? home.id }), ...(stamp ? { stamp } : {}),
      }]);
      if (existing) {
        const target = need(existing);
        const resolved = resolveExistingTarget(target, caller, memberId, () => dropReceipt(plan.id));
        const delivery = resolved ? handoff(home, plan, caller, resolved, from, memberId, note) : undefined;
        return { target, created: false, ...assign(plan, target, caller, delivery, stamp) };
      }
      const parent = parentId ? active(need(parentId)) : home;
      if (caller.member && members.channelFor(caller.member.id)) entry.prepare('topics.create', { parentId: parent.id, title: plan.title }, caller);
      checkAssignee(memberId);
      const visibility = liveVisibilityOf(caller);
      // Nobody named: the member the parent is fixed to, or the global default. A parent fixed to an outside member or to
      // its channel names nobody who can take the work here.
      if (!memberId && !caller.member && parent.routing?.mode === 'fix' && !a2a.handoffRecipient(parent, { kind: 'agent', visibility })) {
        dropReceipt(plan.id);
        throw new Error(fixedElsewhere(parent));
      }
      const lead = memberId || caller.member?.id || a2a.handoffRecipient(parent, { kind: 'agent', visibility });
      const delivery = handoff(home, plan, caller, lead, from, memberId, note);
      try {
        a2a.checkNewTopicSend(delivery, lead);
      } catch (error) {
        dropReceipt(plan.id);
        throw error;
      }
      const target = topics.create({
        title: options.title?.trim() || plan.title,
        parentId: parent.id,
        summary: `承接规划 ${planLink(plan)}。`,
      }, caller.member?.id);
      return { target, created: true, ...assign(plan, target, caller, delivery, stamp) };
    }

    // ── what can be asked ─────────────────────────────────────────────────
    const CROSS_TOPIC_HANDOFF_HINT = '已在目标主题触发新回合，本轮完成必要交接后请直接收尾，勿轮询目标主题。';
    const crossTopicHandoffs = new WeakSet<object>();
    ctx.effect(entry.group('plans', '规划：各主题延后要做的事和当轮接下的明确改动，每条带出处、状态和承接主题'));
    const op = (decl: Op) => ctx.effect(entry.op(decl));
    op({
      name: 'plans.note',
      about: `记一条规划，默认记在当前主题，出处取本轮所回消息。${WHEN}`,
      input: object({
        ...detailFields, dispatch: dispatchField,
        state: { type: 'string', enum: ['later', 'doing'], description: '默认 later，当轮开工传 doing' },
        at: { type: 'string', description: '开工时的承接主题，省略按执行安排或当前主题' },
        topic: { type: 'string', description: '记在哪个主题里' },
        title: { type: 'string', description: '一句话：要做的是什么' },
        message: { type: 'string', description: '出处消息编号（msg_…）；成员不填取本轮所回' },
        doc: docField,
        acceptance: { ...acceptanceInput, type: 'array' },
        statement: { type: 'string', description: '临时验收声明的主题资源地址（tmp/ 下），空字符串清除' },
      }, ['topic', 'title']),
      output: planOutput, sdk: true,
      http: ['POST', '/api/topics/:topic/plans'], agent: true, topic: 'topic', tool: { server: 'plans', name: 'plan_note', plugin: 'plans', eager: true },
      run(args: Details & { topic: string; title: string; message?: string; doc?: DocumentSource; state?: 'later' | 'doing'; at?: string; dispatch?: Dispatch;
        acceptance?: Pick<Acceptance, 'entry' | 'action' | 'result' | 'by' | 'target'>[]; statement?: string }, caller) {
        const topic = need(args.topic);
        const title = args.title.trim();
        if (!title) throw new Error('要有一句话的标题');
        const plan: Plan = { id: newId('plan'), title, from: sourceOf(args, caller), state: 'later', trail: [{ at: Date.now(), by: who(caller), what: 'noted' }] };
        if (hasConsoleTarget(args.acceptance)) syncConsoleVersion(true);
        if (args.acceptance?.length) plan.acceptance = withAcceptance([], args.acceptance, () => newId('acc'), running).items;
        if (args.doc?.resource) evictDocResource(args.doc.resource);
        if (args.statement?.trim()) {
          plan.statement = checkedStatement(args.statement);
          evictDocResource(plan.statement);
        }
        editDetails(plan, args);
        editPrerequisites(plan, args);
        if (args.dispatch) plan.dispatch = checkedDispatch(args.dispatch);
        if (args.at && args.state !== 'doing') throw new Error('只有在做的规划可以交办');
        let woke: string[] = [];
        if (args.state === 'doing' && plan.dispatch) {
          woke = launch(topic, plan, caller, { topic: args.at, member: plan.dispatch.member }).woke;
        } else if (args.state === 'doing') {
          const target = need(args.at ?? caller.topicId ?? topic.id);
          const resolved = resolveExistingTarget(target, caller);
          woke = assign(plan, target, caller, resolved ? handoff(topic, plan, caller, resolved) : undefined).woke;
        }
        save([[topic, [...bookOf(topic), plan]]], [plan.at]);
        const result = view(topic, plan, undefined, who(caller));
        if (caller.member && plan.at && plan.at !== caller.topicId && woke.length > 0) crossTopicHandoffs.add(result);
        return result;
      },
      text: (plan: View) => `记下了：「${plan.title}」，编号 ${plan.id}，在主题「${pathText(plan.topicId)}」里。${crossTopicHandoffs.has(plan) ? CROSS_TOPIC_HANDOFF_HINT : ''}`,
    });
    let progressTracker: ProgressTracker | undefined;
    const signalsForView = (home: Topic, plan: Plan, viewer: string, read?: ReturnType<typeof planProgress>) => {
      if (planArchived(topics, home, plan)) return undefined;
      if (read) return read(plan).signals;
      return progressTracker?.signalsFor(plan);
    };
    const listPlans = (
      { topic, state, closed, summary }: { topic?: string; state?: Plan['state']; closed?: boolean; summary?: boolean },
      viewer: string,
    ): View[] => {
      const closedOnly = state !== undefined && !OPEN.includes(state);
      if (!topic && (closed || closedOnly)) throw new HttpError(400, '列出已了结的规划要带 topic；跨主题用 plans.history 分页读取');
      const useTracker = viewer === OWNER_ID && !!progressTracker;
      if (useTracker && !closedOnly) progressTracker!.flush();
      const pool = topic ? ledger.forTopic(topic) : ledger.openEntries();
      const filtered = pool
        .filter(({ topic: home, plan }) => (!topic || home.id === topic || plan.at === topic)
          && (state ? plan.state === state : closed || OPEN.includes(plan.state)))
        .sort((a, b) => order(a.plan, b.plan));
      let read: ReturnType<typeof planProgress> | undefined;
      if (!closedOnly && (!useTracker || !progressTracker!.initialized())) {
        const openPlans = filtered
          .filter(({ topic: home, plan }) => OPEN.includes(plan.state) && !planArchived(topics, home, plan))
          .map(({ plan }) => plan);
        if (openPlans.length) read = planProgress(ctx, openPlans, attentionMs, Date.now(), viewer, {
          doneIds: ledger.doneIds(), actionIndex, startedAt: progressTracker?.startedAt ?? 0,
          isOwnerAcceptance, hasPendingWaitCard: (p) => hasPendingWaitCard(p, planOwnerOf(p)),
        });
      }
      const opts = summary ? { summary: true } : {};
      try {
        return filtered.map(({ topic: home, plan }) => view(home, plan, signalsForView(home, plan, viewer, read), viewer, opts));
      } finally {
        read?.close();
      }
    };
    /* The open plans only: what has been closed grows without end and is read a page at a time (plans.history). */
    const pushed = ctx.get('push').collection('plans', {
      list: () => listPlans({ summary: true }, OWNER_ID),
      key: (item) => item.id,
    });
    syncPlans = () => pushed.sync();
    op({
      name: 'plans.list',
      about: '列出规划的标题、状态、归属、出处和承接主题。不带参数只列未了结项，已了结的要带 topic，跨主题用 host_invoke 调 plans.history。用 host_invoke 调 plans.get，传 id 可读单条详情。',
      input: object({
        topic: { type: 'string', description: '只要这个主题提的和在这个主题里做的' },
        state: { type: 'string', enum: Object.keys(LABEL), description: 'later 记着 / doing 在做 / done 做完 / dropped 不做了，后两个要带 topic' },
        closed: { type: 'boolean', description: 'true：做完的和不做了的也要，须带 topic' },
        summary: { type: 'boolean', projection: true, description: 'true：仅返回看板摘要字段（精简经过、省去详细正文），展开或编辑时按单条接口读全文' },
      }),
      output: array(planOutput), sdk: true,
      http: ['GET', '/api/plans'], agent: true, topic: 'topic', reach: 'any', named: true, tool: { server: 'plans', name: 'plan_list', plugin: 'plans', eager: true },
      run(args: { topic?: string; state?: Plan['state']; closed?: boolean; summary?: boolean }, caller) {
        return listPlans(args, who(caller));
      },
      text(list: View[]) {
        const groups = new Map<string, View[]>();
        for (const plan of list) groups.set(plan.topicId, [...(groups.get(plan.topicId) ?? []), plan]);
        const activity = { advancing: '推进中', waiting: '等回应', stalled: '停滞', blocked: '受阻' };
        const describe = (plan: View) => {
          const status = plan.activity;
          return [
            `- [${LABEL[plan.state]}] ${plan.title}（${plan.id}）`,
            plan.pinned ? '置顶' : '',
            placeText(plan) ? `在${placeText(plan)}` : '',
            plan.assignee ? `${nameOf(plan.assignee)} 跟进` : '',
            plan.ready ? '依赖就绪' : '', plan.due ? '已到期' : '',
            plan.prerequisites.length ? '前置：' + plan.prerequisites.map(namedPlan).join('、') : '',
            status && status.kind !== 'waiting' && status.reason !== 'declared' && status.reason !== 'external' ? activity[status.kind] + (status.detail ? `（${status.detail}）` : '') : '',
            plan.waiting
              ? (isExternalWaiting(plan.waiting)
                ? `等外部条件（${plan.waiting.check.label || plan.waiting.check.op}）：${plan.waiting.why}${plan.waiting.until ? `（预计 ${new Date(plan.waiting.until).toLocaleString()}）` : ''}`
                : `等 ${toldOf(plan.waiting.on)}：${plan.waiting.why}${plan.waiting.until ? `（预计 ${new Date(plan.waiting.until).toLocaleString()}）` : ''}`)
              : '',
            status?.kind === 'stalled' && ['idle', 'unstarted'].includes(status.reason) ? '无人推进' : '',
            status?.reason === 'busy' ? '正忙于本主题其他回合' : '',
            status?.reason === 'unstarted' ? '登记在做后没有新的工作' : '',
            sourceText(plan) && `出处：${plan.from.message ? `#${plan.from.message} ` : ''}${sourceText(plan)}${plan.from.doc ? `（${plan.from.doc.resource}）` : ''}`,
          ].filter(Boolean).join(' · ');
        };
        return [...groups].map(([topicId, plans]) => [
          `「${pathText(topicId)}」（${topicId}）`,
          ...plans.map(describe),
        ].join('\n')).join('\n\n') || '（没有）';
      },
    });
    op({
      name: 'plans.history', topic: 'topic', reach: 'any', named: true,
      targets: ({ topic, lineage }) => !topic ? [] : lineage ? topics.path(topic).map(({ id }) => id) : [topic],
      about: '分页列出已了结的规划（做完、不做了），最近了结的在前，每条是摘要，正文用 plans.get 读。total 是符合条件的总数，nextCursor 传给 before 续读下一页。',
      input: object({
        topic: { type: 'string', description: '只要这个主题提的和在这个主题里做的，省略时不限主题' },
        lineage: { type: 'boolean', description: 'true：连同它的各级上级主题' },
        state: { type: 'string', enum: ['done', 'dropped'], description: '只要做完的或不做了的' },
        q: { type: 'string', description: '按标题、出处或主题路径查找' },
        limit: { type: 'integer', minimum: 1, maximum: HISTORY_LIMIT, description: `每页条数，默认 ${HISTORY_PAGE}，上限 ${HISTORY_LIMIT}` },
        before: { type: 'string', description: '上一页的 nextCursor' },
      }),
      output: object({ items: array(planOutput), total: numberValue, nextCursor: stringValue }, ['items', 'total']), sdk: true,
      http: ['GET', '/api/plans/history'], agent: true,
      run({ topic, lineage, state, q, limit = HISTORY_PAGE, before }: {
        topic?: string; lineage?: boolean; state?: 'done' | 'dropped'; q?: string; limit?: number; before?: string;
      }, caller) {
        const viewer = who(caller);
        const cursor = before === undefined ? undefined : /^(\d+)_(plan_\w+)$/.exec(before);
        if (limit < 1 || limit > HISTORY_LIMIT) throw new HttpError(400, `每页条数须在 1 到 ${HISTORY_LIMIT} 之间`);
        if (cursor === null) throw new HttpError(400, '续读位置 before 请原样填上一页的 nextCursor');
        const places = topic === undefined ? undefined : new Set(lineage ? topics.path(topic).map(({ id }) => id) : [topic]);
        const words = q?.trim().toLowerCase();
        const row = (home: Topic, plan: Plan) => view(home, plan, undefined, viewer, { summary: true });
        const found = ledger.all()
          .filter(({ topic: home, plan }) => !OPEN.includes(plan.state) && (!state || plan.state === state)
            && (!places || places.has(home.id) || (!!plan.at && places.has(plan.at)))
            // What the source says is read as the reader may see it, and only when the plan's own words do not match.
            && (!words || [() => plan.title, () => pathText(home.id), () => sourceText(row(home, plan))].some((text) => text().toLowerCase().includes(words))))
          // The time it was closed does not change while it stays closed, so neither does the place a page ends at.
          .map((entry) => ({ ...entry, at: closedAt(entry.plan) }))
          .sort((a, b) => b.at - a.at || (a.plan.id < b.plan.id ? 1 : -1));
        const from = cursor ? found.findIndex(({ at, plan }) => at < Number(cursor[1]) || (at === Number(cursor[1]) && plan.id < cursor[2]!)) : 0;
        const page = from < 0 ? [] : found.slice(from, from + limit), last = page.at(-1);
        return {
          items: page.map(({ topic: home, plan }) => row(home, plan)),
          total: found.length,
          ...(last && from + limit < found.length ? { nextCursor: `${last.at}_${last.plan.id}` } : {}),
        };
      },
    });
    op({
      name: 'plans.lineage', scope: 'host',
      about: '列出有前置关系的规划（含已了结的），每条只带标题、状态、主题、出处和前置编号，用来画谱系图。',
      output: array(object(Object.fromEntries(lineageFields.map((key) => [key, planFields[key]])), ['id', 'title', 'state', 'topicId', 'prerequisites'])),
      http: ['GET', '/api/plans/lineage'],
      run(_args: unknown, caller) {
        const viewer = who(caller), linked = new Set<string>();
        for (const [id, plan] of ledger.planMap()) {
          for (const ref of planRefs(plan.dependencies ?? '')) if (ledger.get(ref)) linked.add(id).add(ref);
        }
        return [...linked].flatMap((id) => {
          const hit = ledger.get(id);
          if (!hit) return [];
          const shown = viewOf(hit.topic, hit.plan, undefined, viewer, { summary: true });
          return [Object.fromEntries(lineageFields.flatMap((key) => shown[key] === undefined ? [] : [[key, shown[key]]]))];
        });
      },
    });
    op({
      name: 'plans.get',
      about: '按编号读取规划正文、完整经过与验收清单。出处、验收资料与核验备注按读者可见范围返回，归档后仍可读。',
      input: object({ id: { type: 'string', description: '规划的编号（plan_…）' } }, ['id']),
      output: planOutput, sdk: true,
      http: ['GET', '/api/plans/:id'], agent: true, targets: ({ id }) => [find(id).topic.id], reach: 'any',
      run({ id }: { id: string }, caller) {
        const viewer = who(caller);
        const initial = find(id);
        const useTracker = viewer === OWNER_ID && !!progressTracker;
        if (useTracker && OPEN.includes(initial.plan.state)) progressTracker!.flush();
        const { topic: home, plan } = useTracker && OPEN.includes(initial.plan.state) ? find(id) : initial;
        const isOpen = OPEN.includes(plan.state);
        let signals: PlanSignals | undefined;
        if (isOpen && !planArchived(topics, home, plan)) {
          if (useTracker && progressTracker!.initialized()) {
            signals = progressTracker!.signalsFor(plan);
          } else {
            const read = planProgress(ctx, [plan], attentionMs, Date.now(), viewer, {
              doneIds: ledger.doneIds(), actionIndex, startedAt: progressTracker?.startedAt ?? 0,
              isOwnerAcceptance, hasPendingWaitCard: (p) => hasPendingWaitCard(p, planOwnerOf(p)),
            });
            try {
              signals = read(plan).signals;
            } finally {
              read.close();
            }
          }
        }
        return view(home, plan, signals, viewer);
      },
    });
    const externalCheckSchedule = new Map<string, { seq: number; nextAt: number; failures: number; inFlight: boolean }>();
    let externalCheckTimer: NodeJS.Timeout | undefined;
    let externalCheckStopped = false;
    const seedExternalCheck = (planId: string, seq: number, delayMs: number) => {
      externalCheckSchedule.set(planId, { seq, nextAt: Date.now() + delayMs, failures: 0, inFlight: false });
    };
    const clearWaitingForCard = (where: string, at: number, by: string, why: string, wakeText?: string, checkSince = false) => {
      for (const { topic: home, plan } of ledger.openEntries()) {
        if (plan.state !== 'doing' || !plan.waiting || plan.waiting.where !== where) continue;
        if ((checkSince && at < plan.waiting.since) || planArchived(topics, home, plan)) continue;
        const next: Plan = { ...plan, trail: [...plan.trail, { what: 'continued', at, by, where, why }] };
        delete next.waiting;
        replace(home, plan, next);
        wakeAssigneeOnReturn(next, by, wakeText);
      }
    };
    ctx.on('message.changed', ({ message }) => {
      const card = message.parts.find((part): part is AcceptancePart => part.type === 'card' && part.kind !== ACCEPTANCE_CARD && part.kind !== ACTION_CARD);
      if (!card || card.state !== 'answered' || !card.answer) return;
      // An approved request goes on being carried out after the answer: the wait ends with its outcome, not before.
      const carriedOut = card.kind === 'approval' && card.answer.approved;
      if (carriedOut && !card.outcome) return;
      const text = card.answer.text?.trim();
      clearWaitingForCard(address.message(message.topicId, message.id), carriedOut ? Date.now() : card.answer.at, card.answer.by, text ? `卡片已作答：${text}` : '卡片已作答', card.answer.text, true);
    });
    ctx.on('card.closed', ({ message, note, reason }) => {
      if (fromPlans(message)) return;
      const detail = note?.trim() || (reason ? `原因：${reason}` : '');
      const why = detail ? `绑定的卡片已关闭（${detail}），交回负责人继续推进` : '绑定的卡片已关闭，交回负责人继续推进';
      clearWaitingForCard(address.message(message.topicId, message.id), Date.now(), sender.id, why, why);
    });
    type PlanSetArgs = Details & {
      id: string; state?: Plan['state']; at?: string; member?: string; why?: string; where?: string;
      title?: string; pinned?: boolean; topic?: string; message?: string; doc?: DocumentSource | null; dispatch?: Dispatch | null;
      waiting?: { on?: string; accept?: boolean; check?: ExternalCheckInput; why: string; until?: string } | null;
      acceptance?: Pick<Acceptance, 'entry' | 'action' | 'result' | 'by' | 'target'>[] | null;
      check?: { id: string; state: Acceptance['state']; evidence?: string[]; note?: string; on?: AcceptanceEnv };
      statement?: string;
    };
    async function runPlanSet(args: PlanSetArgs, caller: Caller, opts?: { redeliver?: boolean }): Promise<View> {
        // Pre-validate and run initial probe for external condition waits before mutating state.
        let probedExternal: { spec: ExternalCheckSpec; why: string; until?: number } | undefined;
        if (args.waiting && args.waiting.check !== undefined) {
          if (args.waiting.on !== undefined) {
            throw new HttpError(400, '声明等待时 on（成员/机主）与 check（外部条件）只能二选一');
          }
          if (args.waiting.accept !== undefined) {
            throw new HttpError(400, '等待外部条件时不能设置 accept');
          }
          const pre = find(args.id);
          const prePlan = pre.plan;
          const preActor = who(caller);
          const preAssignee = assigneeOf(prePlan);
          if (preActor !== OWNER_ID && preActor !== preAssignee
            && !(isMemberWaiting(prePlan.waiting) && preActor === prePlan.waiting.on)
            && !(caller.member && caller.topicId === prePlan.at)) {
            throw new HttpError(403, '由负责成员、当前处理人或在承接主题里工作的成员声明或清除卡点');
          }
          const preState = args.state ?? prePlan.state;
          const preReassigned = (args.at && (args.at !== prePlan.at || (args.dispatch !== undefined && args.dispatch?.member !== prePlan.dispatch?.member)))
            || (args.member && args.member !== preAssignee);
          if (prePlan.state !== 'doing' || preState !== 'doing' || preReassigned) {
            throw new HttpError(409, '请在承接规划后声明卡点');
          }
          const waitWhy = args.waiting.why.trim();
          if (!waitWhy) throw new HttpError(400, '请填写等待外部条件的原因');
          const rawUntil = args.waiting.until?.trim();
          const until = rawUntil ? parseIsoTime(rawUntil) : undefined;
          if (rawUntil && until === undefined) throw new HttpError(400, '等待到期时间请填写有效的 ISO 日期时间');
          const work = active(need(prePlan.at));
          const { spec } = parseExternalCheck(ctx, args.waiting.check, work.id, caller, preActor);
          if (args.acceptance === undefined && (spec.onMet ?? 'done') === 'done') {
            if (hasConsoleTarget(prePlan.acceptance)) syncConsoleVersion(true);
            const openPre = unmet(prePlan.acceptance, running);
            if (openPre.length) {
              throw new HttpError(409, '规划仍有未通过的验收项，不能设为外部条件满足后自动结项；请先通过验收项，或将 onMet 设为 "wake" 在条件满足后唤醒负责人继续验收');
            }
          }
          let probe: Awaited<ReturnType<typeof runExternalCheckOp>>;
          try {
            probe = await runExternalCheckOp(ctx, spec, work.id);
          } catch (error) {
            if (error instanceof HttpError) throw error;
            throw new HttpError(400, `外部条件初检失败（${spec.op}）：${formatCheckError(error)}`);
          }
          if (probe.met) {
            throw new HttpError(409, '外部条件当前已满足，无需进入等待，请直接结项或继续推进');
          }
          if (probe.failed) {
            throw new HttpError(409, '外部条件当前已命中失败/中止条件，无法绑定等待');
          }
          probedExternal = {
            spec: { ...spec, ...(probe.url ? { url: probe.url } : {}) },
            why: waitWhy,
            ...(until !== undefined ? { until } : {}),
          };
        }
        let found = find(args.id);
        if ((hasConsoleTarget(args.acceptance ?? undefined) || hasConsoleTarget(found.plan.acceptance)) && syncConsoleVersion(true)) {
          found = find(args.id);
        }
        const { topic: home, plan } = found;
        const step = { at: Date.now(), by: who(caller) };
        const next: Plan = { ...plan, trail: [...plan.trail] };
        const said: string[] = [];
        if (args.acceptance !== undefined) {
          if (plan.state === 'done' || plan.state === 'dropped') throw new HttpError(409, '规划已了结；要改验收清单，先改回记着或在做');
          const { items, changed } = args.acceptance ? withAcceptance(plan.acceptance, args.acceptance, () => newId('acc'), running) : { items: [], changed: [] };
          const follower = step.by !== OWNER_ID && step.by === assigneeOf(plan);
          guardOwnerItems(plan.acceptance, items, { owner: step.by === OWNER_ID, follower });
          if (items.length) next.acceptance = items;
          else delete next.acceptance;
          // A changed criterion is checked again: the trail says which and that it went back to pending.
          for (const item of changed) next.trail.push({ ...step, what: 'checked', why: `改了标准，退回待验：${acceptanceLine(item)}` });
          // The follower dropping owner items is allowed while they are unpassed, and the trail says who dropped which.
          if (follower) {
            for (const item of (plan.acceptance ?? []).filter((one) => one.by === 'owner' && !items.some((kept) => kept.id === one.id))) {
              next.trail.push({ ...step, what: 'checked', why: `删除验收项：${acceptanceLine(item)}` });
            }
          }
        }
        if (args.statement !== undefined) {
          if (args.statement.trim()) {
            next.statement = checkedStatement(args.statement);
            evictDocResource(next.statement);
          } else delete next.statement;
        }
        if (args.check) {
          if (plan.state === 'done' || plan.state === 'dropped') throw new HttpError(409, '规划已了结；要重新验收，先改回记着或在做');
          const { items, item, receipt } = checkAcceptance(next.acceptance ?? [], args.check,
            { id: step.by, owner: step.by === OWNER_ID, assignee: assigneeOf(plan) }, running, step.at);
          next.acceptance = items;
          const where = decidedAt(args.where, caller);
          next.trail.push({ ...step, what: 'checked', check: receipt, why: acceptanceLine(item) + (item.checked?.note ? `：${item.checked.note}` : ''), ...(where ? { where } : {}) });
        }
        editDetails(next, args);
        editPrerequisites(next, args, plan);
        if (args.dispatch !== undefined) {
          if (args.dispatch === null) delete next.dispatch;
          else next.dispatch = checkedDispatch(args.dispatch);
        }
        if (args.message !== undefined) {
          const message = messageAt(args.message);
          if (message !== plan.from.message) {
            if (plan.from.message && !noted(plan).where && !plan.trail.some((step) => step.what === 'sourceCorrected')) {
              next.trail[0] = { ...noted(plan), where: plan.from.message };
            }
            next.from = { ...plan.from, message };
            next.trail.push({ ...step, what: 'sourceCorrected', where: message });
          }
        }
        if (args.doc !== undefined) {
          next.from = { ...next.from };
          if (args.doc) {
            next.from.doc = checkedDoc(args.doc);
            evictDocResource(next.from.doc.resource);
          } else delete next.from.doc;
          if (!next.from.message && !next.from.doc) throw new HttpError(400, '规划需要有消息或文档出处');
        }
        const title = args.title?.trim();
        if (title === '') throw new Error('要有一句话的标题');
        if (title && title !== plan.title) {
          next.title = title;
          said.push(`改名为「${title}」`);
        }
        if (args.pinned !== undefined) {
          if (args.pinned) next.pinned = true;
          else delete next.pinned;
        }
        const why = args.why?.trim();
        const target = args.topic && args.topic !== home.id ? need(args.topic) : home;
        const state = args.state ?? plan.state;
        if (args.at && state !== 'doing') throw new Error('只有在做的规划可以交办');
        if (args.member && (plan.state !== 'doing' || state !== 'doing')) {
          throw new HttpError(409, '只有进行中的规划可以转派成员');
        }
        if (state === 'dropped' && state !== plan.state && !why) throw new Error('请写下不做这条规划的原因');
        const open = state === 'done' && state !== plan.state ? unmet(next.acceptance, running) : [];
        if (open.length && step.by !== OWNER_ID) {
          throw new HttpError(409, `还有验收项没在目标当前运行的版本上通过，不能标做完：\n${open.map((item) => acceptanceLine(item, running)).join('\n')}`);
        }
        const decision = decidedAt(args.where, caller);
        // Never bind a waiting declaration to an unpublished live turn placeholder that NO_REPLY would discard.
        const explicitWaitWhere = args.where ? messageAt(args.where, who(caller)) : undefined;
        let where: string | undefined;
        let checkWaitQuota: { id: string; on: string; since: number } | undefined;
        let seededCheck: { id: string; seq: number; delayMs: number } | undefined;
        let wakeReturnedAssignee = false;
        const previousAssignee = assigneeOf(plan);
        const redelivering = !!opts?.redeliver;
        const reassigned = (args.at && (args.at !== plan.at || next.dispatch?.member !== plan.dispatch?.member))
          || (args.member && args.member !== previousAssignee)
          || redelivering;
        if (args.waiting !== undefined) {
          const assignee = assigneeOf(plan);
          // The owner, the assignee, the current handler, or a member working in the plan's topic may update waiting.
          if (step.by !== OWNER_ID && step.by !== assignee
            && !(isMemberWaiting(plan.waiting) && step.by === plan.waiting.on)
            && !(caller.member && caller.topicId === plan.at)) {
            throw new HttpError(403, '由负责成员、当前处理人或在承接主题里工作的成员声明或清除卡点');
          }
          if (args.waiting) {
            if (plan.state !== 'doing' || state !== 'doing' || reassigned) throw new HttpError(409, '请在承接规划后声明卡点');
            if (probedExternal) {
              if ((probedExternal.spec.onMet ?? 'done') === 'done' && unmet(next.acceptance, running).length) {
                throw new HttpError(409, '规划仍有未通过的验收项，不能设为外部条件满足后自动结项；请先通过验收项，或将 onMet 设为 "wake" 在条件满足后唤醒负责人继续验收');
              }
              const { spec, why: waitWhy, until } = probedExternal;
              const rawUntil = args.waiting.until?.trim();
              const sameWait = isExternalWaiting(plan.waiting)
                && isDeepStrictEqual(plan.waiting.check, spec)
                && plan.waiting.why === waitWhy;
              if (!sameWait) {
                const seq = (plan.waitSeq ?? 0) + 1;
                next.waitSeq = seq;
                next.waiting = {
                  check: spec, why: waitWhy, since: step.at, seq,
                  ...(until !== undefined ? { until } : {}),
                  ...(explicitWaitWhere ? { where: explicitWaitWhere } : {}),
                };
                next.trail.push({
                  ...step, what: 'waiting', waitingCheck: spec.label || spec.op, why: waitWhy,
                  ...(explicitWaitWhere ? { where: explicitWaitWhere } : {}),
                });
                seededCheck = { id: next.id, seq, delayMs: checkIntervalMs(spec) };
              } else if (until !== undefined && plan.waiting!.until !== until) {
                next.waiting = { ...plan.waiting!, until };
              } else if (args.waiting.until !== undefined && !rawUntil && plan.waiting!.until !== undefined) {
                const { until: _cleared, ...rest } = plan.waiting!;
                next.waiting = rest;
              }
            } else {
              const on = args.waiting.on, waitWhy = args.waiting.why.trim();
              if (!on) throw new HttpError(400, '声明等待时请二选一提供 on（成员/机主）或 check（外部条件）');
              if (!waitWhy || on === assignee) throw new HttpError(400, '请填写正在等的其他成员与原因');
              const accept = args.waiting.accept === true ? true : undefined;
              if (accept && on !== OWNER_ID) {
                throw new HttpError(400, '只有等机主最终交验结项时才能设置 accept: true');
              }
              const explicitWaitMsgId = explicitWaitWhere?.split('/')[1];
              if (accept && explicitWaitMsgId && messageMeta(explicitWaitMsgId)?.pendingCard) {
                throw new HttpError(400, '已绑定待答提问卡或审批卡时不能同时设置 accept: true，请等机主在该卡作答后再交验');
              }
              const rawUntil = args.waiting.until?.trim();
              const until = rawUntil ? parseIsoTime(rawUntil) : undefined;
              if (rawUntil && until === undefined) throw new HttpError(400, '等待到期时间请填写有效的 ISO 日期时间');
              const work = active(need(plan.at));
              if (members.channelFor(on)) a2a.checkTargets(work.id, [on]);
              else if (on !== OWNER_ID) {
                const targetMember = members.get(on);
                if (!targetMember) throw new Error(`成员已经不在了：${on}`);
                if (!members.acceptsDelivery(on)) throw new Error(`成员 ${targetMember.name} 未声明接收消息`);
                if (!a2a.worksIn(work.id, on)) throw new Error(`成员 ${targetMember.name} 不在这个主题的成员里`);
              }
              const sameWait = isMemberWaiting(plan.waiting)
                && plan.waiting.on === on
                && plan.waiting.why === waitWhy
                && (plan.waiting.accept === true) === (accept === true)
                && (explicitWaitWhere === undefined || plan.waiting.where === explicitWaitWhere);
              if (!sameWait) {
                const seq = (plan.waitSeq ?? 0) + 1;
                next.waitSeq = seq;
                next.waiting = {
                  on,
                  ...(accept ? { accept: true as const } : {}),
                  why: waitWhy, since: step.at, seq,
                  ...(until !== undefined ? { until } : {}),
                  ...(explicitWaitWhere ? { where: explicitWaitWhere } : {}),
                };
                next.trail.push({ ...step, what: 'waiting', waitingOn: on, why: waitWhy, ...(explicitWaitWhere ? { where: explicitWaitWhere } : {}) });
              } else if (until !== undefined && plan.waiting!.until !== until) {
                next.waiting = { ...plan.waiting!, until };
              } else if (args.waiting.until !== undefined && !rawUntil && plan.waiting!.until !== undefined) {
                const { until: _cleared, ...rest } = plan.waiting!;
                next.waiting = rest;
              }
              if (next.waiting && isMemberWaiting(next.waiting) && next.waiting.until === undefined && on !== planOwnerOf(plan)) {
                checkWaitQuota = { id: next.id, on, since: next.waiting.since };
              }
            }
          } else if (plan.waiting) {
            delete next.waiting;
            next.trail.push({ ...step, what: 'continued', ...(explicitWaitWhere ? { where: explicitWaitWhere } : {}), ...(why ? { why } : {}) });
            if (step.by !== assignee) wakeReturnedAssignee = true;
          }
        }
        let closeWhy = why;
        let handedOffAcrossTopics = false;
        if (state === 'doing' && (state !== plan.state || reassigned)) {
          const destination = args.at ?? (args.member || redelivering ? plan.at : undefined);
          if (!destination && !next.dispatch) throw new Error('在做的规划要选择承接主题或执行安排');
          const member = args.member ?? (redelivering ? previousAssignee : next.dispatch?.member);
          const stamp = reassigned && why ? { by: step.by, why } : undefined;
          const assignment = launch(target, next, caller, { topic: destination, member }, undefined, stamp, reassigned ? why : undefined);
          const work = assignment.target;
          where = assignment.where;
          handedOffAcrossTopics = !!caller.member && work.id !== caller.topicId && assignment.woke.length > 0;
          if (redelivering && previousAssignee && assigneeOf(next) === previousAssignee && work.id === plan.at) {
            said.push(`重新投递给 ${nameOf(previousAssignee)}（${link(work.title, where ?? address.topic(work.id))}）`);
          } else {
            said.push(`交给主题 ${link(work.title, where ?? address.topic(work.id))}`);
          }
        } else if (state !== plan.state && state !== 'doing') {
          where = decision;
          next.state = state;
          delete next.waiting;
          if (state === 'later') {
            const oldAt = plan.at;
            delete next.at;
            const scheduledAt = parseIsoTime(next.when);
            const hasFutureWhen = scheduledAt !== undefined && scheduledAt > step.at;
            if (plan.state === 'doing') {
              if (hasFutureWhen) {
                if (args.dispatch === undefined && !next.dispatch && oldAt) {
                  const oldTopic = topics.get(oldAt);
                  if (oldTopic && oldTopic.deletedAt === null && oldTopic.archivedAt === null) {
                    const keepAssignee = previousAssignee && takesWork(previousAssignee, oldAt) && a2a.worksIn(oldAt, previousAssignee)
                      ? previousAssignee : undefined;
                    next.dispatch = { mode: 'existing', topic: oldAt, ...(keepAssignee ? { member: keepAssignee } : {}) };
                  }
                }
              } else {
                // Manual return to `later` without a future schedule cancels automatic dispatch so patrol won't immediately restart it.
                if (args.dispatch === undefined) delete next.dispatch;
                if (args.when === undefined && scheduledAt !== undefined && scheduledAt <= step.at) delete next.when;
              }
            }
          } else if (state === 'done' && !next.at && caller.member) {
            next.at = caller.topicId!;
          }
          if (state === 'done' && step.by === OWNER_ID && open.length) {
            const note = `机主直接确认结项（放行 ${open.length} 项未通过验收项）`;
            closeWhy = why ? `${why}；${note}` : note;
          }
          next.trail.push({ ...step, what: state === 'later' ? 'reopened' : state, ...(where ? { where } : {}), ...(closeWhy ? { why: closeWhy } : {}) });
          said.push(state === 'later' ? '改回了记着' : `标成了${LABEL[state]}`);
        }
        if (args.state === plan.state && (state === 'done' || state === 'dropped') && (args.where || why)) {
          const index = next.trail.findLastIndex((record) => record.what === state);
          if (index >= 0) next.trail[index] = { ...next.trail[index]!, ...(args.where ? { where: decision } : {}), ...(why ? { why } : {}) };
        }
        if (home.id === target.id && isDeepStrictEqual(next, plan)) {
          if (checkWaitQuota) syncWaitingReset(checkWaitQuota.id, checkWaitQuota.on, checkWaitQuota.since);
          return view(home, plan, undefined, who(caller));
        }
        if (seededCheck) seedExternalCheck(seededCheck.id, seededCheck.seq, seededCheck.delayMs);
        replace(home, plan, next, target);
        if (wakeReturnedAssignee) wakeAssigneeOnReturn(next, step.by, why);
        if (reassigned && previousAssignee && plan.at) {
          // If the previous assignment message is still sitting on a failed attempt of the old assignee, settle only
          // that assignment message so retries do not re-deliver a plan that has moved on or been redelivered.
          const prevWhere = plan.trail.findLast((step) => step.what === 'started' && step.where)?.where;
          const [prevTopic, prevMsgId] = prevWhere?.replace(/^chat-/, '').split('/') ?? [];
          if (prevTopic === plan.at && prevMsgId) {
            const failed = a2a.failedAttempt(plan.at, previousAssignee, prevMsgId);
            if (failed) a2a.settleFailed(plan.at, previousAssignee, failed.id, [prevMsgId]);
          }
          const prevWork = previousAssignee !== assigneeOf(next) ? topics.get(plan.at) : undefined;
          if (prevWork && prevWork.deletedAt === null && prevWork.archivedAt === null
            && a2a.worksIn(plan.at, previousAssignee) && takesWork(previousAssignee, plan.at)) {
            try {
              quietly(() => a2a.send({ topicId: plan.at!, from: sender, targets: [previousAssignee], requireRecipient: true,
                content: `规划${planLink(next)}已转派。请交接这条规划的未完成工作，由${nameOf(assigneeOf(next) ?? OWNER_ID)}继续跟进。${where ? link('新的交办', where) : ''}` }));
            } catch (error) {
              ctx.runtime.onError('plans reassignment notice ' + plan.id, error);
            }
          }
        }
        if (checkWaitQuota) syncWaitingReset(checkWaitQuota.id, checkWaitQuota.on, checkWaitQuota.since);
        const line = (actions: string[]) => `${nameOf(step.by)} 把规划${planLink(plan)}${actions.join('，')}${closeWhy ? `：${closeWhy}` : ''}。${where ? link('在这里定的', where) : ''}`;
        if (target.id !== home.id) {
          tell(home, caller, line([...said, `挪到了主题 ${link(target.title, address.topic(target.id))}`]), where ?? decision);
          tell(target, caller, line([...said, `从主题 ${link(home.title, address.topic(home.id))} 挪到了这里`]), where ?? decision);
        } else if (said.length) {
          tell(home, caller, line(said), where ?? decision);
        }
        const result = view(target, next, undefined, who(caller));
        if (handedOffAcrossTopics) crossTopicHandoffs.add(result);
        return result;
    }
    /** The topics a start or an arrangement names. */
    const destinations = (preset: Dispatch | undefined, { topic, parent, title }: StartOptions) =>
      [topic, parent, ...(topic || parent ? [] : [preset?.parent, title ? undefined : preset?.topic])].filter((id) => id !== undefined);
    /** The topics a change to a plan is about: the one that keeps it, the one it is moved to, and any its work is or is to be sent to. */
    const planTargets = ({ id, topic, at, member, state, dispatch }: PlanSetArgs) => {
      const { topic: home, plan } = find(id), arranged = dispatch === undefined ? plan.dispatch : dispatch ?? undefined;
      const sent = at !== undefined || member !== undefined || state === 'doing' && plan.state !== 'doing';
      return [home.id, ...(topic ? [topic] : []), ...(dispatch ? destinations(dispatch, {}) : []), ...(sent ? destinations(arranged, { topic: at ?? (member && plan.at) }) : [])];
    };
    op({
      name: 'plans.set',
      about: '改规划状态或元信息：waiting 声明等谁（on）或等外部条件（check：周期调用免审批只读操作并用条件求值，满足自动结项或唤醒，null 清除），acceptance 整组重设验收项，check 记一项验收结果，doing 按显式 at 或执行安排开工，member 转派负责成员，done 用原编号标完（where 指向验收回执），暂缓退回 later 并写原因（可填 when 定时开工，dispatch: null 清空自动安排），dropped 写原因放弃。',
      input: object({
        id: { type: 'string', description: '规划的编号（plan_…）' },
        ...detailFields,
        dispatch: { ...dispatchField, type: ['object', 'null'], description: '预设的执行安排；null 清除' },
        waiting: waitingInput, acceptance: acceptanceInput, check: checkInput,
        statement: { type: 'string', description: '临时验收声明的主题资源地址（tmp/ 下），空字符串清除' },
        message: { type: 'string', description: '订正出处为现有消息编号' },
        doc: { ...docField, type: ['object', 'null'], description: '订正文档出处；null 清除' },
        state: { type: 'string', enum: Object.keys(LABEL) },
        at: { type: 'string', description: '显式指定承接主题；改为 doing 时可省略并采用执行安排' },
        member: { type: 'string', member: true, description: '给已在做的规划更换负责成员，按原编号重新交办' },
        why: { type: 'string', description: '原因（标不做了时必填）' },
        where: { type: 'string', description: '在哪定的（消息编号）；声明等待时仅在显式传入时绑定消息' },
        title: { type: 'string' },
        pinned: { type: 'boolean' },
        topic: { type: 'string', description: '挪到这个主题里记着' },
      }, ['id']),
      output: planOutput, sdk: true,
      http: ['PATCH', '/api/plans/:id'], agent: true, targets: planTargets, reach: 'any', tool: { server: 'plans', name: 'plan_set', plugin: 'plans', eager: true },
      run: (args, caller) => runPlanSet(args, caller),
      text: (plan: View, args: { waiting?: { check?: unknown } | null }) => {
        const waitText = !plan.waiting ? ''
          : isExternalWaiting(plan.waiting)
            ? `等外部条件（${plan.waiting.check.label || plan.waiting.check.op}）：${plan.waiting.why}（每 ${plan.waiting.check.everyMinutes ?? 5} 分钟检查，满足后${(plan.waiting.check.onMet ?? 'done') === 'wake' ? '唤醒负责人' : '自动结项'}）${plan.waiting.until ? `（预计 ${new Date(plan.waiting.until).toLocaleString()}）` : ''}。${args.waiting?.check ? '已登记等待，本轮请直接收尾，勿重复轮询。' : ''}`
            : plan.waiting.on === OWNER_ID && plan.waiting.accept === true
              ? `已提交机主确认结项：${plan.waiting.why}${plan.waiting.until ? `（预计 ${new Date(plan.waiting.until).toLocaleString()}）` : ''}。`
              : `等 ${toldOf(plan.waiting.on)}：${plan.waiting.why}${plan.waiting.until ? `（预计 ${new Date(plan.waiting.until).toLocaleString()}）` : ''}。`;
        const handoffHint = crossTopicHandoffs.has(plan) ? CROSS_TOPIC_HANDOFF_HINT : '';
        return `好：「${plan.title}」（${plan.id}）现在是${LABEL[plan.state]}，记在主题「${pathText(plan.topicId)}」里。${waitText}${handoffHint}`;
      },
    });
    function runPlanStart(args: { id: string } & StartOptions, caller: Caller) {
      let found = find(args.id);
      if (hasConsoleTarget(found.plan.acceptance) && syncConsoleVersion()) found = find(args.id);
      const { topic: home, plan } = found;
      if (plan.state === 'doing') throw new Error(`已经在做了：在主题「${pathText(plan.at!)}」（${plan.at}）`);
      if (plan.state !== 'later') throw new Error(`这条已经${LABEL[plan.state]}。要重新做，先用 plans.set 把 state 改回 later`);
      const next = { ...plan, trail: [...plan.trail] };
      const { target, created, where, woke } = launch(home, next, caller, args);
      replace(home, plan, next);
      if (target.id !== home.id) tell(home, caller, `${nameOf(who(caller))} 开始做规划${planLink(plan)}：在主题 ${link(target.title, where ?? address.topic(target.id))}。`, where);
      return { ...view(home, next, undefined, who(caller)), woke, created };
    }
    op({
      name: 'plans.start',
      about: '开始做一条记着的规划。默认按已存安排交办，没有安排则在归属主题下开子主题。可显式指定已有主题或新主题标题；只传 member 则在已选去向换接收成员。交办消息带任务、出处和收尾要求。',
      input: object({
        id: { type: 'string', description: '规划的编号（plan_…）' },
        topic: { type: 'string', description: '交给哪个已有的主题（主题编号）' },
        title: { type: 'string', description: '新开子主题时它的标题；不填用规划的标题' },
        member: { type: 'string', member: true, description: '叫谁来做；可覆盖安排中的成员' },
        parent: { type: 'string', description: '新开子主题时的父主题编号；省略按执行安排或归属主题' },
      }, ['id']),
      output: object({ ...planFields, woke: array(stringValue), created: { type: 'boolean' } }, [...requiredPlan, 'at', 'woke']), sdk: true,
      http: ['POST', '/api/plans/:id/start'], agent: true, reach: 'any',
      targets: ({ id, ...to }) => { const { topic, plan } = find(id); return [topic.id, ...destinations(plan.dispatch, to)]; }, tool: { server: 'plans', name: 'plan_start', plugin: 'plans', eager: true },
      run: runPlanStart,
      text: (plan: View & { woke: string[]; created?: boolean }, _args, caller) => {
        const handoffHint = caller.member && plan.at && plan.at !== caller.topicId && plan.woke.length > 0 ? CROSS_TOPIC_HANDOFF_HINT : '';
        if (plan.created) {
          const parentId = plan.at ? topics.get(plan.at)?.parentId : undefined;
          const parent = parentId ? topics.get(parentId) : undefined;
          return `开始了：「${plan.title}」（${plan.id}）新开子主题${placeText(plan)}，父主题「${parent?.title ?? parentId ?? '顶层'}」${plan.woke.length ? `，叫了 ${plan.woke.join('、')}` : ''}。${handoffHint}`;
        }
        return `开始了：「${plan.title}」（${plan.id}）在主题${placeText(plan)}里做${plan.woke.length ? `，叫了 ${plan.woke.join('、')}` : ''}。${handoffHint}`;
      },
    });
    const redeliverTargetFor = (home: Topic, plan: Plan): { targetTopic: Topic; memberId: string } | undefined => {
      const work = plan.at ? topics.get(plan.at) : undefined;
      const workActive = !!work && work.deletedAt === null && work.archivedAt === null;
      const targetTopic = workActive ? work : home;
      if (targetTopic.archivedAt !== null || targetTopic.deletedAt !== null) return undefined;
      const assignee = assigneeOf(plan);
      if (!assignee || !takesWork(assignee, targetTopic.id) || !a2a.worksIn(targetTopic.id, assignee)) return undefined;
      return { targetTopic, memberId: assignee };
    };
    const reassignCandidatesFor = (home: Topic, plan: Plan) => {
      const work = plan.at ? topics.get(plan.at) : undefined;
      const workActive = !!work && work.deletedAt === null && work.archivedAt === null;
      const workTopicId = workActive ? work.id : home.id;
      const currentAssignee = assigneeOf(plan);
      return {
        workTopicId,
        candidates: members.participants(workTopicId)
          .filter((m) => (m.kind === 'agent' || m.kind === 'external') && m.canReceive && m.id !== currentAssignee)
          .map((m) => ({ value: m.id, label: `${m.name} (@${m.handle})` })),
      };
    };
    const validateReassignTarget = (home: Topic, plan: Plan, memberId?: string): { targetTopic: Topic; memberId: string } => {
      const work = plan.at ? topics.get(plan.at) : undefined;
      const workActive = !!work && work.deletedAt === null && work.archivedAt === null;
      const targetTopic = workActive ? work : home;
      if (targetTopic.archivedAt !== null || targetTopic.deletedAt !== null) throw new HttpError(409, tr('outcome.topicClosed'));
      const chosen = memberId?.trim();
      if (!chosen || !takesWork(chosen, targetTopic.id) || !a2a.worksIn(targetTopic.id, chosen) || chosen === assigneeOf(plan)) {
        throw new HttpError(409, tr('outcome.memberStale'));
      }
      return { targetTopic, memberId: chosen };
    };
    const buildPlanActionCard = (home: Topic, plan: Plan, spec: PlanActionSpec, now: number): { card: NewCard; allowAgentTarget?: true } => {
      const assignee = assigneeOf(plan), addr = planAddress(plan), plink = planLink(plan);
      const tc = (key: string, args?: Record<string, unknown>) => tr(`card.${key}`, args);
      const field = (labelKey: string, value?: string) => (value ? [{ label: tc(labelKey), value }] : []);
      const opt = (id: string, labelKey: string, detailKey: string) => ({ id, label: tc(labelKey), detail: tc(detailKey) });
      const data = {
        plan: plan.id, roundKey: spec.roundKey, tier: spec.tier, kind: spec.kind, role: spec.role,
        ...(spec.continueCount ? { continued: spec.continueCount } : {}),
      };
      if (spec.tier < 4) {
        const isWaitTarget = spec.tier === 1 && isMemberWaiting(plan.waiting) && plan.waiting.on === spec.target;
        const contextLines = actionContextLines(
          ctx.runtime, plan, spec.target, spec.place, spec.why,
          spec.includeRequestLink, spec.redactWaitWhy, actionIndex.cardIdsFor(plan.id),
        );
        const headline = spec.kind === 'nudge'
          ? tc('headNudge', { link: plink, address: addr, why: spec.why })
          : tc('headEscalate', {
            link: plink, address: addr, handler: spec.handlerName ?? tr('unassigned'),
            elapsed: spec.elapsed ?? '', skipNote: spec.skipNote ?? '', why: spec.why,
          });
        const continueNote = spec.continueCount ? tc('continueNote', { count: spec.continueCount, max: MAX_CONTINUE_EXTENSIONS }) : '';
        return {
          allowAgentTarget: true,
          card: {
            kind: ACTION_CARD,
            title: tc(spec.kind === 'nudge' ? 'titleNudge' : 'titleEscalate', { title: plan.title }),
            by: spec.by,
            body: [headline + continueNote, contextLines.join('\n'), tc(isWaitTarget ? 'guideWait' : 'guideWork')].filter(Boolean).join('\n\n'),
            items: [{
              id: 'plan', title: plan.title,
              fields: [
                ...field('fieldPlan', plan.id), ...field('fieldAssignee', assignee ? nameOf(assignee) : undefined),
                ...field('fieldHandler', spec.handlerName), ...field('fieldStalled', spec.elapsed),
              ],
            }],
            options: [
              opt('continue', 'optContinue', 'optContinueDetail'),
              opt('handoff', isWaitTarget ? 'optReturn' : 'optEscalate', isWaitTarget ? 'optReturnDetail' : 'optEscalateDetail'),
            ],
            approve: tc('approveConfirm'),
            reject: tc(isWaitTarget ? 'rejectReturn' : 'rejectEscalate'),
            expiresAt: now + attentionMs,
            data,
          },
        };
      }
      if (spec.kind === 'due') {
        const when = plan.when ?? spec.why;
        return {
          card: {
            kind: ACTION_CARD, title: tc('titleDue', { title: plan.title }), by: spec.by,
            body: [tc('bodyDue', { link: plink, address: addr, when }), plan.description ? tc('bodyDueDesc', { desc: plan.description }) : ''].filter(Boolean).join('\n\n'),
            items: [{ id: 'due', title: plan.title, fields: [...field('fieldPlan', plan.id), ...field('fieldWhen', when)] }],
            options: [opt('start', 'optStart', 'optStartDetail'), opt('clear-when', 'optClearWhen', 'optClearWhenDetail')],
            approve: tc('approveRun'), reject: tc('rejectDue'), data,
          },
        };
      }
      if (spec.kind === 'owner-wait') {
        const waitLink = spec.includeRequestLink && plan.waiting?.where && availableMessage(plan.waiting.where, spec.target)
          ? link(tc('openRequest'), plan.waiting.where) : '';
        return {
          card: {
            kind: ACTION_CARD, title: tc('titleOwnerWait', { title: plan.title }), by: spec.by,
            body: [tc('bodyOwnerWait', { link: plink, address: addr, elapsed: spec.elapsed ?? '', why: spec.why }), waitLink, tc('bodyOwnerWaitHint')].filter(Boolean).join('\n\n'),
            items: [{
              id: 'wait', title: spec.why,
              fields: [...field('fieldPlan', plan.id), ...field('fieldAssignee', assignee ? nameOf(assignee) : undefined), ...field('fieldWaited', spec.elapsed)],
            }],
            approve: tc('approveOwnerReply'), reject: tc('rejectOwnerWait'), data,
          },
        };
      }
      const redeliverTarget = redeliverTargetFor(home, plan);
      const { candidates } = reassignCandidatesFor(home, plan);
      return {
        card: {
          kind: ACTION_CARD,
          title: tc(spec.kind === 'blocked' ? 'titleBlocked' : 'titleStalled', { title: plan.title }),
          by: spec.by,
          body: [
            spec.kind === 'blocked'
              ? tc('bodyBlocked', { link: plink, address: addr, why: spec.why })
              : tc('bodyStalled', { link: plink, address: addr, elapsed: spec.elapsed ?? '', handler: spec.handlerName ?? tr('unassigned'), why: spec.why }),
            !redeliverTarget && !candidates.length ? tc('noCandidates') : '',
          ].filter(Boolean).join('\n\n'),
          options: [
            ...(redeliverTarget ? [{
              id: 'redeliver',
              label: tc('optRedeliver', { name: nameOf(redeliverTarget.memberId) }),
              detail: tc(plan.waiting ? 'optRedeliverDetailClearWait' : 'optRedeliverDetail'),
            }] : []),
            ...(candidates.length ? [opt('reassign', 'optReassign', 'optReassignDetail')] : []),
            opt('reopen', 'optReopen', 'optReopenDetail'),
            opt('done', 'optDone', 'optDoneDetail'),
            opt('drop', 'optDrop', 'optDropDetail'),
          ],
          items: [
            {
              id: 'plan', title: plan.title,
              fields: [
                ...field('fieldPlan', plan.id), ...field('fieldPrevAssignee', assignee ? nameOf(assignee) : undefined),
                ...field('fieldBlocker', spec.handlerName), ...field('fieldDuration', spec.elapsed),
              ],
            },
            ...(candidates.length ? [{
              id: 'reassign', option: 'reassign', title: tc('reassignTitle'),
              inputs: [{ path: '/member', label: tc('reassignLabel'), description: tc('reassignDesc'), required: true, secret: false, options: candidates }],
            }] : []),
          ],
          approve: tc('approveRun'), reject: tc('rejectIgnore'), data,
        },
      };
    };
    const useActionAnswer = async ({ message, answer }: Answered, reassignMemberId?: string): Promise<ConsumerOutcome> => {
      const card = actionCardPart(message), data = actionCardData(card);
      const out = (ok: boolean, key: string, args?: Record<string, unknown>): ConsumerOutcome => ({ outcome: { ok, text: tr(`outcome.${key}`, args) }, tell: false });
      if (!card || !data) return out(false, 'invalid');
      const located = ledger.get(data.plan);
      if (!located) return out(false, 'missing');
      const { topic: home, plan } = located;
      const where = address.message(message.topicId, message.id);
      const picked = answer.picked?.[0], text = answer.text?.trim();
      const actorCaller = (): Caller => {
        if (answer.by === OWNER_ID) return {};
        const member = members.get(answer.by);
        return member ? { member, topicId: message.topicId } : {};
      };

      if (data.tier < 4) {
        if (plan.state !== 'doing') return out(false, 'notDoing');
        if (answer.approved && picked === 'continue') {
          return out(true, 'continued', { count: Math.max(1, actionIndex.roundState(plan.id, data.roundKey).continueCount), max: MAX_CONTINUE_EXTENSIONS });
        }
        if (isMemberWaiting(plan.waiting) && plan.waiting.on === answer.by) {
          try {
            await runPlanSet({ id: plan.id, waiting: null, where: message.id, why: text ? tr('outcome.handoffWhy', { text }) : tr('outcome.handoffDefault') }, actorCaller());
          } catch (error) {
            return { outcome: { ok: false, text: errorText(error) }, tell: false };
          }
          return out(true, 'returned');
        }
        return out(true, plan.trail.some((s) => s.where === where && s.by === answer.by && s.what === 'continued') ? 'returned' : 'escalated');
      }

      if (answer.by !== planOwnerOf(plan)) return out(false, 'ownerOnly');
      const caller = actorCaller();
      try {
        if (data.kind === 'due') {
          if (!answer.approved) return out(true, 'dueIgnored');
          if (plan.state !== 'later') return out(false, 'changed');
          if (picked === 'start') {
            const started = runPlanStart({ id: plan.id }, caller);
            const topicTitle = topics.get(started.at!)?.title ?? started.at!;
            return started.woke.length
              ? out(true, 'startedWoke', { topic: topicTitle, woke: started.woke.join(tr('listSep')) })
              : out(true, 'started', { topic: topicTitle });
          }
          if (picked === 'clear-when') { await runPlanSet({ id: plan.id, when: '' }, caller); return out(true, 'whenCleared'); }
          return out(false, 'pickOne');
        }
        if (data.kind === 'owner-wait') {
          if (plan.state !== 'doing') return out(false, 'changed');
          if (answer.approved) {
            if (plan.waiting) {
              await runPlanSet({ id: plan.id, waiting: null, where: message.id, why: text ? tr('outcome.ownerReplyWhy', { text }) : tr('outcome.ownerReplyDefault') }, caller);
            }
            return out(true, 'ownerReplied');
          }
          await runPlanSet({ id: plan.id, state: 'later', where: message.id, why: text || tr('outcome.ownerDeferredWhy') }, caller);
          return out(true, 'deferred');
        }
        if (!answer.approved) return out(true, 'ignored');
        if (plan.state !== 'doing') return out(false, 'notDoing');
        if (picked === 'redeliver') {
          const target = redeliverTargetFor(home, plan);
          if (!target) throw new HttpError(409, tr('outcome.memberStale'));
          await runPlanSet({
            id: plan.id, member: target.memberId, ...(target.targetTopic.id !== plan.at ? { at: target.targetTopic.id } : {}),
            where: message.id, ...(text ? { why: text } : {}),
          }, caller, { redeliver: true });
          return out(true, 'redelivered', { name: nameOf(target.memberId) });
        }
        if (picked === 'reassign') {
          const { targetTopic, memberId } = validateReassignTarget(home, plan, reassignMemberId);
          await runPlanSet({
            id: plan.id, member: memberId, ...(targetTopic.id !== plan.at ? { at: targetTopic.id } : {}),
            where: message.id, ...(text ? { why: text } : {}),
          }, caller);
          return out(true, 'reassigned', { name: nameOf(memberId) });
        }
        if (picked === 'reopen') { await runPlanSet({ id: plan.id, state: 'later', where: message.id, why: text || tr('outcome.reopenDefault') }, caller); return out(true, 'reopened'); }
        if (picked === 'done') { await runPlanSet({ id: plan.id, state: 'done', where: message.id, ...(text ? { why: text } : {}) }, caller); return out(true, 'done'); }
        if (picked === 'drop') { await runPlanSet({ id: plan.id, state: 'dropped', where: message.id, why: text || tr('outcome.dropDefault') }, caller); return out(true, 'dropped'); }
        return out(false, 'pickOne');
      } catch (error) {
        return { outcome: { ok: false, text: errorText(error) }, tell: false };
      }
    };
    const sendPlanActionCard = (home: Topic, plan: Plan, spec: PlanActionSpec, now: number): Message | undefined => {
      const cards = ctx.when('cards');
      if (!cards || !spec.place.topicId) return undefined;
      const built = buildPlanActionCard(home, plan, spec, now);
      return quietly(() => cards.send({
        topicId: spec.place.topicId, from: sender, to: [spec.target], card: built.card,
        ...(spec.place.fromThread ? { fromThread: spec.place.fromThread } : {}),
        ...(spec.place.visibility !== undefined ? { visibility: spec.place.visibility } : {}),
        ...(built.allowAgentTarget ? { allowAgentTarget: true } : {}),
      }));
    };
    let reading = Promise.resolve();
    ctx.when('cards', (service) => service.onRefresh(async (message) => {
      if (!fromPlans(message)) return;
      const acc = acceptancePart(message);
      if (acc) {
        await reading;
        syncConsoleVersion();
        const cards = ctx.when('cards');
        if (!cards || acceptancePart(cards.get(message.id))?.state !== 'pending') return;
        const located = cardPlan(acc);
        if (located && acceptancePlace(located.plan) === address.message(message.topicId, message.id)) syncAcceptanceCard(located.topic, located.plan);
        else cards.close(message.id, '这张卡已经不再对应当前验收', { reason: 'superseded' });
        return;
      }
      const data = actionCardData(actionCardPart(message));
      const cards = ctx.when('cards');
      if (!data || !cards || actionCardPart(cards.get(message.id))?.state !== 'pending') return;
      const located = ledger.get(data.plan);
      if (!located || planArchived(topics, located.topic, located.plan)
        || (data.kind === 'due' ? located.plan.state !== 'later' : located.plan.state !== 'doing')) {
        cards.close(message.id, tr('outcome.staleState'), { reason: 'superseded' });
        return;
      }
      if (data.tier === 4 && (data.kind === 'blocked' || data.kind === 'owner-escalate')) {
        const read = planProgress(ctx, [located.plan], attentionMs, Date.now(), OWNER_ID, {
          doneIds: ledger.doneIds(), actionIndex, isOwnerAcceptance, hasPendingWaitCard: (p) => hasPendingWaitCard(p, planOwnerOf(p)),
        });
        let spec: PlanActionSpec | undefined;
        try { spec = read(located.plan, located.topic.id).actionCard; } finally { read.close(); }
        if (!spec || spec.roundKey !== data.roundKey || spec.tier !== 4) cards.close(message.id, tr('outcome.superseded'), { reason: 'superseded' });
      }
    }));
    ctx.on('card.answering', ({ message, answer, accept, acceptInputs }) => {
      if (!fromPlans(message)) return;
      if (acceptancePart(message)) return accept(useAcceptanceAnswer);
      const data = actionCardData(actionCardPart(message));
      if (!data) return;
      if (answer.approved && answer.picked?.[0] === 'reassign' && acceptInputs) {
        acceptInputs(ctx, (inputs) => {
          const located = ledger.get(data.plan);
          if (!located || located.plan.state !== 'doing') throw new HttpError(409, tr('outcome.cannotReassign'));
          const { memberId } = validateReassignTarget(located.topic, located.plan, inputs['reassign']?.['/member']);
          return (answered) => useActionAnswer(answered, memberId);
        });
        return;
      }
      accept((answered) => useActionAnswer(answered));
    });

    const plansSessionHint = (lang: Lang) => (lang === 'en' ? [
      'Record deferred work and any change requests you accept from the owner this turn as plans. Link the original message.',
      'Keep the same plan ID through completion and link the receipt. Ask the owner via a question card when needed. See tool instructions for acceptance.',
    ] : [
      '延后要做的事和当轮接下的机主改动请求，带原消息出处登记规划。',
      '从交办到结项沿用原规划编号。结项附回执；中途等机主自发提问卡，需要验收时查工具说明。',
    ]).join('\n');
    ctx.use({
      phase: Phase.SESSION_INIT,
      order: -20,
      handle(sessionCtx) {
        if (!ctx.when('tools')?.available(sessionCtx.topicId, 'plans', 'plan_note', 'plan_set')) return;
        sessionCtx.systemPrompt.append(plansSessionHint(sessionCtx.lang));
      },
      get: () => ({
        title: '规划的基本原则：什么事要记、怎么流转和收口',
        when: '每段会话开头',
        content: plansSessionHint(i18n.lang()),
      }),
    });
    // Each turn of a member on a plan it follows here lists the acceptance items not passed yet.
    ctx.use({
      phase: Phase.TURN_INIT,
      order: 10,
      handle(turnCtx) {
        const { topicId, member, append } = turnCtx;
        if (append) return;
        const activePlans = () => ledger.forTopic(topicId)
          .filter(({ topic: home, plan }) => home.archivedAt === null && plan.state === 'doing' && plan.at === topicId && assigneeOf(plan) === member.id)
          .map(({ plan }) => plan);
        let mine = activePlans();
        if (mine.some((plan) => hasConsoleTarget(plan.acceptance)) && syncConsoleVersion()) mine = activePlans();
        const lines = mine.flatMap((plan) => {
          const open = unmet(plan.acceptance, running);
          return open.length ? [`「${plan.title}」（${plan.id}）还有验收项没通过：`, ...open.map((item) => `- ${acceptanceLine(item, running)}`)] : [];
        });
        if (lines.length) turnCtx.input.append(lines.join('\n'));
      },
      get: () => ({
        title: '提醒跟进成员当前规划尚未通过的验收项',
        when: '本主题存在由该成员跟进、状态为在做且含未过验收项的规划时',
      }),
    });

    // ── for topic context and memory ───────────────────────────────────────
    const entriesFor = (topicId: string, viewer?: string, includeClosed = true) => {
      const topic = topics.get(topicId);
      if (!topic) return undefined;
      const entry = ({ topic: home, plan }: { topic: Topic; plan: Plan }) => {
        const seen = view(home, plan, undefined, viewer);
        const why = OPEN.includes(plan.state) ? undefined : seen.trail.findLast((step) => step.what === plan.state)?.why;
        return {
          id: plan.id, title: plan.title, address: planAddress(plan), sourceMessageId: sourceId(seen.from),
          at: noted(plan).at, dropped: plan.state === 'dropped',
          assignee: seen.assignee, waiting: seen.waiting,
          sub: [
            `${LABEL[plan.state]}${why ? `（${why}）` : ''}`, home.id !== topicId ? `记在「${home.title}」` : '', seen.at && seen.at !== topicId && topics.get(seen.at) ? `在「${topics.get(seen.at)!.title}」做` : '',
            `出处：${sourceText(seen)}`, `${toldOf(noted(plan).by)} 记的`, new Date(noted(plan).at).toLocaleString(),
          ].filter(Boolean).join('　· '),
          fallbackText: seen.messageSource?.url || seen.documentSource?.url || !seen.documentSource ? '' : docLabel(seen.documentSource),
        };
      };
      const mine = ledger.forTopic(topicId).sort((a, b) => order(a.plan, b.plan));
      const open = mine.filter(({ plan }) => OPEN.includes(plan.state));
      const closed = mine.filter(({ plan }) => !OPEN.includes(plan.state));
      return {
        open: open.map(entry),
        closed: includeClosed ? closed.map(entry) : [],
        closedCount: closed.length,
      };
    };
    ctx.use({
      phase: Phase.TOPIC_CONTEXT,
      order: 0,
      handle(topicCtx) {
        const { topicId, member, opening } = topicCtx;
        const entries = entriesFor(topicId, member?.id, false);
        if (!entries) return;
        const me = opening ? member?.id : undefined;
        const mine = entries.open.filter((row) => me && row.assignee === me);
        const rest = entries.open.filter((row) => !mine.includes(row));
        const clip = (text: string, max: number) => {
          const compact = text.replace(/\s+/g, ' ').trim();
          const chars = [...compact];
          return chars.length > max ? `${chars.slice(0, max - 1).join('')}…` : compact;
        };
        const line = (row: typeof rest[number]) => `- ${clip(row.title, 120)}（${row.id}）：${row.sub}`;
        const notes = [
          ...(mine.length ? [`另有我名下 ${mine.length} 条见接手点`] : []),
          ...(entries.closedCount ? [`已了结的规划：${entries.closedCount} 条（需要时用 plan_list(topic: "${topicId}", closed: true) 查看）`] : []),
        ];
        topicCtx.appendBlock([
          ...(mine.length ? [{
            section: 'pickup' as const, title: '我名下的规划', keep: true, more: `用 plan_list(topic: "${topicId}") 查看`,
            lines: mine.map((row) => {
              if (!row.waiting) return line(row);
              const targetText = isExternalWaiting(row.waiting)
                ? `外部条件（${row.waiting.check.label || row.waiting.check.op}）`
                : toldOf(row.waiting.on);
              return `${line(row)}　· 在等 ${targetText}：${clip(row.waiting.why, 160)}`;
            }),
            compact: mine.map((row) => {
              const targetText = !row.waiting ? ''
                : isExternalWaiting(row.waiting)
                  ? `外部条件(${clip(row.waiting.check.label || row.waiting.check.op, 20)})`
                  : toldOf(row.waiting.on);
              const wait = row.waiting ? `　· 在等 ${targetText}${row.waiting.why.trim() ? `：${clip(row.waiting.why, 24)}` : ''}` : '';
              return `- ${row.id}${wait}　· ${clip(row.title, 24)}`;
            }),
          }] : []),
          ...(rest.length || !mine.length ? [{ section: 'topic' as const, title: '规划', lines: rest.map(line), more: `用 plan_list(topic: "${topicId}") 查看` }] : []),
          ...(notes.length ? [{ section: 'topic' as const, lines: notes, keep: true, more: `用 plan_list(topic: "${topicId}", closed: true) 查看` }] : []),
        ]);
      },
      get: () => ({
        title: '② 我名下未挂起的未了结规划（附在等谁）；③ 其余未了结规划，及已了结规划的数量提示',
        when: '成员查看主题说明或进入主题首轮时；② 只在首轮（已了结规划明细按需用 plan_list(closed: true) 查）',
      }),
    });
    ctx.when('memory.sources', (sources) => sources.register({
      event: 'plans.changed' as const,
      topics: () => ledger.allPlaces(),
      docs(topicId: string) {
        const entries = entriesFor(topicId);
        if (!entries) return [];
        const toDoc = (id: string, title: string, rows: typeof entries.open) => ({
          id, title,
          text: rows.map((row) => [row.title, row.sub, row.fallbackText].filter(Boolean).join('：')).join('\n'),
          rowIds: rows.map((row) => row.id),
          rowAddresses: Object.fromEntries(rows.map((row) => [row.id, row.address])),
          rowAnchors: Object.fromEntries(rows.filter((row) => !row.dropped).map((row) => [row.id, { title: row.title, at: row.at }])),
          rowMessages: rows.flatMap((row) => row.sourceMessageId ? [row.sourceMessageId] : []),
        });
        return [
          ...(entries.open.length ? [toDoc('plans', '规划', entries.open)] : []),
          ...(entries.closed.length ? [toDoc('plans-closed', `了结的规划（${entries.closed.length} 条）`, entries.closed)] : []),
        ];
      },
    }));
    /**
     * A plan whose turn has come starts by itself, the way its arrangement says: noted, not held, every prerequisite done
     * and its time reached (at least one of the two given). It goes to the member its arrangement names, else the default
     * member of the topic it goes to; it waits for a free slot and enough quota to reach the reset. Everything is
     * checked again right before the handoff, against what is current then.
     */
    const autoStart = () => ({
      on: ext.config.get('autoStart') !== false,
      perMember: Number(ext.config.get('autoStartPerMember') ?? 3),
      quotaPercent: Number(ext.config.get('autoStartQuotaPercent') ?? 90),
    });
    const autoRules = { ready: '自动开工：前置规划都已完成', due: '自动开工：到了约定时间' } as const;
    const autoBackoffMs = 60 * 60_000;
    const autoFailed = new Map<string, number>();   // a start that failed waits an hour before it is tried again
    const autoQuotaWait = new Map<string, { until: number; memberId: string }>();   // plans deferred to a quota recheck
    /** Why a plan that could start is held back, and when it is looked at again. The board reads it with the plan. */
    const autoHeld = new Map<string, AutoHold>();
    const holdAuto = (id: string, hold: AutoHold | undefined) => {
      const before = autoHeld.get(id);
      if (hold) autoHeld.set(id, hold);
      else autoHeld.delete(id);
      if (!isDeepStrictEqual(before, hold)) syncPlans();
    };
    /** Wake for the earliest retry or quota reset, or soon while a receipt waits to be recorded. */
    const autoWake = () => {
      clearTimeout(autoClock);
      // Only plans still waiting for their turn keep a retry: a plan held, started, closed, archived or gone leaves the queue.
      const waiting = new Set(ledger.openEntries().filter(({ topic, plan }) => !planArchived(topics, topic, plan)
        && plan.state === 'later' && plan.dispatch
        && !dispatchTargetArchived(topics, topic, plan.dispatch)).map(({ plan }) => plan.id));
      for (const id of autoFailed.keys()) if (!waiting.has(id)) autoFailed.delete(id);
      for (const id of autoQuotaWait.keys()) if (!waiting.has(id)) autoQuotaWait.delete(id);
      for (const id of autoHeld.keys()) if (!waiting.has(id)) holdAuto(id, undefined);
      const due = [...autoFailed.values()].map((at) => at + autoBackoffMs).concat([...autoQuotaWait.values()].map((w) => w.until));
      if (receipts().length) due.push(Date.now() + 60_000);
      if (due.length) autoClock = setTimeout(() => void startReady(), Math.min(2 ** 31 - 1, Math.max(0, Math.min(...due) - Date.now()) + 1000)).unref();
    };
    /** Any change to a member or a credential since a quota read makes that read stale for the handoff. */
    let credentials = 0;
    const enabledAgents = new Set(members.list().filter((member) => member.kind === 'agent' && member.enabled).map((member) => member.id));
    ctx.on('members.changed', ({ id, removed }) => {
      credentials++;
      autoQuotaWait.clear();
      const member = removed ? undefined : members.get(id);
      const nowEnabled = !!member && member.kind === 'agent' && member.enabled;
      const reenabled = nowEnabled && !enabledAgents.has(id);
      if (nowEnabled) enabledAgents.add(id);
      else enabledAgents.delete(id);
      if (!hostHome.checkOnly && reenabled) {
        for (const { topic, plan } of ledger.openEntries()) {
          if (planArchived(topics, topic, plan) || plan.state !== 'doing' || !isMemberWaiting(plan.waiting) || plan.waiting.on !== id) continue;
          const rs = actionIndex.roundState(plan.id, `wait:${plan.waiting.seq ?? 1}`);
          if (rs.pending || rs.closedTier > 0 || rs.continueCount > 0) continue;
          void handleWaitingWake(plan.id, 'enabled');
        }
        void startReady();
      }
    });
    // A credential changed, or a credential store came or went: a quota read since then is stale for the handoff.
    const credentialsStale = () => {
      credentials++;
      autoQuotaWait.clear();
    };
    // Only a credential that appeared can make a waiting plan startable; a store that went (also at shutdown) cannot.
    const credentialsChanged = () => {
      credentialsStale();
      if (!hostHome.checkOnly) void startReady();
    };
    ctx.on('key.changed', credentialsChanged);
    // At boot the stores register before anything is dispatched; only a store that comes or goes later changes a decision.
    ctx.on('capability.changed', ({ group, kind }) => {
      if (group !== 'key-provider' || !ctx.runtime.ready) return;
      if (kind === 'added') credentialsChanged();
      else credentialsStale();
    });
    ctx.on('topic.updated', ({ tree, trashChanged }) => {
      if (!tree?.archiveDelta && !trashChanged?.length) return;
      autoWake();
    });
    let autoRunning = false, autoAgain = false, autoStopped = false, autoClock: NodeJS.Timeout | undefined;
    ctx.effect(() => { autoStopped = true; clearTimeout(autoClock); });
    const autoMember = (home: Topic, dispatch: Dispatch) => dispatch.member
      ?? fixedAgent(topics.get(dispatch.mode === 'existing' ? dispatch.topic ?? '' : dispatch.parent ?? home.id));
    /**
     * The plan's turn, judged on what is current now. A plan whose conditions are met but which cannot go to its member
     * yet comes back with the reason it is held; anything else that should not start (yet) is undefined.
     */
    const autoCheck = (id: string): { turn: AutoTurn } | { hold: AutoHold } | undefined => {
      const rules = autoStart();
      if (autoStopped || !rules.on) return undefined;
      const found = ledger.get(id);
      if (!found) return undefined;
      const { topic: home, plan } = found;
      if (planArchived(topics, home, plan) || plan.state !== 'later' || !plan.dispatch || dispatchTargetArchived(topics, home, plan.dispatch)) return undefined;
      if (receiptOf(plan)) return undefined;
      const readiness = laterReadiness(plan, ledger.doneIds(), Date.now());
      if (readiness.bucket !== 'ready') return undefined;
      const memberId = autoMember(home, plan.dispatch);
      const member = memberId ? members.get(memberId) : undefined;
      const failed = autoFailed.get(plan.id);
      if (failed !== undefined) {
        if (failed > Date.now() - autoBackoffMs) return { hold: { reason: 'retry', ...(memberId ? { member: memberId } : {}), until: failed + autoBackoffMs } };
        autoFailed.delete(plan.id);   // its hour is up and the scheduler has looked at it
      }
      if (!member || member.kind !== 'agent' || !member.enabled) return { hold: { reason: 'unavailable', ...(memberId ? { member: memberId } : {}) } };
      // Work already handed to the member counts, recorded or still in a receipt.
      const open = ledger.openEntries();
      const working = open.filter((item) => !planArchived(topics, item.topic, item.plan)
        && item.plan.state === 'doing'
        && !isExternalWaiting(item.plan.waiting)
        && assigneeOf(item.plan) === member.id).length
        + receipts().filter((item) => {
          if (item.step?.assignee !== member.id) return false;
          const hit = ledger.get(item.plan);
          return !!hit && hit.plan.state !== 'doing';
        }).length;
      if (working >= rules.perMember) return { hold: { reason: 'busy', member: member.id } };
      return { turn: { home, plan, memberId: member.id, rule: readiness.ready ? 'ready' as const : 'due' as const, quotaPercent: rules.quotaPercent } };
    };
    const autoTurn = (id: string) => {
      const checked = autoCheck(id);
      return checked && 'turn' in checked ? checked.turn : undefined;
    };
    /** Whether any quota window limiting the member's model is at the threshold, and when it resets. Pace forecasts are for people to read. */
    async function quotaStatus(memberId: string, percent: number): Promise<{ limited: boolean; retryAt?: number; unknown?: true }> {
      const member = members.get(memberId);
      if (!member || member.kind !== 'agent') return { limited: false };
      try {
        const windows = await Promise.race([
          entry.invoke('keys.quota', { name: member.adapter, member: member.id }) as Promise<QuotaWindow[]>,
          new Promise<never>((_, reject) => setTimeout(() => reject(new Error('quota timeout')), 15_000).unref()),
        ]);
        if (!Array.isArray(windows)) return { limited: false };
        const now = Date.now();
        let limited = false;
        let retryAt: number | undefined;
        // Only the pool of the model the member runs on: another pool being full leaves this one free.
        for (const window of quotaWindowsFor(windows, ctx.when('models')?.effectiveModel(member.id))) {
          if (window.usedPercent === undefined || window.usedPercent < percent) continue;
          limited = true;
          if (window.resetsAt && Number.isFinite(window.resetsAt) && window.resetsAt > now) retryAt = Math.max(retryAt ?? 0, window.resetsAt);
        }
        return { limited, retryAt };
      } catch (error) {
        // An adapter with no quota feature can still receive work. A failed provider probe is inconclusive.
        if (error instanceof HttpError && error.status === 404 && members.get(memberId)?.enabled) return { limited: false };
        return { limited: false, unknown: true };
      }
    }
    const pendingWaitQuota = new Set<string>();
    function syncWaitingReset(planId: string, memberId: string, since: number): void {
      if (hostHome.checkOnly || memberId === OWNER_ID) return;
      const member = members.get(memberId);
      if (!member || member.kind !== 'agent') return;
      const token = `${planId}:${since}`;
      if (pendingWaitQuota.has(token)) return;
      pendingWaitQuota.add(token);
      void quotaStatus(memberId, autoStart().quotaPercent).then((status) => {
        if (autoStopped || !status.limited || !status.retryAt) return;
        const found = ledger.get(planId);
        if (!found) return;
        const { topic: home, plan } = found;
        if (planArchived(topics, home, plan) || plan.state !== 'doing' || !isMemberWaiting(plan.waiting)) return;
        if (plan.waiting.on !== memberId || plan.waiting.since !== since || plan.waiting.until !== undefined) return;
        replace(home, plan, { ...plan, waiting: { ...plan.waiting, until: status.retryAt } });
      }).catch((error) => {
        ctx.runtime.onError('plans waiting quota ' + planId, error);
      }).finally(() => {
        pendingWaitQuota.delete(token);
      });
    }
    const deliveryFor = (plan: Plan, memberId: string) => {
      if (!members.get(memberId)?.enabled || !members.acceptsDelivery(memberId)) return;
      const resolved = resolveDeliveryPlace(ctx.runtime, plan, memberId, isMemberWaiting(plan.waiting) && plan.waiting.on === memberId ? 'wait' : 'escalate');
      return resolved.place ? resolved : undefined;
    };
    const deliveryPlace = (plan: Plan, memberId: string) => deliveryFor(plan, memberId)?.place;
    const blockedWaits = blockedPlanWaits(ctx, everywhere);
    function returnUndelivered(planId: string, { fact, step }: BlockedWait) {
      const receipt = a2a.returnBlockedHandoff(fact.id, step.by);
      if (!receipt) return;
      const current = ledger.get(planId);
      if (!current || !isMemberWaiting(current.plan.waiting) || current.plan.waiting.since !== step.at || current.plan.waiting.on !== step.waitingOn) return;
      const assignee = assigneeOf(current.plan);
      const returned = assignee && messages.forMember(assignee).get(receipt.messageId);
      if (!assignee || !returned || returned.topicId !== receipt.topicId || !returned.to.includes(assignee)) return;
      const { waiting, ...next } = current.plan;
      replace(current.topic, current.plan, { ...next, trail: [...next.trail, {
        what: 'continued', by: sender.id, at: Date.now(), where: address.message(returned.topicId, returned.id),
        why: '原交办尚未确认送达，已交还原跟进成员处理',
      }] });
    }
    function claimBlockedWait(
      home: Topic,
      plan: Plan,
      blocked: BlockedWait,
      delivery: NonNullable<ReturnType<typeof deliveryFor>>,
    ) {
      const latest = ledger.get(plan.id);
      if (!latest || latest.plan.state !== 'doing' || planArchived(topics, latest.topic, latest.plan) || !isMemberWaiting(latest.plan.waiting)) return;
      const freshHome = latest.topic;
      const freshPlan = latest.plan;
      const waitWhy = latest.plan.waiting.why;
      const { fact, step: declared } = blocked;
      const recipient = declared.waitingOn!;
      let where = !fact.remaining.includes(recipient) ? receivedHandoff(ctx, fact, recipient) : undefined;
      if (!where) {
        if (fact.state !== 'pending' || !fact.remaining.includes(recipient) || blockedWaits.forEvent(fact)?.plan.id !== freshPlan.id) return;
        if (!fact.canResume || fact.contacts?.[recipient]) {
          returnUndelivered(freshPlan.id, blocked);
          return;
        }
        const member = members.get(recipient)!;
        const safeWhy = delivery.redactWaitWhy ? i18n.render(ltext('plansAttention.privateWaitWhy')) : waitWhy;
        const content = blockedClaimContent(ctx.runtime, freshPlan, member, safeWhy, delivery.place!, delivery.includeRequestLink, delivery.redactWaitWhy);
        const receipt = quietly(() => a2a.claimBlockedHandoff(fact.id, {
          from: sender, viewerId: declared.by, memberId: recipient, content, visibility: delivery.place!.visibility,
        }));
        where = receipt && receivedHandoff(ctx, fact, recipient, receipt);
        if (!where) {
          returnUndelivered(freshPlan.id, blocked);
          return;
        }
      }
      if (freshPlan.trail.some((s) => s.what === 'reminded' && s.where === where)) return;
      const delivered = messages.forMember(recipient).get(where.split('/')[1]!)!;
      const step: Step = { what: 'reminded', at: delivered.createdAt, by: delivered.from.id, where };
      const trail = [...freshPlan.trail, step];
      if (step.at < freshPlan.trail.at(-1)!.at) trail.sort((a, b) => a.at - b.at);
      replace(freshHome, freshPlan, { ...freshPlan, trail });
    }
    const reconcileBlockedWaitAnswers = () => {
      for (const { topic: home, plan } of ledger.openEntries()) {
        if (planArchived(topics, home, plan) || plan.state !== 'doing' || !isMemberWaiting(plan.waiting)) continue;
        const blocked = blockedWaits.forWait(plan);
        if (!blocked) continue;
        const reply = answeredBlockedWait(ctx, blocked, plan.waiting.on);
        if (!reply) continue;
        blockedWaits.resolve(blocked);
        const next: Plan = {
          ...plan,
          trail: [...plan.trail, {
            what: 'continued', at: reply.createdAt, by: reply.from.id, where: address.message(reply.topicId, reply.id),
          }],
        };
        delete next.waiting;
        replace(home, plan, next);
        const replyMsg = messages.stored(reply.id);
        const assignee = assigneeOf(next);
        if (assignee && !replyMsg?.to.includes(assignee)) wakeAssigneeOnReturn(next, reply.from.id);
      }
    };
    const handlingWait = new Set<string>();
    async function handleWaitingWake(planId: string, mode: 'due' | 'enabled' | 'blocked'): Promise<void> {
      if (autoStopped || handlingWait.has(planId)) return;
      handlingWait.add(planId);
      try {
        const initial = ledger.get(planId);
        if (!initial) return;
        const { topic: initialHome, plan: snap } = initial;
        if (planArchived(topics, initialHome, snap) || snap.state !== 'doing' || !isMemberWaiting(snap.waiting) || !snap.at) return;
        const { on, since, until } = snap.waiting;
        const owner = planOwnerOf(snap);
        if (on === owner || (mode === 'blocked' && until !== undefined && until > Date.now())) return;
        if (deliveryPlace(snap, on)) {
          const status = await quotaStatus(on, autoStart().quotaPercent);
          if (autoStopped) return;
          const fresh = ledger.get(planId);
          if (!fresh) return;
          const { topic: home, plan } = fresh;
          if (planArchived(topics, home, plan) || plan.state !== 'doing' || !isMemberWaiting(plan.waiting) || plan.waiting.on !== on || plan.waiting.since !== since || plan.waiting.until !== until || !plan.at) return;
          const evidence = blockedWaits.forWait(plan);
          if (mode === 'blocked' && !evidence) return;
          if (evidence && status.unknown) {
            returnUndelivered(plan.id, evidence);
            return;
          }
          const roundKey = `wait:${plan.waiting.seq ?? 1}`;
          const rs = actionIndex.roundState(plan.id, roundKey);
          if (rs.pending) return;
          if (mode === 'enabled' && (rs.closedTier > 0 || rs.continueCount > 0)) return;
          if (mode === 'due' && until !== undefined && rs.lastAt >= until) return;
          if (status.limited) {
            if (status.retryAt && status.retryAt > Date.now() + 5_000) {
              replace(home, plan, { ...plan, waiting: { ...plan.waiting, until: status.retryAt } });
              return;
            }
            if (mode === 'enabled') return;
          } else {
            const delivery = deliveryFor(plan, on);
            if (delivery?.place) {
              if (evidence) {
                if (answeredBlockedWait(ctx, evidence, on)) {
                  reconcileBlockedWaitAnswers();
                  return;
                }
                claimBlockedWait(home, plan, evidence, delivery);
                return;
              }
              const assignee = assigneeOf(plan), createdBy = plan.trail[0]?.by;
              const by = (assignee && assignee !== on ? assignee : undefined) ?? (createdBy && createdBy !== on ? createdBy : undefined) ?? planOwnerOf(plan);
              sendPlanActionCard(home, plan, {
                tier: 1, kind: 'nudge', target: on, by, role: 'handler', roundKey, title: plan.title,
                why: delivery.redactWaitWhy ? tr('privateWaitWhy') : plan.waiting.why,
                elapsed: formatElapsed(Math.max(0, Date.now() - since), i18n.lang()), handlerName: nameOf(on),
                isWaitNudge: true, continueCount: rs.continueCount, place: delivery.place,
                includeRequestLink: delivery.includeRequestLink, redactWaitWhy: delivery.redactWaitWhy,
              }, Date.now());
              return;
            }
          }
        }
        if (mode === 'enabled') return;
        const fresh = ledger.get(planId);
        if (!fresh) return;
        const { topic: home, plan } = fresh;
        if (planArchived(topics, home, plan) || plan.state !== 'doing' || !isMemberWaiting(plan.waiting) || plan.waiting.on !== on || plan.waiting.since !== since || plan.waiting.until !== until || !plan.at) return;
        const blocked = blockedWaits.forWait(plan);
        if (blocked) {
          returnUndelivered(plan.id, blocked);
          return;
        }
        if (mode === 'blocked') return;
        const roundKey = `wait:${plan.waiting.seq ?? 1}`;
        const rs = actionIndex.roundState(plan.id, roundKey);
        if (rs.pending || rs.ownerSettled) return;
        const assignee = assigneeOf(plan);
        const place = assignee && assignee !== on ? deliveryPlace(plan, assignee) : undefined;
        if (assignee && place) {
          const assigneeMember = members.get(assignee)!;
          const waitWhy = plan.waiting.why;
          const reason = `等 ${nameOf(on)} 已到期，对方当前仍不可用，交还 ${assigneeMember.name} 接续`;
          try {
            const { message } = quietly(() => a2a.send({
              ...place, from: sender, targets: [assignee], requireRecipient: true,
              content: i18n.render(ltext('plansAttention.waitReturn', {
                handle: assigneeMember.handle, name: nameOf(on), plan: '#' + planAddress(plan), why: waitWhy,
              })),
            }));
            const next: Plan = {
              ...plan,
              trail: [...plan.trail, { what: 'continued', at: Date.now(), by: sender.id, where: address.message(message.topicId, message.id), why: reason }],
            };
            delete next.waiting;
            replace(home, plan, next);
            return;
          } catch (error) {
            ctx.runtime.onError('plans waiting return ' + plan.id, error);
          }
        }
        const planOwner = planOwnerOf(plan), work = plan.at ? topics.get(plan.at) : undefined;
        const topicId = work && work.deletedAt === null && work.archivedAt === null ? work.id : home.id;
        sendPlanActionCard(home, plan, {
          tier: 4, kind: 'owner-escalate', target: planOwner, by: planOwner, role: 'owner', roundKey, title: plan.title,
          why: tr('waitDueUndeliverable', { name: nameOf(on), why: plan.waiting.why }),
          elapsed: formatElapsed(Math.max(0, Date.now() - since), i18n.lang()), handlerName: nameOf(on),
          place: { topicId }, includeRequestLink: false, redactWaitWhy: false,
        }, Date.now());
      } finally {
        handlingWait.delete(planId);
      }
    }
    /** One pass over the noted plans with an arrangement. A change that comes during a pass is read in one more pass after it. */
    async function startReady() {
      if (autoRunning) { autoAgain = true; return; }
      autoRunning = true;
      try {
        do {
          autoAgain = false;
          const ids = ledger.openEntries().filter(({ plan }) => plan.state === 'later' && plan.dispatch)
            .sort((a, b) => a.plan.trail[0]!.at - b.plan.trail[0]!.at).map(({ plan }) => plan.id);
          // Handoffs that went out but were not recorded: record them first, whoever started them.
          for (const receipt of receipts()) {
            const current = ledger.get(receipt.plan);
            if (!current) { dropReceipt(receipt.plan); continue; }
            try {
              const sent = pendingStart(current.plan);
              if (!sent || !topics.get(sent.at)) continue;
              const next = { ...current.plan, trail: [...current.plan.trail] };
              recordStart(next, sent);
              replace(current.topic, current.plan, next);
            } catch (error) {
              ctx.runtime.onError('plans auto start record ' + receipt.plan, error);
            }
          }
          for (const id of ids) {
            const checked = autoCheck(id);
            if (!checked || 'hold' in checked) {
              holdAuto(id, checked?.hold);
              continue;
            }
            const { turn } = checked;
            const quotaWait = autoQuotaWait.get(id);
            if (quotaWait && quotaWait.memberId === turn.memberId && quotaWait.until > Date.now()) {
              holdAuto(id, { reason: 'quota', member: turn.memberId, until: quotaWait.until });
              continue;
            }
            const read = credentials;
            // A credential that does not resolve now (a client account signed out) keeps this plan queued; others go on.
            const key = members.get(turn.memberId)?.key;
            if (key) {
              try {
                await ctx.get('instances').resolveKey(key);
              } catch {
                holdAuto(id, { reason: 'credential', member: turn.memberId });
                continue;
              }
            }
            const quota = await quotaStatus(turn.memberId, turn.quotaPercent);
            // A changed credential invalidates a queue decision as well as permission to hand off.
            if (credentials !== read) { autoAgain = true; continue; }
            if (quota.limited) {
              const until = quota.retryAt ?? Date.now() + autoBackoffMs;
              autoQuotaWait.set(id, { until, memberId: turn.memberId });
              holdAuto(id, { reason: 'quota', member: turn.memberId, until });
              autoWake();
              continue;
            }
            autoQuotaWait.delete(id);
            holdAuto(id, undefined);
            // Nothing is awaited from here to the handoff: judge on what is current now, and hand off that version.
            const now = autoTurn(id);
            if (!now || now.memberId !== turn.memberId) continue;
            let next: Plan;
            let handed: ReturnType<typeof launch>;
            try {
              next = { ...now.plan, trail: [...now.plan.trail] };
              handed = launch(now.home, next, {}, { member: now.memberId }, sender, { by: sender.id, why: autoRules[now.rule] });
            } catch (error) {
              autoFailed.set(id, Date.now());
              holdAuto(id, { reason: 'retry', member: now.memberId, until: Date.now() + autoBackoffMs });
              autoWake();
              ctx.runtime.onError('plans auto start ' + id, error);
              continue;
            }
            try {
              replace(now.home, now.plan, next);
            } catch (error) {
              // Sent, not recorded: the receipt stays, and the next pass (or any start) records it.
              autoWake();
              ctx.runtime.onError('plans auto start record ' + id, error);
              continue;
            }
            const { target, where } = handed;
            if (target.id !== now.home.id) {
              quietly(() => messages.publish({ topicId: now.home.id, from: sender, threadable: false,
                content: `${autoRules[now.rule]}，规划${planLink(now.plan)}交给主题 ${link(target.title, where ?? address.topic(target.id))}。` }));
            }
          }
        } while (autoAgain && !autoStopped);
      } finally {
        autoRunning = false;
        if (!autoStopped) autoWake();
      }
    }
    // A deployment item passed on another version than its target runs now does not hold for a plan still open: it goes
    // back to pending. Checked once the running versions are read, and again whenever a plugin changes.
    function resetStale() {
      const books: [Topic, Plan[]][] = [];
      for (const topicId of ledger.bookIds()) {
        const topic = topics.get(topicId);
        if (!topic || topic.deletedAt !== null) continue;
        let changed = false;
        const items = bookOf(topic).map((plan) => {
          if (plan.state === 'done' || plan.state === 'dropped') return plan;
          const stale = staleChecks(plan.acceptance, running);
          if (!stale.length) return plan;
          changed = true;
          const ids = new Set(stale.map((item) => item.id));
          return {
            ...plan,
            acceptance: plan.acceptance!.map((item) => ids.has(item.id) ? { ...item, state: 'pending' as const } : item),
            trail: [...plan.trail, ...stale.map((item) => ({ at: Date.now(), by: sender.id, what: 'checked' as const,
              why: `${targetText(item.target!)} 现在运行的版本是 ${(item.target!.plugin ? running.plugins[item.target!.plugin] : running.commit) ?? '未知'}，与验收时（${item.checked?.plugin ?? item.checked?.commit ?? '未知'}）不同，退回待验：${acceptanceLine({ ...item, state: 'pending' })}` }))],
          };
        });
        if (changed) books.push([topic, items]);
      }
      if (books.length) {
        try { save(books); } catch (error) { ctx.runtime.onError('plans acceptance reset', error); }
      }
    }
    if (!hostHome.checkOnly) {
      const refresh = (event?: { name?: string; kind?: string }) => {
        const consoleReloaded = event?.name === CONSOLE_PLUGIN && event.kind !== 'configured';
        const beforeEpoch = runningEpoch;
        reading = reading.then(() => readRunning(consoleReloaded)).then(() => {
          if (cardsStopped) return;
          resetStale();
          if (runningEpoch !== beforeEpoch) syncPlans();
          versionsRead = true;
          queueAcceptanceCards(ledger.bookIds());
        });
        return reading;
      };
      ctx.onReady(() => refresh());
      ctx.on('plugin.changed', (event) => refresh(event));
    }
    if (!hostHome.checkOnly && receipts().length) setTimeout(() => void startReady(), 0).unref();
    // Holds belong to the durable transport record. Only the active observations are kept here for changes to a plan.
    const heldHandoffs = new Map<string, { id: string; sourceTopicId: string; viewer: string }>();
    const observeBlocked = (event: { id: string; sourceTopicId: string }) => {
      const match = blockedWaits.forEvent(event);
      if (!match) return false;
      const { topic: home, plan, step, fact } = match, on = step.waitingOn!;
      if (fact.state !== 'pending' || !fact.remaining.includes(on)) return false;
      if (planArchived(topics, home, plan)) return false;
      const active = plan.state === 'doing' && isMemberWaiting(plan.waiting) && plan.waiting.since === step.at && plan.waiting.on === on;
      if (!active) {
        // An old approval, assignment or completed job cannot be revived by replaying its event.
        blockedWaits.resolve(match);
        return false;
      }
      heldHandoffs.set(fact.id, { id: fact.id, sourceTopicId: fact.sourceTopicId, viewer: step.by });
      if (on === planOwnerOf(plan) || (plan.waiting!.until !== undefined && plan.waiting!.until > Date.now())) {
        return true;
      }
      if (!fact.canResume || fact.contacts?.[on] || !deliveryPlace(plan, on)) {
        returnUndelivered(plan.id, match);
        return false;
      }
      const prior = receivedHandoff(ctx, fact, on);
      if (prior) {
        const original = messages.forMember(on).get(prior.split('/')[1]!);
        if (original?.from.id === sender.id && original.content.includes('#' + step.where)) {
          blockedWaits.resolve(match);
          return false;
        }
      }
      if (answeredBlockedWait(ctx, match, on)) {
        reconcileBlockedWaitAnswers();
        return false;
      }
      void handleWaitingWake(plan.id, 'blocked').catch((error) => {
        ctx.runtime.onError('plans blocked handoff ' + plan.id, error);
        returnUndelivered(plan.id, match);
      });
      return true;
    };
    if (!hostHome.checkOnly) {
      ctx.use({
        phase: Phase.HANDOFF_BLOCKED,
        handle(event) {
          if (observeBlocked(event)) event.hold();
          else heldHandoffs.delete(event.id);
        },
        get: () => ({
          title: '接管被接力深度拦住的规划等待交办并跟进恢复',
          when: '规划在等待受阻交办的对应成员时',
        }),
      });
      ctx.on('plans.changed', () => {
        for (const held of heldHandoffs.values()) {
          if (observeBlocked(held)) continue;
          heldHandoffs.delete(held.id);
          const pending = a2a.blockedHandoffs(held.sourceTopicId, held.viewer).some((h) => h.id === held.id && h.state === 'pending');
          if (pending) a2a.returnBlockedHandoff(held.id, held.viewer);
        }
      });
      ctx.on('message.appended', ({ message }) => {
        if (own || message.from.kind !== 'member') return;
        const fromId = message.from.id;
        if (ledger.openEntries().some(({ plan }) => plan.state === 'doing' && isMemberWaiting(plan.waiting) && plan.waiting.on === fromId)) {
          reconcileBlockedWaitAnswers();
        }
      });
      ctx.onReady(() => {
        reconcileBlockedWaitAnswers();
        // Recover any answered action cards whose outcome was interrupted by a reload/restart.
        const cards = ctx.when('cards');
        if (!cards) return;
        void (async () => {
          for (const message of messages.withPart({ type: 'card', state: 'answered' })) {
            if (!fromPlans(message)) continue;
            const card = actionCardPart(message);
            if (!card?.answer || card.outcome || card.answer.filled) continue;
            try {
              const result = await useActionAnswer({ message, card, answer: card.answer });
              const outcome = result && 'ok' in result ? result : result?.outcome;
              if (outcome) cards.report(message.id, { outcome });
            } catch (error) {
              ctx.runtime.onError('plans recover action card ' + message.id, error);
            }
          }
        })();
      });
    }
    const hasSeparateCard = (plan: Plan): boolean => {
      if (acceptancePart(messages.get(acceptancePlace(plan)?.split('/')[1] ?? ''))?.state === 'pending') return true;
      if (hasPendingWaitCard(plan, planOwnerOf(plan))) return true;
      const state = blockedWaits.forWait(plan)?.fact.state;
      return state === 'escalated' || state === 'returned';
    };
    const failedActionSends = new Map<string, number>();
    const syncPlanActionCards = (items: ({ topic: Topic; plan: Plan } & Observation)[], now: number) => {
      const cards = ctx.when('cards');
      if (!cards) return [];
      const desiredByPlan = new Map<string, { home: Topic; plan: Plan; spec: PlanActionSpec }>();
      for (const { topic: home, plan, actionCard } of items) {
        if (!actionCard || hasSeparateCard(plan)) continue;
        desiredByPlan.set(plan.id, { home, plan, spec: actionCard });
      }
      // Close any pending action card whose plan/roundKey/tier/kind is no longer desired.
      for (const msg of actionIndex.pendingFor()) {
        const data = actionCardData(actionCardPart(msg));
        if (!data) continue;
        const desired = desiredByPlan.get(data.plan)?.spec;
        if (!desired || desired.roundKey !== data.roundKey || desired.tier !== data.tier || desired.kind !== data.kind) {
          try {
            cards.close(msg.id, tr('outcome.superseded'), { reason: 'superseded' });
          } catch (error) {
            ctx.runtime.onError('plans close action card ' + msg.id, error);
          }
        }
      }
      const sent: { planId: string; tier: PlanActionTier; at: number }[] = [];
      for (const { home, plan, spec } of desiredByPlan.values()) {
        if (spec.tier === 1 && spec.isWaitNudge && blockedWaits.forWait(plan)) {
          void handleWaitingWake(plan.id, 'blocked');
          continue;
        }
        const rs = actionIndex.roundState(plan.id, spec.roundKey);
        if (rs.pending && rs.pending.data.tier === spec.tier && rs.pending.data.kind === spec.kind) continue;
        if (!spec.place.topicId) continue;
        const failKey = `${plan.id}:${spec.roundKey}:${spec.tier}`;
        const lastFail = failedActionSends.get(failKey);
        if (lastFail !== undefined && now - lastFail < attentionMs) continue;
        try {
          const created = sendPlanActionCard(home, plan, spec, now);
          if (created) {
            failedActionSends.delete(failKey);
            sent.push({ planId: plan.id, tier: spec.tier, at: created.createdAt });
          }
        } catch (error) {
          failedActionSends.set(failKey, now);
          ctx.runtime.onError('plans action card ' + plan.id, error);
        }
      }
      return sent;
    };
    if (!hostHome.checkOnly) progressTracker = watchPlanProgress(ctx, sender, ledger, actionIndex, attentionMs, {
      isOwnerAcceptance,
      hasPendingWaitCard: (plan) => hasPendingWaitCard(plan, planOwnerOf(plan)),
      ready() { void startReady(); },
      onSignalsChanged() { syncPlans(); },
      waitDue(_home, plan) { void handleWaitingWake(plan.id, 'due'); },
      syncActionCards: syncPlanActionCards,
    });
    const wakeAssigneeForExternal = (plan: Plan, reason: string, externalUrl?: string) => {
      const assignee = assigneeOf(plan);
      if (!assignee || !plan.at) return;
      const work = topics.get(plan.at);
      if (!work || work.archivedAt !== null || work.deletedAt !== null) return;
      const member = members.get(assignee);
      if (!member?.enabled || !members.acceptsDelivery(assignee) || !a2a.worksIn(work.id, assignee)) return;
      const urlNote = externalUrl ? `（[查看外部对象](${externalUrl})）` : '';
      try {
        quietly(() => a2a.send({
          topicId: work.id, from: sender, targets: [assignee], requireRecipient: true,
          content: `@${member.handle} 规划${planLink(plan)}的外部条件等待已结束${urlNote}：${reason}。请继续推进或更新规划状态。`,
        }));
      } catch (error) {
        ctx.runtime.onError('plans external wake ' + plan.id, error);
      }
    };
    const runOneExternalCheck = async (planId: string, seq: number) => {
      const slot = externalCheckSchedule.get(planId);
      if (!slot || slot.seq !== seq || slot.inFlight || externalCheckStopped) return;
      const initial = ledger.get(planId);
      if (!initial) { externalCheckSchedule.delete(planId); return; }
      const { topic: initHome, plan: initPlan } = initial;
      if (planArchived(topics, initHome, initPlan) || initPlan.state !== 'doing'
        || !isExternalWaiting(initPlan.waiting) || (initPlan.waiting.seq ?? 1) !== seq || !initPlan.at) {
        externalCheckSchedule.delete(planId);
        return;
      }
      const checkSpec = initPlan.waiting.check;
      slot.inFlight = true;
      try {
        const result = await runExternalCheckOp(ctx, checkSpec, initPlan.at);
        if (externalCheckStopped) return;
        const fresh = ledger.get(planId);
        if (!fresh) { externalCheckSchedule.delete(planId); return; }
        const { topic: home, plan } = fresh;
        if (planArchived(topics, home, plan) || plan.state !== 'doing'
          || !isExternalWaiting(plan.waiting) || (plan.waiting.seq ?? 1) !== seq || !plan.at) {
          externalCheckSchedule.delete(planId);
          return;
        }
        const check = plan.waiting.check;
        const waitWhy = plan.waiting.why;
        const label = check.label || check.op;
        const resolvedUrl = result.url ?? check.url;
        const now = Date.now();
        if (result.met) {
          if (hasConsoleTarget(plan.acceptance)) syncConsoleVersion(true);
          const onMet = check.onMet ?? 'done';
          const openAcc = onMet === 'done' ? unmet(plan.acceptance, running) : [];
          const condText = describeCondition(check.when);
          const next: Plan = { ...plan, trail: [...plan.trail] };
          delete next.waiting;
          if (onMet === 'done' && !openAcc.length) {
            let receiptWhere: string | undefined;
            const work = topics.get(plan.at);
            if (work && work.archivedAt === null && work.deletedAt === null) {
              const labelLink = resolvedUrl ? `[${label}](${resolvedUrl})` : label;
              const sent = quietly(() => messages.publish({
                topicId: work.id, from: sender, threadable: false,
                content: `外部条件已满足，规划${planLink(plan)}已自动结项（${labelLink}，条件：${condText}）：${waitWhy}`,
              }));
              receiptWhere = address.message(sent.topicId, sent.id);
            }
            next.state = 'done';
            next.trail.push({
              at: now, by: sender.id, what: 'done',
              ...(receiptWhere ? { where: receiptWhere } : {}),
              why: `外部条件满足，自动结项（${label}：${condText}）`,
            });
            externalCheckSchedule.delete(planId);
            replace(home, plan, next);
          } else {
            const reason = onMet === 'done'
              ? `外部条件已满足（${label}：${condText}），但仍有 ${openAcc.length} 项验收未通过，交回负责人完成验收后结项`
              : `外部条件已满足（${label}：${condText}），交回负责人继续推进`;
            next.trail.push({ at: now, by: sender.id, what: 'continued', why: reason });
            externalCheckSchedule.delete(planId);
            replace(home, plan, next);
            wakeAssigneeForExternal(next, reason, resolvedUrl);
          }
          return;
        }
        if (result.failed) {
          const failText = check.failWhen ? describeCondition(check.failWhen) : '命中失败条件';
          const reason = `外部条件未满足（${label}：${failText}），交回负责人处理`;
          const next: Plan = {
            ...plan,
            trail: [...plan.trail, { at: now, by: sender.id, what: 'continued', why: reason }],
          };
          delete next.waiting;
          externalCheckSchedule.delete(planId);
          replace(home, plan, next);
          wakeAssigneeForExternal(next, reason, resolvedUrl);
          return;
        }
        // Still pending: refresh URL if newly discovered and schedule next check.
        slot.failures = 0;
        slot.nextAt = now + checkIntervalMs(check);
        if (resolvedUrl && resolvedUrl !== check.url) {
          replace(home, plan, { ...plan, waiting: { ...plan.waiting, check: { ...check, url: resolvedUrl } } });
        }
      } catch (error) {
        if (externalCheckStopped) return;
        const fresh = ledger.get(planId);
        if (!fresh) { externalCheckSchedule.delete(planId); return; }
        const { topic: home, plan } = fresh;
        if (planArchived(topics, home, plan) || plan.state !== 'doing'
          || !isExternalWaiting(plan.waiting) || (plan.waiting.seq ?? 1) !== seq || !plan.at) {
          externalCheckSchedule.delete(planId);
          return;
        }
        slot.failures += 1;
        const permanent = isPermanentCheckError(error);
        const detail = formatCheckError(error);
        const label = plan.waiting.check.label || plan.waiting.check.op;
        if (permanent || slot.failures >= MAX_CONSECUTIVE_CHECK_FAILURES) {
          const reason = `外部条件检查${permanent ? '失败' : `连续失败 ${MAX_CONSECUTIVE_CHECK_FAILURES} 次`}（${label}）：${detail}`;
          const next: Plan = {
            ...plan,
            trail: [...plan.trail, { at: Date.now(), by: sender.id, what: 'continued', why: reason }],
          };
          delete next.waiting;
          externalCheckSchedule.delete(planId);
          replace(home, plan, next);
          wakeAssigneeForExternal(next, reason, plan.waiting.check.url);
        } else {
          slot.nextAt = Date.now() + Math.max(checkIntervalMs(plan.waiting.check), 60_000 * slot.failures);
        }
      } finally {
        slot.inFlight = false;
        if (!externalCheckStopped) scheduleExternalChecks();
      }
    };
    const scheduleExternalChecks = () => {
      clearTimeout(externalCheckTimer);
      externalCheckTimer = undefined;
      if (externalCheckStopped || hostHome.checkOnly || !ctx.runtime.ready) return;
      const now = Date.now();
      const activeIds = new Set<string>();
      for (const { topic: home, plan } of ledger.openEntries()) {
        if (planArchived(topics, home, plan) || plan.state !== 'doing' || !isExternalWaiting(plan.waiting) || !plan.at) continue;
        const seq = plan.waiting.seq ?? 1;
        activeIds.add(plan.id);
        const existing = externalCheckSchedule.get(plan.id);
        if (!existing || existing.seq !== seq) {
          // Existing external wait restored on startup/reload reconciles quickly (2s) without delaying full check interval.
          externalCheckSchedule.set(plan.id, { seq, nextAt: now + 2_000, failures: 0, inFlight: false });
        }
      }
      for (const id of externalCheckSchedule.keys()) {
        if (!activeIds.has(id)) externalCheckSchedule.delete(id);
      }
      let earliest = Infinity;
      for (const [id, slot] of externalCheckSchedule) {
        if (slot.inFlight) continue;
        if (slot.nextAt <= now) {
          void runOneExternalCheck(id, slot.seq);
          continue;
        }
        if (slot.nextAt < earliest) earliest = slot.nextAt;
      }
      if (Number.isFinite(earliest)) {
        externalCheckTimer = setTimeout(() => {
          externalCheckTimer = undefined;
          scheduleExternalChecks();
        }, Math.min(2 ** 31 - 1, Math.max(1, earliest - Date.now()))).unref();
      }
    };
    const stopExternalChecks = () => {
      externalCheckStopped = true;
      clearTimeout(externalCheckTimer);
      externalCheckTimer = undefined;
      externalCheckSchedule.clear();
    };
    if (!hostHome.checkOnly) {
      ctx.on('plans.changed', () => scheduleExternalChecks());
      ctx.on('topic.updated', ({ tree, trashChanged }) => {
        if (tree?.archiveDelta || trashChanged?.length) scheduleExternalChecks();
      });
      ctx.on('host.stopping', stopExternalChecks);
      ctx.effect(stopExternalChecks);
      ctx.onReady(scheduleExternalChecks);
    }
  },
});

export default plansPlugin;
