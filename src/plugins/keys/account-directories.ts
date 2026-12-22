import { lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { HttpError, newId, protectPrivateDirectory } from 'hostlet/sdk';
import type { Home } from 'hostlet/sdk';

/** The chosen login method id. Absent means the client's only method; a client with several methods requires choosing one. */
export interface Account {
  id: string;
  name: string;
  adapter: string;
  adapterTitle?: string;
  method?: string;
  methodName?: string;
  /** Defaults to the account's directory under the Hostlet home. */
  dir?: string;
  icon?: string;
  color?: string;
  /** The account's own proxy: see `keys.proxy_set`. */
  proxy?: string;
}

/** Resolve existing ancestors too, so two spellings of the same folder cannot hold separate accounts. */
function physical(path: string): string {
  if (lstatSync(path, { throwIfNoEntry: false })) return realpathSync.native(path);
  const parent = dirname(path);
  if (parent === path) throw new HttpError(400, '找不到这个目录所在的磁盘');
  return join(physical(parent), basename(path));
}

function contains(parent: string, child: string): boolean {
  const tail = relative(parent, child);
  return !isAbsolute(tail) && tail !== '..' && !tail.startsWith('..' + sep);
}

export function accountDirectories(home: Home) {
  const root = home.path('secrets', 'accounts');
  const path = (account: Account) => account.dir ? resolve(home.root, account.dir) : join(root, account.id);
  const managed = (account: Account) => {
    const location = path(account);
    if (!contains(root, location)) return false;
    const dir = physical(location), base = physical(root);
    return dir !== base && contains(base, dir);
  };
  function checkExclusive(dir: string, others: Account[]) {
    if (contains(dir, physical(root)) || others.some((other) => {
      const location = physical(path(other));
      return contains(dir, location) || contains(location, dir);
    })) throw new HttpError(409, '账号目录不能与账号根目录或其他账号目录重合、嵌套');
  }
  return {
    path, managed,
    draft() {
      const id = newId('account');
      return { id, dir: join(root, id) };
    },
    forRemoval(account: Account, accounts: Account[], expected?: string) {
      const registered = account.dir ? resolve(physical(home.root), account.dir) : join(physical(root), account.id);
      // Registration stored the resolved path. Do not follow a link introduced there afterwards.
      for (let part = registered; dirname(part) !== part; part = dirname(part)) {
        if (lstatSync(part, { throwIfNoEntry: false })?.isSymbolicLink()) throw new HttpError(409, '账号目录的路径已改变，请检查符号链接后重试');
      }
      const dir = physical(registered);
      const stat = statSync(dir, { throwIfNoEntry: false });
      if ((expected && dir !== expected) || (stat && !stat.isDirectory())) throw new HttpError(409, '账号目录的路径或类型已改变，请检查后重试');
      checkExclusive(dir, accounts.filter((other) => other.id !== account.id));
      return dir;
    },
    /**
     * Prepare the account directory but do not register anything yet: the caller initializes the client first and
     * commits the registration only after that succeeds. Returns whether this call created the directory and a rollback
     * that restores a pre-existing empty directory's permissions after failed initialization.
     */
    create(account: Account, requested: string | undefined, accounts: Account[]): { created: boolean; restore: () => void } {
      const input = requested?.trim().replace(/^~(?=\/|$)/, () => homedir()) || path(account);
      if (!isAbsolute(input)) throw new HttpError(400, '请填写完整的账号目录路径');
      const dir = physical(resolve(input));
      checkExclusive(dir, accounts);
      const existing = statSync(dir, { throwIfNoEntry: false });
      if (existing && (!existing.isDirectory() || readdirSync(dir).length)) throw new HttpError(409, '请选择新目录或空目录');
      if (dir !== physical(join(root, account.id))) {
        const homePath = physical(home.root);
        account.dir = contains(homePath, dir) ? relative(homePath, dir) : dir;
      }
      if (!existing) {
        mkdirSync(dirname(dir), { recursive: true, mode: 0o700 });
        mkdirSync(dir, { mode: 0o700 });
      }
      try {
        return { created: !existing, restore: protectPrivateDirectory(dir) };
      } catch (error) {
        if (!existing) rmdirSync(dir);
        throw error;
      }
    },
  };
}
