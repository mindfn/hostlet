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

/** The `.cmd` launcher npm writes for a global command whose file is `target`, a path relative to the launcher's folder. */
export function npmShim(target: string, interpreter?: string, flags = ''): string {
  const head = ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0'];
  const launch = interpreter
    ? ['', `IF EXIST "%dp0%\\${interpreter}.exe" (`, `  SET "_prog=%dp0%\\${interpreter}.exe"`, ') ELSE (', `  SET "_prog=${interpreter}"`,
      '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '', `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" ${flags} "%dp0%\\${target}" %*`]
    : [`"%dp0%\\${target}"   %*`];
  return [...head, ...launch, ''].join('\r\n');
}
