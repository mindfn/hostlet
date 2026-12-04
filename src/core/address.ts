/**
 * Everything that can be referred to has an address: the part after `#` in the console's address bar. Whoever
 * points at something (a notice, a row on a topic's page, a member writing to a person) uses these and nothing
 * else, and the console goes there inside the page. The rule is written here once: the functions make addresses,
 * the text tells members how to write them.
 */
export const address = {
  topic: (topicId: string) => `chat-${topicId}`,
  message: (topicId: string, messageId: string) => `chat-${topicId}/${messageId}`,
  /** The address of a page. */
  page: (name: string) => name,
  /** An item on a page. */
  item: (kind: string, name: string) => `${kind}/${encodeURIComponent(name)}`,
};

declare module '../runtime/runtime.ts' {
  interface Events {
    /** The displayed name of these addresses changed; only the plugin that owns them says so. */
    'address.changed': { addresses: string[] };
  }
  interface Hooks {
    /** A short plain-text label for each requested address the reader can see. */
    'address.labels': [{ addresses: ReadonlySet<string>; memberId: string }, Record<string, string>];
  }
}

export function addressRules(): string {
  return [
    '平台里的地址可以直接跳到对应的内容。',
    '- 用 `#chat-<主题编号>` 打开主题，用 `#chat-<主题编号>/<消息编号>` 打开一条消息。编号可从主题说明和消息历史里查看。',
    '- 用 `res:topic/<主题编号>/<路径>`、`res:ref/<引用编号>/<路径>` 或 `res:work/<主题编号>/<产物编号>` 打开主题文档、引用目录文件或产物。',
    '- 用 `#trash` 打开垃圾桶，查看、恢复或清理已删除的主题。',
    '- 用 `#<页面名>` 打开设置页，用 `#<页面名>/<条目名>` 打开其中一项。',
    '在回复里可写成链接 `[说它是什么](#chat-top_xxx/msg_yyy)`。请使用实际看到的编号。',
  ].join('\n');
}

/** A Markdown link to an in-app address that fits on one list line. */
export function addressLink(target: string, title: string): string {
  const label = title.replaceAll('[', '［').replaceAll(']', '］').replace(/\s+/g, ' ').trim();
  return `[${label}](#${target})`;
}

/** A topic link that fits on one Markdown list line. */
export function topicLink(topicId: string, title: string): string {
  return addressLink(address.topic(topicId), title);
}
