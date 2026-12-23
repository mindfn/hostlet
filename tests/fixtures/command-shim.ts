import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** A command `name` in `dir` that runs Node with `args`, in the form npm installs one: a `.cmd` on Windows, a shell script elsewhere. */
export function commandShim(dir: string, name: string, args: string[]): string {
  const line = [process.execPath, ...args];
  if (process.platform === 'win32') {
    const file = join(dir, `${name}.cmd`);
    writeFileSync(file, `@echo off\r\n${line.map((part) => `"${part}"`).join(' ')} %*\r\n`);
    return file;
  }
  const file = join(dir, name);
  writeFileSync(file, `#!/bin/sh\nexec ${line.map((part) => `'${part.replaceAll("'", "'\\''")}'`).join(' ')} "$@"\n`);
  chmodSync(file, 0o755);
  return file;
}
