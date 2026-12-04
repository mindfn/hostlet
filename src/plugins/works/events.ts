import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { HttpError, locatorField, parseResource, resourceField, validateLocator } from 'hostlet/sdk';
import type { EventBody, ResourceRef, Schema, WorkEvent, WorkOp } from 'hostlet/sdk';

export const eventFields = {
  resource: resourceField,
  surface: { type: 'string', description: '非文件界面，如 message、frame 或 plugin:board/tasks' },
  target: { type: 'string', description: '界面内的对象编号或地址' },
  event: { type: 'string', description: '事件或已声明的动作名' },
  locator: locatorField,
  payload: { type: 'object' },
} satisfies Record<string, Schema>;

export const EVENT_SIZE = 16 * 1024;

export function recentEvents(path: string, limit: number, matches: (op: WorkOp) => boolean): WorkOp[] {
  let fd: number;
  try { fd = openSync(path, 'r'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw error;
  }
  const found: WorkOp[] = [];
  const buffer = Buffer.allocUnsafe(64 * 1024), empty = Buffer.alloc(0);
  let prefix = empty;
  try {
    for (let end = fstatSync(fd).size; end > 0;) {
      const start = Math.max(0, end - buffer.length);
      const chunk = buffer.subarray(0, readSync(fd, buffer, 0, end - start, start));
      const block = prefix.length ? Buffer.concat([chunk, prefix]) : chunk;
      prefix = empty;
      for (let right = block.length; right > 0;) {
        const newline = block.lastIndexOf(10, right - 1);
        if (newline < 0 && start > 0) {
          prefix = Buffer.from(block.subarray(0, right));
          break;
        }
        if (newline + 1 < right) {
          const op = JSON.parse(block.toString('utf8', newline + 1, right)) as WorkOp;
          if (matches(op)) {
            found.push(op);
            if (found.length === limit) return found.reverse();
          }
        }
        right = newline;
      }
      end = start;
    }
    return found.reverse();
  } finally { closeSync(fd); }
}

/** Resource events and events from other workbench surfaces share the same log. */
export function publicEvent({ resource, surface, target, event, locator, payload }: EventBody & {
  resource?: string; surface?: string; target?: string;
}): WorkEvent {
  if (!event.trim()) throw new HttpError(400, '请填写 event');
  validateLocator(locator);
  let source: Pick<WorkEvent, 'resource' | 'surface' | 'target'>;
  if (resource !== undefined) {
    if (surface !== undefined || target !== undefined || !parseResource(resource)) throw new HttpError(400, '请填写一个规范资源地址');
    source = { resource: resource as ResourceRef };
  } else {
    if (!surface?.trim() || !target?.trim()) throw new HttpError(400, '请填写 resource 或 surface 和 target');
    source = { surface, target };
  }
  if (resource && (event === 'create' || event === 'update')) {
    throw new HttpError(400, '文件归属事件由宿主记录');
  }
  const input = { ...source, event, ...(locator ? { locator } : {}), ...(payload ? { payload } : {}) } as WorkEvent;
  if (Buffer.byteLength(JSON.stringify(input)) > EVENT_SIZE) throw new HttpError(413, '事件最多 16 KB');
  if (payload && Object.hasOwn(payload, 'annotationId')) {
    const { annotationId: _annotationId, ...data } = payload;
    input.payload = data;
  }
  return input;
}
