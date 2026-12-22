import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from 'hostlet/sdk';
import type { Home } from 'hostlet/sdk';

export interface WatchGuardContext {
  home: Pick<Home, 'root' | 'bootstrapRoot' | 'topicsDir'>;
  topicDir: string;
  entryUrl?: string;
  entrySocket?: string;
}

const IS_WIN = process.platform === 'win32';

/** Host-level exclusive state files that must never be polled by `watch` regardless of path construction. */
const HOST_EXCLUSIVE_FILES = new Set([
  'hostlet.db',
  'hostlet.db-wal',
  'hostlet.db-shm',
  '.hostlet.lock',
  'plugin-members.json',
]);

/** Topic-root host/plugin state files that `watch` must not poll (user scripts under `tmp/` / `artifacts/` stay allowed). */
const TOPIC_INTERNAL_FILES = new Set([
  'topic.json',
  'channel.jsonl',
  'plans.json',
  'background.jsonl',
  'works.json',
  'works.jsonl',
  'annotations.json',
  'notes.jsonl',
  '.attachment-refs',
]);

/** Topic-root host/plugin internal directories and files only blocked when referenced with an explicit path separator or root prefix. */
const TOPIC_PATH_ONLY_INTERNAL = new Set([
  'summary.md',
  'traces',
  'handoff',
]);

const normalizeSlashes = (value: string) => value.replaceAll('\\', '/');
const canonicalKey = (value: string) => {
  const normalized = normalizeSlashes(resolve(value)).replace(/\/+$/, '') || '/';
  return IS_WIN ? normalized.toLowerCase() : normalized;
};

function addRootVariants(target: Set<string>, dir?: string): void {
  if (!dir) return;
  const resolved = resolve(dir);
  target.add(resolved);
  if (existsSync(resolved)) {
    try {
      target.add(realpathSync.native(resolved));
    } catch {
      // Ignore unreadable directories during path normalization.
    }
  }
}

