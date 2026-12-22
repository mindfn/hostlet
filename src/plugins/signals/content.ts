import { createHash } from 'node:crypto';
import { open } from 'node:fs/promises';

const BODY_BYTES = 64 * 1024;
const ARTICLE_BYTES = 2 * 1024 * 1024;
const ORIGINAL_BYTES = 100 * 1024 * 1024;

const MEDIA_EXTENSIONS = {
  video: /\.(mp4|m4v|webm|mov|ogv|mpeg|mpg)$/i,
  audio: /\.(mp3|m4a|aac|wav|flac|ogg|oga|opus)$/i,
  image: /\.(avif|gif|heic|jpe?g|png|svg|webp)$/i,
  pdf: /\.pdf$/i,
};
export type MediaKind = keyof typeof MEDIA_EXTENSIONS;
export type Media = { kind: MediaKind; url: string };
export interface FeedEntry {
  title: string;
  url: string;
  originalUrl?: string;
  /** What the feed says about it, without markup. */
  text: string;
  at: number;
  body?: string;
  media?: Media;
}
const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—' };
function entities(value: string): string {
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|mdash|#x[\da-f]+|#\d+);/gi, (entity, name: string) => {
    const key = name.toLowerCase();
    if (key[0] !== '#') return ENTITIES[key]!;
    const code = key[1] === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
    return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
  });
}
const xmlContent = (s: string) => s.split(/(<!\[CDATA\[[\s\S]*?\]\]>)/g)
  .map((part, i) => i % 2 ? part.slice(9, -3) : entities(part)).join('');
const htmlTag = /<\/?[a-z][\w:-]*(?:\s[^>]*|\s*\/?)>/gi;
const visibleHtml = (s: string) => s.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
const plain = (s: string) => entities(visibleHtml(xmlContent(s)).replace(htmlTag, ' ')).replace(/\s+/g, ' ').trim();
const inside = (block: string, tag: string) => new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)</${tag}>`, 'i').exec(block)?.[1] ?? '';
const attributes = (s: string): Record<string, string> => Object.fromEntries(
  [...s.matchAll(/([\w:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(([, name, quoted, single]) => [name!.toLowerCase(), entities(quoted ?? single!)]),
);

export function webUrl(input: string, base?: string): URL | undefined {
  const url = URL.parse(input, base);
  if (url?.protocol === 'http:' || url?.protocol === 'https:') return url;
}

/** A quote-only entry can point to the article it quotes using HTML's cite attribute. */
function citedArticle(content: string, base: string): string | undefined {
  const quote = /^\s*<blockquote\b([^>]*)>/i.exec(xmlContent(content));
  const cite = quote && attributes(quote[1]!).cite;
  return cite ? webUrl(cite, base)?.href : undefined;
}

function markdown(content: string, base: string): string {
  const html = visibleHtml(content);
  const text = /<\/?[a-z][^>]*>/i.test(html) ? html.replace(/\s+/g, ' ') : html.replace(/\r\n?/g, '\n');
  const body = entities(text
    .replace(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi, (_tag, attrs, label: string) => {
      const { href } = attributes(attrs);
      const url = href && webUrl(href, base);
      return url && label.trim() ? `[${label.trim()}](${url.href.replaceAll('&', '&amp;')})` : label;
    })
    .replace(/<h([1-6])\b[^>]*>/gi, (_tag, level) => `\n\n${'#'.repeat(Number(level))} `)
    .replace(/<blockquote\b[^>]*>(?:\s*<p\b[^>]*>)?/gi, '\n\n> ')
    .replace(/<\/?(?:p|div|article|section|blockquote|ul|ol|pre|h[1-6])\b[^>]*>/gi, '\n\n')
    .replace(/<li\b[^>]*>/gi, '\n- ')
    .replace(/<br\b[^>]*>/gi, '\n')
    .replace(/<\/?(?:b|strong)\b[^>]*>/gi, '**')
    .replace(/<\/?(?:i|em)\b[^>]*>/gi, '*')
    .replace(/<\/?code\b[^>]*>/gi, '`')
    .replace(htmlTag, ''))
    .replace(/[ \t]+\n|\n[ \t]+/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  const bytes = Buffer.from(body);
  let end = Math.min(BODY_BYTES, bytes.length);
  while (end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.toString('utf8', 0, end);
}

export function mediaOf(url: URL, type = '', medium = ''): Media | undefined {
  const kinds = Object.keys(MEDIA_EXTENSIONS) as MediaKind[];
  const mime = type.toLowerCase().split(';')[0]!.trim();
  const kind = kinds.find((key) => (key === 'pdf' ? mime === 'application/pdf' : mime.startsWith(key + '/')) || medium.toLowerCase() === key)
    ?? kinds.find((key) => MEDIA_EXTENSIONS[key].test(url.pathname));
  if (kind) return { kind, url: url.href };
}

function feedMedia(block: string, url: URL, feedUrl?: string): Media | undefined {
  for (const [, tag, attrs] of block.matchAll(/<(enclosure|media:content|link)\b([^>]*)>/gi)) {
    const { url: src, href, type, medium, rel } = attributes(attrs!);
    const link = tag!.toLowerCase() === 'link';
    const value = link ? rel?.toLowerCase() === 'enclosure' && href : src;
    const enclosure = value && webUrl(value, feedUrl ?? url.href);
    if (!enclosure) continue;
    const media = mediaOf(enclosure, type, medium);
    if (media) return media;
  }
  return mediaOf(url);
}

/** The entries of an RSS or Atom feed, with a plain preview and a Markdown body from the feed itself. */
export function readFeed(xml: string, feedUrl?: string): { title: string; entries: FeedEntry[] } {
  const blocks = xml.match(/<(item|entry)[\s>][\s\S]*?<\/\1>/gi);
  if (!blocks && !/<(rss|feed|rdf:RDF)[\s>]/i.test(xml)) throw new Error('不是 RSS 或 Atom');
  const head = blocks ? xml.slice(0, xml.indexOf(blocks[0]!)) : xml;
  const entries: FeedEntry[] = [];
  for (const block of blocks ?? []) {
    const links = [...block.matchAll(/<link\b([^>]*)\/?>(?:([^<]*)<\/link>)?/gi)]
      .map(([, attrs, text]) => {
        const { href, rel } = attributes(attrs!);
        return { href, rel, text };
      });
    const atom = links.find((link) => link.rel?.toLowerCase() === 'alternate')
      ?? links.find((link) => link.href && !link.rel) ?? links.find((link) => link.href);
    const url = atom?.href ?? plain(links[0]?.text ?? '');
    const parsed = url && webUrl(url, feedUrl);
    if (!parsed) continue;
    const link = /^https?:\/\//i.test(url) ? url : parsed.href;
    const when = Date.parse(plain(inside(block, 'pubDate') || inside(block, 'published') || inside(block, 'updated') || inside(block, 'dc:date')));
    const [encoded, content, description, summary] = ['content:encoded', 'content', 'description', 'summary'].map((tag) => inside(block, tag));
    const originalUrl = encoded || content ? undefined : citedArticle(description || summary || '', link);
    entries.push({
      title: plain(inside(block, 'title')) || link, url: link, at: Number.isNaN(when) ? Date.now() : when,
      text: plain(description || summary || content || encoded || '').slice(0, 600),
      body: markdown(xmlContent(encoded || content || description || summary || ''), link),
      media: feedMedia(block, parsed, feedUrl),
      ...(originalUrl && { originalUrl }),
    });
  }
  return {
    title: plain(inside(head, 'title')),
    entries,
  };
}

const isHtml = (res: Response) => /^\s*(text\/html|application\/xhtml\+xml)\s*(;|$)/i.test(res.headers.get('content-type') ?? '');

async function readHtml(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader(), decode = new TextDecoder();
  let bytes = 0, html = '';
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const remaining = ARTICLE_BYTES - bytes;
    html += decode.decode(value.subarray(0, remaining), { stream: true });
    bytes += value.byteLength;
    if (bytes >= ARTICLE_BYTES) {
      await reader.cancel();
      break;
    }
  }
  return html + decode.decode();
}

