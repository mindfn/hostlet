import { fileURLToPath } from 'node:url';
import type { Plugin } from 'hostlet/sdk';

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
    // How to organise something with topics, as a skill that comes with these tools.
    ctx.hook('skills.dirs', () => fileURLToPath(new URL('./skills', import.meta.url)));

    // What the topic is reaches a member with the first turn of a session (whoever composes that turn reads the
    // topics service). Here: how topics are used, which is the same in every topic.
    ctx.note('session.init', { title: '主题契约与 topic-tidy 入口', when: '每段会话开头' });
    ctx.hook('session.init', () => {
      if (ctx.runtime.has('i18n') && ctx.get('i18n').lang() === 'en') {
        return "Use `topic_summary` to replace `summary.md` in full with a snapshot of the topic's current state.\n"
          + 'Keep deliverables in `artifacts/`, chat attachments in `attachments/`, and temporary files in `tmp/` (see `topic-tidy`).';
      }
      return '`summary.md` 是主题当前状态的快照，用 `topic_summary` 整段替换。\n'
        + '`artifacts/` 放正式产物，`attachments/` 放聊天附件，`tmp/` 放临时文件（整理见 `topic-tidy`）。';
    });
  },
};

export default topicToolsPlugin;
