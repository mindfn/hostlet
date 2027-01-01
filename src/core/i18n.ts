import type { Disposer, Plugin } from '../runtime/runtime.ts';
import { configOwnership } from './config.ts';

export const SUPPORTED_LANGS = ['zh', 'en'] as const;
export type Lang = (typeof SUPPORTED_LANGS)[number];

/** Structured localizable text: rendered dynamically in the active language on both host and console. */
export type LText =
  | { key: string; args?: Record<string, unknown> | unknown[] }
  | { join: Array<LText | string>; sep?: LText | string };

export type I18nDict = Record<string, unknown>;
export type I18nPacks = Partial<Record<Lang, I18nDict>>;

export function isLText(value: unknown): value is LText {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.key === 'string' || Array.isArray(v.join);
}

export function ltext(key: string, args?: Record<string, unknown> | unknown[]): LText {
  return args === undefined ? { key } : { key, args };
}

export function ljoin(parts: Array<LText | string | false | null | undefined>, sep: LText | string = ''): LText {
  return { join: parts.filter((p): p is LText | string => Boolean(p)), sep };
}

export function normalizeLang(value: unknown): Lang {
  const s = String(value ?? '').trim().toLowerCase();
  if (s === 'en' || s.startsWith('en-')) return 'en';
  return 'zh';
}

function mergeDict(target: I18nDict, patch: I18nDict): I18nDict {
  const out: I18nDict = { ...target };
  for (const [k, v] of Object.entries(patch)) {
    const prev = Object.hasOwn(out, k) ? out[k] : undefined;
    out[k] = prev && v && typeof prev === 'object' && typeof v === 'object' && !Array.isArray(prev) && !Array.isArray(v)
      ? mergeDict(prev as I18nDict, v as I18nDict)
      : v;
  }
  return out;
}

function lookupLeaf(tree: I18nDict | undefined, path: string): unknown {
  let cur: unknown = tree;
  for (const seg of path.split('.')) {
    if (cur == null || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) return undefined;
    cur = (cur as I18nDict)[seg];
  }
  return cur;
}

