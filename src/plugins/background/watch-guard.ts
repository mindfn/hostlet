import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HttpError } from 'hostlet/sdk';
import type { Home, SystemTopicRecord } from 'hostlet/sdk';

export interface WatchGuardContext {
  home: Pick<Home, 'root' | 'bootstrapRoot' | 'topicsDir'>;
  entryUrl?: string;
  /** Topic-root records declared by the host and active plugins (from `storage.topicResources.systemRecords()`). */
  topicRecords?: readonly Pick<SystemTopicRecord, 'name' | 'owner'>[];
}

const IS_WIN = process.platform === 'win32';

/** Host-exclusive database files that must never be polled by `watch` regardless of path construction. */
const HOST_DB_FILES = new Set([
  'hostlet.db',
  'hostlet.db-wal',
  'hostlet.db-shm',
]);

/** Minimal core topic-root records used only when `storage.topicResources` is unavailable. */
const CORE_FALLBACK_RECORDS: readonly Pick<SystemTopicRecord, 'name' | 'owner'>[] = [
  { name: 'topic.json', owner: 'core' },
  { name: 'channel.jsonl', owner: 'core' },
];

/** Package/UI metadata files inside `~/.hostlet/plugins/<id>/` that external probes may legitimately inspect. */
const PLUGIN_PACKAGE_META_FILES = new Set([
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'pdl.json',
  'theme.json',
  'manifest.json',
  'builtin.json',
]);

/** Runtime state file extensions under `~/.hostlet/plugins/<id>/` that must not be polled by `watch`. */
const PLUGIN_STATE_EXT = /\.(?:json|jsonl|db|db-wal|db-shm|sqlite|sqlite3)$/i;

/** Only block polling internal cross-topic/plan/job endpoints on this host; allow ops/status/plugins/memory probes. */
const INTERNAL_API_PATH = /^\/api\/(?:plans|jobs|topics)(?:\/|$)/i;

