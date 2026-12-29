import { elsewhere } from '../core/address.ts';
import type { ContextBlock, DescribedTopicRef, TopicAbout } from '../core/topics.ts';

const label = (ref: DescribedTopicRef) => `「${ref.title}」（${ref.topicId}）${ref.archivedAt !== null ? '（已归档）' : ''}`;

/** Opening turns carry the full list; later turns carry only what changed. */
function topicRefEntry(ref: DescribedTopicRef): string {
  return `- ${label(ref)}${ref.note ? `　· ${ref.note}` : ''}${ref.summary ? `\n  ${ref.summary.replace(/\r?\n/g, '\n  ')}` : ''}`;
}

function topicRefsText(refs: DescribedTopicRef[]): string {
  if (!refs.length) return '';
  return ['引用的主题：', ...refs.map(topicRefEntry)].join('\n');
}

/** A block in words, with its last `cut` lines replaced by how many were left out and where to read them. */
export function blockText(block: ContextBlock, cut = 0): string {
  const lines = block.lines.slice(0, block.lines.length - cut);
  if (cut) lines.push(`（另有 ${cut} 项${block.more ? `，${block.more}` : ''}）`);
  if (!block.title) return lines.join('\n');
  return lines.length ? `${block.title}：\n${lines.join('\n')}` : `${block.title}：（还没有）`;
}

/** Said only when it is not the default: `recent`, and new messages public. */
export function routingText(topic: TopicAbout['topic']): string {
  const routing = topic.routing?.mode === 'fix'
    ? (topic.routing.target === 'topic' ? '固定只发进频道（fix: topic），没点名不叫醒谁' : `固定交给 ${topic.routing.target}（fix）`)
    : undefined;
  const local = topic.visibility === 'local' ? '有外部成员时，只发给本机成员的消息默认仅本机可见（local）' : undefined;
  if (!routing && !local) return '';
  return `投递策略：${[routing ?? '跟最近交谈的成员（recent）', local].filter(Boolean).join('；')}`;
}

/** What a topic is, in words for a member: its description, summary, and any plugin-provided context blocks. */
export function topicText(about: TopicAbout, extras: string[] = []): string {
  const { topic } = about;
  // What this host has under that id is only its place in the tree: no folder, no files, nothing above it that it takes from.
  if (elsewhere(topic.id)) return [
    `主题：「${topic.title}」（编号 ${topic.id}）`,
    '这个主题在另一台机器上，本机没有它的目录和文件。用 topic_read 和 message_get（带 topicId）读它的对话。',
    ...(topic.archivedAt !== null ? ['状态：已归档（只读）'] : []),
    `摘要：${about.summary.trim() || '（对方没有给出）'}`,
  ].join('\n');
  const linked = topicRefsText(about.topicRefs);
  const lines = [
    `主题：「${about.path.map((p) => p.title).join(' › ')}」（编号 ${topic.id}）${topic.tags.length ? `，标签 ${topic.tags.join('、')}` : ''}`,
    `层级：第 ${about.level} 层（主题树最多 ${about.maxDepth} 层）`,
    `主题目录：${topic.dir}`,
    ...(routingText(topic) ? [routingText(topic)] : []),
    ...(topic.archivedAt !== null ? ['状态：已归档（只读）'] : []),
    ...about.above.slice().reverse().map((t) => `上级主题「${t.title}」（${t.id}）：${t.summary.split(/\r?\n/)[0]!.slice(0, 120) || '（没有摘要）'}\n  主题目录：${t.dir}`),
    about.refs.length ? `引用的目录：${about.refs.map((r) => r.path).join('、')}` : '引用的目录：没有',
    ...(linked ? [linked] : []),
    ...(about.referencedBy.length ? [`被以下主题引用：${about.referencedBy.map(label).join('、')}`] : []),
    about.children.length ? `子主题：${about.children.map((c) => `「${c.title}」（${c.id}）`).join('、')}` : '子主题：没有',
    `摘要版本：${about.summaryVersion}`,
    `摘要：${about.summary.trim() || '（还没有）'}`,
    ...extras.map((part) => part.trim()).filter(Boolean),
  ];
  return lines.join('\n');
}
