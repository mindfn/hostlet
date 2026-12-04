import * as platform from '#platform';
import type { Child, ChildOptions } from '#platform';
import type { Member } from './types.ts';

export type { Child } from '#platform';

type ChildMember = Pick<Member, 'id' | 'handle' | 'name'>;

function childEnv(overrides?: NodeJS.ProcessEnv, member?: ChildMember): NodeJS.ProcessEnv {
  const env = { ...process.env, ...overrides };
  for (const [key, value] of Object.entries(overrides ?? {})) if (value === undefined) delete env[key];
  if (member) {
    env.HOSTLET_MEMBER_ID = member.id;
    env.HOSTLET_MEMBER_HANDLE = member.handle;
    env.HOSTLET_MEMBER_NAME = member.name;
  } else {
    delete env.HOSTLET_MEMBER_ID;
    delete env.HOSTLET_MEMBER_HANDLE;
    delete env.HOSTLET_MEMBER_NAME;
  }
  return env;
}

type HostChildOptions = Omit<ChildOptions, 'env'> & { env?: NodeJS.ProcessEnv; member?: ChildMember };

export function startChild(command: string, args: readonly string[], { env, member, ...opts }: HostChildOptions): Child {
  return platform.startChild(command, args, { ...opts, env: childEnv(env, member) });
}

export function onPath(command: string): Promise<boolean> {
  return platform.onPath(command, childEnv());
}

export function firstLine(command: string, args: readonly string[]): Promise<string | undefined> {
  return platform.firstLine(command, args, childEnv());
}

export function firstLineSync(command: string, args: readonly string[]): string | undefined {
  return platform.firstLineSync(command, args, childEnv());
}
