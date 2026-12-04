import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { startChild, type Child, type TempDirectory } from 'hostlet/sdk';

export type AgyCommand = [string, ...string[]];
export const agyCommandTimeoutMs = 30_000;

// Native agy 1.x reads the directory flag even where it ignores GEMINI_HOME.
export function agyAccountArgs(env?: NodeJS.ProcessEnv): string[] {
  return env?.GEMINI_HOME ? [`--gemini_dir=${env.GEMINI_HOME}`] : [];
}

/** Wait for the pipes too: a launcher can exit before its children finish writing. */
export async function runAgy([command, ...prefix]: AgyCommand, args: string[], timeoutMs: number, temp: TempDirectory, env?: NodeJS.ProcessEnv) {
  let child: Child | undefined;
  let timer: NodeJS.Timeout | undefined;
  try {
    child = startChild(command, [...prefix, ...args], { cwd: tmpdir(), env: { ...env, FORCE_COLOR: '0' }, onLine() {} });
    temp.track(child.pid);
    const chunks: string[] = [];
    child.proc.stdout!.on('data', (chunk: string) => chunks.push(chunk));
    const closed = once(child.proc, 'close');
    child.proc.stdin!.end();
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Gemini 命令超时')), timeoutMs);
    });
    await Promise.race([closed, deadline]);
    const { code } = await child.exited;
    return { code, stdout: chunks.join('') };
  } catch (error) {
    await child?.stop();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}