function unescapeQuoted(text: string): string {
  return text.replace(/\\(["'`\\])/g, '$1');
}

function extractCandidates(command: string): string[] {
  const found = new Set<string>();
  const add = (raw: string) => {
    const trimmed = raw.trim().replace(/^[,:;]+|[,:;]+$/g, '');
    if (trimmed) found.add(trimmed);
  };
  const addWithAssignment = (part: string) => {
    if (!part) return;
    add(part);
    // Also inspect the RHS of `key=value` flags (e.g. `--file=plans.json`), skipping URLs with query strings.
    const eq = part.indexOf('=');
    if (eq > 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(part)) add(part.slice(eq + 1));
  };
  const splitTokens = (text: string) => {
    // Preserve shell words with `${VAR}` and IPv6 `[::1]:port` intact before fine-grained code-punctuation splitting.
    for (const word of text.split(/\s+/)) {
      const cleaned = word.replace(/^['"`(<>|&;]+|['"`()<>|&;]+$/g, '');
      addWithAssignment(cleaned);
    }
    for (const part of text.split(/[\s'"`()[\]{};,|&<>]+/)) {
      addWithAssignment(part);
    }
  };
  // Collect explicit URLs (including IPv6 `[::1]:port`) and quoted strings (preserving spaces in paths).
  for (const match of command.matchAll(/(?:https?|file):\/\/[^\s'"`()<>{};,|&]+/gi)) add(match[0]);
  for (const match of command.matchAll(/(?:^|[\s'"`()={};,|&])((?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):\d+(?:\/[^\s'"`()<>{};,|&]*)?)/gi)) {
    if (match[1]) add(match[1]);
  }
  for (const pattern of [/"((?:\\.|[^"\\])*)"/g, /'((?:\\.|[^'\\])*)'/g, /`((?:\\.|[^`\\])*)`/g]) {
    for (const match of command.matchAll(pattern)) {
      const inner = unescapeQuoted(match[1] ?? '');
      add(inner);
      splitTokens(inner);
    }
  }
  splitTokens(command);
  return [...found];
}

function matchesEntryUrl(raw: string, entryUrl?: string): string | undefined {
  if (!entryUrl) return undefined;
  let own: URL;
  try {
    own = new URL(entryUrl);
  } catch {
    return undefined;
  }
  if (own.protocol !== 'http:' && own.protocol !== 'https:') return undefined;
  const candidate = /^(127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0):\d+(?:\/|$)/i.test(raw) ? `http://${raw}` : raw;
  let target: URL;
  try {
    target = new URL(candidate);
  } catch {
    return undefined;
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return undefined;
  const host = target.hostname.toLowerCase();
  const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]'
    || host === '0.0.0.0' || host === own.hostname.toLowerCase();
  if (!isLoopback) return undefined;
  const ownPort = own.port || (own.protocol === 'https:' ? '443' : '80');
  const targetPort = target.port || (target.protocol === 'https:' ? '443' : '80');
  if (targetPort !== ownPort) return undefined;
  return `${target.origin}${target.pathname}`;
}

function expandPathCandidate(raw: string, ctx: WatchGuardContext): { path: string; hasExplicitPrefix: boolean } | undefined {
  let text = raw.trim();
  if (!text) return undefined;
  if (/^file:/i.test(text)) {
    if (/^file:\/\//i.test(text)) {
      try {
        text = fileURLToPath(text.split(/[?#]/)[0]!);
      } catch {
        return undefined;
      }
    } else {
      // SQLite URI form such as `file:../../hostlet.db?mode=ro`.
      text = text.slice(5).split(/[?#]/)[0]!;
    }
    if (!text) return undefined;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return undefined;
  }
  const userHome = homedir();
  let expanded = text;
  let hasEnvPrefix = false;
  const replacements: [RegExp, string][] = [
    [/^~(?=[\\/]|$)/, userHome],
    [/^\$\{?HOME\}?(?=[\\/]|$)/, userHome],
    [/^%USERPROFILE%(?=[\\/]|$)/i, userHome],
    [/^\$env:USERPROFILE(?=[\\/]|$)/i, userHome],
    [/^\$\{?HOSTLET_HOME\}?(?=[\\/]|$)/, ctx.home.root],
    [/^%HOSTLET_HOME%(?=[\\/]|$)/i, ctx.home.root],
    [/^\$env:HOSTLET_HOME(?=[\\/]|$)/i, ctx.home.root],
    [/^\$\{?HOSTLET_TOPICS_DIR\}?(?=[\\/]|$)/, ctx.home.topicsDir],
    [/^%HOSTLET_TOPICS_DIR%(?=[\\/]|$)/i, ctx.home.topicsDir],
    [/^\$env:HOSTLET_TOPICS_DIR(?=[\\/]|$)/i, ctx.home.topicsDir],
  ];
  for (const [pattern, target] of replacements) {
    if (pattern.test(expanded)) {
      expanded = expanded.replace(pattern, target);
      hasEnvPrefix = true;
      break;
    }
  }
  // On POSIX, collapse shell-escaped spaces (`\ `) while normalizing Windows backslashes for cross-platform safety.
  const normalized = IS_WIN ? expanded : expanded.replace(/\\ /g, ' ').replaceAll('\\', '/');
  const hasExplicitPrefix = hasEnvPrefix || normalized.includes('/') || raw.includes('\\');
  return { path: normalized, hasExplicitPrefix };
}

function relativeWithin(root: string, target: string): string | undefined {
  const from = IS_WIN ? resolve(root).toLowerCase() : resolve(root);
  const to = IS_WIN ? resolve(target).toLowerCase() : resolve(target);
  const rel = relative(from, to);
  if (rel === '') return '';
  const posix = normalizeSlashes(rel);
  if (posix === '..' || posix.startsWith('../') || isAbsolute(rel)) return undefined;
  return posix;
}

function classifyHostPath(
  resolvedTarget: string,
  hasExplicitPrefix: boolean,
  homeRoots: readonly string[],
  topicsRoots: readonly string[],
  socketTargets: readonly string[],
): string | undefined {
  const key = canonicalKey(resolvedTarget);
  if (socketTargets.some((sock) => canonicalKey(sock) === key)) {
    return basename(resolvedTarget);
  }
  // Check topic roots first so user scripts under `<topicsDir>/<topicId>/tmp/` or `artifacts/` stay allowed even when `topicsDir` lives inside `home.root`.
  for (const topicsRoot of topicsRoots) {
    const rel = relativeWithin(topicsRoot, resolvedTarget);
    if (rel === undefined) continue;
    if (rel === '') return 'topics/';
    const segments = rel.split('/');
    if (segments.length === 1) return undefined;
    const entry = segments[1]!.toLowerCase();
    if (TOPIC_INTERNAL_FILES.has(entry)) return segments.slice(1).join('/');
    if (hasExplicitPrefix && TOPIC_PATH_ONLY_INTERNAL.has(entry)) return segments.slice(1).join('/');
    return undefined;
  }
  for (const homeRoot of homeRoots) {
    const rel = relativeWithin(homeRoot, resolvedTarget);
    if (rel === undefined) continue;
    return rel || basename(homeRoot);
  }
  return undefined;
}

/**
 * Reject `job_start(watch: true)` commands that poll Hostlet's own internal state files or loopback API,
 * while continuing to allow external probes and user probe scripts kept in a topic's `tmp/` or `artifacts/`.
 */
export function assertExternalWatchCommand(command: string, ctx: WatchGuardContext): void {
  const homeRootSet = new Set<string>();
  addRootVariants(homeRootSet, ctx.home.root);
  addRootVariants(homeRootSet, ctx.home.bootstrapRoot);
  addRootVariants(homeRootSet, join(homedir(), '.hostlet'));
  const homeRoots = [...homeRootSet];

  const topicsRootSet = new Set<string>();
  addRootVariants(topicsRootSet, ctx.home.topicsDir);
  for (const root of homeRoots) addRootVariants(topicsRootSet, join(root, 'topics'));
  const topicsRoots = [...topicsRootSet];

  const topicDirSet = new Set<string>();
  addRootVariants(topicDirSet, ctx.topicDir);
  const topicDirs = [...topicDirSet];

  const socketSet = new Set<string>();
  if (ctx.entrySocket) addRootVariants(socketSet, ctx.entrySocket);
  const socketTargets = [...socketSet];

  for (const candidate of extractCandidates(command)) {
    const ownApi = matchesEntryUrl(candidate, ctx.entryUrl);
    if (ownApi) {
      throw new HttpError(400, `外部等待（watch: true）用于等待外部系统或外部任务，不允许轮询本宿主接口（${ownApi}）。等跨主题处理结果请由目标主题完成后经 post_to_topic 回传；等规划或宿主只读状态条件请用 plan_set 的 waiting.check。`);
    }
    const expanded = expandPathCandidate(candidate, ctx);
    if (!expanded) continue;
    const leaf = basename(normalizeSlashes(expanded.path)).toLowerCase();
    if (HOST_EXCLUSIVE_FILES.has(leaf)) {
      throw new HttpError(400, `外部等待（watch: true）用于等待外部系统或外部任务，不允许轮询宿主内部状态（${leaf}）。等跨主题处理结果请由目标主题完成后经 post_to_topic 回传；等规划或宿主只读状态条件请用 plan_set 的 waiting.check，不要用 watch 轮询内部文件。`);
    }
    for (const baseDir of topicDirs) {
      const resolved = resolve(baseDir, expanded.path);
      const hit = classifyHostPath(resolved, expanded.hasExplicitPrefix, homeRoots, topicsRoots, socketTargets);
      if (hit) {
        throw new HttpError(400, `外部等待（watch: true）用于等待外部系统或外部任务，不允许轮询宿主内部状态（${hit}）。等跨主题处理结果请由目标主题完成后经 post_to_topic 回传；等规划或宿主只读状态条件请用 plan_set 的 waiting.check，不要用 watch 轮询内部文件。`);
      }
    }
  }
}
