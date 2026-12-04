import type { QuotaContext } from 'hostlet/sdk';

/** Apply the same precedence as a client instance: selected credentials override the member environment. */
export function quotaEnvironment({ env, memberEnv }: QuotaContext = {}): NodeJS.ProcessEnv | undefined {
  return memberEnv ? { ...memberEnv, ...env } : env;
}
