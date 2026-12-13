// Which TCP ports the given processes listen on, for the desktop shell's smoke check. A query that fails throws: an
// empty answer has to mean "none", never "could not tell". `exec(command, args)` returns stdout or throws the error of
// child_process.execFileSync (with `status`, `stdout`, `stderr`).
export function tcpListeners(pids, { platform = process.platform, exec }) {
  const list = pids.map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
  if (!list.length) throw new Error('no process to ask about');
  if (platform === 'win32') {
    const script = "$ErrorActionPreference = 'Stop'; " +
      `Get-NetTCPConnection -State Listen | Where-Object { @(${list.join(',')}) -contains $_.OwningProcess } | ` +
      'ForEach-Object { "$($_.LocalAddress):$($_.LocalPort)" }';
    return lines(exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]));
  }
  try {
    return lines(exec('lsof', ['-nP', '-a', '-iTCP', '-sTCP:LISTEN', '-Fn', '-p', list.join(',')]))
      .filter((line) => line.startsWith('n')).map((line) => line.slice(1));
  } catch (error) {
    // lsof says "nothing found" with status 1 and nothing on either stream; anything else is a failed query.
    if (error?.status === 1 && !String(error.stdout ?? '').trim() && !String(error.stderr ?? '').trim()) return [];
    throw error;
  }
}

const lines = (text) => String(text).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
