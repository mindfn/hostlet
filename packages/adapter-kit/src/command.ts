type CommandProbe = Pick<typeof import('hostlet/sdk'), 'firstLine' | 'onPath'>;

/** PATH determines installation. A version is optional once the command is found. */
async function probeCommand(command: string, { firstLine, onPath }: CommandProbe) {
  if (!(await onPath(command))) return { installed: false, note: `没有找到 ${command} 命令` };
  const version = await firstLine(command, ['--version']);
  return { installed: true, ...(version ? { version } : {}) };
}

const probing = new Map<string, ReturnType<typeof probeCommand>>();

/** Overlapping lists share a probe. A later list checks PATH and the version again. */
export function detectCommand(command: string, probeWith: CommandProbe) {
  const running = probing.get(command);
  if (running) return running;
  const probe = probeCommand(command, probeWith).finally(() => probing.delete(command));
  probing.set(command, probe);
  return probe;
}

/** Render the same whitespace-delimited syntax used by the editable command field. */
export function commandText(parts: string[]): string {
  return parts.map((part) => {
    if (part && !/[\s'"]/.test(part)) return part;
    if (!part.includes('"')) return '"' + part + '"';
    return "'" + part.replaceAll("'", "'\\''") + "'";
  }).join(' ');
}

/**
 * The command line a member's client is started with: what the member states, else the adapter's usual one.
 * Split on spaces; a part in quotes stays whole (a path with spaces).
 */
export function commandLine(stated: unknown, usual: string): [string, ...string[]] {
  const line = String(stated ?? '').trim() || usual;
  const parts = [...line.matchAll(/"([^"]*)"|'((?:[^']|'\\'')*)'|(\S+)/g)]
    .map((m) => m[1] ?? m[2]?.replaceAll("'\\''", "'") ?? m[3]!);
  if (!parts.length) throw new Error('启动命令是空的：到成员的「编辑」里填上');
  return parts as [string, ...string[]];
}
