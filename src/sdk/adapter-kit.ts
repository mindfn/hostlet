import { catalogOutput as readCatalog } from '@hostlet/adapter-kit';
import { runCommand } from '../core/spawn.ts';

export * from '@hostlet/adapter-kit';

/** Read a client's catalog without surfacing its raw output, which may include credentials. */
export const catalogOutput = (command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> =>
  readCatalog(runCommand, command, args, env);
