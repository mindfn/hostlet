import { tmpdir } from 'node:os';
import { startRpc, stopRpc } from '@hostlet/adapter-kit';
import { errorText, startChild } from 'hostlet/sdk';

export interface McpEndpoint {
  url?: string;
  command?: string;
  args?: string[];
}

export interface McpCredentials {
  env?: Record<string, string>;
  headers?: Record<string, string>;
}

export interface ExternalTool {
  name: string;
  description: string;
  inputSchema?: Record<string, unknown>;
}

export interface ToolCallResult {
  ok: boolean;
  isError: boolean;
  content: unknown[];
  text: string;
  json?: unknown;
}

interface McpClient {
  request(method: string, params: unknown): Promise<unknown>;
  notify(method: string, params: unknown): Promise<void>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: number;
  result?: unknown;
  error?: { message?: string };
}

interface SecretMatcher {
  tokens: readonly string[];
  exactKeys: ReadonlySet<string>;
  exactNumbers: ReadonlySet<string>;
}

const HELLO = { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'hostlet', version: '0.1.0' } };
const DEFAULT_PROBE_TIMEOUT_MS = 20_000;
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const INITIALIZE_RETRY_DELAY_MS = 250;
const INITIALIZE_RETRY_MIN_BUDGET_MS = 100;
const MAX_ERROR_CAUSE_DEPTH = 5;
const REDACTED = '[REDACTED]';
const SUBSTRING_MIN_LENGTH = 4;
const AUTH_SCHEME = /^(?:Bearer|Basic|Token|ApiKey)\s+(.+)$/i;

const TRANSIENT_NETWORK_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNABORTED',
  'ERR_SOCKET_CLOSED',
  'ERR_STREAM_PREMATURE_CLOSE',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);

const TRANSIENT_SOCKET_CLOSE_MESSAGE = /^(?:socket hang up|other side closed)$/i;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function describeErrorNode(error: unknown): string {
  if (!error || typeof error !== 'object') return typeof error === 'string' ? error.trim() : '';
  const record = error as { code?: unknown; message?: unknown };
  const code = typeof record.code === 'string' ? record.code.trim() : '';
  const message = typeof record.message === 'string' ? record.message.trim() : '';
  if (code && message) return message.includes(code) ? message : `${code}: ${message}`;
  return message || code;
}

function firstErrorCode(error: unknown, seen = new Set<unknown>(), depth = MAX_ERROR_CAUSE_DEPTH): string {
  if (!error || typeof error !== 'object' || depth <= 0 || seen.has(error)) return '';
  seen.add(error);
  const record = error as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string' && record.code.trim()) return record.code.trim().toUpperCase();
  return record.cause !== undefined ? firstErrorCode(record.cause, seen, depth - 1) : '';
}

function selectAggregateErrors(errors: readonly unknown[]): unknown[] {
  const selected: unknown[] = [];
  const seenCodes = new Set<string>();
  const extras: unknown[] = [];
  for (const item of errors) {
    const code = firstErrorCode(item);
    if (code) {
      if (!seenCodes.has(code)) {
        seenCodes.add(code);
        selected.push(item);
      } else {
        extras.push(item);
      }
    } else {
      extras.push(item);
    }
    if (selected.length >= 8) break;
  }
  for (const item of extras) {
    if (selected.length >= 2) break;
    selected.push(item);
  }
  return selected;
}

function collectCauseDetails(error: unknown, seen: Set<unknown>, depth: number, out: string[]): void {
  if (!error || typeof error !== 'object' || depth <= 0 || seen.has(error)) return;
  seen.add(error);
  const record = error as { cause?: unknown; errors?: unknown };
  if (record.cause !== undefined) {
    const detail = describeErrorNode(record.cause);
    if (detail && !out.includes(detail)) out.push(detail);
    collectCauseDetails(record.cause, seen, depth - 1, out);
  }
  if (Array.isArray(record.errors)) {
    for (const item of selectAggregateErrors(record.errors)) {
      const detail = describeErrorNode(item);
      if (detail && !out.includes(detail)) out.push(detail);
      collectCauseDetails(item, seen, depth - 1, out);
    }
  }
}