/** Read ordinary HTML. The feed remains the reading source when the page cannot supply a body. */
export async function fetchArticle(url: string): Promise<string | undefined> {
  if (!webUrl(url)) return;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(8_000), headers: { 'user-agent': 'hostlet-signals', accept: 'text/html, application/xhtml+xml' },
  });
  if (!res.ok || !res.body || !isHtml(res)) {
    await res.body?.cancel();
    return;
  }
  const cleaned = visibleHtml(await readHtml(res.body)).replace(/<(nav|footer|aside|form|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const body = inside(cleaned, 'body') || cleaned;
  const main = inside(body, 'main') || body;
  return markdown(inside(main, 'article') || main, res.url) || undefined;
}

/** The PDF a publisher's page names as the paper itself, in the tag scholarly indexers read. */
function citedPdf(html: string, base: string): string | undefined {
  for (const [, attrs] of html.matchAll(/<meta\b([^>]*)>/gi)) {
    const { name, content } = attributes(attrs!);
    if (name?.toLowerCase() === 'citation_pdf_url' && content) return webUrl(content, base)?.href;
  }
}

/** Save the publisher's own PDF to `file`, byte for byte. `url` is the PDF or a page that names one. */
export async function saveOriginal(url: string, file: string, stop: AbortSignal): Promise<{ url: string; bytes: number; sha256: string }> {
  const signal = AbortSignal.any([stop, AbortSignal.timeout(180_000)]);
  const get = async (address: string) => {
    if (!webUrl(address)) throw new Error('没有可下载的网页地址');
    const res = await fetch(address, { signal, headers: { 'user-agent': 'hostlet-signals', accept: 'application/pdf, text/html;q=0.9' } });
    if (res.ok && res.body) return res as Response & { body: ReadableStream<Uint8Array> };
    await res.body?.cancel();
    throw new Error(`发布方返回 HTTP ${res.status}`);
  };
  try {
    let res = await get(url);
    if (isHtml(res)) {
      const pdf = citedPdf(await readHtml(res.body), res.url);
      if (!pdf) throw new Error('发布页没有提供正式 PDF');
      res = await get(pdf);
    }
    const out = await open(file, 'w+');
    try {
      const hash = createHash('sha256');
      let bytes = 0;
      for await (const chunk of res.body) {
        bytes += chunk.byteLength;
        if (bytes > ORIGINAL_BYTES) throw new Error('原件超过 100 MB');
        hash.update(chunk);
        await out.writeFile(chunk);
      }
      const { buffer } = await out.read(Buffer.alloc(5), 0, 5, 0);
      if (buffer.toString('latin1') !== '%PDF-') throw new Error('下载到的内容不是 PDF');
      return { url: res.url, bytes, sha256: hash.digest('hex') };
    } finally {
      await out.close();
    }
  } catch (error) {
    if (error instanceof Error && error.name === 'TimeoutError') throw new Error('下载超时（3 分钟）');
    if (error instanceof TypeError) throw new Error('下载中断或无法连接发布方', { cause: error });
    throw error;
  }
}
