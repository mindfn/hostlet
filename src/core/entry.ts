import { chmodSync, createReadStream, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { dirname, extname, isAbsolute, join, normalize, sep } from 'node:path';
import type { Disposer, Events, Plugin } from '../runtime/runtime.ts';
import type { Home } from './home.ts';
import { OWNER_ID } from './members.ts';
import type { LText } from './i18n.ts';
import { check, httpArgs, memberArgs, object, openapi, type FromSchema, type HttpBinding, type Schema, type TopicArg } from './ops.ts';
import { prepareInputs } from './approval-inputs.ts';
import type { ApprovalInput, FillRequest, Member, SignField, Topic } from './types.ts';
import { errorText, log } from './util.ts';
import { openDevices } from './devices.ts';
import { createReadCache } from './read-cache.ts';

export interface Request {
  deviceId?: string;
  params: Record<string, string>;
  query: URLSearchParams;
  body: any;
  raw: IncomingMessage;
  res: ServerResponse;
}

/** Returned by a handler that has written the response itself (a stream). */
export const HANDLED = Symbol('handled');

export type TopicErrorDetail =
  | { kind: 'topic_own'; op: string; field: string }
  | { kind: 'topic_reach'; op: string; target: { id: string; title: string }; needsApproval: boolean };

export class HttpError extends Error {
  readonly status: number;
  readonly detail?: TopicErrorDetail;
  readonly i18n?: LText;
  constructor(status: number, message: string, detail?: TopicErrorDetail, i18n?: LText) {
    super(message);
    this.status = status;
    this.detail = detail;
    this.i18n = i18n;
  }
}

/** The arguments do not fit what the operation declares. */
export class ArgsError extends HttpError {
  constructor(message: string, detail?: TopicErrorDetail, i18n?: LText) {
    super(400, message, detail, i18n);
  }
}

export class OperationReceiptError extends Error {
  readonly original: unknown;
  readonly suffix: string;
  constructor(original: unknown, suffix: string) {
    super(errorText(original), { cause: original });
    this.original = original;
    this.suffix = suffix;
  }
}

export const operationErrorCause = (error: unknown): unknown =>
  error instanceof OperationReceiptError ? error.original : error;

/** Who asks for an operation: a member in a topic (known by the token its tools carry), or a person (neither). */
export interface Caller {
  /** Paired console, set only by the HTTP entry. */
  deviceId?: string;
  member?: Member;
  topicId?: string;
  /** Why this member is asking for the operation. */
  why?: string;
  /** Optional floor destination override passed by a member tool call (`""` or `null` means main line). */
  replyTo?: string | null;
  /** The person who approved this step. Set by the approval handler. */
  approved?: string;
  /** The source card of the approved step, when it came from an approval card. */
  approvalCard?: string;
  /** The affected topics the approver was shown, when the operation declares a dynamic scope. */
  approvedTargets?: readonly string[];
  /**
   * The `grant` key this call is allowed under: the one on the approved card (`null` when there was no object to bind
   * to then), or the owner's standing permission. An operation whose work is queued checks it again where the work
   * happens, against what is there then.
   */
  grant?: string | null;
}

interface RouteLimits {
  /** Declared work behind this handler. Unclassified handlers have no assumed latency profile. */
  workload?: 'local' | 'external' | 'telemetry';
  /** Accept a same-origin request to the loopback console over a loopback connection. */
  localPage?: true;
  maxBody?: number;
}

/** What a person needs to know to decide whether to approve an operation. Supply only what applies. */
export interface ApprovalSummary {
  title?: string;
  target?: string;
  impact?: string;
  risk?: string;
}

/**
 * One thing the host can be asked to do, declared once: the console's HTTP route, what members are shown and can
 * call, and the document (`GET /api/openapi.json`) all come from this.
 */
export interface Op<I extends Schema = Schema> extends RouteLimits {
  /** `group.name`. Use `entry.group` to describe the group. */
  name: string;
  /** What it does, in a sentence: shown to members and in the document. */
  about: string;
  /** The arguments. What a request carries beyond them is refused. Without one, it takes none. */
  input?: I;
  /** Schema of the successful JSON response, used in OpenAPI and the SDK. */
  output?: Schema;
  /** `true` marks an operation as part of the public SDK contract. */
  sdk?: true;
  /** The route. A `:x` in the path and the field `x` of the arguments are the same thing. */
  http: HttpBinding;
  /** `true`: members see it and can call it. `'approve'`: a member asks and a person approves. Without it, only a person can. */
  agent?: true | 'approve';
  /** Canonicalize validated arguments before computing approval scope or saving an executable step. */
  normalize?(args: OpInput<I>, caller: Caller, inputs?: readonly ApprovalInput[]): OpInput<I>;
  /** Boundary validation performed before approval and again before approved execution. */
  validate?(args: OpInput<I>, caller: Caller, form?: { inputs: ApprovalInput[]; submitted: boolean }): void;
  /** Resolve a leaf of a dynamic argument (such as a declared plugin configuration key) for an approval form. */
  fillField?(args: OpInput<I>, keys: string[]): Schema | undefined;
  /**
   * How far the owner may loosen an `'approve'` operation with an approval override. Defaults to `'free'` (or `'sign'`
   * when `signers` is declared so caller-named review gates cannot be skipped). Set `'owner'` or `'sign'` to cap
   * loosening for operations that guard host policy, membership or gates.
   */
  loosen?: 'owner' | 'sign' | 'free';
  /** Members besides the owner may sign its approval. Without it only the owner can unless loosened within `loosen`. */
  sign?: Sign;
  /** The members this call is done to: they cannot sign it, and they are part of what is approved. Required to enter co-sign. */
  subjects?(args: OpInput<I>): string[];
  /** The members the caller names to sign it (from a `member: true` argument). Declared: they are invited at once. */
  signers?(args: OpInput<I>): string[];
  /** Why the request no longer applies (its target is gone), checked before a card is sent, reused or opened. */
  stale?(args: OpInput<I>): string | undefined;
  /**
   * Snapshot key frozen on an approval card and checked again before execution so changes while pending are refused.
   * Unlike `grant`, `bind` does not require a `key` on `free` overrides: standing exemptions still cover the operation.
   */
  bind?(args: OpInput<I>): string | undefined;
  /**
   * Why this call cannot be approved from the owner's own words and needs the card itself (it changes who may
   * approve what). `undefined`: the owner's words may approve it like a click would.
   */
  consent?(args: OpInput<I>): string | undefined;
  /**
   * What a standing permission for this call covers: a key built from the arguments and the current state that
   * changes how it runs (the action, the installed package, the code it would load). `undefined`: this call cannot be
   * allowed for good. Without `grant` a standing permission covers the whole operation.
   */
  grant?(args: OpInput<I>): { key: string; label: string; once?: true } | undefined;
  /** What a whole `grant` key looks like, so an override written by hand with part of a key is refused. */
  grantKey?: RegExp;
  /** Optional approval wording from the validated arguments, what was originally asked, and who asked. */
  approval?(args: OpInput<I>, asked: any, caller: Caller): ApprovalSummary;
  /**
   * The argument that is the topic this is done to. A person names it. A member's is the topic it is in: the
   * argument is not shown to it, and naming one is refused — unless `reach` lets it point further.
   */
  topic?: string;
  /** Resolve an operation's affected topics for the reach check and bind that scope when it is approved. */
  targets?(args: OpInput<I>): string[];
  /** `'own'` and `'below'` allow direct work here and optionally below, with approval elsewhere. `'any'` allows any topic. */
  reach?: TopicArg['reach'];
  /** With a `reach`: a member has to name the topic as well; nothing is taken for granted (removing one). */
  named?: true;
  /** It is a tool of this group too, under this name: whoever serves members their tools makes it from this declaration. */
  tool?: { server: string; name: string; plugin?: string; eager?: boolean };
  /**
   * Read-only successful responses may be shared under this key. The key is computed synchronously after access and
   * argument validation; equal keys promise equivalent JSON results for both callers, including topic or member where relevant.
   */
  cache?: {
    ttlMs: number;
    key(args: OpInput<I>, caller: Caller): string;
    invalidateOn?: readonly (keyof Events & string)[];
    /** Additional milliseconds an expired value may be served while one refresh runs. */
    staleWhileRevalidate?: number;
  };
  /** The one implementation. A plain `Error` it throws is "this cannot be done now", said in words. */
  run(args: OpInput<I>, caller: Caller): unknown;
  /** How the result is said to a member. Without it a member is given the result as JSON. */
  text?(result: any, args: OpInput<I>, caller: Caller): string | Promise<string>;
  /** Text appended after the normal error diagnostics for members and HTTP; `invoke` still throws the original error. */
  errorSuffix?(error: unknown): string | Promise<string>;
}

type OpInput<I extends Schema> = Schema extends I ? any : FromSchema<I>;

/**
 * Who besides the owner may approve: `members` votes settle it. Picked by the host (at least 2, after the owner has
 * been quiet and `wait` minutes have passed) unless the operation names its signers (at least 1, invited at once).
 */
export interface Sign {
  /** Minimum votes required; omitted uses `approval.signMembers` (host-picked >= 2, caller-named >= 1). */
  members?: number;
  wait?: number;
  /** A member's dissent: `block` (default) hands the card back to the owner, `reject` settles it as not approved. */
  onReject?: 'block' | 'reject';
  fields?: SignField[];
  /** `false`: the card does not wait in the owner's inbox; the owner can still answer it in the channel. */
  ownerInbox?: false;
}

/** Effective co-signing parameters after applying settings and lower bounds. */
export interface ResolvedSign {
  members: number;
  wait: number;
  onReject: 'block' | 'reject';
  fields?: SignField[];
  ownerInbox?: false;
}

type DeclaredOp = Op & { input: Schema; readonly plugin?: string };
export interface PreparedOp {
  op: DeclaredOp;
  asked: unknown;
  args: unknown;
  inputs?: ApprovalInput[];
  targets?: string[];
  subjects?: string[];
  signers?: string[];
  outside?: Topic;
  note?: string;
  /** What `grant` said for this call, worked out once: the card shows it and the run is held to it. */
  grant?: { key: string; label: string; once?: true };
  /** Snapshot key frozen on the approval card (from `grant.key` or `bind`) and checked again before execution. */
  binding?: string;
  /** What "allow from now on" would record for this call, when the owner may still loosen it to run without approval. */
  standing?: { key?: string; label: string };
  /** Effective co-signing rule for this call, when members besides the owner may sign it. */
  sign?: ResolvedSign;
  /** Whether this call currently requires approval (policy tier or out-of-reach) instead of running directly. */
  needsApproval?: true;
}
type Approver = (request: PreparedOp & { caller: Caller }) => string;
export interface PrepareOptions {
  resolved?: true;
  resolvedMembers?: true;
  fill?: readonly FillRequest[];
  /** Present only while the owning approval provider completes a human submission. */
  values?: Record<string, string>;
}

/** One approval override: `owner` requires the owner, `sign` allows co-signing, `free` skips approval (within `Op.loosen`). */
export interface PolicyEntry {
  op: string;
  tier?: 'owner' | 'sign' | 'free';
  /** The `grant` key it covers. Without one: the whole operation. */
  key?: string;
  /** Minimum signatures when `tier` is `sign`. */
  members?: number;
  /** Minimum wait minutes before host-picked co-signing opens. */
  wait?: number;
  label?: string;
  /** The approval card it was chosen on, and when. */
  card?: string;
  at?: string;
}
/** Where the owner's overrides are kept: read on every call, so what is saved applies at once. */
export interface PolicySource {
  read(): readonly PolicyEntry[];
  add(entry: PolicyEntry): void;
  defaultSignMembers?(): number;
}

/** The one port: API routes, the event stream, plugin routes and the console's static files. */
export interface Entry {
  /** `pattern` segments that start with `:` are parameters. The handler's return value is sent as JSON. */
  route(method: string, pattern: string, handler: (req: Request) => unknown, limits?: RouteLimits): Disposer;
  /** Name a group of operations and say what it is for. */
  group(name: string, about: string): Disposer;
  /** Declare an operation: it is listed, and its route is registered. */
  op<const I extends Schema = Schema>(decl: Op<I>): Disposer;
  /** What to do with a member's validated request for an operation that needs approval. */
  approver(fn: Approver): Disposer;
  /**
   * The owner's approval overrides, from one registrant. The core keeps them within what each operation declares;
   * while nobody is registered, the tightening part of the last table still applies.
   */
  policy(source: PolicySource): Disposer;
  /** Keep the owner's "allow from now on" for this operation and key, if the operation may be loosened that far. */
  remember(entry: { op: string; key?: string; label: string; card: string }): void;
  /** The overrides that do not take effect as written, and why. */
  overrideProblems(): string[];
  /** Effective co-signing policy in force right now for an operation (undefined if owner-only or unknown). */
  signPolicy(opName: string, opts?: { grantKey?: string; outside?: boolean }): ResolvedSign | undefined;
  /** Resolve an operation and check its arguments for a proposal without executing it. `resolved` re-checks stored args; `resolvedMembers` keeps already-resolved member ids. */
  prepare(name: string, args: unknown, caller: Caller, opts?: PrepareOptions): PreparedOp;
  /** Do an operation for someone: whether they may, whether the arguments fit, then its `run`. Every way in ends here. */
  invoke(name: string, args: unknown, caller?: Caller, opts?: Omit<PrepareOptions, 'resolved'>): Promise<unknown>;
  /** `invoke`, and the result as a member is told it: the operation's `text`, or JSON with @ handles. */
  say(name: string, args: unknown, caller: Caller, opts?: Pick<PrepareOptions, 'fill'>): Promise<unknown>;
  /** What is declared, in the order it was. With a topic, omit operations contributed by plugins off there. */
  ops(topicId?: string): { groups: { name: string; about: string }[]; ops: DeclaredOp[] };
  /** Serve static files below a prefix. A resolver can choose the encoded path and append text to the selected file. */
  files(prefix: string, source: StaticSource, opts?: StaticOptions): Disposer;
  readonly url: string;
  /** The local socket (Unix domain socket or Windows named pipe) the host listens on instead of a TCP port, if any. */
  readonly socket?: string;
}

interface StaticOptions {
  userContent?: true;
  /** The public root shell needed to pair a browser. Never set on mounts containing user files. */
  shell?: true;
}

type StaticTarget = { dir: string; path: string; append?: (file: string, mime: string) => string | undefined };
type StaticSource = string | ((suffix: string) => StaticTarget | undefined);

export interface OpOwner {
  plugin: string;
  core: boolean;
}
const entryOwners = new WeakMap<Entry, Map<string, OpOwner>>();
/** Host-internal lookup of which plugin registered an operation through `ctx.get('entry')`. */
export const entryOpOwner = (entry: Entry, name: string): OpOwner | undefined => entryOwners.get(entry)?.get(name);

declare module '../runtime/runtime.ts' {
  interface Services {
    entry: Entry;
  }
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
  '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.yaml': 'text/yaml; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.wasm': 'application/wasm', '.mjs': 'text/javascript; charset=utf-8',
  '.pdf': 'application/pdf', '.avif': 'image/avif',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg',
  '.txt': 'text/plain; charset=utf-8', '.csv': 'text/csv; charset=utf-8', '.tsv': 'text/tab-separated-values; charset=utf-8',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
};

export const fileMime = (file: string): string => TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';

/** Stream a file. A byte range applies only when serving the file unchanged. */
export function sendFile(res: ServerResponse, file: string, raw?: IncomingMessage, tail?: string): typeof HANDLED {
  const headers = {
    'content-type': fileMime(file),
    'cache-control': 'no-cache',
    ...(raw && tail === undefined ? { 'accept-ranges': 'bytes' } : {}),
  };
  const size = statSync(file).size;
  const range = tail === undefined ? /^bytes=(\d+)-(\d*)$/i.exec(raw?.headers.range ?? '') : null;
  const start = Number(range?.[1] ?? 0);
  const end = Math.min(range?.[2] ? Number(range[2]) : size - 1, size - 1);
  if (range && start > end) {
    res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': 0 }).end();
    return HANDLED;
  }
  res.writeHead(range ? 206 : 200, {
    ...headers, 'content-length': end - start + 1 + (tail === undefined ? 0 : Buffer.byteLength(tail)),
    ...(range ? { 'content-range': `bytes ${start}-${end}/${size}` } : {}),
  });
  if (size === 0) res.end(tail);
  else {
    const stream = createReadStream(file, { start, end });
    res.once('close', () => stream.destroy());
    if (tail !== undefined) stream.once('end', () => res.end(tail));
    stream.on('error', (error) => res.destroy(error)).pipe(res, { end: tail === undefined });
  }
  return HANDLED;
}

/** A topic can contain active HTML and SVG. A document from it must have an opaque browser origin. */
export function sandboxUserContent(res: ServerResponse): void {
  res.setHeader('content-security-policy', 'sandbox allow-scripts allow-forms allow-downloads');
  res.setHeader('x-content-type-options', 'nosniff');
}

export function sendUserFile(res: ServerResponse, file: string, raw?: IncomingMessage): typeof HANDLED {
  sandboxUserContent(res);
  return sendFile(res, file, raw);
}

interface Route extends RouteLimits {
  method: string;
  pattern: string;
  parts: string[];
  handler: (req: Request) => unknown;
}

/** "This cannot be done now", said by the code that was asked: not a bug, and not one of Node's own errors. */
const said = (error: unknown): error is Error => error instanceof Error && Object.getPrototypeOf(error) === Error.prototype && !('code' in error);
const refuse = (res: ServerResponse, text: string) => void res.writeHead(403, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: text }));