function formatErrorDetail(error: unknown): string {
  const base = describeErrorNode(error) || errorText(error);
  if (!error || typeof error !== 'object') return base;
  const details: string[] = [];
  collectCauseDetails(error, new Set<unknown>(), MAX_ERROR_CAUSE_DEPTH, details);
  const filtered = details.filter((detail) => detail !== base && !base.includes(detail));
  if (!filtered.length) return base;
  const compact = filtered.filter((detail, idx) =>
    !filtered.some((other, otherIdx) => otherIdx !== idx && other.includes(detail)),
  );
  return `${base} (${(compact.length ? compact : filtered).join('; ')})`;
}

function hasTransientNetworkCause(
  error: unknown,
  seen = new Set<unknown>(),
  depth = MAX_ERROR_CAUSE_DEPTH,
  isCause = false,
): boolean {
  if (!error || typeof error !== 'object' || depth <= 0 || seen.has(error)) return false;
  seen.add(error);
  const record = error as { code?: unknown; message?: unknown; cause?: unknown; errors?: unknown };
  const code = typeof record.code === 'string' ? record.code.trim().toUpperCase() : '';
  if (code) {
    if (TRANSIENT_NETWORK_CODES.has(code)) return true;
  } else if (isCause && typeof record.message === 'string' && TRANSIENT_SOCKET_CLOSE_MESSAGE.test(record.message.trim())) {
    return true;
  }
  if (record.cause !== undefined && hasTransientNetworkCause(record.cause, seen, depth - 1, true)) {
    return true;
  }
  if (Array.isArray(record.errors)) {
    for (const item of record.errors) {
      if (hasTransientNetworkCause(item, seen, depth - 1, true)) return true;
    }
  }
  return false;
}

/**
 * Standard non-credential process environment options (POSIX locale, terminal/logging,
 * runtime buffering/mode, and standard paths). All other custom env keys are protected by default.
 */
const ORDINARY_ENV_KEYS = new Set([
  'LC_ALL', 'LANG', 'LANGUAGE', 'TZ',
  'TERM', 'COLORTERM', 'NO_COLOR', 'FORCE_COLOR', 'CLICOLOR', 'CLICOLOR_FORCE',
  'DEBUG', 'LOG_LEVEL', 'RUST_LOG', 'RUST_BACKTRACE',
  'PYTHONUNBUFFERED', 'PYTHONDONTWRITEBYTECODE', 'PYTHONIOENCODING', 'PYTHONUTF8',
  'NODE_ENV', 'NODE_OPTIONS', 'CI',
  'HOME', 'PATH', 'TMPDIR', 'TEMP', 'TMP', 'PWD', 'SHELL', 'USER',
]);

/** Standard non-credential HTTP transport headers. All other custom headers are protected by default. */
const ORDINARY_HTTP_HEADERS = new Set([
  'accept', 'accept-charset', 'accept-encoding', 'accept-language',
  'cache-control', 'content-type', 'origin', 'referer', 'user-agent',
]);

function isOrdinaryEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  return ORDINARY_ENV_KEYS.has(upper) || upper.startsWith('LC_');
}

function isOrdinaryHeaderKey(key: string): boolean {
  return ORDINARY_HTTP_HEADERS.has(key.trim().toLowerCase());
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSecretMatcher(kept: McpCredentials): SecretMatcher {
  const tokens = new Set<string>();
  const exactKeys = new Set<string>();
  const exactNumbers = new Set<string>();
  const addToken = (value: string) => {
    const trimmed = value.trim();
    if (!trimmed) return;
    tokens.add(trimmed);
    exactKeys.add(trimmed);
    const escaped = JSON.stringify(trimmed).slice(1, -1);
    if (escaped && escaped !== trimmed) tokens.add(escaped);
    if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric)) exactNumbers.add(String(numeric));
    }
  };
  const collect = (map: Record<string, string> | undefined, isOrdinary: (key: string) => boolean) => {
    if (!map) return;
    for (const [key, raw] of Object.entries(map)) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const authMatch = AUTH_SCHEME.exec(trimmed);
      if (isOrdinary(key) && !authMatch) continue;
      addToken(trimmed);
      if (authMatch?.[1]) addToken(authMatch[1]);
    }
  };
  collect(kept.headers, isOrdinaryHeaderKey);
  collect(kept.env, isOrdinaryEnvKey);
  return {
    tokens: [...tokens].sort((a, b) => b.length - a.length),
    exactKeys,
    exactNumbers,
  };
}