/** Shared backend message packs (notices, errors, config descriptions, plugin metadata). */
export const CORE_I18N_PACKS: Record<string, Record<Lang, I18nDict>> = {
  host: {
    zh: {
      system: '系统',
      reference: { open: '查看引用' },
      sep: { list: '、', sentence: '' },
      langName: { zh: '简体中文', en: 'English' },
      config: {
        host_lang: '控制台与代理的默认语言环境。切换后控制台界面与通知即时更新，新开始的代理会话按此语言回复。',
      },
      notice: {
        defaultMember: {
          removed: '原全局默认成员已移除。',
          disabled: '原全局默认成员「{name}」已停用。',
          limited: '原全局默认成员「{name}」现在只在部分主题里。',
          changedTo: '已切换为「{name}」。',
          cleared: '当前没有启用的成员，已清空全局默认。',
        },
        tree: {
          root: '顶层',
          moved: '把主题「{title}」从「{from}」挪到了「{to}」，它下面的主题跟着走',
          archived: '归档了主题「{path}」',
          unarchived: '取消归档了主题「{path}」',
          deleted: '删掉了主题「{path}」',
          deletedWithKids: '删掉了主题「{path}」和它下面的 {count} 个主题',
          summary: '{who} {what}。',
          more: '它因此多了：{items}。',
          less: '少了：{items}。',
          undoHint: '如需撤销，可用 host_invoke 调 topics.undo，改动编号 {id}。',
        },
        storage: {
          homeDir: '数据目录',
          topicsDir: '主题目录',
          migrated: '已将{target}迁移到 {to} 并生效。',
          migrationTimeout: '{target}迁移到 {to} 超时，已继续使用原目录 {from} 启动，原有数据未受影响。',
          migrationFailed: '{target}迁移到 {to} 失败（{reason}），已继续使用原目录 {from} 启动，原有数据未受影响。',
          rollbackIncomplete: '回滚未完全完成，目标中保留了已搬入条目',
          topicsMigrationFailed: '主题目录迁移未完成，数据目录未搬移',
        },
        schedule: {
          failedCmd: '定时命令没启动（{error}）：{summary}',
          failedCmdDisabled: '定时命令没启动（{error}），已停用：{summary}',
          failedMsg: '定时任务没发出去（{error}）：{summary}',
          failedMsgDisabled: '定时任务没发出去（{error}），已停用：{summary}',
          failedOp: '定时任务执行失败（{error}）：{summary}',
          failedOpDisabled: '定时任务执行失败（{error}），已停用：{summary}',
          eventReminder: '日程提醒：{title}（{span}）{detail}',
          failedEventReminder: '日程提醒发送失败（{error}）：{title}',
        },
        source: {
          keepLocal: '保留本地',
          useUpstream: '改用上游',
        },
        mcp: {
          sourceTitle: '「{name}」使用哪个 MCP 来源？',
          sourceDetails: '{local}\n\n{upstream}\n\n上游版本 {version}',
        },
        skills: {
          sourceTitle: '「{name}」使用哪个 Skill 来源？',
          sourceDetails: '本地 {localPath}\n\nHostlet 上游（{upstreamLabel}） {upstreamFile}\n\n上游版本 {version}',
          nativeDetails: '本地 {localPath}\n\nHostlet 上游（{upstreamLabel}） {upstreamFile}\n\n上游版本 {version}\n\n要改用上游，先移走客户端目录里的这份本地副本。',
        },
        clients: {
          updateAvailable: '{name} 有新版本：{current} → {latest}',
        },
        plugins: {
          updateAvailable: '插件「{name}」有新版本：{installed} → {latest}',
          bundledUpdate: '插件「{name}」随包版本更新，可一键切回',
          startFailed: '插件 {name} 启动失败：{error}',
        },
        update: {
          availableDesktop: 'Hostlet 有新版本：{current} → {latest}',
          availableNpm: 'Hostlet 有新版本：{current} → {latest}（在「关于」页查看升级命令）',
          readyReplace: 'Hostlet {latest} 已下载并校验完成，可以关闭并安装重启',
          readyOpenDmg: 'Hostlet {latest} 安装镜像已下载并校验完成，可打开后拖入应用程序覆盖替换',
          readyDataInApp: 'Hostlet {latest} 安装镜像已下载并校验完成，但数据或主题目录位于当前 Hostlet.app 内，请先迁出数据再替换应用',
          actionDownload: '下载更新',
          actionView: '查看详情',
          actionApply: '立即重启升级',
          actionOpenDmg: '打开安装镜像',
          actionSaveGuide: '保留镜像并查看迁移提示',
          confirmTitle: '安装 Hostlet {latest} 并重启？',
          confirmOpenTitle: '打开 Hostlet {latest} 安装镜像？',
          confirmDataInAppTitle: '先迁出 Hostlet.app 内的数据再更新',
          confirmOk: '立即重启升级',
          confirmOpenOk: '打开安装镜像',
          confirmDataInAppOk: '保留已验镜像',
          confirmIdle: '将关闭当前 Hostlet，安装 {latest}（SHA-256 已校验）并自动重新启动。当前没有运行中的工作。\n恢复指引位置：{recovery}',
          confirmBusy: '当前有 {count} 项运行中的工作，立即关闭升级会中断它们。确认关闭当前 Hostlet，安装 {latest}（SHA-256 已校验）并自动重新启动？\n恢复指引位置：{recovery}',
          confirmOpenText: '当前应用目录不支持自动替换，确认后将打开已校验的安装镜像（不会关闭 Hostlet）。请退出后拖入「应用程序」覆盖替换。\n恢复指引位置：{recovery}',
          confirmDataInAppText: '检测到你的数据目录或主题目录位于当前 Hostlet.app 内部，直接覆盖应用会删除其中的数据。确认后仅保留已校验的安装镜像并写入迁移指引（不会关闭或替换应用）。请先在「设置 → 系统配置」把数据迁出 Hostlet.app，再退出并用已保留镜像替换应用。\n指引位置：{recovery}',
          succeeded: 'Hostlet 已更新到 {version}。',
          failed: 'Hostlet 更新到 {version} 未完成：{error}',
        },
        groups: {
          clientUpdate: '客户端更新',
          clientSetup: '客户端安装与升级',
          pluginUpdate: '插件更新',
          pluginFailed: '插件启动失败',
          hostUpdate: '版本更新',
          hostRestart: '宿主重启',
          tree: '主题树整理',
          approval: '审批',
        },
        sources: {
          a2a: '对话投递',
          recovery: '异常恢复',
          signals: '信号',
          schedule: '定时任务',
          storage: '存储空间',
          ops: '运维',
          inbox: '收件箱',
          'host-api': '宿主接口',
        },
        restart: {
          pending: '待重启 · 请选择重启时间',
          idle: '等空闲重启 · 工作照常运行，空闲后重启',
          automaticAt: '将在 {at} 自动重启（等空闲后执行）。',
          choice: { now: '立即', idle: '等空闲', later: '稍后' },
          choiceUnavailable: '重启状态已变更，请重新选择。',
          holding: '宿主要重启 · 暂停开新回合，请在 {at} 前收尾',
          held: '宿主要重启 · 暂停开新回合，等待收尾',
          stalled: '宿主要重启 · 收尾超时，仍暂停开新回合',
          checking: '宿主要重启 · 正在复检新代码',
          refused: '重启卡住 · 现在的代码起不来，改好后自动再试',
          sectionAsk: '**发起**\n{items}',
          sectionWait: '**在等（{count} 个）**\n{items}',
          sectionAsked: '**已请收尾**\n{items}',
          askerPerson: '人',
          askerPersonNote: '人 · {note}',
          cancel: '取消',
          turnShort: '已运行不到 1 分钟',
          turnAge: '已运行 {minutes} 分钟',
          turnLong: '运行较久',
          turnNoAppend: '不能中途追加',
          turnOverdue: '收尾超时',
          stopTurn: '停掉该回合 · {name}',
          stopTitle: '停掉这个回合？',
          stopText: '将结束 {name} 的回合及其客户端进程。最后一项工作结束后，宿主会继续重启。',
          stopOk: '停掉回合',
          force: '不等，现在重启',
          forceTitle: '不等，现在重启？',
          forceOk: '现在重启',
          forceTextIdle: '宿主将立即重启。',
          forceTextCount: '将打断 {count} 项正在运行的工作。被打断的回合会在重启后自动接着做。',
          summaryWait: '在等 {count} 项，可从输入区的「待重启」查看清单。',
          canceled: '重启被取消了，宿主没有重启。还要重启就再发起一次。',
          durationSec: '{seconds} 秒',
          durationMin: '{minutes} 分',
          durationMinSec: '{minutes} 分 {seconds} 秒',
          doneTook: '宿主重启好了。重启等待耗时：{wait}，实际重启耗时：{restart}。',
          noteLine: '发起时的备注：{note}',
        },
      },
      err: {
        notFound: '找不到请求的接口',
        topicNotFound: '没有这个主题',
        topicArchived: '主题已归档',
        memberNotFound: '没有这个成员',
        memberUnavailable: '这个成员不存在或已停用',
        memberNotInTopic: '这个成员不在这个主题的成员名单里',
        turnNotFound: '没有找到这条回复对应的回合',
        turnReplyMissing: '这个主题里没有这条成员回合的回复',
        turnRetryState: '只有失败或已取消的回合可以重试',
        turnRetryChanged: '这条回复已换到新的回合',
        restartHolding: '宿主正在等待重启，暂时不能开始新回合',
        noWaitingRestart: '没有在等的重启',
        adapterNotFound: '没有这个适配器',
        adapterNoQuota: '这个适配器不提供额度',
        adapterMismatch: '这个成员使用的适配器与请求不一致',
        keyNotFound: '没有这条密钥',
        pluginNotFound: '没有这个插件：{name}',
        pluginNoConsole: '这个插件没有控制台片段',
        trashTopicNotFound: '垃圾桶里没有这个主题',
        fileNotFound: '没有这个文件：{path}',
        dirNotFound: '没有这个目录',
        outsideDir: '只能看这个目录里面的文件',
        outsideTopicRoots: '这个文件不在主题目录和它引用的目录里',
        notFolder: '这不是一个文件夹',
        notFile: '这不是一个文件',
        avatarNotFound: '没有这张头像',
        minNumber: '{key} 需要是不小于 {min} 的数字',
        maxNumber: '{key} 需要是不大于 {max} 的数字',
        pathAbsolute: '目录路径必须是完整的绝对路径',
        pathNotDir: '所选路径不是目录',
        pathOverlap: '目标目录不能与原目录重叠',
        pathConflict: '目标目录存在同名条目：{names}',
        pathEnvLocked: '当前路径由环境变量 {name} 指定，无法在界面修改',
        viewConflict: '视图又有改动，请重读后再撤销',
        viewNoRollback: '没有可回滚的版本',
        envFormat: '环境变量和请求头要逐行写成 名字=值',
        jobNotFound: '没有这个任务，可能已经结束。',
        jobOtherTopic: '成员只能停止当前主题的后台任务。',
        historyNeedTopic: '读取历史要指定主题（topic）',
        sessionConflict: 'sessionId 与 withoutSession 不能同时使用',
        sessionEmpty: 'sessionId 不能为空',
        summaryTooLong: '摘要过长（{chars} 字，上限 {max} 字）：摘要是当前状态的快照，过程与历史进展请写进 RFC 或规划回执，精简后再保存。',
        summaryConflict: '摘要已被更新（当前版本 {summaryVersion}），请先对照最新内容后再保存。',
      },
    },
    en: {
      system: 'System',
      reference: { open: 'Open reference' },
      sep: { list: ', ', sentence: ' ' },
      langName: { zh: '简体中文', en: 'English' },
      config: {
        host_lang: 'Default language for the console and agents. Switching updates the console and notices immediately; new agent sessions follow this language.',
      },
      notice: {
        defaultMember: {
          removed: 'The previous global default member was removed.',
          disabled: 'The previous global default member "{name}" was disabled.',
          limited: 'The previous global default member "{name}" is now in some topics only.',
          changedTo: 'Switched to "{name}".',
          cleared: 'No enabled members remain; cleared the global default.',
        },
        tree: {
          root: 'top level',
          moved: 'moved topic "{title}" from "{from}" to "{to}" along with its subtopics',
          archived: 'archived topic "{path}"',
          unarchived: 'unarchived topic "{path}"',
          deleted: 'deleted topic "{path}"',
          deletedWithKids: 'deleted topic "{path}" and {count} subtopic(s)',
          summary: '{who} {what}.',
          more: 'Added: {items}.',
          less: 'Removed: {items}.',
          undoHint: 'To undo, call topics.undo via host_invoke with change ID {id}.',
        },
        storage: {
          homeDir: 'Data directory',
          topicsDir: 'Topics directory',
          migrated: '{target} migrated to {to} and is now active.',
          migrationTimeout: '{target} migration to {to} timed out. Hostlet started normally with the original directory {from}; existing data is untouched.',
          migrationFailed: '{target} migration to {to} failed ({reason}). Hostlet started normally with the original directory {from}; existing data is untouched.',
          rollbackIncomplete: 'Rollback did not fully complete. Entries already moved remain in the target.',
          topicsMigrationFailed: 'Topics migration did not complete. The data directory was not moved.',
        },
        schedule: {
          failedCmd: 'Scheduled command failed to start ({error}): {summary}',
          failedCmdDisabled: 'Scheduled command failed to start ({error}) and was disabled: {summary}',
          failedMsg: 'Scheduled task failed to send ({error}): {summary}',
          failedMsgDisabled: 'Scheduled task failed to send ({error}) and was disabled: {summary}',
          failedOp: 'Scheduled operation failed ({error}): {summary}',
          failedOpDisabled: 'Scheduled operation failed ({error}) and was disabled: {summary}',
          eventReminder: 'Event reminder: {title} ({span}){detail}',
          failedEventReminder: 'Event reminder failed ({error}): {title}',
        },
        source: {
          keepLocal: 'Keep local',
          useUpstream: 'Use upstream',
        },
        mcp: {
          sourceTitle: 'Which source should this topic use for MCP server {name}?',
          sourceDetails: '{local}\n\n{upstream}\n\nUpstream version {version}',
        },
        skills: {
          sourceTitle: 'Which source should this topic use for {name}?',
          sourceDetails: 'Local {localPath}\n\nHostlet upstream ({upstreamLabel}) {upstreamFile}\n\nUpstream version {version}',
          nativeDetails: 'Local {localPath}\n\nHostlet upstream ({upstreamLabel}) {upstreamFile}\n\nUpstream version {version}\n\nTo use upstream, first move this local copy out of the client directory.',
        },
        clients: {
          updateAvailable: '{name} has a new version: {current} → {latest}',
        },
        plugins: {
          updateAvailable: 'Plugin "{name}" has a new version: {installed} → {latest}',
          bundledUpdate: 'Plugin "{name}" has an updated bundled version; switch back with one click',
          startFailed: 'Plugin {name} failed to start: {error}',
        },
        update: {
          availableDesktop: 'Hostlet has a new version: {current} → {latest}',
          availableNpm: 'Hostlet has a new version: {current} → {latest} (see upgrade command in About)',
          readyReplace: 'Hostlet {latest} is downloaded and verified, ready to install and restart',
          readyOpenDmg: 'Hostlet {latest} disk image is downloaded and verified, ready to open',
          readyDataInApp: 'Hostlet {latest} disk image is verified, but your data or topics folder is inside Hostlet.app — move data out first before replacing the app',
          actionDownload: 'Download update',
          actionView: 'View details',
          actionApply: 'Restart & update now',
          actionOpenDmg: 'Open disk image',
          actionSaveGuide: 'Keep verified image & view steps',
          confirmTitle: 'Install Hostlet {latest} and restart?',
          confirmOpenTitle: 'Open Hostlet {latest} disk image?',
          confirmDataInAppTitle: 'Move data out of Hostlet.app before updating',
          confirmOk: 'Restart & update now',
          confirmOpenOk: 'Open disk image',
          confirmDataInAppOk: 'Keep verified image',
          confirmIdle: 'Hostlet will close, install {latest} (SHA-256 verified), and restart automatically. No active work is running.\nRecovery guide: {recovery}',
          confirmBusy: '{count} active task(s) are running and will be interrupted if you close now. Close Hostlet, install {latest} (SHA-256 verified), and restart?\nRecovery guide: {recovery}',
          confirmOpenText: 'The current app location cannot be replaced automatically. Confirm to open the verified disk image (Hostlet will stay open), then quit and drag Hostlet.app into Applications.\nRecovery guide: {recovery}',
          confirmDataInAppText: 'Your data or topics folder is currently inside Hostlet.app; overwriting the app would delete that data. Confirming will keep the verified disk image and write migration steps without closing or replacing Hostlet. First move your data outside Hostlet.app in Settings -> System, then quit and replace the app using the saved image.\nGuide path: {recovery}',
          succeeded: 'Hostlet updated to {version}.',
          failed: 'Hostlet update to {version} did not finish: {error}',
        },
        groups: {
          clientUpdate: 'Client updates',
          clientSetup: 'Client install & upgrade',
          pluginUpdate: 'Plugin updates',
          pluginFailed: 'Plugins failed to start',
          hostUpdate: 'Host updates',
          hostRestart: 'Host restart',
          tree: 'Topic tree updates',
          approval: 'Approvals',
        },
        sources: {
          a2a: 'Messaging',
          recovery: 'Recovery',
          signals: 'Signals',
          schedule: 'Schedule',
          storage: 'Storage',
          ops: 'Operations',
          inbox: 'Inbox',
          'host-api': 'Host API',
        },
        restart: {
          pending: 'Restart pending · choose when to restart',
          idle: 'Restart when idle · work continues until the host is idle',
          automaticAt: 'Automatic restart scheduled for {at} once idle.',
          choice: { now: 'Now', idle: 'When idle', later: 'Later' },
          choiceUnavailable: 'The restart status has changed. Choose an action again.',
          holding: 'Host restarting · new turns paused; wrap up by {at}',
          held: 'Host restarting · new turns paused while active work wraps up',
          stalled: 'Host restarting · wrap-up timed out and new turns remain paused',
          checking: 'Host restarting · rechecking the new code',
          refused: 'Restart blocked · current code failed to boot; will retry automatically once fixed',
          sectionAsk: '**Requested by**\n{items}',
          sectionWait: '**Waiting on ({count})**\n{items}',
          sectionAsked: '**Asked to wrap up**\n{items}',
          askerPerson: 'Owner',
          askerPersonNote: 'Owner · {note}',
          cancel: 'Cancel',
          turnShort: 'Running for less than 1 minute',
          turnAge: 'Running for {minutes} min',
          turnLong: 'Long-running',
          turnNoAppend: 'Cannot receive input mid-turn',
          turnOverdue: 'Wrap-up timed out',
          stopTurn: 'Stop this turn · {name}',
          stopTitle: 'Stop this turn?',
          stopText: 'This ends the turn and client process for {name}. Restart continues when the last active work ends.',
          stopOk: 'Stop turn',
          force: 'Restart now',
          forceTitle: 'Restart now without waiting?',
          forceOk: 'Restart now',
          forceTextIdle: 'The host will restart immediately.',
          forceTextCount: 'This interrupts {count} running items. Interrupted turns resume automatically after the restart.',
          summaryWait: 'Waiting on {count} items. Open the list from Restart queued in the composer.',
          canceled: 'Restart was canceled; the host did not restart. Request again if still needed.',
          durationSec: '{seconds}s',
          durationMin: '{minutes}m',
          durationMinSec: '{minutes}m {seconds}s',
          doneTook: 'Host restart completed. Wait time: {wait}, actual restart: {restart}.',
          noteLine: 'Note from request: {note}',
        },
      },
      err: {
        notFound: 'Endpoint not found',
        topicNotFound: 'Topic not found',
        topicArchived: 'Topic is archived',
        memberNotFound: 'Member not found',
        memberUnavailable: 'Member does not exist or is disabled',
        memberNotInTopic: 'Member is not in this topic',
        turnNotFound: 'Turn not found for this reply',
        turnReplyMissing: 'Reply for this turn is not in this topic',
        turnRetryState: 'Only failed or canceled turns can be retried',
        turnRetryChanged: 'This reply has moved on to a new turn',
        restartHolding: 'Host is preparing to restart and cannot start new turns right now',
        noWaitingRestart: 'No restart is currently queued',
        adapterNotFound: 'Adapter not found',
        adapterNoQuota: 'This adapter does not report quota',
        adapterMismatch: 'Member uses a different adapter than requested',
        keyNotFound: 'Key not found',
        pluginNotFound: 'Plugin not found: {name}',
        pluginNoConsole: 'This plugin has no console fragment',
        trashTopicNotFound: 'Topic not found in Trash',
        fileNotFound: 'File not found: {path}',
        dirNotFound: 'Directory not found',
        outsideDir: 'Only files inside this directory can be viewed',
        outsideTopicRoots: 'File is outside the topic directory and its referenced roots',
        notFolder: 'Path is not a folder',
        notFile: 'Path is not a file',
        avatarNotFound: 'Avatar not found',
        minNumber: '{key} must be a number >= {min}',
        maxNumber: '{key} must be a number <= {max}',
        pathAbsolute: 'Directory path must be a full absolute path',
        pathNotDir: 'Selected path is not a directory',
        pathOverlap: 'Target directory cannot overlap the current directory',
        pathConflict: 'Target directory contains conflicting entries: {names}',
        pathEnvLocked: 'Controlled by environment variable {name}; cannot change from the UI',
        viewConflict: 'The view changed again; reload before reverting',
        viewNoRollback: 'No previous version available to restore',
        envFormat: 'Environment variables and headers must use one NAME=VALUE per line',
        jobNotFound: 'Task not found; it may have already finished.',
        jobOtherTopic: 'Members can only stop background tasks in the current topic.',
        historyNeedTopic: 'A topic is required to read history',
        sessionConflict: 'sessionId and withoutSession cannot be used together',
        sessionEmpty: 'sessionId cannot be empty',
        summaryTooLong: 'Summary is too long ({chars} chars; limit is {max}). Keep summaries as a short current-state snapshot and move detailed history into the RFC or plan receipts.',
        summaryConflict: 'The summary was updated elsewhere (current version {summaryVersion}). Review the latest content before saving.',
      },
    },
  },
};

