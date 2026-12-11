import { createHash } from 'node:crypto';
import { topicPathResource } from 'hostlet/sdk';
import type { ContextBlock, Lang, Topics } from 'hostlet/sdk';

type About = ReturnType<Topics['describe']>;
type Ref = About['topicRefs'][number];
type Entry = { label: string; pointer: string; empty: boolean; version: string | null };
export type SummarySnapshot = Map<string, Entry>;

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();
const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const refLabel = (ref: Pick<Ref, 'title' | 'topicId' | 'archivedAt'>, en: boolean) =>
  `「${oneLine(ref.title)}」（${ref.topicId}）${ref.archivedAt !== null ? (en ? ' (archived)' : '（已归档）') : ''}`;
const summaryAddress = (id: string) => topicPathResource(id, 'summary.md');

export function summarySnapshot(id: string, summary: string, refs: Ref[], lang: Lang): SummarySnapshot {
  const en = lang === 'en';
  const label = en ? 'Current topic summary' : '本主题摘要';
  const result: SummarySnapshot = new Map([[id, {
    label, pointer: `${label}：summary.md (${summaryAddress(id)}; topic_about({id: "${id}"}))`,
    empty: !summary, version: fingerprint(summary),
  }]]);
  for (const ref of refs) {
    const label = refLabel(ref, en);
    result.set(ref.topicId, {
      label,
      pointer: `${label}${ref.note ? ` · ${oneLine(ref.note)}` : ''} · ${summaryAddress(ref.topicId)}`,
      empty: !ref.summary,
      version: fingerprint([ref.title, ref.path, ref.note, ref.archivedAt, ref.summary]),
    });
  }
  return result;
}

const refEntries = (snapshot: SummarySnapshot, id: string) => [...snapshot].flatMap(([key, entry]) => key === id ? [] : [entry.pointer]);

export function openingTopicBlocks(about: About, snapshot: SummarySnapshot, lang: Lang): {
  blocks: ContextBlock[];
  linkedBlock?: ContextBlock;
  refItems: [string, Entry][];
} {
  const en = lang === 'en';
  const { topic } = about;
  const aboutHint = en ? `inspect this topic with topic_about({id: "${topic.id}"})` : `用 topic_about({id: "${topic.id}"}) 查看`;
  const headText = [
    `主题：「${about.path.map((p) => p.title).join(' › ')}」（编号 ${topic.id}）${topic.tags.length ? `，标签 ${topic.tags.join('、')}` : ''}`,
    `层级：第 ${about.level} 层（主题树最多 ${about.maxDepth} 层）`,
    `主题目录：${topic.dir}`,
    ...(topic.archivedAt !== null ? ['状态：已归档（只读）'] : []),
    ...about.above.slice().reverse().map((t) => `上级主题「${t.title}」（${t.id}）：${summaryAddress(t.id)}\n  主题目录：${t.dir}`),
    ...(about.refs.length ? [] : ['引用的目录：没有']),
    snapshot.get(topic.id)!.pointer,
  ].join('\n');
  const blocks: ContextBlock[] = [{ section: 'topic', lines: [headText], keep: true }];
  if (about.refs.length) {
    blocks.push({
      section: 'topic',
      title: '引用的目录',
      lines: about.refs.map((r) => `- ${r.path}`),
      more: aboutHint,
    });
  }
  const refItems = [...snapshot].filter(([key]) => key !== topic.id);
  let linkedBlock: ContextBlock | undefined;
  if (refItems.length) {
    linkedBlock = {
      section: 'topic',
      title: en ? 'Referenced topics (open the summary by ID via topic_about if needed)' : '引用的主题（需要时可按编号用 topic_about 读摘要）',
      lines: refItems.map(([, refEntry]) => `- ${refEntry.pointer}`),
      more: en ? 'inspect each topic with topic_about' : '用 topic_about 查看各主题',
    };
    blocks.push(linkedBlock);
  }
  if (about.referencedBy.length) {
    blocks.push({
      section: 'topic',
      title: '被以下主题引用',
      lines: about.referencedBy.map((ref) => `- ${refLabel(ref, en)}`),
      more: aboutHint,
    });
  }
  if (about.children.length) {
    blocks.push({
      section: 'topic',
      title: '子主题',
      lines: about.children.map((c) => `- 「${c.title}」（${c.id}）`),
      more: aboutHint,
    });
  }
  return { blocks, linkedBlock, refItems };
}

export function summaryRefresh(id: string, snapshot: SummarySnapshot, baseline: SummarySnapshot | undefined, lang: Lang): { text: string; touched: Set<string> | 'all' } {
  const en = lang === 'en';
  const sep = en ? '; ' : '；';
  const refs = refEntries(snapshot, id);
  const refsLabel = en ? 'Referenced topics: ' : '引用的主题：';
  if (!baseline) {
    return { text: `${en ? 'Refresh topic context: ' : '请刷新主题上下文：'}${[snapshot.get(id)!.pointer, refsLabel + (refs.join(sep) || (en ? 'none' : '没有'))].join(sep)}`, touched: 'all' };
  }
  const lines: string[] = [];
  const touched = new Set<string>();
  for (const [key, entry] of snapshot) {
    const previous = baseline.get(key);
    if (previous?.version === entry.version) continue;
    const change = !previous && key !== id ? (en ? 'Added ' : '新增：') : (en ? 'Updated ' : '更新：');
    lines.push(`${change}${entry.pointer}${entry.empty ? (en ? ' (summary empty)' : '（摘要为空）') : ''}`);
    touched.add(key);
  }
  let removed = false;
  for (const [key, entry] of baseline) {
    if (snapshot.has(key)) continue;
    lines.push(`${en ? 'No longer referenced: ' : '已不再引用：'}${entry.label}`);
    touched.add(key);
    removed = true;
  }
  if (removed && !refs.length) lines.push(refsLabel + (en ? 'none' : '没有'));
  return {
    text: lines.length ? `${en ? 'Topic context changed: ' : '主题上下文有变化：'}${lines.join(sep)}` : '',
    touched,
  };
}
