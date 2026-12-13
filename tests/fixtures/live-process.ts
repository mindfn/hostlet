import { spawnSync } from 'node:child_process';

export function liveProcess(pid: number): { parent: number; group: number } | undefined {
  const { stdout } = spawnSync('ps', ['-p', String(pid), '-o', 'ppid=,pgid=,stat='], { encoding: 'utf8' });
  const [parent, group, state] = stdout.trim().split(/\s+/);
  if (state && !state.startsWith('Z')) return { parent: Number(parent), group: Number(group) };
}
