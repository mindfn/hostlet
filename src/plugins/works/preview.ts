import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { HttpError, object } from 'hostlet/sdk';
import type { Ctx, ResourceRef } from 'hostlet/sdk';

type PreviewSource = { topicId: string; path: string; title: string; resource: ResourceRef };

/** An opaque frame cannot attest its URL to its parent. Sign the actual file chosen by the static mount. */
export function previewBridge(ctx: Ctx) {
  const entry = ctx.get('entry'), topics = ctx.get('topics');
  const key = randomBytes(32);
  const sign = (payload: string) => createHmac('sha256', key).update(payload).digest('base64url');
  const anchors = readFileSync(new URL('../../../console/app/text-anchor.js', import.meta.url), 'utf8');
  const bridge = readFileSync(new URL('./web/preview-bridge.js', import.meta.url), 'utf8');
  ctx.effect(entry.op({
    name: 'files.preview_source', about: '核对本地网页预览的实际资源地址。',
    input: object({ id: { type: 'string' }, ticket: { type: 'string' } }, ['id', 'ticket']),
    http: ['GET', '/api/topics/:id/preview-source'],
    run({ id, ticket }) {
      const [payload, signature] = ticket.split('.');
      if (!payload || !signature || sign(payload) !== signature) throw new HttpError(400, '无法核对预览来源');
      const source = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as PreviewSource;
      if (source.topicId !== id || topics.get(id)?.deletedAt !== null) throw new HttpError(404, '没有这个主题');
      return source;
    },
  }));
  return (source: PreviewSource) => {
    const payload = Buffer.from(JSON.stringify(source)).toString('base64url');
    const ticket = payload + '.' + sign(payload);
    return '\n<script>(()=>{\n' + anchors + '\n' + bridge + '\nconnectPreview(' + JSON.stringify(ticket) + ');\n})();</script>\n';
  };
}
