import type { DescribedTopicRef, TopicAbout } from '../core/topics.ts';

const label = (ref: DescribedTopicRef) => `「${ref.title}」（${ref.topicId}）${ref.archivedAt !== null ? '（已归档）' : ''}`;

/** Opening turns carry the full list; later turns carry only what changed. */
export function topicRefEntry(ref: DescribedTopicRef): string {
  return `- ${label(ref)}${ref.note ? `　· ${ref.note}` : ''}${ref.summary ? `\n  ${ref.summary.replace(/\r?\n/g, '\n  ')}` : ''}`;
}

export function topicRefsText(refs: DescribedTopicRef[]): string {
  if (!refs.length) return '';
  return ['引用的主题：', ...refs.map(topicRefEntry)].join('\n');
}

/** What a topic is, in words for a member: its description, summary, and any plugin-provided context blocks. */
export function topicText(about: TopicAbout, extras: string[] = []): string {
  const { topic } = about;
  const linked = topicRefsText(about.topicRefs);
  const lines = [
    `主题：「${about.path.map((p) => p.title).join(' › ')}」（编号 ${topic.id}）${topic.tags.length ? `，标签 ${topic.tags.join('、')}` : ''}`,
    `层级：第 ${about.level} 层（主题树最多 ${about.maxDepth} 层）`,
    `主题目录：${topic.dir}`,
    ...(topic.archivedAt !== null ? ['状态：已归档（只读）'] : []),
    ...about.above.slice().reverse().map((t) => `上级主题「${t.title}」（${t.id}）：${t.summary.split(/\r?\n/)[0]!.slice(0, 120) || '（没有摘要）'}\n  主题目录：${t.dir}`),
    about.refs.length ? `引用的目录：${about.refs.map((r) => r.path).join('、')}` : '引用的目录：没有',
    ...(linked ? [linked] : []),
    ...(about.referencedBy.length ? [`被以下主题引用：${about.referencedBy.map(label).join('、')}`] : []),
    about.children.length ? `子主题：${about.children.map((c) => `「${c.title}」（${c.id}）`).join('、')}` : '子主题：没有',
    `摘要：${about.summary.trim() || '（还没有）'}`,
    ...extras.map((part) => part.trim()).filter(Boolean),
  ];
  return lines.join('\n');
}
