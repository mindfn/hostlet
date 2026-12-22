import type { Lang } from './i18n.ts';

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

export function addressRules(lang: Lang = 'zh'): string {
  const en = lang === 'en';
  const topic = en ? '<topic>' : '<主题编号>';
  const message = en ? '<message>' : '<消息编号>';
  return (en ? [
    `- Link in-app objects with #<route>[/<id>] (topic #${address.topic(topic)}, message #${address.message(topic, message)}, page or item #<page>[/<id>]). Use actual IDs.`,
    `- Link resources with res:<kind>/<owner>/<path> (e.g. res:topic/${topic}/<path>, res:ref/<ref>/<path>, res:work/${topic}/<work>).`,
    '- Bare canonical addresses auto-render as clickable titles; use [label](address) for custom text. Omit unnecessary backticks and do not mix addresses with other words in inline code or code blocks.',
  ] : [
    `- 站内对象用 #<路由>[/<编号>]（主题 #${address.topic(topic)}、消息 #${address.message(topic, message)}、页面或条目 #<页面>[/<编号>]），使用实际编号。`,
    `- 资源用 res:<类型>/<属主>/<路径>（如 res:topic/${topic}/<路径>、res:ref/<引用编号>/<路径>、res:work/${topic}/<产物编号>）。`,
    '- 规范地址裸写自动显示可点标题，自定义文案用 [说明](地址)；无需包反引号，勿与文字混写进反引号或代码块。',
  ]).join('\n');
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
