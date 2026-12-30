import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  address, apiPath, errorText, firstLineSync, HttpError, ljoin, log, ltext, object, Phase as HookPhase, readJson, removePathSync, startChild, topicLink, writeJson,
} from 'hostlet/sdk';
import type {
  ExternalPluginContext, Home, LiveTurn, LText, NoticeAction, NoticeGroup, Ctx, RestartAsker as Asker,
  RestartBusyCheck, RestartPhase as Phase, RestartStatus, TempDirectory,
} from 'hostlet/sdk';
import { restartAlternatives } from './scope.ts';

/** A member whose turn ended for the restart: it was asked to end it, or it was cut off. It goes on afterwards. */
interface Stopped {
  topicId: string;
  memberId: string;
  cut?: boolean;
  turnId?: string;
}

/** What is kept across the restart, so that everyone it concerned can be told how it went. */
interface Saved {
  askers: Asker[];
  stopped: Stopped[];
  /** When the previous host started stopping for this restart. */
  stoppedAt: number;
  /** The code that was running when it was first asked for. */
  was?: string;
  /** Set when this plugin was unloaded while the request still waited, rather than the host going for it. */
  waiting?: Waiting;
}

/** Something that would be lost if the host stopped now. */
interface Busy {
  text: string;
  turn?: LiveTurn;
}

type Choice = 'now' | 'idle' | 'later';
type Holding = { phase: 'holding'; since: number; asked?: (Stopped & { messageId: string })[]; overdue?: true };
type Stage = { phase: 'pending' | 'idle' } | Holding;

/** One request to start again, from when it is first asked for until the host goes. Whoever asks meanwhile joins it. */
interface Queue {
  askers: Asker[];
  was?: string;
  timer: NodeJS.Timeout;
  enqueuedAt: number;
  deadline: number | null;
  stage: Stage;
  /** The code that did not come up when it was time to go, and what was wrong: nothing is done until it changes. */
  refused?: { code: string; problem: string };
  /** Presentation state. Dismissing a notice leaves the plan and its deadline intact. */
  remindAt?: number;
  reminderStep: number;
  noticed?: Phase;
  viewKey?: string;
  /** What was last shown as running, so the check that starts before the next look can be shown with it. */
  shown?: Busy[];
  going?: boolean;
  /** A person said not to wait for what runs. Holds until the host goes or the code it would go with does not come up. */
  forced?: true;
}

/**
 * A request that outlives this plugin's code. Loaded again in the same host process, the plugin takes it up where it
 * was; in a later process the host has started again, which is what was asked for.
 */
interface Waiting {
  process: number;
  queue: Omit<Queue, 'askers' | 'was' | 'timer' | 'viewKey' | 'shown' | 'going'>;
  passed?: string;
}

const waitingNotice = 'restart.waiting';
const reminderMinutes = [120, 60, 30, 15];
const reminderStep = (deadline: number | null, now: number) =>
  deadline === null ? 0 : reminderMinutes.filter((minutes) => deadline - now <= minutes * 60_000).length;
const choices = (phase: Phase): readonly Choice[] => phase === 'pending' ? ['now', 'later', 'idle']
  : phase === 'idle' ? ['now', 'later'] : [];
const root = fileURLToPath(new URL('../../../', import.meta.url));
const codeDir = fileURLToPath(new URL('../../', import.meta.url));
const extension = extname(fileURLToPath(import.meta.url));
/** A checkout identifies its revision; a distributed host identifies the installed package. */
const version = (): string => {
  if (existsSync(join(root, '.git'))) {
    const head = firstLineSync('git', ['-C', root, 'log', '-1', '--format=%h %s']);
    if (head) return `${head}${firstLineSync('git', ['-C', root, 'status', '--porcelain']) ? '（另有没提交的改动）' : ''}`;
  }
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
};
const commit = (): string => {
  if (existsSync(join(root, '.git'))) {
    const head = firstLineSync('git', ['-C', root, 'rev-parse', '--short', 'HEAD']);
    if (head) return `${head}${firstLineSync('git', ['-C', root, 'status', '--porcelain']) ? '+changes' : ''}`;
  }
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
};

/** Every file's path, size and time of writing under the running code's directory. */
const stamp = (): string =>
  readdirSync(codeDir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const path = join(entry.parentPath, entry.name);
      const at = statSync(path, { throwIfNoEntry: false });
      return `${path} ${at?.size} ${at?.mtimeMs}`;
    })
    .sort().join('\n');

/**
 * Try the code as it is now, before the host that works is given up for it: its types, then a start on a spare
 * port with an empty data directory (`--check`: it says what did not come up and leaves). Gives what went wrong,
 * or nothing. What only goes wrong with the real data is not found here.
 */
async function trial(home: Home): Promise<string | undefined> {
  const run = async (args: string[], env: Record<string, string | undefined> = {}, temp?: TempDirectory) => {
    const lines: string[] = [];
    const child = startChild(process.execPath, args, { cwd: root, env, onLine: (line) => lines.push(line) });
    const limit = setTimeout(() => child.kill(true), 60_000);
    try {
      temp?.track(child.pid);
      const ended = await child.exited;
      return ended.code === 0 ? undefined : [...lines, ...ended.stderr.trim().split('\n'), ended.code === null ? '（一分钟没有结束，停掉了）' : ''].filter(Boolean).slice(-15).join('\n');
    } finally {
      clearTimeout(limit);
      await child.stop();
    }
  };
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const types = extension === '.ts' && existsSync(tsc) ? await run([tsc, '--noEmit']) : undefined;
  if (types !== undefined) return `类型检查没过：\n${types}`;
  const temp = home.storage.temporary('restart-trial');
  try {
    const nodeOptions = extension === '.ts' ? ['--conditions=source'] : [];
    const start = await run([...nodeOptions, join(codeDir, `main${extension}`), '--home', temp.path, '--check'], {
      HOSTLET_HOST: '127.0.0.1', HOSTLET_PORT: '0', HOSTLET_LISTEN: undefined, HOSTLET_TOPICS_DIR: undefined, HOSTLET_LOG: 'silent', HOSTLET_SUPERVISED: undefined,
    }, temp);
    return start === undefined ? undefined : `新代码起不来：\n${start}`;
  } finally {
    temp.release();
  }
}

