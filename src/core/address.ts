import type { Lang } from './i18n.ts';
export { apiPath } from '../../console/sdk-browser/api-path.mjs';
export type { ApiPathParamValue, ApiPathParams, ApiPathQuery, ApiPathQueryScalar, ApiPathQueryValue } from '../../console/sdk-browser/api-path.mjs';

/**
 * Everything that can be referred to has an address: the part after `#` in the console's address bar. Whoever
 * points at something (a notice, a row on a topic's page, a member writing to a person) uses these and nothing
 * else, and the console goes there inside the page. The rule is written here once: the functions make addresses,
 * the text tells members how to write them.
 */
export const address = {
  topic: (topicId: string) => elsewhere(topicId) ? topicId : `chat-${topicId}`,
  message: (topicId: string, messageId: string) => elsewhere(topicId) ? `${topicId}/chat/${messageId}` : `chat-${topicId}/${messageId}`,
  /** The address of a page. */
  page: (name: string) => name,
  /** An item on a page. */
  item: (kind: string, name: string) => elsewhere(name) ? name : `${kind}/${encodeURIComponent(name)}`,
};

/**
 * What is kept elsewhere goes by a URI, which is its id and its address in one: `<protocol>:<owner>/topic/top_x` is a
 * topic, and what is in it follows, an entry by the page that shows it (`/chat/msg_y`, `/plans/plan_y`) and a file by its
 * path (`/artifacts/a.md`). Without a protocol it is of this host. Who the owner is, is up to the resolver of the protocol.
 */
export function elsewhere(address: string): { topicId: string; protocol: string } | undefined {
  const [, topicId, protocol] = /^(([a-z][a-z0-9]{0,15}):[a-z0-9]{1,32}\/topic\/top_[a-z0-9]{1,32})(?:[/?#]\S*)?$/.exec(address) ?? [];
  return topicId && protocol ? { topicId, protocol } : undefined;
}

/** What an address leads to when that is a conversation, or a message in one. */
export function conversationAt(target: string): { topicId: string; messageId?: string } | undefined {
  const [, topicId, messageId] = /^chat-([^/?]+)(?:\/([^/?]+))?$/.exec(target) ?? /^(.+\/topic\/[^/?]+)(?:\/chat\/([^/?]+))?$/.exec(target) ?? [];
  return topicId ? { topicId, ...(messageId ? { messageId } : {}) } : undefined;
}

/** An address as it stands in a text. One kept elsewhere is told by its protocol already. */
export const written = (target: string) => `${elsewhere(target) ? '' : '#'}${target}`;

declare module '../runtime/runtime.ts' {
  interface Events {
    /** The displayed name of these addresses changed; only the plugin that owns them says so. */
    'address.changed': { addresses: string[] };
  }
}

export function addressRules(lang: Lang = 'zh'): string {
  const en = lang === 'en';
  const topic = en ? '<topic>' : '<主题编号>';
  const message = en ? '<message>' : '<消息编号>';
  return (en ? [
    `- Link in-app objects with #<route>[/<id>] (topic #${address.topic(topic)}, message #${address.message(topic, message)}, page or item #<page>[/<id>]). Use actual IDs.`,
    `- Link resources with res:<kind>/<owner>/<path> (e.g. res:topic/${topic}/<path>, res:ref/<ref>/<path>, res:work/${topic}/<work>).`,
    '- An ID that names where it is from (<protocol>:<source>/…) is an address already: write it without #. Its messages are <ID>/chat/<message>.',
    '- Bare canonical addresses auto-render as clickable titles; use [label](address) for custom text. Omit unnecessary backticks and do not mix addresses with other words in inline code or code blocks.',
  ] : [
    `- 站内对象用 #<路由>[/<编号>]（主题 #${address.topic(topic)}、消息 #${address.message(topic, message)}、页面或条目 #<页面>[/<编号>]），使用实际编号。`,
    `- 资源用 res:<类型>/<属主>/<路径>（如 res:topic/${topic}/<路径>、res:ref/<引用编号>/<路径>、res:work/${topic}/<产物编号>）。`,
    '- 编号里写着来源的（<协议>:<来源>/…）本身就是地址，直接写，不加 #；其中的消息在后面接 /chat/<消息编号>。',
    '- 规范地址裸写自动显示可点标题，自定义文案用 [说明](地址)；无需包反引号，勿与文字混写进反引号或代码块。',
  ]).join('\n');
}

/** A Markdown link to an in-app address that fits on one list line. */
export function addressLink(target: string, title: string): string {
  const label = title.replaceAll('[', '［').replaceAll(']', '］').replace(/\s+/g, ' ').trim();
  return `[${label}](${written(target)})`;
}

/** A topic link that fits on one Markdown list line. */
export function topicLink(topicId: string, title: string): string {
  return addressLink(address.topic(topicId), title);
}