const WORKSPACE_SEGMENT = /(?:^|\/)(?:tmp|artifacts|attachments)\//i;
const TOPIC_DIR_SUFFIX = /(?:^|\/)top_[a-z0-9]+\/$/i;
const HAS_CD_COMMAND = /(?:^|[\s;&|(])cd(?:\s|$)/;

const normalizeSlashes = (value: string) => value.replaceAll('\\', '/');
const canonicalPrefix = (value: string) => {
  const normalized = normalizeSlashes(resolve(value)).replace(/\/+$/, '');
  const withSlash = normalized ? `${normalized}/` : '/';
  return IS_WIN ? withSlash.toLowerCase() : withSlash;
};

function addRootPrefixes(target: Set<string>, dir?: string): void {
  if (!dir) return;
  const resolved = resolve(dir);
  target.add(canonicalPrefix(resolved));
  if (existsSync(resolved)) {
    try {
      target.add(canonicalPrefix(realpathSync.native(resolved)));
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
    const eq = part.indexOf('=');
    if (eq > 0 && !/^[a-z][a-z0-9+.-]*:\/\//i.test(part)) add(part.slice(eq + 1));
  };
  const splitTokens = (text: string) => {
    // Preserve shell words with `${VAR}` and IPv6 `[::1]:port` intact before fine-grained code-punctuation splitting.
    for (const word of text.split(/\s+/)) {
      addWithAssignment(word.replace(/^['"`(<>|&;]+|['"`()<>|&;]+$/g, ''));
    }
    for (const part of text.split(/[\s'"`()[\]{};,|&<>]+/)) {
      addWithAssignment(part);
    }
  };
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

function matchesInternalApi(raw: string, entryUrl?: string): string | undefined {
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
  if (!INTERNAL_API_PATH.test(target.pathname)) return undefined;
  return `${target.origin}${target.pathname}`;
}

function expandWrittenPath(raw: string, ctx: WatchGuardContext): string | undefined {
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
      text = text.slice(5).split(/[?#]/)[0]!;
    }
    if (!text) return undefined;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) {
    return undefined;
  }
  const userHome = homedir();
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
    if (pattern.test(text)) {
      text = text.replace(pattern, target);
      break;
    }
  }
  const normalized = IS_WIN ? normalizeSlashes(text) : normalizeSlashes(text.replace(/\\ /g, ' '));
  return normalized.replace(/\/+/g, '/');
}

interface TopicRecordRules {
  filePatterns: string[];
  dirPatterns: string[];
}

function buildTopicRecordRules(records?: readonly Pick<SystemTopicRecord, 'name' | 'owner'>[]): TopicRecordRules {
  const source = records ?? CORE_FALLBACK_RECORDS;
  const files = new Set<string>();
  const dirs = new Set<string>();
  for (const record of source) {
    // Skip owner-configured storage retention whitelist entries and Git repo metadata (not host internal state).
    if (record.owner === 'storage') continue;
    const name = record.name.trim().toLowerCase();
    if (!name || name === '.git') continue;
    // Names with an extension dot after index 0 (e.g. `state.json`, `.config.json`) are files; bare names/dot-dirs are directories.
    if (name.indexOf('.', 1) > 0) files.add(name);
    else dirs.add(name);
  }
  return { filePatterns: [...files], dirPatterns: [...dirs] };
}

function matchesRecordPattern(value: string, patterns: readonly string[]): boolean {
  return patterns.some((pattern) => {
    if (!pattern.includes('*')) return pattern === value;
    const starts = pattern.startsWith('*');
    const ends = pattern.endsWith('*');
    const middle = pattern.slice(starts ? 1 : 0, ends ? pattern.length - 1 : pattern.length);
    if (!middle || middle.includes('*')) return false;
    if (starts && ends) return value.includes(middle);
    return starts ? value.endsWith(middle) : value.startsWith(middle);
  });
}

function isTopicRootPrefix(prefix: string, topicRootPrefixes: readonly string[]): boolean {
  if (TOPIC_DIR_SUFFIX.test(prefix)) return true;
  const cmp = IS_WIN ? prefix.toLowerCase() : prefix;
  for (const root of topicRootPrefixes) {
    if (cmp.startsWith(root) && /^[^/]+\/$/.test(cmp.slice(root.length))) return true;
  }
  return false;
}

function stripRootPrefix(written: string, rootPrefixes: readonly string[]): string | undefined {
  const cmp = IS_WIN ? written.toLowerCase() : written;
  let longest = 0;
  for (const root of rootPrefixes) {
    if (cmp.startsWith(root) && root.length > longest) longest = root.length;
  }
  return longest > 0 ? written.slice(longest) : undefined;
}

function matchHostPluginState(trimmed: string, hasCd: boolean, homeRootPrefixes: readonly string[]): string | undefined {
  let hostRelative = stripRootPrefix(trimmed, homeRootPrefixes);
  if (!hostRelative) {
    const dotHostlet = /(?:^|\/)\.hostlet\/(.+)$/i.exec(trimmed);
    if (dotHostlet) hostRelative = dotHostlet[1];
    else if (!hasCd) {
      const upToHome = /^(?:\.\.\/){2}(plugins\/[^/]+\/.+)$/i.exec(trimmed);
      if (upToHome) hostRelative = upToHome[1];
    }
  }
  if (!hostRelative || !/^plugins\/[^/]+\/.+$/i.test(hostRelative)) return undefined;
  const leaf = hostRelative.slice(hostRelative.lastIndexOf('/') + 1).toLowerCase();
  if (!PLUGIN_STATE_EXT.test(leaf) || PLUGIN_PACKAGE_META_FILES.has(leaf)) return undefined;
  return hostRelative;
}

function matchInternalStatePath(
  written: string,
  hasCd: boolean,
  rootPrefixes: readonly string[],
  homeRootPrefixes: readonly string[],
  topicRootPrefixes: readonly string[],
  rules: TopicRecordRules,
): string | undefined {
  // Strip known host/topics root prefixes before checking workspace folders so hosts mounted under `/tmp/...` (e.g. Linux CI) still match.
  const underRoot = stripRootPrefix(written, rootPrefixes);
  const workspaceScope = underRoot ?? written;
  if (WORKSPACE_SEGMENT.test(workspaceScope)) return undefined;
  const trimmed = written.replace(/\/+$/, '');
  if (!trimmed) return undefined;
  const slash = trimmed.lastIndexOf('/');
  const prefix = slash >= 0 ? trimmed.slice(0, slash + 1) : '';
  const leaf = (slash >= 0 ? trimmed.slice(slash + 1) : trimmed).toLowerCase();

  if (HOST_DB_FILES.has(leaf)) return leaf;

  const pluginState = matchHostPluginState(trimmed, hasCd, homeRootPrefixes);
  if (pluginState) return pluginState;

  if (matchesRecordPattern(leaf, rules.filePatterns)) {
    if (prefix === '' || prefix === './') return hasCd ? undefined : leaf;
    if (isTopicRootPrefix(prefix, topicRootPrefixes)) return leaf;
    return undefined;
  }

  // Declared topic internal directories (e.g. `traces/`): require a slash so bare words never match.
  if (written.includes('/')) {
    const segments = trimmed.split('/');
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!.toLowerCase();
      if (!matchesRecordPattern(seg, rules.dirPatterns)) continue;
      const before = i === 0 ? '' : `${segments.slice(0, i).join('/')}/`;
      const beforeScope = stripRootPrefix(before, rootPrefixes) ?? before;
      if (WORKSPACE_SEGMENT.test(beforeScope)) continue;
      if (before === '' || before === './') {
        if (!hasCd) return segments.slice(i).join('/');
      } else if (isTopicRootPrefix(before, topicRootPrefixes)) {
        return segments.slice(i).join('/');
      }
    }
  }
  return undefined;
}

/**
 * Reject `job_start(watch: true)` commands that poll declared Hostlet internal state files, host plugin state under
 * `~/.hostlet/plugins/`, or internal plans/jobs/topics APIs on this host, judged strictly on written paths without guessing `cwd` across `cd`.
 */
export function assertExternalWatchCommand(command: string, ctx: WatchGuardContext): void {
  const homeRootPrefixSet = new Set<string>();
  addRootPrefixes(homeRootPrefixSet, ctx.home.root);
  addRootPrefixes(homeRootPrefixSet, ctx.home.bootstrapRoot);
  addRootPrefixes(homeRootPrefixSet, `${homedir()}/.hostlet`);
  const topicRootPrefixSet = new Set<string>();
  addRootPrefixes(topicRootPrefixSet, ctx.home.topicsDir);
  addRootPrefixes(topicRootPrefixSet, `${homedir()}/.hostlet/topics`);
  const rootPrefixes = [...new Set([...homeRootPrefixSet, ...topicRootPrefixSet])];
  const homeRootPrefixes = [...homeRootPrefixSet];
  const topicRootPrefixes = [...topicRootPrefixSet];
  const rules = buildTopicRecordRules(ctx.topicRecords);
  const hasCd = HAS_CD_COMMAND.test(command);

  for (const candidate of extractCandidates(command)) {
    const ownApi = matchesInternalApi(candidate, ctx.entryUrl);
    if (ownApi) {
      throw new HttpError(400, `外部等待（watch: true）用于等待外部系统或外部任务，不允许轮询本宿主内部状态接口（${ownApi}）。等跨主题处理结果请由目标主题完成后经 post_to_topic 回传；等规划或宿主只读状态条件请用 plan_set 的 waiting.check。`);
    }
    const written = expandWrittenPath(candidate, ctx);
    if (!written) continue;
    const hit = matchInternalStatePath(written, hasCd, rootPrefixes, homeRootPrefixes, topicRootPrefixes, rules);
    if (hit) {
      throw new HttpError(400, `外部等待（watch: true）用于等待外部系统或外部任务，不允许轮询宿主内部状态（${hit}）。等跨主题处理结果请由目标主题完成后经 post_to_topic 回传；等规划或宿主只读状态条件请用 plan_set 的 waiting.check，不要用 watch 轮询内部文件。`);
    }
  }
}