export interface I18n {
  lang(): Lang;
  setLang(lang: Lang): void;
  register(ns: string, packs: I18nPacks): Disposer;
  t(key: string, args?: Record<string, unknown> | unknown[], lang?: Lang): string;
  render(value: LText | string | undefined, fallback?: string, lang?: Lang): string;
  packs(): Record<Lang, Record<string, I18nDict>>;
}

declare module '../runtime/runtime.ts' {
  interface Services {
    i18n: I18n;
  }
}

export function createI18n(getLang: () => Lang, setLang: (lang: Lang) => void): I18n {
  const registry = new Map<string, Array<I18nPacks>>();

  const mergedFor = (lang: Lang): Record<string, I18nDict> => {
    const out: Record<string, I18nDict> = {};
    for (const [ns, list] of registry) {
      let acc: I18nDict = {};
      for (const packs of list) {
        const p = packs[lang];
        if (p) acc = mergeDict(acc, p);
      }
      if (Object.keys(acc).length) out[ns] = acc;
    }
    return out;
  };

  const resolveKey = (key: string, lang: Lang): unknown => {
    const dot = key.indexOf('.');
    if (dot <= 0) return undefined;
    const ns = key.slice(0, dot);
    const path = key.slice(dot + 1);
    const list = registry.get(ns);
    if (!list) return undefined;
    for (let i = list.length - 1; i >= 0; i--) {
      const hit = lookupLeaf(list[i]![lang], path);
      if (hit !== undefined) return hit;
    }
    if (lang !== 'zh') {
      for (let i = list.length - 1; i >= 0; i--) {
        const hit = lookupLeaf(list[i]!.zh, path);
        if (hit !== undefined) return hit;
      }
    }
    return undefined;
  };

  const format = (template: string, args: Record<string, unknown> | unknown[] | undefined, lang: Lang): string => {
    if (!args) return template;
    if (Array.isArray(args)) {
      return template.replace(/\{(\d+)\}/g, (_m, idx) => {
        const v = args[Number(idx)];
        if (v == null) return '';
        return isLText(v) ? render(v, '', lang) : String(v);
      });
    }
    return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (_m, name) => {
      const v = args[name];
      if (v == null) return '';
      return isLText(v) ? render(v, '', lang) : String(v);
    });
  };

  const t = (key: string, args?: Record<string, unknown> | unknown[], lang: Lang = getLang()): string => {
    let leaf = resolveKey(key, lang);
    if (leaf === undefined) return key;
    if (leaf && typeof leaf === 'object' && Array.isArray(args) && args.length) {
      const subKey = String(args[0]);
      const sub = Object.hasOwn(leaf, subKey) ? (leaf as I18nDict)[subKey] : undefined;
      if (sub === undefined) return args[0] == null ? '' : String(args[0]);
      leaf = sub;
      args = args.slice(1);
    }
    return typeof leaf === 'string' ? format(leaf, args, lang) : String(leaf);
  };

  const render = (value: LText | string | undefined, fallback = '', lang: Lang = getLang()): string => {
    if (value == null) return fallback;
    if (typeof value === 'string') return value.startsWith('t:') ? t(value.slice(2), undefined, lang) : value;
    if ('join' in value) {
      const sep = value.sep === undefined ? '' : render(value.sep, '', lang);
      return value.join.map((part) => render(part, '', lang)).filter(Boolean).join(sep);
    }
    const out = t(value.key, value.args, lang);
    return out === value.key && fallback ? fallback : out;
  };

  const register = (ns: string, packs: I18nPacks): Disposer => {
    let list = registry.get(ns);
    if (!list) registry.set(ns, (list = []));
    list.push(packs);
    return () => {
      const idx = list!.indexOf(packs);
      if (idx >= 0) list!.splice(idx, 1);
      if (!list!.length) registry.delete(ns);
    };
  };

  for (const [ns, packs] of Object.entries(CORE_I18N_PACKS)) register(ns, packs);

  return {
    lang: getLang,
    setLang,
    register,
    t,
    render,
    packs: () => ({ zh: mergedFor('zh'), en: mergedFor('en') }),
  };
}