/**
 * Starting the host again with the code as it is now, asked for from inside. The process that started the host
 * (`bin/hostlet.js`) is what brings it back; this plugin decides when it is safe to go and says afterwards how it
 * went. A request stays until the host has gone, and whoever asks meanwhile joins it. Nothing running is cut off
 * unless a person says so. A request first reminds the owner, who can let work finish naturally, ask it to wrap
 * up now or snooze the reminder. At the unattended deadline, the host waits for idle.
 */
export function startRestart(ctx: Ctx, home: Home, ext: ExternalPluginContext) {
  const entry = ctx.get('entry');
  const topics = ctx.get('topics');
  const members = ctx.get('members');
  const instances = ctx.get('instances');
  const a2a = ctx.get('a2a');
  const notices = ctx.get('notices');
  const language = ctx.get('i18n');
  ctx.effect(language.register('restart', {
    zh: {
      unnecessary: '当前改动无需整机重启，重启请求未入队。',
      reload: '用 host.plugin_reload 分别重载 {plugins}。',
      refresh: '刷新控制台页面以应用前端改动。',
      nonRuntime: '本次差异只涉及宿主运行时不加载的文件。',
      unchanged: '当前工作区与启动提交一致。',
    },
    en: {
      unnecessary: 'These changes can take effect without restarting the host. The request was not queued.',
      reload: 'Use host.plugin_reload to reload each of {plugins}.',
      refresh: 'Refresh the console to load the frontend changes.',
      nonRuntime: 'The changes are limited to files not loaded by the running host.',
      unchanged: 'The working tree matches the startup commit.',
    },
  }));
  const zh = (text: LText) => language.render(text, undefined, 'zh');
  const push = ctx.get('push');
  const waitMinutes = () => Number(ext.config.get('waitMinutes') ?? 10);
  const file = home.path('data', ext.id, 'pending.json');
  const supervised = !!process.env.HOSTLET_SUPERVISED;
  const notifier = members.register(ctx, { name: '运维', handle: 'ops', icon: 'power', color: { primary: '#ae6448' } });
  const from = notifier.sender;
  ctx.on('plugins.settled', ({ failed }) => {
    if (home.checkOnly) return;
    for (const { name, error } of failed) {
      notices.add({
        key: `plugin.failed:${name}`,
        group: {
          key: 'plugin.failed',
          title: '插件启动失败',
          titleI18n: ltext('host.notice.groups.pluginFailed'),
        },
        from,
        open: address.item('plugins', name),
        text: `插件 ${name} 启动失败：${error}`,
        i18n: ltext('host.notice.plugins.startFailed', { name, error }),
      });
    }
  });
  let queue: Queue | undefined;
  let active = true;
  // A busy hook may still be running when a newer status is published.
  let revision = 0;
  let finishPreviousRestart: (() => void) | undefined;
  /** The code that last came up when it was tried. */
  let passed: string | undefined;
  let trying: Promise<unknown> | undefined;

  const bootCore = home.codeCommit ? `${home.codeCommit}${home.codeCommitClean === false ? '+changes' : ''}` : home.codeVersion;
  const alternatives = () => {
    if (extension !== '.ts' || !home.codeCommit || !home.codeCommitClean) return;
    const reloadable = new Set(ctx.runtime.list()
      .filter(({ state, core }) => state === 'started' && !core)
      .map(({ name }) => name));
    return restartAlternatives(root, home.codeCommit, reloadable);
  };
  const coreChanged = () => {
    const disk = commit();
    if (bootCore === disk) return false;
    if (home.codeCommit) return home.codeCommitClean ? !alternatives() : false;
    return true;
  };
  const busyChecks = new Set<{ check: RestartBusyCheck }>();
  ctx.provide('restart', {
    registerBusy(check) {
      const entry = { check };
      busyChecks.add(entry);
      return () => void busyChecks.delete(entry);
    },
  });
  const coreStatus = (running: string | undefined, queued: boolean, previous?: string) => {
    const pending = queued ? '重启已排队（未生效）' : '重启未排队';
    const stale = !queued && coreChanged() ? '；磁盘核心改动尚未生效' : '';
    return `核心提交：运行中 ${running ?? '未知'}；磁盘 ${commit()}；${pending}${stale}${previous ? `；重启前是：${previous}` : ''}。`;
  };
  const limit = () => waitMinutes() * 60_000;
  const phaseOf = ({ stage, refused, going, remindAt }: Queue): Phase => refused ? 'refused' : going ? 'checking'
    : stage.phase === 'holding' ? (stage.overdue ? 'stalled' : 'holding')
      : remindAt !== undefined ? 'snoozed' : stage.phase;
  const nextDeadline = (q: Queue) => {
    const { stage } = q;
    if (q.refused || q.going) return null;
    const now = Date.now();
    const automatic = q.deadline !== null && q.deadline > now ? q.deadline : null;
    const deadline = stage.phase === 'holding' ? (stage.overdue ? null : stage.since + limit())
      : q.remindAt === undefined ? automatic : Math.min(q.remindAt, automatic ?? q.remindAt);
    return deadline !== null && deadline > now ? deadline : null;
  };
  const nameOf = (memberId: string) => members.get(memberId)?.name ?? memberId;
  const titleOf = (topicId: string) => topics.get(topicId)?.title ?? topicId;
  const pair = (topicId: string, memberId: string) => `${nameOf(memberId)} 在「${titleOf(topicId)}」里`;
  const by = (asker: Asker) => (asker.topicId && asker.memberId ? pair(asker.topicId, asker.memberId) : '人');
  const busy = async (): Promise<Busy[]> => {
    const jobs: (string | string[] | undefined)[] = [];
    for (const { check } of [...busyChecks]) jobs.push(await check());
    return [
      ...topics.list().flatMap((topic) => a2a.live(topic.id).map((turn) => ({ text: `${pair(topic.id, turn.memberId)}的回合`, turn }))),
      ...jobs.flat().filter((what): what is string => !!what).map((text) => ({ text })),
    ];
  };
  /** Send to members in a topic, or append to one running turn while delivery is held. */
  const say = (topicId: string, targets: string[], text: string, turn?: LiveTurn): string | undefined => {
    try {
      if (turn) return a2a.appendDuringHold(turn, { from, content: text })?.id;
      return notifier.send({ topicId, targets, content: text }).message.id;
    } catch (problem) {
      log('restart', `could not tell ${targets.map((memberId) => pair(topicId, memberId)).join(', ')}`, errorText(problem));
      return undefined;
    }
  };
  /** Merge main-line notices that share a topic and body into one multi-target message. */
  const sayGrouped = (entries: Iterable<{ topicId: string; memberId: string; text: string }>) => {
    const groups = new Map<string, { topicId: string; text: string; targets: string[] }>();
    for (const { topicId, memberId, text } of entries) {
      const key = `${topicId}\0${text}`;
      const group = groups.get(key);
      if (group) {
        if (!group.targets.includes(memberId)) group.targets.push(memberId);
      } else {
        groups.set(key, { topicId, text, targets: [memberId] });
      }
    }
    for (const { topicId, targets, text } of groups.values()) say(topicId, targets, text);
  };
  const restartGroup: NoticeGroup = {
    key: 'host-restart',
    title: '宿主重启',
    titleI18n: ltext('host.notice.groups.hostRestart'),
  };
  const receipt = (key: string, text: string, i18n?: LText) =>
    void notices.add({ key, group: restartGroup, from, text, ...(i18n ? { i18n } : {}) });
  const queueNotice = () => notices.list().find((notice) => notice.key === waitingNotice);
  const ref = (topicId: string, memberId: string) => `${nameOf(memberId)} · ${topicLink(topicId, titleOf(topicId))}`;
  const queueDetail = (q: Queue, still: Busy[], phase: Phase, next: number | null) => {
    const at = next === null ? '' : new Date(next).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const heading = phase === 'holding' ? (at ? ltext('host.notice.restart.holding', { at }) : ltext('host.notice.restart.held'))
        : ltext(`host.notice.restart.${phase}`);
    const asked = q.stage.phase === 'holding' ? q.stage.asked : undefined;
    const askers = q.askers.map(({ topicId, memberId, note }) => {
      if (topicId && memberId) return '- ' + ref(topicId, memberId);
      return note ? ljoin(['- ', ltext('host.notice.restart.askerPersonNote', { note: note.replace(/\s+/g, ' ') })]) : ljoin(['- ', ltext('host.notice.restart.askerPerson')]);
    });
    const now = Date.now();
    const appendable = new Set(instances.adapters().filter(({ adapter }) => adapter.append).map(({ name }) => name));
    const on = still.map(({ turn, text }) => {
      if (!turn) return '- ' + text;
      const age = now - turn.startedAt;
      const minutes = Math.floor(age / 60_000);
      return ljoin([
        '- ' + ref(turn.topicId, turn.memberId),
        minutes > 0 ? ltext('host.notice.restart.turnAge', { minutes }) : ltext('host.notice.restart.turnShort'),
        phase === 'holding' && age >= limit() && ltext('host.notice.restart.turnLong'),
        !appendable.has(members.get(turn.memberId)?.adapter ?? '') && ltext('host.notice.restart.turnNoAppend'),
        phase === 'stalled' && ltext('host.notice.restart.turnOverdue'),
      ], ' · ');
    });
    const i18n = ljoin([
      heading,
      (phase === 'pending' || phase === 'idle') && at && ltext('host.notice.restart.automaticAt', { at }),
      ltext('host.notice.restart.sectionAsk', { items: ljoin(askers, '\n') }),
      on.length ? ltext('host.notice.restart.sectionWait', { count: on.length, items: ljoin(on, '\n') }) : '',
      asked?.length ? ltext('host.notice.restart.sectionAsked', { items: asked.map(({ topicId, memberId }) => '- ' + ref(topicId, memberId)).join('\n') }) : '',
      q.refused ? '```\n' + q.refused.problem + '\n```' : '',
    ], '\n\n');
    const actions: NoticeAction[] = choices(phase).map((choice) => {
      const label = ltext(`host.notice.restart.choice.${choice}`);
      return { label: zh(label), labelI18n: label, method: 'POST', path: '/api/host/restart/choose', body: { choice } };
    });
    actions.push({ label: '取消', labelI18n: ltext('host.notice.restart.cancel'), method: 'DELETE', path: '/api/host/restart' });
    if (phase === 'holding' || phase === 'stalled') actions.push({
      label: '不等，现在重启', labelI18n: ltext('host.notice.restart.force'), method: 'POST', path: '/api/host/restart', body: { force: true }, danger: true,
      confirm: {
        title: '不等，现在重启？', titleI18n: ltext('host.notice.restart.forceTitle'),
        ok: '现在重启', okI18n: ltext('host.notice.restart.forceOk'),
        text: still.length
          ? ['将打断以下正在运行的工作。被打断的回合会在重启后自动接着做。', ...still.map(({ text }) => '- ' + text)].join('\n')
          : '宿主将立即重启。',
        textI18n: still.length
          ? ltext('host.notice.restart.forceTextBusy', { items: still.map(({ text }) => '- ' + text).join('\n') })
          : ltext('host.notice.restart.forceTextIdle'),
      },
    });
    if (phase === 'stalled') for (const { turn } of still) {
      if (!turn) continue;
      const name = `${nameOf(turn.memberId)} · ${titleOf(turn.topicId)}`;
      const label = ltext('host.notice.restart.stopTurn', { name });
      const title = ltext('host.notice.restart.stopTitle');
      const text = ltext('host.notice.restart.stopText', { name });
      const ok = ltext('host.notice.restart.stopOk');
      actions.push({
        label: zh(label), labelI18n: label, method: 'POST', path: apiPath('/api/topics/:id/stop', { id: turn.topicId }), danger: true,
        body: { memberId: turn.memberId, turnId: turn.turnId, force: true },
        confirm: { title: zh(title), titleI18n: title, text: zh(text), textI18n: text, ok: zh(ok), okI18n: ok },
      });
    }
    return { from, key: waitingNotice, group: restartGroup, text: zh(i18n), i18n, actions };
  };
  const snapshot = (q: Queue | undefined, still: Busy[]): RestartStatus => {
    const checking = active && !!trying;
    if (!q) return { supervised, checking, waiting: null };
    const phase = phaseOf(q);
    const next = nextDeadline(q);
    const closing = q.stage.phase === 'holding' ? q.stage : undefined;
    return {
      supervised, checking,
      waiting: {
        askers: q.askers.map((asker) => ({ ...asker, by: by(asker) })),
        phase, holding: !q.refused && !!(closing || q.going), next,
        for: still.map((b) => b.text),
        asked: (closing?.asked ?? []).map((one) => pair(one.topicId, one.memberId)),
        detail: phase === 'snoozed' ? null : { ...queueDetail(q, still, phase, next), at: q.enqueuedAt },
        ...(q.refused ? { problem: q.refused.problem } : {}),
      },
    };
  };
  const status = async (): Promise<RestartStatus> => {
    const q = queue;
    const still = q ? await busy() : [];
    return snapshot(queue === q ? q : undefined, still);
  };
  /* The restart status as a one-row collection `restart`: what GET /api/host/restart returns. */
  let sent = '';
  /* Only a status that differs goes out (a new connection gets its own copy): the queue's ticks recompute it often. */
  const publish = (current: RestartStatus, client?: string) => {
    const text = JSON.stringify(current);
    if (!client) {
      if (text === sent) return;
      sent = text;
    }
    push.send('restart', { op: 'replace', items: [current] }, client);
  };
  const changed = (current?: RestartStatus) => {
    if (!active) return;
    const reading = ++revision;
    const announce = (status: RestartStatus) => {
      if (active && revision === reading) {
        ctx.runtime.emit('restart.changed', status);
        publish(status);
      }
    };
    if (current || !queue) announce(current ?? snapshot(undefined, []));
    else void status().then(announce, (error) => ctx.runtime.onError('restart: publishing status', error));
  };
  ctx.on('push.connected', async ({ id }) => {
    const reading = revision;
    const current = await status();
    if (active && revision === reading) publish(current, id);
  });
  const viewKey = (q: Queue, still: Busy[]) => JSON.stringify([
    phaseOf(q), nextDeadline(q), q.askers, q.refused?.problem,
    q.stage.phase === 'holding' ? (q.stage.asked ?? []).map((one) => `${one.turnId ?? ''}:${one.messageId}`) : undefined,
    still.map((b) => b.turn ? b.turn.turnId : b.text),
  ]);
  const publishQueue = (q: Queue, still: Busy[], reissue = false) => {
    q.viewKey = viewKey(q, still);
    q.shown = still;
    const current = snapshot(q, still);
    const { phase, detail } = current.waiting!;
    if (detail) {
      if (reissue) notices.removeKey(waitingNotice);
      const previous = queueNotice();
      if ((previous || reissue || q.noticed !== phase)
        && (previous?.text !== detail.text || JSON.stringify(previous.actions) !== JSON.stringify(detail.actions))) notices.add(detail);
    }
    q.noticed = phase;
    changed(current);
  };
  /** Those who read that they should end their turn. What nobody read is taken back. */
  const readers = (stage: Stage): Stopped[] => {
    const asked = stage.phase === 'holding' ? stage.asked ?? [] : [];
    return asked.flatMap(({ messageId, ...one }) => {
      if (!a2a.unread(one.topicId).some((u) => u.messageId === messageId && u.memberId === one.memberId)) return [one];
      a2a.markRead(one.topicId, one.memberId, messageId);
      return [];
    });
  };

  /**
   * The code as it is now is tried, unless it is what came up last time. One trial at a time. Code that changed while
   * it was being tried is tried again, so what came up is what is on disk.
   */
  const tried = async (): Promise<{ code: string; problem?: string }> => {
    for (;;) {
      while (trying) await trying;
      const code = stamp();
      if (code === passed) return { code };
      const run = trial(home);
      trying = run.catch(() => undefined).finally(() => {
        trying = undefined;
        changed();
      });
      changed();
      const problem = await run.catch((error) => `没能试新代码：${errorText(error)}`);
      if (problem) return { code, problem };
      if (stamp() !== code) continue;
      passed = code;
      return { code };
    }
  };

  const hold = (q: Queue) => {
    q.stage = { phase: 'holding', since: Date.now() };
    a2a.hold(true);
  };
  const isDispatched = (turn: LiveTurn) => turn.origin !== 'host' || turn.dispatchedAt !== undefined;
  /** Ask each dispatched, appendable running turn not yet asked to stop at a safe point after delivery is paused. */
  const askToWrapUp = (q: Queue, still: Busy[]) => {
    if (q.stage.phase !== 'holding') return false;
    const asked = (q.stage.asked ??= []);
    const minutes = waitMinutes();
    const waited = Math.round((Date.now() - q.enqueuedAt) / 60_000);
    let added = false;
    for (const { turn } of still) {
      if (!turn || !isDispatched(turn) || asked.some((one) => one.turnId === turn.turnId)) continue;
      if (!instances.canAppend(turn.topicId, turn.memberId)) continue;
      const messageId = say(turn.topicId, [turn.memberId], [
        `宿主要重启（${q.askers.map(by).join('、')}发起的：宿主的代码改了，重启后才生效），${waited ? `等了 ${waited} 分钟，一直` : '现在'}有回合在跑。`,
        '请在下一个可以停的地方结束这一轮：做完手上这一步，不要开始新的一步，说一句做到哪、接下来做什么。你在这一轮里起的命令和进程会随重启停掉，要留的结果先存下来。重启只要几秒，好了会在这里叫你接着做。',
        `宿主暂停开新回合，新消息仍会保存。${minutes} 分钟后还有工作没结束，控制台会标出在等的项目，由机主决定是否停止回合、立即重启或取消。`,
      ].join('\n'), turn);
      if (!messageId) continue;
      asked.push({ topicId: turn.topicId, memberId: turn.memberId, turnId: turn.turnId, messageId });
      added = true;
    }
    return added;
  };
  /** Turns start again. Whoever was asked to end its turn and read that is told to go on; what nobody read is taken back. */
  const lift = (q: Queue, why: string) => {
    const text = `${why}\n刚才请你为重启结束那一轮，现在不用了：没做完的接着做。`;
    sayGrouped(readers(q.stage).map(({ topicId, memberId }) => ({ topicId, memberId, text })));
    if (q.stage.phase === 'holding') delete q.stage.asked;
    a2a.hold(false);
  };
  /** Only a plugin that runs lets the host go. One that still starts looks again; one that is unloaded leaves the request. */
  const running = () => ctx.runtime.list().find(({ name }) => name === ctx.name)?.state === 'started';
  /** The host goes, unless the code changed since it was tried and no longer comes up, or something started meanwhile. */
  const go = async (q: Queue) => {
    if (q.going) return false;
    q.going = true;
    delete q.refused;
    a2a.hold(true);
    publishQueue(q, q.shown ?? []);
    // Whether to go is decided on the code that is on disk once what runs has been read: code that changed meanwhile
    // is tried again, and a read that fails stops this attempt like code that does not come up.
    let code: string;
    let problem: string | undefined;
    let still: Busy[] = [];
    let unreadable = false;
    for (;;) {
      ({ code, problem } = await tried());
      if (queue !== q) return false;
      if (problem) break;
      try {
        still = await busy();
      } catch (error) {
        problem = `没能读出在跑的工作：${errorText(error)}`;
        unreadable = true;
      }
      if (queue !== q) return false;
      if (problem || stamp() === code) break;
    }
    if (!running()) {
      q.going = false;
      return false;
    }
    const closing = q.stage.phase === 'holding' ? q.stage : undefined;
    if (problem) {
      q.going = false;
      delete q.forced;
      if (!closing) q.stage = { phase: 'idle' };
      q.refused = { code, problem };
      lift(q, unreadable ? '还不能重启：没能读出在跑的工作。' : '还不能重启：现在的代码起不来。');
      publishQueue(q, still);
      const failedText = unreadable
        ? `还没有重启：没能读出在跑的工作，跑着的宿主没动。\n${problem}\n这次请求还挂着，代码再改之后会自动再试，机主也可以取消。`
        : `还没有重启：你发起之后代码又变了，现在的代码起不来，跑着的宿主没动。\n${problem}\n这次请求还挂着，代码再改之后会自动再试，不用重新发起。`;
      sayGrouped(q.askers
        .filter((asker): asker is Asker & { topicId: string; memberId: string } => !!(asker.topicId && asker.memberId))
        .map(({ topicId, memberId }) => ({ topicId, memberId, text: failedText })));
      return false;
    }
    if (still.length && !q.forced) {
      q.going = false;
      if (!closing) a2a.hold(false);
      publishQueue(q, still);
      return false;
    }
    const stopped = new Map(readers(q.stage).map((one) => [`${one.topicId}:${one.memberId}`, one]));
    for (const { turn } of still) if (turn) stopped.set(`${turn.topicId}:${turn.memberId}`, {
      topicId: turn.topicId, memberId: turn.memberId, turnId: turn.turnId, cut: true,
    });
    // A second restart may be requested before this startup's delayed receipts have gone out.
    finishPreviousRestart?.();
    clearInterval(q.timer);
    queue = undefined;
    writeJson(file, { askers: q.askers, stopped: [...stopped.values()], stoppedAt: Date.now(), was: q.was } satisfies Saved);
    notices.removeKey(waitingNotice);
    log('restart', `stopping to start again, asked for by ${q.askers.map(by).join(', ')}`);
    changed();
    ctx.runtime.emit('host.restart', {});
    return true;
  };
  const look = async (q: Queue): Promise<Busy[]> => {
    if (q.going) return [];
    const refused = q.refused;
    const still = await busy();
    if (queue !== q || q.going || refused !== q.refused) return [];
    const now = Date.now();
    const step = reminderStep(q.deadline, now);
    const reissue = step > q.reminderStep;
    q.reminderStep = Math.max(step, q.reminderStep);
    if (refused && stamp() !== refused.code) {
      delete q.refused;
      if (q.stage.phase === 'holding') hold(q);
    }
    if (!q.refused) {
      if (q.stage.phase === 'pending' && q.deadline !== null && now >= q.deadline) {
        q.stage = { phase: 'idle' };
        delete q.remindAt;
      } else if (q.remindAt !== undefined && now >= q.remindAt) delete q.remindAt;
      const stage = q.stage;
      if (!still.length && (stage.phase === 'idle' || stage.phase === 'holding')) {
        await go(q);
        return still;
      }
      if (stage.phase === 'holding') {
        askToWrapUp(q, still);
        if (now - stage.since >= limit()) stage.overdue = true;
      }
    }
    const remind = reissue && !q.refused && q.remindAt === undefined && q.stage.phase !== 'holding';
    if (remind || q.viewKey !== viewKey(q, still)) publishQueue(q, still, remind);
    return still;
  };
  const refreshTurns = async () => { if (queue) await look(queue); };
  ctx.on('turn.started', refreshTurns);
  ctx.use({
    phase: HookPhase.TURN_ENDED,
    handle() { return refreshTurns(); },
    get: () => ({
      title: '推进排队中的宿主重启检查，回合清空后放行重启',
      when: '存在等待中的宿主重启队列时',
    }),
  });
  ctx.use({
    phase: HookPhase.TURN_DISPATCHED,
    handle({ topicId, memberId, turnId }) {
      const q = queue;
      if (!q || q.going || q.refused || q.stage.phase !== 'holding' || !a2a.held()) return;
      const turn = a2a.live(topicId).find((item) => item.turnId === turnId && item.memberId === memberId);
      if (turn && askToWrapUp(q, [{ text: '', turn }])) return look(q).then(() => undefined);
    },
    get: () => ({
      title: '重启等待收尾期间，向新分发的回合发出收尾提醒',
      when: '宿主处于重启收尾等待阶段时',
    }),
  });

  let polling = false;
  const poll = async () => {
    if (polling || !queue) return;
    polling = true;
    try { await (queue.forced ? go(queue) : look(queue)); }
    catch (problem) { ctx.runtime.onError('restart: looking whether it can go', problem); }
    finally { polling = false; }
  };

  /** Keep the request and look twice a second whether the host can go for it. */
  const wait = (request: Omit<Queue, 'timer'>): Queue => {
    const timer = setInterval(poll, 500);
    timer.unref();
    return queue = { ...request, timer };
  };

  const request = async (input: { by?: { topicId: string; memberId: string }; note?: string; force?: boolean; check?: boolean }): Promise<{ now: boolean; waitingFor: string[]; with: string[] }> => {
    if (!supervised) throw new Error('这个宿主不是用 bin/hostlet.js（npm start）起的，退出后没有人把它拉起来。先在终端里用它重新起一次，之后才能从里面重启。');
    if (input.check === false) passed = stamp();
    else if (!input.force) {
      const { problem } = await tried();
      if (problem) throw new Error(`没有重启，现在跑着的宿主没动。${problem}`);
    }
    if (!active) throw new Error('重启插件已停用');
    if (!queue) {
      const was = bootCore ?? version();
      const enqueuedAt = Date.now();
      const minutes = Number(ext.config.get('autoRestartMinutes') ?? 120);
      const deadline = minutes > 0 ? enqueuedAt + minutes * 60_000 : null;
      wait({
        askers: [], enqueuedAt, deadline, stage: { phase: 'pending' },
        reminderStep: reminderStep(deadline, enqueuedAt), ...(was ? { was } : {}),
      });
    }
    const q = queue!;
    const others = q.askers.filter((a) => a.topicId !== input.by?.topicId || a.memberId !== input.by?.memberId);
    q.askers = [...others, { ...input.by, note: input.note ?? '', askedAt: Date.now() }];
    if (input.force) {
      // Accepted here; trying changed code and reading what runs happen afterwards. The restart panel and the inbox
      // show the check, and what went wrong if the code does not come up.
      q.forced = true;
      void go(q).catch((problem) => ctx.runtime.onError('restart: going without waiting', problem));
      return { now: false, waitingFor: (q.shown ?? []).map((b) => b.text), with: others.map(by) };
    }
    const still = queue === q ? await look(q) : [];
    return { now: false, waitingFor: still.map((b) => b.text), with: others.map(by) };
  };
  const choose = async ({ choice }: { choice: Choice }) => {
    const q = queue;
    if (!q) throw new HttpError(409, '没有在等的重启', undefined, ltext('host.err.noWaitingRestart'));
    if (!choices(phaseOf(q)).includes(choice)) {
      const message = ltext('host.notice.restart.choiceUnavailable');
      throw new HttpError(409, zh(message), undefined, message);
    }
    if (choice === 'now') hold(q);
    else if (choice === 'idle') q.stage = { phase: 'idle' };
    else {
      const now = Date.now();
      if (q.deadline === null || now < q.deadline) q.stage = { phase: 'pending' };
      q.remindAt = now + Number(ext.config.get('snoozeMinutes') ?? 30) * 60_000;
      q.noticed = 'snoozed';
      notices.removeKey(waitingNotice);
    }
    await look(q);
  };
  const requireRestart = () => {
    if (extension !== '.ts' || !home.codeCommit || !home.codeCommitClean) return;
    const locations = home.locations();
    if (locations.configured.home !== locations.home || locations.configured.topics !== locations.topics) return;
    const advice = alternatives();
    if (!advice) return;
    const message = ljoin([
      ltext('restart.unnecessary'),
      advice.plugins.length > 0 && ltext('restart.reload', { plugins: advice.plugins.join(', ') }),
      advice.refreshConsole && ltext('restart.refresh'),
      !advice.plugins.length && !advice.refreshConsole && ltext(advice.changed ? 'restart.nonRuntime' : 'restart.unchanged'),
    ], '\n');
    throw new HttpError(409, zh(message), undefined, message);
  };
  ctx.effect(() => {
    active = false;
    const q = queue;
    if (!q && !trying) return;
    if (q) {
      clearInterval(q.timer);
      // Delivery stays paused while this plugin is only loaded again. Nobody else would resume it if it does not come back.
      if (a2a.held()) void ctx.runtime.reloaded().then(() => { if (!running()) a2a.hold(false); });
      const dismissed = !queueNotice();
      notices.removeKey(waitingNotice);
      finishPreviousRestart?.();
      const { askers, was, timer, viewKey, shown, going, noticed, ...rest } = q;
      // The host may be going already for a request before this one.
      const left = readJson<Saved | undefined>(file, undefined);
      writeJson(file, (left ? { ...left, askers: [...left.askers, ...askers] } : {
        askers, stopped: [], stoppedAt: Date.now(), was,
        waiting: { process: performance.timeOrigin, passed, queue: { ...rest, ...(dismissed ? { noticed } : {}) } },
      }) satisfies Saved);
      queue = undefined;
    }
    const cleared = snapshot(undefined, []);
    ctx.runtime.emit('restart.changed', cleared);
    publish(cleared);
  });

  if (!home.checkOnly) {
    notices.removeKey(waitingNotice);
    // Older hosts used the same key for queue status and receipts. Keep their receipts in the inbox.
    if (notices.list().some((notice) => notice.key === 'restart' && /^(宿主要重启（|还没有重启：)/.test(notice.text))) notices.removeKey('restart');
  }

  const saved = home.checkOnly ? undefined : readJson<Saved | undefined>(file, undefined);
  const sameHost = saved?.waiting?.process === performance.timeOrigin;
  if (saved?.waiting && sameHost) {
    // Only this plugin was loaded again. It shows the request and goes on with it once it has started.
    wait({ askers: saved.askers, ...saved.waiting.queue, ...(saved.was ? { was: saved.was } : {}) });
    passed = saved.waiting.passed;
    removePathSync(file, { force: true });
    void ctx.runtime.reloaded().then(poll);
  }
  const paused = !!queue && !queue.refused && (!!queue.forced || queue.stage.phase === 'holding');
  if (a2a.held() !== paused) a2a.hold(paused);

  // The restart that was asked for has happened: this is the host that came back.
  if (saved && !sameHost) {
    const startedAt = Date.now();
    // Read as the host comes up, not when the receipts go out: the code may move on in between.
    const running = version();
    if (saved.waiting) saved.stopped = readers(saved.waiting.queue.stage);
    const durationText = (ms: number, decimal = false): LText => {
      const safe = Math.max(0, ms);
      if (decimal ? safe < 59_950 : Math.round(safe / 1000) < 60) {
        const seconds = decimal ? Number((safe / 1000).toFixed(1)) : Math.round(safe / 1000);
        return ltext('host.notice.restart.durationSec', { seconds });
      }
      const total = Math.round(safe / 1000);
      const minutes = Math.floor(total / 60);
      const seconds = total % 60;
      return seconds
        ? ltext('host.notice.restart.durationMinSec', { minutes, seconds })
        : ltext('host.notice.restart.durationMin', { minutes });
    };
    const stateOfRestart = () => {
      const down = ctx.runtime.list().filter((p) => p.state === 'failed');
      const current = bootCore ?? running;
      return [
        running ? coreStatus(current, !!queue, saved.was && saved.was !== current ? saved.was : undefined) : '',
        down.length ? `没起来的插件：${down.map((p) => `${p.name}（${p.error ?? '启动失败'}）`).join('；')}` : '插件都起来了。',
      ];
    };
    const tookI18n = (asker: Asker) => ltext('host.notice.restart.doneTook', {
      wait: durationText(saved.stoppedAt - asker.askedAt),
      restart: durationText(startedAt - saved.stoppedAt, true),
    });
    const took = (asker: Asker) => zh(tookI18n(asker));
    const restartText = (state: string[], asker?: Asker, continuation?: string) => [
      asker ? took(asker) : '宿主重启好了。',
      ...state,
      continuation,
      asker?.note ? `发起时的备注：${asker.note}` : '',
    ].filter(Boolean).join('\n');
    const resumed = a2a.claimInterrupted(saved.stopped.filter((turn) => turn.cut), ({ topicId, memberId }) => ({
      from, content: restartText(stateOfRestart(), saved.askers.find((asker) => asker.topicId === topicId && asker.memberId === memberId),
        '重启时你有一轮正在跑，被打断了。请在原回复接着做。'),
    }));
    const resuming = new Set(resumed.map((turn) => `${turn.topicId}:${turn.memberId}`));
    // Said once the other plugins have had time to load, so that the members it wakes have their clients.
    finishPreviousRestart = () => {
      clearTimeout(later);
      const state = stateOfRestart();
      // One message to each member in each topic: about what it asked for, and about the turn it gave up.
      const pairs = new Map<string, { topicId: string; memberId: string; asker?: Asker; stopped?: Stopped }>();
      for (const asker of saved.askers) if (asker.topicId && asker.memberId) pairs.set(`${asker.topicId}:${asker.memberId}`, { topicId: asker.topicId, memberId: asker.memberId, asker });
      for (const stopped of saved.stopped) pairs.set(`${stopped.topicId}:${stopped.memberId}`, { ...pairs.get(`${stopped.topicId}:${stopped.memberId}`), ...stopped, stopped });
      const notify: { topicId: string; memberId: string; text: string }[] = [];
      for (const [key, { topicId, memberId, asker, stopped }] of pairs) {
        if (resuming.has(key) || (stopped?.cut && !asker)) continue;
        notify.push({
          topicId, memberId,
          text: restartText(state, asker, stopped && !stopped.cut ? '你上一轮是为这次重启停下的：没做完的现在接着做。' : undefined),
        });
      }
      sayGrouped(notify);
      const people = saved.askers.filter((asker) => !asker.memberId);
      if (people.length) {
        const doneI18n = ljoin([
          tookI18n(people[0]!),
          ...state,
          ...people.map((asker) => (asker.note ? ltext('host.notice.restart.noteLine', { note: asker.note }) : '')),
        ], '\n');
        receipt('restart.done', [took(people[0]!), ...state, ...people.map((asker) => (asker.note ? `发起时的备注：${asker.note}` : ''))].filter(Boolean).join('\n'), doneI18n);
      }
      removePathSync(file, { force: true });
      finishPreviousRestart = undefined;
    };
    const later = setTimeout(finishPreviousRestart, 2000);
    later.unref();
    ctx.effect(() => clearTimeout(later));
  }

  ctx.effect(entry.op({
    name: 'host.restart_status', about: '有没有重启在等：谁发起的、在等什么、现在是不是不开新回合、请了谁收尾；现在的代码起不来时是什么原因（problem）。',
    http: ['GET', '/api/host/restart'], agent: true,
    run: status,
  }));
  // A member asks in its topic and is woken there afterwards; a person is told by a notice.
  ctx.effect(entry.op({
    name: 'host.restart',
    about: '让宿主重新加载核心与共用代码。成员发起时先按改动范围判断是否需要整机重启，可热重载或刷新生效时直接返回相应操作。需要重启时先试启，成功后并入同一次提醒，由机主选择何时重启。重启后在发起主题通知各成员。入队后把话说完并结束当前回合。',
    input: object({
      note: { type: 'string', description: '重启后你要接着做什么，会原样带回给你' },
      force: { type: 'boolean', description: '只有人能用：不等在跑的回合，现在就重启' },
      check: { type: 'boolean', description: '只有人能用：false 是不先试新代码' },
    }),
    http: ['POST', '/api/host/restart'], agent: true,
    run({ note = '', force, check }: { note?: string; force?: boolean; check?: boolean }, { member, topicId }) {
      if (member && (force !== undefined || check !== undefined)) throw new Error('force 和 check 只有人能用：不带它们再调一次');
      if (member && supervised) requireRestart();
      return request({ ...(member && topicId ? { by: { topicId, memberId: member.id } } : {}), note, force: force === true, check: check !== false });
    },
    text: () => `已并入，等机主选择什么时候重启；重启后会在这里叫你。现在结束这一轮。\n${coreStatus(bootCore ?? queue?.was, !!queue)}`,
  }));
  ctx.effect(entry.op({
    name: 'host.restart_choose', about: '机主为待重启选择立即收尾、等空闲或稍后提醒。',
    input: object({
      choice: { type: 'string', enum: ['now', 'later', 'idle'] },
    }, ['choice']),
    http: ['POST', '/api/host/restart/choose'],
    run: choose,
  }));
  ctx.effect(entry.op({
    name: 'host.restart_cancel', about: '取消在等的重启：照常开回合，每个发起的都被告知。', http: ['DELETE', '/api/host/restart'],
    run() {
      const q = queue;
      if (!q) throw new HttpError(409, '没有在等的重启', undefined, ltext('host.err.noWaitingRestart'));
      clearInterval(q.timer);
      queue = undefined;
      notices.removeKey(waitingNotice);
      lift(q, '重启被取消了。');
      changed();
      const canceledText = '重启被取消了，宿主没有重启。还要重启就再发起一次。';
      const canceledMembers: { topicId: string; memberId: string; text: string }[] = [];
      let notifyOwner = false;
      for (const asker of q.askers) {
        if (asker.topicId && asker.memberId) canceledMembers.push({ topicId: asker.topicId, memberId: asker.memberId, text: canceledText });
        else notifyOwner = true;
      }
      sayGrouped(canceledMembers);
      if (notifyOwner) receipt('restart.canceled', canceledText, ltext('host.notice.restart.canceled'));
    },
  }));
  return {
    busyCount: async () => (await busy()).length,
  };
}
