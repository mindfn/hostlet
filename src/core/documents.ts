import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { preparePrivateFiles, removePathSync, renamePathSync } from '#platform';
import type { Home } from './home.ts';

export interface DocumentWrite {
  path: string;
  value: unknown;
  /** 0o600 also restricts the Windows DACL to the account running Hostlet. */
  mode?: number;
}

/** Stage every write before replacing any document. Restore the old files if a rename fails. */
export function writeDocuments(home: Home, writes: DocumentWrite[]): void {
  if (!writes.length) return;
  const stage = home.storage.temporary('documents');
  try {
    const hasPrivate = writes.some(({ mode }) => mode === 0o600);
    const hasPublic = writes.some(({ mode }) => mode !== 0o600);
    const privateStage = hasPrivate && hasPublic ? join(stage.path, 'private') : stage.path;
    if (privateStage !== stage.path) mkdirSync(privateStage, { recursive: true });
    const files = writes.map((write, i) => {
      const root = write.mode === 0o600 ? privateStage : stage.path;
      return {
        ...write,
        next: join(root, `next-${i}`),
        backup: existsSync(write.path) ? join(root, `before-${i}`) : undefined,
      };
    });
    preparePrivateFiles(files.filter(({ mode }) => mode === 0o600)
      .flatMap(({ next, backup }) => backup ? [next, backup] : [next]), privateStage);
    for (const { path, value, mode, next, backup } of files) {
      if (backup) {
        // Writing into the protected backup keeps its permissions even if the previous file was too broad.
        if (mode === 0o600) writeFileSync(backup, readFileSync(path), { mode });
        else copyFileSync(path, backup);
      }
      writeFileSync(next, `${JSON.stringify(value, null, 2)}\n`, { mode });
    }
    let written = 0;
    try {
      for (const { path, next } of files) {
        mkdirSync(dirname(path), { recursive: true });
        renamePathSync(next, path);
        written++;
      }
    } catch (error) {
      for (const { path, backup } of files.slice(0, written).reverse()) {
        if (backup) renamePathSync(backup, path);
        else removePathSync(path);
      }
      throw error;
    }
  } finally {
    stage.release();
  }
}