/** Standalone helper for code paths without a runtime (tests, pure helpers). */
export const defaultI18n = createI18n(() => 'zh', () => {});

export const i18nPlugin: Plugin = {
  name: 'i18n',
  core: true,
  start(ctx) {
    const config = configOwnership(ctx.get('config'));
    ctx.effect(config.declare({ scope: 'settings', owner: 'core', fields: [{
      key: 'host.lang',
      kind: 'select',
      default: 'zh',
      options: [...SUPPORTED_LANGS].map((value) => ({ value, label: value === 'zh' ? '简体中文' : 'English' })),
      section: 'general',
      label: { default: '语言', translations: { zh: '语言', en: 'Language' } },
      description: { default: '控制台与代理的默认语言环境。切换后控制台界面与通知即时更新，新开始的代理会话按此语言回复。', translations: { zh: '控制台与代理的默认语言环境。切换后控制台界面与通知即时更新，新开始的代理会话按此语言回复。', en: 'Default language for the console and agents. Switching updates the console and notices immediately; new agent sessions follow this language.' } },
    }] }));
    const service = createI18n(
      () => normalizeLang(config.get('settings', 'host.lang')),
      (lang) => config.set('settings', 'host.lang', normalizeLang(lang)),
    );
    ctx.provide('i18n', service);
    ctx.effect(ctx.get('entry').route('GET', '/api/i18n', () => ({
      lang: service.lang(), supported: [...SUPPORTED_LANGS], packs: service.packs(),
    })));
  },
};
