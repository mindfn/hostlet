import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import type { TurnInput } from 'hostlet/sdk';

/** Encode only image attachments, bounded by the size checked at delivery. */
export function readTurnImages(attachments: TurnInput['attachments']) {
  const images: { type: 'image'; mimeType: string; data: string }[] = [];
  for (const { kind, path, mimeType, size } of attachments ?? []) {
    if (kind !== 'image') continue;
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
      try {
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size !== size) continue;
        const bytes = Buffer.allocUnsafe(size);
        let offset = 0;
        while (offset < size) {
          const count = readSync(fd, bytes, offset, size - offset, null);
          if (!count) break;
          offset += count;
        }
        if (offset === size) images.push({ type: 'image', mimeType, data: bytes.toString('base64') });
      } finally {
        closeSync(fd);
      }
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR', 'ELOOP', 'EACCES', 'EPERM'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
    }
  }
  return images;
}