function redactPlainText(text: string, matcher: SecretMatcher): string {
  if (!matcher.tokens.length || !text) return text;
  let output = text;
  for (const token of matcher.tokens) {
    if (token.length >= SUBSTRING_MIN_LENGTH) {
      if (output.includes(token)) output = output.replaceAll(token, REDACTED);
      continue;
    }
    const boundary = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(token)}(?![A-Za-z0-9_])`, 'g');
    output = output.replace(boundary, REDACTED);
  }
  return output;
}

/**
 * Redact injected credentials inside structured values without mutating ordinary object property names
 * so schema-addressed business fields (e.g. `json.unreadCount`) stay addressable. If a dynamic object
 * key itself equals an injected credential verbatim, refuse the response without echoing that key.
 */
function redactStructured(value: unknown, matcher: SecretMatcher): { value: unknown; changed: boolean } {
  if (!matcher.tokens.length || value === null || value === undefined) return { value, changed: false };
  if (typeof value === 'string') {
    const redacted = redactPlainText(value, matcher);
    return { value: redacted, changed: redacted !== value };
  }
  if (typeof value === 'number') {
    if (Number.isFinite(value) && matcher.exactNumbers.has(String(value))) {
      return { value: REDACTED, changed: true };
    }
    return { value, changed: false };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const items = value.map((item) => {
      const next = redactStructured(item, matcher);
      if (next.changed) changed = true;
      return next.value;
    });
    return { value: changed ? items : value, changed };
  }
  if (typeof value === 'object') {
    let changed = false;
    const record: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      if (matcher.exactKeys.has(key)) {
        throw new Error('工具响应包含受保护凭据键名');
      }
      const next = redactStructured(item, matcher);
      if (next.changed) changed = true;
      record[key] = next.value;
    }
    return { value: changed ? record : value, changed };
  }
  return { value, changed: false };
}

function redactTextBlock(raw: string, matcher: SecretMatcher): { text: string; parsedJson?: unknown; isJson: boolean } {
  const trimmed = raw.trim();
  if (trimmed) {
    let parsed: unknown;
    let validJson = false;
    try {
      parsed = JSON.parse(trimmed) as unknown;
      validJson = true;
    } catch {
      // Plain non-JSON text; fall through to text redaction.
    }
    if (validJson) {
      const redacted = redactStructured(parsed, matcher);
      return {
        text: redacted.changed ? JSON.stringify(redacted.value) : raw,
        parsedJson: redacted.value,
        isJson: true,
      };
    }
  }
  return { text: redactPlainText(raw, matcher), isJson: false };
}

function matchJsonRpcResponse(msg: unknown, expectedId: number): JsonRpcResponse | undefined {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return undefined;
  const record = msg as Record<string, unknown>;
  if (record.jsonrpc !== '2.0' || record.id !== expectedId) return undefined;
  const hasResult = Object.hasOwn(record, 'result');
  const hasError = Object.hasOwn(record, 'error');
  if (hasResult === hasError) throw new Error('JSON-RPC 响应格式不合法');
  if (hasError && (record.error === null || typeof record.error !== 'object' || Array.isArray(record.error))) {
    throw new Error('JSON-RPC 错误对象格式不合法');
  }
  return record as unknown as JsonRpcResponse;
}

function matchSseEventBlock(block: string, expectedId: number): JsonRpcResponse | undefined {
  const dataLines = block.split('\n')
    .filter((line) => line.startsWith('data:'))
    .map((line) => line.slice(5).replace(/^ /, ''));
  if (!dataLines.length) return undefined;
  const payload = dataLines.join('\n').trim();
  if (!payload) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      const hit = matchJsonRpcResponse(item, expectedId);
      if (hit) return hit;
    }
    return undefined;
  }
  return matchJsonRpcResponse(parsed, expectedId);
}

function parseBufferedHttpJsonRpc(text: string, expectedId: number): JsonRpcResponse {
  const trimmed = text.trim();
  if (!trimmed) throw new Error('服务返回空响应');
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const hit = matchJsonRpcResponse(item, expectedId);
        if (hit) return hit;
      }
      throw new Error('响应中未找到匹配的 JSON-RPC 结果');
    }
    const hit = matchJsonRpcResponse(parsed, expectedId);
    if (!hit) throw new Error('响应中未找到匹配的 JSON-RPC 结果');
    return hit;
  }
  const normalized = trimmed.replace(/\r\n?/g, '\n');
  for (const block of normalized.split('\n\n')) {
    const hit = matchSseEventBlock(block, expectedId);
    if (hit) return hit;
  }
  throw new Error('流结束前未收到匹配的 JSON-RPC 响应');
}

async function readSseResponse(
  res: Response,
  expectedId: number,
  abort: AbortController,
  markTransportError: (error: unknown) => void,
): Promise<JsonRpcResponse> {
  if (!res.body) throw new Error('服务返回空事件流');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let skipLeadingLf = false;
  let finished = false;
  const normalizeChunk = (raw: string): string => {
    let chunk = raw;
    if (skipLeadingLf && chunk.length) {
      skipLeadingLf = false;
      if (chunk.startsWith('\n')) chunk = chunk.slice(1);
    }
    if (chunk.endsWith('\r')) skipLeadingLf = true;
    return chunk.replace(/\r\n?/g, '\n');
  };
  try {
    while (true) {
      let read: ReadableStreamReadResult<Uint8Array>;
      try {
        read = await reader.read();
      } catch (error) {
        markTransportError(error);
        throw error;
      }
      const { value, done } = read;
      if (done) {
        buffer += normalizeChunk(decoder.decode());
        if (buffer.trim()) {
          for (const block of buffer.split('\n\n')) {
            const hit = matchSseEventBlock(block, expectedId);
            if (hit) return hit;
          }
        }
        finished = true;
        throw new Error('流结束前未收到匹配的 JSON-RPC 响应');
      }
      buffer += normalizeChunk(decoder.decode(value, { stream: true }));
      let boundary = buffer.indexOf('\n\n');
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        const hit = matchSseEventBlock(block, expectedId);
        if (hit) return hit;
        boundary = buffer.indexOf('\n\n');
      }
    }
  } finally {
    if (!finished) {
      abort.abort();
      await reader.cancel().catch(() => {});
    }
    reader.releaseLock();
  }
}

async function withMcpSession<T>(
  server: McpEndpoint,
  kept: McpCredentials,
  timeoutMs: number,
  run: (client: McpClient, matcher: SecretMatcher) => Promise<T>,
): Promise<T> {
  const matcher = buildSecretMatcher(kept);
  const sanitizeError = (error: unknown): Error => new Error(redactPlainText(formatErrorDetail(error), matcher));
  try {
    if (server.url) {
      let session: string | undefined;
      let nextId = 1;
      const transportErrors = new WeakSet<object>();
      const post = async (method: string, params: unknown, id?: number, stepTimeoutMs = timeoutMs): Promise<unknown> => {
        const abort = new AbortController();
        let timedOut = false;
        const markTransportError = (error: unknown) => {
          if (!timedOut && error && typeof error === 'object') transportErrors.add(error);
        };
        const timer = setTimeout(() => {
          timedOut = true;
          abort.abort(new Error('The operation was aborted due to timeout'));
        }, stepTimeoutMs);
        try {
          let res: Response;
          try {
            res = await fetch(server.url!, {
              method: 'POST',
              signal: abort.signal,
              headers: {
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
                ...(session ? { 'mcp-session-id': session } : {}),
                ...kept.headers,
              },
              body: JSON.stringify({ jsonrpc: '2.0', ...(id !== undefined ? { id } : {}), method, params }),
            });
          } catch (error) {
            markTransportError(error);
            throw error;
          }
          if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
          session = res.headers.get('mcp-session-id') ?? session;
          if (id === undefined) {
            await res.body?.cancel().catch(() => {});
            return undefined;
          }
          const contentType = res.headers.get('content-type')?.toLowerCase() ?? '';
          let message: JsonRpcResponse;
          if (contentType.includes('text/event-stream')) {
            message = await readSseResponse(res, id, abort, markTransportError);
          } else {
            let bodyText: string;
            try {
              bodyText = await res.text();
            } catch (error) {
              markTransportError(error);
              throw error;
            }
            message = parseBufferedHttpJsonRpc(bodyText, id);
          }
          if (message.error) throw new Error(message.error.message ?? '服务报错');
          return message.result;
        } finally {
          clearTimeout(timer);
        }
      };
      const client: McpClient = {
        request: (method, params) => post(method, params, nextId++),
        notify: async (method, params) => { await post(method, params); },
      };
      // Only the idempotent initialize handshake may retry once on a transient transport error.
      const initDeadline = Date.now() + timeoutMs;
      try {
        await post('initialize', HELLO, nextId++, timeoutMs);
      } catch (error) {
        const remaining = initDeadline - Date.now();
        const retryable = Boolean(error && typeof error === 'object' && transportErrors.has(error))
          && hasTransientNetworkCause(error);
        if (!retryable || remaining <= INITIALIZE_RETRY_MIN_BUDGET_MS) throw error;
        const delay = Math.min(INITIALIZE_RETRY_DELAY_MS, Math.max(0, remaining - INITIALIZE_RETRY_MIN_BUDGET_MS));
        if (delay > 0) await sleep(delay);
        const retryTimeout = initDeadline - Date.now();
        if (retryTimeout <= 0) throw error;
        session = undefined;
        await post('initialize', HELLO, nextId++, retryTimeout);
      }
      await client.notify('notifications/initialized', {});
      return await run(client, matcher);
    }
    const peer = startRpc(server.command ?? '', server.args ?? [], {
      cwd: tmpdir(),
      env: { ...process.env, ...kept.env },
      tagged: true,
      startChild,
      onNotification() {},
      onRequest: (id) => peer.reject(id, 'not available'),
    });
    try {
      const gone = peer.child.exited.then(({ code, stderr }) => {
        throw new Error(`它退出了（code ${code}）${stderr ? `：${stderr.trim().split('\n').at(-1)}` : ''}`);
      });
      const client: McpClient = {
        request: (method, params) => peer.request(method, params, timeoutMs),
        notify: async (method, params) => { peer.notify(method, params); },
      };
      const asked = (async () => {
        await client.request('initialize', HELLO);
        await client.notify('notifications/initialized', {});
        return await run(client, matcher);
      })();
      return await Promise.race([asked, gone]);
    } finally {
      await stopRpc(peer, true);
    }
  } catch (error) {
    throw sanitizeError(error);
  }
}

/** Connect the way a member's client would, ask what tools there are, and leave. */
export async function listTools(
  server: McpEndpoint,
  kept: McpCredentials,
  timeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
): Promise<ExternalTool[]> {
  return withMcpSession(server, kept, timeoutMs, async (client) => {
    const result = await client.request('tools/list', {}) as { tools?: unknown } | undefined;
    return (Array.isArray(result?.tools) ? result.tools : []).map((tool: any) => ({
      name: String(tool.name),
      description: String(tool.description ?? ''),
      ...(tool.inputSchema && typeof tool.inputSchema === 'object' ? { inputSchema: tool.inputSchema as Record<string, unknown> } : {}),
    }));
  });
}

function parseOptionalJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

/** Connect to an external MCP server, invoke one tool with its stored credentials, and leave. */
export async function callTool(
  server: McpEndpoint,
  kept: McpCredentials,
  tool: string,
  args: Record<string, unknown>,
  timeoutMs = DEFAULT_CALL_TIMEOUT_MS,
): Promise<ToolCallResult> {
  return withMcpSession(server, kept, timeoutMs, async (client, matcher) => {
    const raw = await client.request('tools/call', { name: tool, arguments: args });
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error('工具响应格式不合法');
    }
    const record = raw as Record<string, unknown>;
    if (!Array.isArray(record.content)) {
      throw new Error('工具响应缺少合法的 content 数组');
    }
    if (record.isError !== undefined && typeof record.isError !== 'boolean') {
      throw new Error('工具响应的 isError 字段必须是布尔值');
    }
    const textPieces: string[] = [];
    let singleTextJson: { parsed: unknown } | undefined;
    let textBlockCount = 0;
    const content = record.content.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item) || typeof (item as { type?: unknown }).type !== 'string') {
        throw new Error('工具响应的 content 项格式不合法');
      }
      const block = item as Record<string, unknown>;
      if (block.type === 'text') {
        if (typeof block.text !== 'string') {
          throw new Error('工具响应的 text 项缺少合法的文本内容');
        }
        textBlockCount += 1;
        const { text: redactedText, parsedJson, isJson } = redactTextBlock(block.text, matcher);
        textPieces.push(redactedText);
        if (isJson && textBlockCount === 1) singleTextJson = { parsed: parsedJson };
        else singleTextJson = undefined;
        const rest = redactStructured(block, matcher).value as Record<string, unknown>;
        return { ...rest, type: 'text', text: redactedText };
      }
      return redactStructured(block, matcher).value;
    });
    const isError = record.isError === true;
    const text = textPieces.join('\n');
    const json = record.structuredContent !== undefined
      ? redactStructured(record.structuredContent, matcher).value
      : textBlockCount === 1 && singleTextJson !== undefined
        ? singleTextJson.parsed
        : parseOptionalJson(text);
    return {
      ok: !isError,
      isError,
      content,
      text,
      ...(json !== undefined ? { json } : {}),
    };
  });
}