const LOCAL_NAMES = ['127.0.0.1', 'localhost', '[::1]'];
const loopback = (ip: string) => ip === '::1' || (isIP(ip) === 4 && ip.startsWith('127.'));
const authority = (host: string) => isIP(host) === 6 ? `[${host}]` : host.toLowerCase();

function externalOrigins(value: string): Set<string> {
  const origins = new Set<string>();
  if (!value.trim()) return origins;
  for (const item of value.split(',')) {
    const text = item.trim();
    const url = URL.parse(text);
    if (!url || !/^https:\/\/[^/?#@\\\s]+\/?$/i.test(text) || url.hostname.includes('*') || LOCAL_NAMES.includes(url.hostname)
      || loopback(url.hostname) || url.hostname === '0.0.0.0' || url.hostname === '[::]') {
      throw new Error('HOSTLET_ORIGINS 只接受逗号分隔的外部 HTTPS 源地址，例如 https://host.example.com');
    }
    origins.add(url.origin);
  }
  return origins;
}

// A proxy may connect over loopback. Forwarding headers can take away local access, never grant it.
function localRequest(raw: IncomingMessage, origin: string, localOrigins: Set<string>): boolean {
  if (origin === SOCKET_ORIGIN) return true;
  return localOrigins.has(origin) && loopback(raw.socket.remoteAddress?.replace(/^::ffff:/, '') ?? '') &&
    !Object.keys(raw.headers).some(key => key === 'forwarded' || key.startsWith('x-forwarded-') ||
      key === 'x-real-ip' || key.endsWith('-connecting-ip') || key.endsWith('-user-login'));
}

export function entryPlugin(home: Home): Plugin {
  const servers: Server[] = [];
  return {
    name: 'entry',
    core: true,
    needs: ['push'],
    async start(ctx) {
      const routes: Route[] = [];
      const mounts: (StaticOptions & { prefix: string; source: StaticSource })[] = [];
      const host = process.env.HOSTLET_HOST ?? home.env.HOSTLET_HOST ?? '127.0.0.1';
      const port = Number(process.env.HOSTLET_PORT ?? home.env.HOSTLET_PORT ?? 4170);
      // A desktop shell starts the host on a local socket: no TCP port at all, so no browser can reach it.
      const socket = (process.env.HOSTLET_LISTEN ?? home.env.HOSTLET_LISTEN) || undefined;
      if (socket) checkSocketPath(socket);
      const origins = externalOrigins(socket ? '' : process.env.HOSTLET_ORIGINS ?? home.env.HOSTLET_ORIGINS ?? '');
      const localOrigins = new Set<string>();
      const addresses = new Map<string, string>();
      for (const origin of origins) {
        const { host: name, port } = new URL(origin);
        addresses.set(name, origin);
        if (!port) addresses.set(name + ':443', origin);
      }
      const push = ctx.get('push');
      const devices = openDevices(home, origins, push);
      // Coalesce activity writes across a page load. Pairing and revocation persist synchronously.
      const timer = setInterval(() => {
        try { devices.flush(); } catch (error) { log('entry', 'Cannot save device activity', error); }
      }, 60_000);
      timer.unref();
      ctx.effect(() => { clearInterval(timer); devices.flush(); });

      const match = (method: string, path: string) => {
        const segments = path.split('/').filter(Boolean);
        for (const route of routes) {
          if (route.method !== method || route.parts.length !== segments.length) continue;
          const params: Record<string, string> = {};
          if (route.parts.every((part, i) => (part.startsWith(':') ? ((params[part.slice(1)] = decodeURIComponent(segments[i]!)), true) : part === segments[i]))) {
            return { route, params };
          }
        }
        return undefined;
      };

      const serveStatic = (path: string, res: ServerResponse, raw: IncomingMessage, shellOnly: boolean): boolean => {
        for (const mount of [...mounts].sort((a, b) => b.prefix.length - a.prefix.length)) {
          if (!path.startsWith(mount.prefix)) continue;
          if (shellOnly && (!mount.shell || mount.prefix !== '/' || mount.userContent)) return false;
          const suffix = path.slice(mount.prefix.length);
          const target = typeof mount.source === 'string' ? { dir: mount.source, path: suffix } : mount.source(suffix);
          if (!target) continue;
          const send = (file: string) => {
            if (mount.userContent) sandboxUserContent(res);
            sendFile(res, file, raw, target.append?.(file, fileMime(file)));
            return true;
          };
          const { dir } = target;
          let decoded: string;
          try { decoded = decodeURIComponent(target.path); }
          catch { continue; } // malformed encoding in a request path
          const rel = normalize(decoded).replace(/^([/\\])+/, '');
          const file = join(dir, rel);
          const prefix = (path: string) => path.endsWith(sep) ? path : path + sep;
          if (!file.startsWith(prefix(dir)) && file !== dir) continue;
          let realRoot: string | undefined;
          // Apply the same containment check to the asset and to any index page.
          const safeFile = (file: string) => existsSync(file) && statSync(file).isFile() &&
            realpathSync(file).startsWith(realRoot ??= prefix(realpathSync(dir)));
          if (safeFile(file)) return send(file);
          const directoryIndex = join(file, 'index.html');
          if (safeFile(directoryIndex)) return send(directoryIndex);
          // A directory is its index page (a second app under its own prefix), and so is any address under it.
          const top = join(dir, rel.split(/[/\\]/)[0] ?? '', 'index.html');
          if (rel && !extname(path) && safeFile(top)) return send(top);
          // A console address like /topic/<id> is the app's own route: give it the page.
          const index = join(dir, 'index.html');
          if (mount.prefix === '/' && !extname(path) && safeFile(index)) return send(index);
        }
        return false;
      };

      const pair = ({ raw, body, res }: Request) => {
        const origin = raw.headers.origin!;
        if (check(object({ code: { type: 'string' }, name: { type: 'string' } }, ['code']), body)) {
          throw new HttpError(400, '请填写配对码');
        }
        const name = body.name || raw.headers['user-agent']?.match(/\(([^;)]+)/)?.[1] || 'Browser';
        if (!devices.pair(body.code, name, origin, res)) throw new HttpError(400, '配对码无效或已过期，请核对地址和配对码');
        return { ok: true };
      };
      const handle = async (raw: IncomingMessage, res: ServerResponse) => {
        const origin = addresses.get(raw.headers.host?.toLowerCase() ?? '');
        if (!origin) return refuse(res, `这个宿主不叫 ${raw.headers.host ?? '（没有 Host）'}`);
        const local = localRequest(raw, origin, localOrigins);
        if (!local && /^Bearer\s/i.test(raw.headers.authorization ?? '')) return refuse(res, '成员令牌只限本机');
        const url = URL.parse(raw.url ?? '/', 'http://localhost');
        if (!url) return refuse(res, '无效地址');
        const api = url.pathname.split('/').find(Boolean) === 'api';
        if (api && raw.method !== 'GET' && raw.method !== 'HEAD' &&
            !(local ? localOrigins.has(raw.headers.origin ?? '') : raw.headers.origin === origin)) {
          return refuse(res, '改动宿主的请求只收它自己的页面发来的（Origin 要是宿主自己的地址）');
        }
        const deviceId = local ? undefined : devices.authenticate(raw.headers.cookie, origin, res);
        const unpaired = !local && !deviceId;
        let found;
        try { found = match(raw.method ?? 'GET', url.pathname); }
        catch { return refuse(res, '无效路径'); }
        if (api || !local) res.setHeader('cache-control', 'no-store');
        const attributes = { method: raw.method ?? 'GET', route: found?.route.pattern ?? '(unmatched)',
          workload: found?.route.workload ?? 'unclassified', status: 0 };
        return ctx.runtime.span('http.server', attributes, async () => {
          try {
            if (!found && raw.method === 'GET' && !api && serveStatic(url.pathname, res, raw, unpaired)) return;
            if (unpaired && found?.route.handler !== pair) {
              res.writeHead(401, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify({ error: '请先配对设备', pair: true }));
              return;
            }
            if (!found) {
              res.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'not found' }));
              return;
            }
            if (found.route.localPage && (!local || raw.headers.origin !== origin)) {
              return refuse(res, '只收本机回环地址的同源控制台请求');
            }
            const body = raw.method === 'GET' || raw.method === 'DELETE' ? undefined : await readBody(raw, found.route.maxBody);
            const result = await found.route.handler({ params: found.params, query: url.searchParams, body, raw, res, deviceId });
            if (result === HANDLED) return;
            res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' }).end(JSON.stringify(result ?? { ok: true }));
          } catch (error) {
            const status = error instanceof HttpError ? error.status : 500;
            if (status === 500) log('entry', `${raw.method} ${url.pathname} failed`, error);
            if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
            const payload: Record<string, unknown> = { error: errorText(error) };
            if (error instanceof HttpError && error.i18n) payload.i18n = error.i18n;
            res.end(JSON.stringify(payload));
          } finally {
            attributes.status = res.statusCode;
          }
        }, typeof raw.headers.traceparent === 'string' ? raw.headers.traceparent : undefined);
      };

      const listen = async (bind: string, requested: number) => {
        const server = createServer(handle);
        servers.push(server);
        await new Promise<void>((resolve, reject) => {
          server.once('error', (error: NodeJS.ErrnoException) => {
            if (error.code !== 'EADDRINUSE') return reject(error);
            if (socket) return reject(new Error(`${socket} already exists: another hostlet is running there, or a previous one left it. / ${socket} 已存在：另一个 hostlet 正在使用，或是上次没有清理。`, { cause: error }));
            const env = join(home.root, '.env');
            reject(new Error(`${bind}:${requested} is already in use (another hostlet may be running). Start on another port with HOSTLET_PORT=<port>, or set it in ${env}. / 端口 ${requested} 已被占用（可能已有一个 hostlet 在运行）。用 HOSTLET_PORT=<端口> 换一个端口启动，或写进 ${env}。`, { cause: error }));
          });
          if (socket) server.listen({ path: socket }, resolve);
          else server.listen(requested, bind, resolve);
        });
        return server.address();
      };
      let url: string;
      try {
        const address = await listen(host, port);
        if (socket) {
          chmodSync(socket, 0o600);
          url = SOCKET_ORIGIN;
          addresses.set(SOCKET_HOST, url);
          localOrigins.add(url);
        } else {
          if (!address || typeof address === 'string') throw new Error('Missing TCP address');
          const { port: listening, address: ip } = address;
          const everywhere = ip === '0.0.0.0' || ip === '::';
          // Keep a local console and the member tools reachable even on a single named interface.
          if (!everywhere && ip !== '127.0.0.1' && ip !== '::1') await listen('127.0.0.1', listening);
          const add = (name: string, local: boolean) => {
            const { origin, host: key } = new URL(`http://${authority(name)}:${listening}`);
            if (addresses.has(key) && addresses.get(key) !== origin) throw new Error(`HOSTLET_ORIGINS 与监听地址冲突：${key}`);
            addresses.set(key, origin);
            if (listening === 80) addresses.set(key + ':80', origin);
            if (local) localOrigins.add(origin);
            else if (!localOrigins.has(origin)) origins.add(origin);
          };
          for (const name of LOCAL_NAMES) add(name, true);
          const localName = ip === '::' || ip === '::1' ? '[::1]' : '127.0.0.1';
          url = addresses.get(`${localName}:${listening}`)!;
          if (everywhere) {
            add(hostname(), false);
            for (const list of Object.values(networkInterfaces())) for (const iface of list ?? []) {
              if (!iface.internal && (iface.family === 'IPv4' || (ip === '::' && !iface.scopeid))) add(iface.address, false);
            }
          } else if (!loopback(ip)) {
            add(ip, false);
            add(host, false);
          }
        }
      } catch (error) {
        for (const server of servers) if (server.listening) server.close();
        throw error;
      }

      const groups = new Map<string, string>();
      const table = new Map<string, DeclaredOp>();
      const opOwners = new Map<string, OpOwner>();
      const available = (op: DeclaredOp, topicId?: string) =>
        !topicId || !ctx.runtime.has('topics') || ctx.get('topics').pluginEnabled(topicId, op.plugin);
      let approver: Approver | undefined;
      let policy: PolicySource | undefined;
      const TIER_RANK = { owner: 0, sign: 1, free: 2 } as const;
      type Tier = keyof typeof TIER_RANK;
      const declaredTier = (op: DeclaredOp): Tier => op.agent === true ? 'free' : op.sign ? 'sign' : 'owner';
      const maxTier = (op: DeclaredOp): Tier => {
        const base = declaredTier(op);
        const loose: Tier = op.agent === 'approve' ? (op.loosen ?? (op.signers ? 'sign' : 'free')) : base;
        return TIER_RANK[loose] > TIER_RANK[base] ? loose : base;
      };
      const minSignMembers = (op: DeclaredOp) => op.sign?.members ?? (op.signers ? 1 : 2);
      const minSignWait = (op: DeclaredOp) => op.sign?.wait ?? 0;
      const resolveSign = (op: DeclaredOp, entries: readonly PolicyEntry[]): ResolvedSign => {
        const named = !!op.signers;
        const floor = minSignMembers(op);
        const fallback = named ? floor : Math.max(floor, policy?.defaultSignMembers?.() ?? 2);
        const members = entries.reduce((n, one) => Math.max(n, one.members ?? fallback), fallback);
        const wait = entries.reduce((w, one) => Math.max(w, one.wait ?? minSignWait(op)), minSignWait(op));
        return {
          members, wait, onReject: op.sign?.onReject ?? 'block',
          ...(op.sign?.fields ? { fields: op.sign.fields } : {}),
          ...(op.sign?.ownerInbox === false ? { ownerInbox: false as const } : {}),
        };
      };
      /** Why an override cannot take effect as written; `undefined` when it does (or names nothing declared now). */
      const problemOf = (entry: PolicyEntry): string | undefined => {
        const op = table.get(entry.op);
        if (!op) return undefined;
        if (!op.agent) return '只能人做的操作不能覆盖';
        const tier: Tier = entry.tier ?? 'free';
        if (tier === 'owner') return undefined;
        if (TIER_RANK[tier] > TIER_RANK[maxTier(op)]) return '这个操作不能放宽';
        if (tier === 'sign') {
          if (!op.subjects) return '未声明 subjects，不能进入会签，按需机主批准处理';
          const minM = minSignMembers(op);
          if (entry.members !== undefined && (!Number.isInteger(entry.members) || entry.members < minM)) {
            return `会签票数不能低于 ${minM}`;
          }
          const minW = minSignWait(op);
          if (entry.wait !== undefined && (!Number.isInteger(entry.wait) || entry.wait < minW)) {
            return `公示时间不能低于 ${minW} 分钟`;
          }
          return undefined;
        }
        if (op.agent !== 'approve') return undefined;
        if (op.grant && !entry.key) return '这个操作只能按授权对象放行，需要填 key';
        if (op.grant && op.grantKey && !op.grantKey.test(entry.key!)) return '授权对象不完整';
        if (!op.grant && entry.key) return '这个操作没有授权对象，不能带 key';
      };
      /** Tightening always applies; loosening only while someone can still ask the owner (an approver is registered). */
      const overrides = () => (policy?.read() ?? []).filter((entry) => {
        const op = table.get(entry.op);
        if (!op || !op.agent) return false;
        const tier: Tier = entry.tier ?? 'free';
        // Tightening a free op to `sign` without `subjects` still tightens to `owner` (never silently left `free`).
        const downgradeOnly = tier === 'sign' && op.agent === true && !op.subjects;
        if (!downgradeOnly && problemOf(entry)) return false;
        const loosening = TIER_RANK[tier] > TIER_RANK[declaredTier(op)];
        return !loosening || approver !== undefined;
      });
      const tightened = (op: string, key: string | undefined) => (policy?.read() ?? []).some((entry) =>
        entry.op === op && entry.tier === 'owner' && (entry.key === undefined || entry.key === key) && !problemOf(entry));
      const grantOf = (op: DeclaredOp, args: unknown) => {
        if (!op.grant) return undefined;
        try {
          return op.grant(args as never);
        } catch {
          return undefined;
        }
      };
      const bindOf = (op: DeclaredOp, args: unknown) => {
        if (!op.bind) return undefined;
        try {
          return op.bind(args as never);
        } catch {
          return undefined;
        }
      };
      const signPolicy: Entry['signPolicy'] = (opName, opts) => {
        const op = table.get(opName);
        if (!op || !op.agent || opts?.outside) return undefined;
        const own = overrides().filter((entry) => entry.op === op.name);
        const key = opts?.grantKey;
        if (own.some((entry) => entry.tier === 'owner' && (entry.key === undefined || entry.key === key))) return undefined;
        const signEntries = own.filter((entry) => entry.tier === 'sign' && (entry.key === undefined || entry.key === key));
        if (op.agent === true && !signEntries.length) return undefined;
        const eligible = op.sign !== undefined || signEntries.length > 0;
        if (!eligible || !op.subjects) return undefined;
        return resolveSign(op, signEntries);
      };
      /**
       * Whether a member's call has to be approved by a person or co-signers: what the operation declares, tightened
       * by any matching override, loosened only within `loosen` and only by an override for this very grant key.
       */
      const approvalNeeded = (op: DeclaredOp, grant: PreparedOp['grant'], outside?: Topic): {
        needed: boolean; standing?: PreparedOp['standing']; sign?: ResolvedSign;
      } => {
        const own = overrides().filter((entry) => entry.op === op.name);
        if (own.some((entry) => entry.tier === 'owner' && (entry.key === undefined || entry.key === grant?.key))) return { needed: true };
        const signEntries = own.filter((entry) => entry.tier === 'sign' && (entry.key === undefined || entry.key === grant?.key));
        if (op.agent !== 'approve') {
          if (!signEntries.length) return { needed: false };
          return { needed: true, ...(!outside && op.subjects ? { sign: resolveSign(op, signEntries) } : {}) };
        }
        const canFree = !outside && maxTier(op) === 'free' && !(op.grant && (!grant || grant.once));
        if (canFree && own.some((entry) => (entry.tier ?? 'free') === 'free' && entry.key === grant?.key)) return { needed: false };
        const standing = canFree ? (grant ?? { label: `所有 ${op.name} 调用` }) : undefined;
        const sign = !outside && op.subjects && (op.sign || signEntries.length > 0) ? resolveSign(op, signEntries) : undefined;
        return { needed: true, ...(standing ? { standing } : {}), ...(sign ? { sign } : {}) };
      };
      const route: Entry['route'] = (method, pattern, handler, limits) => {
        const made: Route = { method, pattern, parts: pattern.split('/').filter(Boolean), handler, ...limits };
        routes.push(made);
        return () => void routes.splice(routes.indexOf(made), 1);
      };
      const outsideOf = (ids: string[], own: string): Topic | undefined => {
        for (const id of ids) {
          const path = ctx.get('topics').path(id, true);
          if (path.length && !path.some((one) => one.id === own)) return path.at(-1);
        }
      };
      /**
       * The topic a member's call is done to. Its own, when the operation is about one topic: the member does not
       * say which, so what it does cannot land in another topic by a wrong id. Where the declaration lets it point
       * further it may name one. A target outside the direct reach needs approval.
       */
      const placed = (op: Op, args: Record<string, unknown>, own: string, resolved?: boolean): { args: Record<string, unknown>; outside?: Topic } => {
        const field = op.topic!;
        const named = args[field];
        if (!op.reach) {
          if (!resolved && named !== undefined) throw new ArgsError(`${op.name} 做的是你所在的主题，不带 ${field}`, { kind: 'topic_own', op: op.name, field });
          if (resolved && typeof named === 'string' && named !== own) return { args, outside: ctx.get('topics').get(named) };
          return { args: { ...args, [field]: own } };
        }
        if (named === undefined) return { args: op.named ? args : { ...args, [field]: own } };
        const outside = typeof named !== 'string' ? undefined
          : op.reach === 'below' ? outsideOf([named], own)
          : op.reach === 'own' && named !== own ? ctx.get('topics').get(named) : undefined;
        return { args, outside };
      };
      const allMembers = () => {
        const members = ctx.get('members');
        return [...members.list(), ...members.people()];
      };
      const knownMember = (id: string): string => {
        if (!ctx.get('members').get(id)) throw new ArgsError(`成员已经不在了：${id}`);
        return id;
      };
      const prepare: Entry['prepare'] = (name, args, caller, opts) => {
        const op = table.get(name);
        if (!op) throw new HttpError(404, `没有 ${name} 这个接口`);
        if (caller.member && !available(op, caller.topicId)) {
          throw new HttpError(403, `${name} 所属插件 ${op.plugin} 已安装但本主题未启用，调 topics.cap_set({ id: "plugin:${op.plugin}", on: true }) 可启用`);
        }
        if (caller.member && !op.agent) throw new HttpError(403, `${name} 不给成员：请人在控制台里做`);
        const asked = args ?? {};
        const unapproved = caller.member && !caller.approved;
        const resolved = !!opts?.resolved;
        const placement = unapproved && caller.topicId && op.topic && typeof asked === 'object' && !Array.isArray(asked)
          ? placed(op, asked as Record<string, unknown>, caller.topicId, resolved) : undefined;
        const addressed = placement?.args ?? asked;
        const publicArgs = unapproved && !resolved
          ? memberArgs(op.input, addressed, opts?.resolvedMembers ? knownMember : (ref) => ctx.get('members').requireId(ref))
          : addressed;
        if (opts?.values && (caller.approved !== OWNER_ID || !opts.fill?.length)) throw new ArgsError('补填值只用于机主已批准的字段');
        const form = opts?.fill?.length ? prepareInputs(op.input, publicArgs, opts.fill, op.topic,
          op.fillField && ((keys) => op.fillField!(publicArgs, keys)), opts.values) : undefined;
        const parsed = form?.args ?? publicArgs;
        const problem = check(form?.schema ?? op.input, parsed, '', !!caller.member);
        if (problem) throw new ArgsError(problem);
        const full = op.normalize ? op.normalize(parsed, caller, form?.inputs) : parsed;
        op.validate?.(full, caller, form && { inputs: form.inputs, submitted: opts?.values !== undefined });
        const targets = unapproved || caller.approved ? op.targets?.(full) : undefined;
        if (caller.approved && (targets || caller.approvedTargets)) {
          const reviewed = new Set(caller.approvedTargets);
          if (!targets || targets.length !== reviewed.size || targets.some((id) => !reviewed.has(id))) {
            throw new HttpError(409, '受影响的主题名单已变化，请按新名单重新提请审批');
          }
        }
        const outside = placement?.outside ?? (unapproved && caller.topicId && targets
          ? op.reach === 'below' ? outsideOf(targets, caller.topicId)
          : !op.reach || op.reach === 'own' ? targets.filter((id) => id !== caller.topicId).map((id) => ctx.get('topics').get(id)).find(Boolean)
          : undefined : undefined);
        const note = outside && `对象是「${outside.title}」（${outside.id}），超出 ${caller.member!.name} 所在主题的直接操作范围`;
        const grant = caller.member ? grantOf(op, full) : undefined;
        const binding = caller.member ? (grant?.key ?? bindOf(op, full)) : undefined;
        if (caller.approved && (op.grant || op.bind || caller.grant !== undefined) && caller.grant !== (binding ?? null)) {
          throw new HttpError(409, '批准的对象已经变了（插件重装、代码或状态变化），这次没有执行。请重新提请，让机主按现在的对象确认');
        }
        const subjects = op.subjects?.(full);
        const signers = unapproved && !form ? op.signers?.(full) : undefined;
        const decision = unapproved ? approvalNeeded(op, grant, outside) : undefined;
        const standing = !outside && !form ? decision?.standing : undefined;
        const sign = !outside && !form ? decision?.sign : undefined;
        const needsApproval = unapproved && (form || decision?.needed || outside !== undefined) ? true : undefined;
        return {
          op, asked, args: full, targets, outside, note,
          ...(form && { inputs: form.inputs }),
          ...(subjects ? { subjects } : {}),
          ...(signers ? { signers } : {}),
          ...(grant ? { grant } : {}),
          ...(binding !== undefined ? { binding } : {}),
          ...(standing ? { standing } : {}),
          ...(sign ? { sign } : {}),
          ...(needsApproval ? { needsApproval } : {}),
        };
      };
      const call = (name: string, args: unknown, caller: Caller, opts?: Omit<PrepareOptions, 'resolved'>) => {
        const declaration = table.get(name);
        const attributes = { operation: declaration?.name ?? '(unknown)',
          ...(declaration?.workload === 'telemetry' && { workload: declaration.workload }) };
        return ctx.runtime.span('entry.invoke', attributes, async (): Promise<{ op: Op; args: unknown; result: unknown; pending?: true }> => {
          // What members ask for is written down, one line a call: which, who, and how it went.
          const who = caller.member ? `${name} by @${caller.member.handle} in ${caller.topicId}` : undefined;
          try {
            const request = prepare(name, args, caller, opts);
            const { op, args: full, outside, grant } = request;
            const target = outside && `「${outside.title}」（${outside.id}）`;
            const pending = request.needsApproval;
            if (pending && !approver) {
              if (outside && !approvalNeeded(op, grant, outside).needed) {
                const scope = op.reach === 'own' ? '不是你所在的主题' : '不是你所在的主题，也不在它下面';
                throw new HttpError(403, `${target}${scope}，${op.name} 你只能对这个范围里的主题做：请人在控制台里做`, {
                  kind: 'topic_reach', op: op.name, target: { id: outside.id, title: outside.title }, needsApproval: false,
                });
              }
              throw new HttpError(403, `${name} 要人批准才执行，现在没有地方提请：请人在控制台里做`);
            }
            if (outside && !caller.why?.trim()) {
              throw new HttpError(403, `${target}超出你的直接操作范围。对它执行 ${op.name} 要人批准`, {
                kind: 'topic_reach', op: op.name, target: { id: outside.id, title: outside.title }, needsApproval: true,
              });
            }
            if (pending) {
              const result = approver!({ ...request, caller });
              log('op', `${who}: asked`);
              return { op, args: full, result, pending: true };
            }
            // Allowed by a standing permission: the run is held to the key it was allowed for.
            const bound = caller.member && !caller.approved && op.agent === 'approve' && grant ? { ...caller, grant: grant.key } : caller;
            const result = await op.run(full, bound);
            if (who) log('op', `${who}: ok`);
            return { op, args: full, result };
          } catch (error) {
            // A target can include input in a diagnostic. Keep it out of spans, logs and the approval receipt.
            const report = opts?.values && Object.keys(opts.values).length
              ? new HttpError(error instanceof HttpError ? error.status : 400, '操作未成功，请核对目标和补填参数') : error;
            if (who) log('op', `${who}: ${report instanceof ArgsError ? 'wrong arguments' : 'failed'}`, errorText(report));
            throw report;
          }
        });
      };
      const invoke: Entry['invoke'] = async (name, args, caller = {}, opts) => (await call(name, args, caller, opts)).result;
      const registerOp = <const I extends Schema = Schema>(decl: Op<I>, owner?: OpOwner): Disposer => {
        if (!/^[a-z_][a-z0-9_]*\.[a-z_]+$/.test(decl.name)) throw new Error(`an operation is named group.name: ${decl.name}`);
        if (table.has(decl.name)) throw new Error(`operation already declared: ${decl.name}`);
        if (decl.cache) {
          if (decl.http[0] !== 'GET') throw new Error(`a cached operation must use GET: ${decl.name}`);
          if (decl.input?.properties && Object.hasOwn(decl.input.properties, 'fresh')) {
            throw new Error(`a cached operation cannot declare fresh itself: ${decl.name}`);
          }
          if (!Number.isFinite(decl.cache.ttlMs) || decl.cache.ttlMs <= 0) throw new Error(`cache ttlMs must be positive and finite: ${decl.name}`);
          const swr = decl.cache.staleWhileRevalidate ?? 0;
          if (!Number.isFinite(swr) || swr < 0) throw new Error(`cache staleWhileRevalidate must be nonnegative and finite: ${decl.name}`);
        }
        const declaredInput = decl.input ?? object();
        const input = decl.cache ? {
          ...declaredInput,
          properties: {
            ...(declaredInput.properties ?? {}),
            fresh: { type: 'boolean' as const, description: '强制重新查询并更新缓存；同一对象正在刷新时等待该次结果。' },
          },
        } : declaredInput;
        const op: DeclaredOp = { ...(decl as unknown as Op), input };
        Object.defineProperty(op, 'plugin', {
          value: owner?.core === false ? owner.plugin : undefined, configurable: false, enumerable: false, writable: false,
        });
        const subscriptions: Disposer[] = [];
        if (decl.cache) {
          const declaration = decl.cache;
          const memo = createReadCache({ ttlMs: declaration.ttlMs, staleWhileRevalidate: declaration.staleWhileRevalidate ?? 0 });
          const originalRun = op.run;
          op.run = (full: unknown, caller: Caller) => {
            const { fresh, ...args } = full as Record<string, unknown>;
            const id = declaration.key(args as OpInput<I>, caller);
            return memo.read(id, fresh === true, () => originalRun.call(op, args as OpInput<I>, caller));
          };
          const normalize = op.normalize;
          if (normalize) {
            op.normalize = (full: unknown, caller: Caller, inputs?: readonly ApprovalInput[]) => {
              const { fresh, ...args } = full as Record<string, unknown>;
              const normalized = normalize.call(op, args as OpInput<I>, caller, inputs) as Record<string, unknown>;
              return fresh === undefined ? normalized : { ...normalized, fresh };
            };
          }
          subscriptions.push(() => memo.clear());
          for (const event of declaration.invalidateOn ?? []) subscriptions.push(ctx.runtime._listen(event, memo.clear));
        }
        table.set(op.name, op);
        if (owner) opOwners.set(op.name, owner);
        const [method, pattern] = op.http;
        const undo = route(method, pattern, async ({ params, query, body, deviceId }) => {
          try {
            const args = httpArgs(op.input, params, query, body);
            return await invoke(op.name, memberArgs(op.input, args, (ref) => ctx.get('members').resolve(ref)?.id ?? ref), deviceId ? { deviceId } : {});
          } catch (error) {
            if (op.errorSuffix) {
              const status = error instanceof HttpError ? error.status : 500;
              const message = `${errorText(error)}\n${await op.errorSuffix(error)}`;
              throw new HttpError(status, message, error instanceof HttpError ? error.detail : undefined,
                error instanceof HttpError ? error.i18n : undefined);
            }
            throw said(error) ? new HttpError(400, error.message) : error;
          }
        }, { localPage: op.localPage, maxBody: op.maxBody, workload: op.workload });
        return () => {
          table.delete(op.name);
          opOwners.delete(op.name);
          undo();
          for (const dispose of subscriptions) void dispose();
        };
      };
      let currentOpOwner: OpOwner | undefined;
      const entry: Entry = {
        url,
        ...(socket ? { socket } : {}),
        route,
        group(name, about) {
          if (groups.has(name)) throw new Error(`group already declared: ${name}`);
          groups.set(name, about);
          return () => void groups.delete(name);
        },
        op: (decl) => registerOp(decl, currentOpOwner),
        approver(fn) {
          if (approver) throw new Error('an approver is already registered');
          approver = fn;
          return () => { approver = undefined; };
        },
        policy(source) {
          if (policy) throw new Error('an approval policy is already registered');
          policy = source;
          return () => { if (policy === source) policy = undefined; };
        },
        remember({ op, key, label, card }) {
          if (!policy) throw new Error('现在没有保存审批例外的地方');
          const entry = { op, tier: 'free' as const, ...(key === undefined ? {} : { key }), label, card, at: new Date().toISOString() };
          const problem = problemOf(entry);
          if (problem || !table.has(op)) throw new Error(`不能把 ${op} 设为以后都允许：${problem ?? '没有这个操作'}`);
          if (tightened(op, key)) throw new Error(`审批例外里 ${op} 现在要求机主批准`);
          policy.add(entry);
        },
        overrideProblems: () => (policy?.read() ?? []).flatMap((entry) => {
          const problem = problemOf(entry);
          return problem ? [`${entry.op}${entry.key ? `（${entry.key}）` : ''}：${problem}`] : [];
        }),
        signPolicy,
        prepare,
        invoke,
        async say(name, args, caller, opts) {
          try {
            const { op, args: full, result, pending } = await call(name, args, caller, opts);
            if (pending) return result;
            if (op.text) return op.text(result, full, caller);
            if (result == null) return '做了。';
            // A member knows members by their @ names: what is a member's id in the result is said as that.
            const handles = new Map(allMembers().map(({ id, handle }) => [id, `@${handle}`]));
            const show = (value: unknown) => (typeof value === 'string' ? handles.get(value) ?? value : value);
            return typeof result === 'string' ? show(result) : JSON.stringify(result, (_key, value) => show(value), 2);
          } catch (error) {
            const op = table.get(name);
            if (op?.errorSuffix) throw new OperationReceiptError(error, await op.errorSuffix(error));
            throw error;
          }
        },
        ops: (topicId) => ({
          groups: [...groups].map(([name, about]) => ({ name, about })),
          ops: [...table.values()].filter((op) => available(op, topicId)),
        }),
        files(prefix, source, opts) {
          const mount = { prefix, source, ...opts };
          mounts.push(mount);
          return () => void mounts.splice(mounts.indexOf(mount), 1);
        },
      };
      entryOwners.set(entry, opOwners);
      ctx.provide('entry', entry, (caller) => {
        const owner: OpOwner = { plugin: caller.name, core: caller.core };
        const view = new Proxy(entry, {
          get(target, prop, receiver) {
            if (prop === 'op') {
              const current = target.op;
              return <const I extends Schema = Schema>(decl: Op<I>) => {
                const prev = currentOpOwner;
                if (!prev) currentOpOwner = owner;
                try {
                  return current.call(target, decl as unknown as Op);
                } finally {
                  currentOpOwner = prev;
                }
              };
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        entryOwners.set(view, opOwners);
        return view;
      });
      ctx.effect(entry.group('host', '宿主本身：现状和路径、发生过什么、重启、插件、给成员的工具和注入点、配置项'));
      ctx.effect(registerOp({ name: 'host.hooks', about: '会话和回合的每个注入点：哪些插件在那里给成员加了什么、什么条件下加。', http: ['GET', '/api/hooks'], agent: true, run: () => ctx.runtime.injections() }, { plugin: 'entry', core: true }));
      ctx.effect(registerOp({
        name: 'host.approval_ops',
        about: '列出所有允许成员调用的操作的默认审批档位、可放宽上限、会签与授权对象要求，以及当前审批例外里每条不生效的原因。',
        http: ['GET', '/api/approvals/ops'], agent: true,
        run: () => ({
          ops: [...table.values()].filter((op) => !!op.agent).map((op) => ({
            name: op.name,
            group: op.name.split('.')[0]!,
            about: op.about,
            defaultTier: declaredTier(op),
            maxTier: maxTier(op),
            canSign: !!op.subjects,
            minSignMembers: minSignMembers(op),
            minSignWait: minSignWait(op),
            hasGrant: !!op.grant,
            ...(op.grantKey ? { grantKey: op.grantKey.source } : {}),
          })),
          problems: (policy?.read() ?? []).map((item) => problemOf(item) ?? null),
        }),
      }, { plugin: 'entry', core: true }));
      const { version } = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string };
      devices.register(entry);
      route('POST', '/api/pair', pair, { maxBody: 2048 });
      route('GET', '/api/events', ({ res, deviceId }) => {
        push.connect(res, deviceId);
        return HANDLED;
      });
      route('GET', '/api/openapi.json', () => openapi([...groups].map(([name, about]) => ({ name, about })), [...table.values()], { title: 'hostlet', version }));
      log('entry', `listening on ${url}`);
    },
    async stop() {
      await Promise.all(servers.splice(0).map(server => new Promise<void>(resolve => {
        server.close(() => resolve());
        server.closeAllConnections();
      })));
    },
  };
}

const MAX_BODY = 100 * 1024 * 1024;
/** How the host is named over a local socket: the Host header, and the origin of the shell's pages. */
export const SOCKET_HOST = 'app';
export const SOCKET_ORIGIN = 'hostlet://app';

/**
 * A local socket is private only inside a private directory: it has to be an absolute path in a directory that is this
 * user's own and closed to everyone else (0700) before the socket exists. Windows named pipes are not supported yet:
 * their default access is not limited to this machine and user.
 */
function checkSocketPath(path: string): void {
  if (process.platform === 'win32') throw new Error('HOSTLET_LISTEN is not supported on Windows yet. / Windows 暂不支持 HOSTLET_LISTEN。');
  if (!isAbsolute(path)) throw new Error(`HOSTLET_LISTEN must be an absolute path: ${path} / HOSTLET_LISTEN 必须是绝对路径。`);
  const dir = dirname(path);
  const info = existsSync(dir) ? statSync(dir) : undefined;
  if (!info?.isDirectory() || info.uid !== process.getuid!() || (info.mode & 0o077) !== 0) {
    throw new Error(`HOSTLET_LISTEN needs ${dir} to be a directory of this user with mode 0700. / ${dir} 必须是当前用户自己的目录，权限 0700。`);
  }
}

/** JSON for everything except a file being given, which arrives as it is (`application/octet-stream`) and is handed over as a Buffer. */
async function readBody(raw: IncomingMessage, limit = MAX_BODY): Promise<unknown> {
  const tooLarge = () => new HttpError(413, `太大了：一次最多 ${limit === MAX_BODY ? '100 MB' : `${limit / 1024} KB`}`);
  if (Number(raw.headers['content-length']) > limit) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of raw) {
    size += (chunk as Buffer).length;
    if (size > limit) throw tooLarge();
    chunks.push(chunk as Buffer);
  }
  if (raw.headers['content-type']?.startsWith('application/octet-stream')) return Buffer.concat(chunks);
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'request body is not JSON');
  }
}

/** Give an MCP caller a tool it can use to act on the host's refusal. */
export function operationErrorText(error: unknown): string {
  if (error instanceof OperationReceiptError) return `${operationErrorText(error.original)}\n${error.suffix}`;
  const message = errorText(error);
  const detail = error instanceof HttpError ? error.detail : undefined;
  if (!detail) return message;
  if (detail.kind === 'topic_own') {
    return `${message}。要把事情交给别的主题里的成员用 post_to_topic，要看别的主题用 topic_about`;
  }
  const approval = detail.needsApproval ? '，请用 host_invoke 调用此操作并带上 why 提请' : '';
  return `${message}${approval}，或用 post_to_topic 交给那个主题里的成员做`;
}
