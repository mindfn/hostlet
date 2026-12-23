import { fileURLToPath } from 'node:url';
import { Phase } from 'hostlet/sdk';
import type { Lang, Plugin } from 'hostlet/sdk';

const topicContractText = (lang: Lang) => lang === 'en'
  ? "Use `topic_summary` to replace `summary.md` in full with a snapshot of the topic's current state.\n"
    + 'Keep deliverables in `artifacts/`, chat attachments in `attachments/`, and temporary files in `tmp/` (see `topic-tidy`).'
  : '`summary.md` 是主题当前状态的快照，用 `topic_summary` 整段替换。\n'
    + '`artifacts/` 放正式产物，`attachments/` 放聊天附件，`tmp/` 放临时文件（整理见 `topic-tidy`）。';

const autoTitleHintText = (lang: Lang) => lang === 'en'
  ? 'Title note: this title was auto-generated as a placeholder; read `topic-tidy` first to tidy the new topic (check similar topics, confirm placement, rename with `topic_update`, and write an initial summary).'
  : '标题提示：当前标题为自动生成的临时标题，请先读 `topic-tidy` 完成新主题首轮整理（查相似主题、确认归属、用 `topic_update` 改名并补齐首版摘要）。';

/**
 * What makes a topic something members work in rather than a chat: a member is told how topics are used when its
 * session starts, and is given a skill for organising something with them. The tools it reads and changes the
 * tree with (the group `topics`) are the host's own operations on topics, declared once for the console and for
 * members (src/core/topic-ops.ts).
 */
export const topicToolsPlugin: Plugin = {
  name: 'topic-tools',
  title: '主题工具',
  about: '告诉成员主题怎么用：看和改主题树、写摘要、把事情交给别的主题；自带 skill topic-tidy。（主题工具在核心工具组 hostlet 里。）',
  group: '给成员的工具',
  start(ctx) {
    const topics = ctx.get('topics');
    const currentLang = (): Lang => (ctx.runtime.has('i18n') ? ctx.get('i18n').lang() : 'zh');
    // How to organise something with topics, as a skill that comes with these tools.
    ctx.when('skills', (skills) => skills.registerDir(fileURLToPath(new URL('./skills', import.meta.url))));

    // What the topic is reaches a member with the first turn of a session (whoever composes that turn reads the
    // topics service). Here: how topics are used, which is the same in every topic.
    ctx.use({
      phase: Phase.SESSION_INIT,
      order: -30,
      handle(sessionCtx) {
        sessionCtx.systemPrompt.append(topicContractText(sessionCtx.lang));
      },
      get: () => ({
        title: '主题契约与 topic-tidy 入口',
        when: '每段会话开头',
        content: topicContractText(currentLang()),
      }),
    });

    ctx.use({
      phase: Phase.TOPIC_CONTEXT,
      order: -30,
      handle(topicCtx) {
        if (!topicCtx.opening || topics.get(topicCtx.topicId)?.autoTitle !== true) return;
        topicCtx.appendBlock({
          section: 'topic',
          keep: true,
          lines: [autoTitleHintText(currentLang())],
        });
      },
      get: () => ({
        title: '自动占位标题的首轮整理提示',
        when: '新会话首轮，且主题尚未显式命名时',
        content: autoTitleHintText(currentLang()),
      }),
    });
  },
};

export default topicToolsPlugin;
