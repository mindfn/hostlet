import type { Child, startChild as StartChild } from 'hostlet/sdk';

export interface RpcError {
  code: number;
  message: string;
  data?: any;
}

export class RpcFailure extends Error {
  readonly code: number;
  readonly data: any;
  constructor(error: RpcError) {
    super(error.message);
    this.code = error.code;
    this.data = error.data;
  }
}

/** A child process that speaks JSON-RPC, one message per line, in both directions. */
export interface RpcPeer {
  readonly child: Child;
  request<T = any>(method: string, params?: unknown, timeoutMs?: number): Promise<T>;
  notify(method: string, params?: unknown): void;
  /** Answer a request the child made. */
  respond(id: number | string, result: unknown): void;
  reject(id: number | string, message: string): void;
}

export function startRpc(
  command: string,
  args: readonly string[],
  opts: Pick<Parameters<typeof StartChild>[2], 'cwd' | 'env' | 'member' | 'onStderrLine'> & {
    startChild: typeof StartChild;
    /** Whether messages carry `"jsonrpc": "2.0"` (ACP does, the Codex app-server does not). */
    tagged: boolean;
    onNotification(method: string, params: any): void;
    onRequest(id: number | string, method: string, params: any): void;
  },
): RpcPeer {
  let nextId = 1;
  let exitError: Error | undefined;
  const pending = new Map<number, { resolve(value: any): void; reject(error: Error): void; timer?: NodeJS.Timeout }>();
  const write = (message: object) => child.write(JSON.stringify(opts.tagged ? { jsonrpc: '2.0', ...message } : message));
  const child = opts.startChild(command, args, {
    cwd: opts.cwd,
    env: opts.env,
    member: opts.member,
    onStderrLine: opts.onStderrLine,
    onLine(line) {
      let message: any;
      try {
        message = JSON.parse(line);
      } catch {
        return; // not protocol output (a banner, a log line)
      }
      if (message.method === undefined) {
        const waiting = pending.get(message.id);
        if (!waiting) return;
        pending.delete(message.id);
        clearTimeout(waiting.timer);
        if (message.error) waiting.reject(new RpcFailure(message.error));
        else waiting.resolve(message.result);
      } else if (message.id !== undefined) {
        opts.onRequest(message.id, message.method, message.params ?? {});
      } else {
        opts.onNotification(message.method, message.params ?? {});
      }
    },
  });
  void child.exited.then(({ code, stderr }) => {
    const lastLines = stderr.trim().split('\n').slice(-3).join(' | ');
    exitError = new Error(`process exited (code ${code})${lastLines ? `: ${lastLines}` : ''}`);
    for (const waiting of pending.values()) {
      clearTimeout(waiting.timer);
      waiting.reject(exitError);
    }
    pending.clear();
  });
  return {
    child,
    request(method, params, timeoutMs) {
      if (exitError) return Promise.reject(exitError);
      return new Promise((resolve, reject) => {
        const id = nextId++;
        const timer = timeoutMs
          ? setTimeout(() => {
              pending.delete(id);
              reject(new Error(`${method} did not answer within ${timeoutMs / 1000}s`));
            }, timeoutMs)
          : undefined;
        pending.set(id, { resolve, reject, ...(timer ? { timer } : {}) });
        write({ id, method, params: params ?? {} });
      });
    },
    notify: (method, params) => write({ method, params: params ?? {} }),
    respond: (id, result) => write({ id, result }),
    reject: (id, message) => write({ id, error: { code: -32601, message } }),
  };
}

/** End a peer: ask nicely, then do not wait. */
export async function stopRpc(peer: RpcPeer, force: boolean): Promise<void> {
  peer.child.kill(force);
  const gone = await Promise.race([peer.child.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 2000))]);
  if (!gone) peer.child.kill(true);
}
