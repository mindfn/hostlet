import assert from 'node:assert/strict';
import { globSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createContext, Script } from 'node:vm';
import ts from 'typescript';
import type { Ctx, Plugin } from '../src/runtime/runtime.ts';
import type { Resolver } from '../src/core/entry.ts';
import { httpArgs, object } from '../src/core/ops.ts';
import { queryScope } from '../src/core/push.ts';
import { apiPath as browserApiPath } from '../console/sdk-browser/api-path.mjs';
import { apiPath as coreApiPath } from '../src/core/address.ts';
import { apiPath as sdkApiPath, topicPathResource } from 'hostlet/sdk';
import { previewFile } from '../src/plugins/works/resource.ts';
import { testHost, until, writePluginSettings } from './helpers.ts';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));

const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

function isApiOrMountLiteral(text: string): boolean {
  return /^\/(?:api|p)(?:\/|\?|$)/.test(text) && text !== '/api' && text !== '/p';
}

function isApiPathCall(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node)) return false;
  const callee = node.expression;
  if (ts.isIdentifier(callee)) return callee.text === 'webApiPath' || callee.text === 'apiPath';
  if (ts.isPropertyAccessExpression(callee)) return callee.name.text === 'apiPath';
  return false;
}

interface Violation {
  file: string;
  line: number;
  snippet: string;
  reason: string;
}

/**
 * AST scanner catching direct concatenation, template interpolation, and local alias/helper
 * chaining on `/api/...` and `/p/...` URLs.
 */
function scanApiPathViolations(sources: Record<string, string>, allowlist: ReadonlyMap<string, readonly RegExp[]> = new Map()): Violation[] {
  const violations: Violation[] = [];

  for (const [file, code] of Object.entries(sources)) {
    const isTs = file.endsWith('.ts') || file.endsWith('.mts');
    const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true, isTs ? ts.ScriptKind.TS : ts.ScriptKind.JS);
    const allowed = allowlist.get(file) ?? [];

    type BindingKind = 'static-api' | 'dynamic-api' | 'api-fn';
    type Scope = Map<string, BindingKind>;

    const lookup = (scopes: Scope[], name: string): BindingKind | undefined => {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const hit = scopes[i]!.get(name);
        if (hit) return hit;
      }
      return undefined;
    };

    const exprKind = (expr: ts.Expression, scopes: Scope[]): BindingKind | undefined => {
      let unwrapped = expr;
      while (ts.isParenthesizedExpression(unwrapped)) unwrapped = unwrapped.expression;
      if (ts.isStringLiteralLike(unwrapped)) return isApiOrMountLiteral(unwrapped.text) ? 'static-api' : undefined;
      if (ts.isIdentifier(unwrapped)) return lookup(scopes, unwrapped.text);
      if (isApiPathCall(unwrapped)) return 'dynamic-api';
      if (ts.isCallExpression(unwrapped) && ts.isIdentifier(unwrapped.expression) && lookup(scopes, unwrapped.expression.text) === 'api-fn') {
        return 'dynamic-api';
      }
      if (ts.isConditionalExpression(unwrapped)) {
        const a = exprKind(unwrapped.whenTrue, scopes), b = exprKind(unwrapped.whenFalse, scopes);
        return a === 'dynamic-api' || b === 'dynamic-api' ? 'dynamic-api' : (a || b);
      }
      if (ts.isBinaryExpression(unwrapped) && unwrapped.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const a = exprKind(unwrapped.left, scopes), b = exprKind(unwrapped.right, scopes);
        return a || b ? 'dynamic-api' : undefined;
      }
      if (ts.isTemplateExpression(unwrapped)) {
        return isApiOrMountLiteral(unwrapped.head.text) || unwrapped.templateSpans.some((s) => exprKind(s.expression, scopes)) ? 'dynamic-api' : undefined;
      }
      return undefined;
    };

    const functionReturnsApi = (node: ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration, scopes: Scope[]): boolean => {
      if (!node.body) return false;
      if (!ts.isBlock(node.body)) return !!exprKind(node.body, scopes);
      let found = false;
      const walk = (n: ts.Node) => {
        if (found) return;
        if (n !== node && ts.isFunctionLike(n)) return;
        if (ts.isReturnStatement(n) && n.expression && exprKind(n.expression, scopes)) {
          found = true;
          return;
        }
        ts.forEachChild(n, walk);
      };
      walk(node.body);
      return found;
    };

    const record = (node: ts.Node, reason: string) => {
      const snippet = node.getText(sf).replace(/\s+/g, ' ').trim();
      if (allowed.some((re) => re.test(snippet))) return;
      const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
      violations.push({ file, line: line + 1, snippet, reason });
    };

    const isBlockScope = (node: ts.Node) => ts.isSourceFile(node) || ts.isBlock(node) || ts.isFunctionLike(node) || ts.isForStatement(node) || ts.isForOfStatement(node) || ts.isForInStatement(node);

    const visit = (node: ts.Node, scopes: Scope[]) => {
      const nextScopes = isBlockScope(node) ? [...scopes, new Map<string, BindingKind>()] : scopes;
      const cur = nextScopes[nextScopes.length - 1]!;

      // Hoist function declarations & record variable declarations in current lexical scope.
      if (ts.isSourceFile(node) || ts.isBlock(node)) {
        for (const stmt of node.statements) {
          if (ts.isFunctionDeclaration(stmt) && stmt.name && functionReturnsApi(stmt, nextScopes)) {
            cur.set(stmt.name.text, 'api-fn');
          }
        }
      }
      if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
        const init = node.initializer;
        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          if (functionReturnsApi(init, nextScopes)) cur.set(node.name.text, 'api-fn');
        } else {
          const kind = exprKind(init, nextScopes);
          if (kind) cur.set(node.name.text, kind);
        }
      }

      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
        const parentIsPlus = ts.isBinaryExpression(node.parent) && node.parent.operatorToken.kind === ts.SyntaxKind.PlusToken;
        if (!parentIsPlus) {
          const parts: ts.Expression[] = [];
          const flatten = (expr: ts.Expression) => {
            if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken) {
              flatten(expr.left);
              flatten(expr.right);
            } else {
              parts.push(expr);
            }
          };
          flatten(node);
          const first = parts[0]!;
          const firstKind = exprKind(first, nextScopes);
          const restAllLiterals = parts.slice(1).every((p) => ts.isStringLiteralLike(p));
          // In backend `.ts` files, joining a static `/api/...` route prefix constant with string-literal route suffixes
          // (e.g. `PATH + '/:id'` or `base + 'status'` in `entry.op` / `entry.route`) has no runtime interpolation.
          const allowedStaticRouteJoin = isTs && firstKind === 'static-api' && restAllLiterals;
          if (firstKind && !allowedStaticRouteJoin) {
            record(node, 'concatenates onto API/mount URL instead of using webApiPath / ui.apiPath / apiPath');
          }
        }
      } else if (ts.isTemplateExpression(node)) {
        const headIsApi = isApiOrMountLiteral(node.head.text);
        const firstSpan = node.templateSpans[0];
        const firstKind = node.head.text === '' && firstSpan ? exprKind(firstSpan.expression, nextScopes) : undefined;
        const onlyStaticPrefix = !headIsApi && firstKind === 'static-api' && node.templateSpans.length === 1;
        if (headIsApi || (firstKind && !(isTs && onlyStaticPrefix))) {
          record(node, 'interpolates into API/mount URL instead of using webApiPath / ui.apiPath / apiPath');
        }
      }
      ts.forEachChild(node, (child) => visit(child, nextScopes));
    };
    visit(sf, []);
  }
  return violations;
}

function extractInlineScripts(html: string): string {
  const blocks: string[] = [];
  for (const match of html.matchAll(/<script\b(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)) {
    blocks.push(match[1]!);
  }
  return blocks.join('\n;\n');
}

test('shared apiPath encoder is identical across console/sdk-browser, core/address, and hostlet/sdk', () => {
  assert.equal(coreApiPath, browserApiPath);
  assert.equal(sdkApiPath, browserApiPath);

  const far = 'share:alice/topic/top_x';
  const tricky = '一级/文 %2F +#?';
  const built = browserApiPath('/api/topics/:id/messages/:mid/locate', { id: far, mid: tricky });
  assert.equal(
    built,
    '/api/topics/share%3Aalice%2Ftopic%2Ftop_x/messages/%E4%B8%80%E7%BA%A7%2F%E6%96%87%20%252F%20%2B%23%3F/locate',
  );
  const segs = built.split('/');
  assert.equal(decodeURIComponent(segs[3]!), far);
  assert.equal(decodeURIComponent(segs[5]!), tricky);

  // Plain query objects preserve 0, false, empty string, omit null/undefined, and keep single-value String() serialization
  // (matching URLSearchParams(record) & queryScope); callers needing repeated keys pass URLSearchParams explicitly.
  assert.equal(browserApiPath('/api/items/:n/:flag', { n: 0, flag: false }), '/api/items/0/false');
  assert.equal(
    browserApiPath('/api/search', null, {
      q: '', zero: 0, off: false, skip: undefined, nope: null,
      tags: ['one', 'two'] as unknown as string,
    }),
    '/api/search?q=&zero=0&off=false&tags=one%2Ctwo',
  );
  const repeated = new URLSearchParams([['b', '1'], ['a', '2'], ['b', '3'], ['tag', 'a+b'], ['tag', 'c d'], ['tag', '%2F']]);
  assert.equal(browserApiPath('/api/ordered', undefined, repeated), '/api/ordered?b=1&a=2&b=3&tag=a%2Bb&tag=c+d&tag=%252F');
  assert.equal(browserApiPath('/api/empty', null, new URLSearchParams()), '/api/empty');
  assert.equal(browserApiPath('/api/empty', null, { a: undefined, b: null }), '/api/empty');

  // Strict rejections: missing, prototype keys, empty, dot segments, malformed patterns, raw query strings.
  for (const bad of [
    () => browserApiPath('api/topics/:id', { id: 'a' }),
    () => browserApiPath('//evil.test/api/topics/:id', { id: 'a' }),
    () => browserApiPath('/api/topics/:id?x=1', { id: 'a' }),
    () => browserApiPath('/api/topics/:id#frag', { id: 'a' }),
    () => browserApiPath('/api/topics\\:id', { id: 'a' }),
    () => browserApiPath('/api/topics/:/draft', {}),
    () => browserApiPath('/api/topics/:id/draft'),
    () => browserApiPath('/api/topics/:id/draft', {}),
    () => browserApiPath('/api/topics/:toString/draft', {}),
    () => browserApiPath('/api/topics/:constructor/draft', {}),
    () => browserApiPath('/api/topics/:id/draft', { id: '' }),
    () => browserApiPath('/api/topics/:id/draft', { id: '.' }),
    () => browserApiPath('/api/topics/:id/draft', { id: '..' }),
    () => browserApiPath('/api/topics/:id/draft', { id: null as unknown as string }),
    () => browserApiPath('/api/topics/:id/draft', { id: undefined as unknown as string }),
    () => browserApiPath('/api/topics', 'not-an-object' as unknown as Record<string, string>),
    () => browserApiPath('/api/topics', null, 'raw=1' as unknown as Record<string, string>),
  ]) {
    assert.throws(bad, TypeError);
  }
});

test('AST static guardrail catches direct, template, and aliased /api/ or /p/ path concatenations and passes on the repo', () => {
  // Self-test: verify the scanner catches every forbidden shape.
  const badSamples: Record<string, string> = {
    'direct.js': `hlFetch('GET', '/api/topics/' + id + '/draft');`,
    'encoded-manual.js': `fetch('/api/topics/' + encodeURIComponent(id) + '/draft');`,
    'template.ts': 'const p = `/api/topics/${turn.topicId}/stop`;',
    'query-concat.js': `ui.request('GET', '/api/plans?topic=' + encodeURIComponent(id));`,
    'alias-base.js': `const base = webApiPath('/api/topics/:id', { id }); hlFetch('POST', base + '/messages/' + mid);`,
    'alias-fn.js': `const notes = (id) => ui.apiPath('/api/topics/:id/annotations', { id }); ui.request('DELETE', notes(id) + '/' + note);`,
    'owner-avatar.ts': `const avatarPath = '/api/owner/avatar/' + picture.file;`,
    'mount-raw.ts': 'const url = `/p/${topicId}/${root}/${path}`;',
  };
  const selfHits = scanApiPathViolations(badSamples);
  assert.deepEqual(
    new Set(selfHits.map((v) => v.file)),
    new Set(Object.keys(badSamples)),
    `AST scanner missed a forbidden pattern: ${JSON.stringify(selfHits)}`,
  );

  // Clean samples must produce zero violations.
  assert.deepEqual(scanApiPathViolations({
    'clean.js': `
      const u1 = webApiPath('/api/topics/:id/messages', { id: t.id }, { thread: k, summary: true });
      const u2 = ui.apiPath('/api/cards/:id/image/:opt', { id: m.id, opt: o.id });
      const u3 = apiPath('/api/topics/:id/stop', { id: turn.topicId });
      hlFetch('GET', '/api/plugins');
    `,
  }), []);

  // Scan the real repository with explicit, narrow, review-approved exceptions only.
  const repoFiles: Record<string, string> = {};
  const patterns = [
    'console/app/**/*.js',
    'console/pdl/**/*.js',
    'src/plugins/*/console/**/*.{js,mjs}',
    'src/plugins/*/web/**/*.{js,mjs}',
    'src/core/**/*.ts',
    'src/plugins/**/*.ts',
  ];
  for (const pattern of patterns) {
    for (const rel of globSync(pattern, { cwd: ROOT })) {
      const normalized = rel.split('\\').join('/');
      repoFiles[normalized] = read(normalized);
    }
  }
  repoFiles['src/plugins/works/web/view.html#<script>'] = extractInlineScripts(read('src/plugins/works/web/view.html'));

  const allowlist = new Map<string, readonly RegExp[]>([
    // HTTP route pattern registration (not a runtime request URL).
    ['src/core/topic-ops.ts', [/^`\/api\/topics\/:id\/\$\{name\}`$/]],
    // Prefix check matching declared plugin route patterns.
    ['src/core/config.ts', [/^`\/api\/plugins\/\$\{id\}\/`$/]],
    // External third-party upstream Kimi API, not a Hostlet route.
    ['src/plugins/adapter-kimi/quota.ts', [/^`\/api\/v1\/\$\{path\}`$/]],
    // Multi-segment static file preview tail encoded per segment via encodedPath().
    ['src/plugins/works/resource.ts', [/^`\$\{apiPath\('\/p\/:topicId\/:root', \{ topicId, root: root\.root \}\)\}\/\$\{encodedPath\(path\)\}`$/]],
    // Already-validated raw suffix on static /p/ mount forwarded to preview bridge.
    ['src/plugins/works/project.ts', [/^'\/p\/' \+ suffix$/]],
  ]);

  const violations = scanApiPathViolations(repoFiles, allowlist);
  assert.deepEqual(
    violations,
    [],
    `Found forbidden API/mount path concatenations:\n${violations.map((v) => `  ${v.file}:${v.line}: ${v.snippet}`).join('\n')}`,
  );
});

test('previewFile encodes topicId and root once while preserving multi-segment file path through webFileMount', () => {
  const farTopic = 'share:alice/topic/top_x';
  const farRoot = { root: 'share:alice/ref/ref_r', name: 'ref', dir: '/tmp/unused' };
  const nestedFile = '一级/文 %2F +#?.html';

  const mounted = previewFile(farTopic, farRoot, nestedFile);
  assert.equal(
    mounted,
    '/p/share%3Aalice%2Ftopic%2Ftop_x/share%3Aalice%2Fref%2Fref_r/%E4%B8%80%E7%BA%A7/%E6%96%87%20%252F%20%2B%23%3F.html',
  );

  // Run the real webFileMount from console/pdl/platform/web-links.js against the produced URL.
  const ctx = createContext({ window: {}, location: { origin: 'http://localhost:4170', hostname: 'localhost' }, URL });
  ctx.window.top = ctx.window;
  new Script(read('console/pdl/platform/web-links.js'), { filename: 'web-links.js' }).runInContext(ctx);
  const parsed = new Script(`webFileMount(${JSON.stringify(mounted)})`).runInContext(ctx);
  assert.equal(parsed.topicId, farTopic);
  assert.equal(parsed.resource, 'share:alice/ref/ref_r/%E4%B8%80%E7%BA%A7/%E6%96%87%20%252F%20%2B%23%3F.html');
  // Relative image path resolves inside the same nested directory `一级/`.
  const sibling = new URL('img.png', parsed.url);
  assert.equal(sibling.pathname, '/p/share%3Aalice%2Ftopic%2Ftop_x/share%3Aalice%2Fref%2Fref_r/%E4%B8%80%E7%BA%A7/img.png');
});

test('platform start phase loads /sdk-browser/api-path.mjs strictly before theme and data reads', async () => {
  const order: string[] = [];
  const ctx = createContext({
    console,
    setTimeout,
    clearTimeout,
    setInterval() {},
    clearInterval() {},
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
    location: { origin: 'http://localhost:4170', hostname: 'localhost' },
    URL,
    URLSearchParams,
    localStorage: { getItem: () => null, setItem() {} },
    document: { getElementById: () => null, addEventListener() {}, querySelector: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} },
  });
  ctx.window.top = ctx.window;
  new Script(read('console/pdl/engine/core.js'), { filename: 'core.js' }).runInContext(ctx);
  new Script(read('console/pdl/platform/web-links.js'), { filename: 'web-links.js' }).runInContext(ctx);

  // Before platform runs, webApiPath refuses to run uninitialized.
  assert.throws(() => new Script(`webApiPath('/api/topics/:id', { id: 'a' })`).runInContext(ctx), /not loaded/);

  // Replace platform loader with an async mock mirroring import('/sdk-browser/api-path.mjs') and register theme/data hooks.
  ctx.__order = order;
  ctx.__realApiPath = browserApiPath;
  await new Script(`
    START.platform.length = 0;
    onStart('platform', async function () {
      await new Promise(function (r) { setTimeout(r, 10); });
      webSetApiPath(__realApiPath);
      __order.push('platform');
    }, { required: true });
    onStart('theme', function () {
      __order.push('theme:' + webApiPath('/api/console/theme-packs/:id', { id: 'pack/1' }));
    }, { required: true });
    onStart('data', function () {
      __order.push('data:' + webApiPath('/api/topics/:id/state', { id: 'share:alice/topic/top_1' }));
    }, { required: true });
    pdlStart();
  `).runInContext(ctx);

  assert.deepEqual(order, [
    'platform',
    'theme:/api/console/theme-packs/pack%2F1',
    'data:/api/topics/share%3Aalice%2Ftopic%2Ftop_1/state',
  ]);
});

test('end-to-end: remote topic URI and nested special-char filename across routing, upload, SSE, and /p/ preview', async (ctx) => {
  let pluginCtx: Ctx | undefined;
  const sharePlugin: Plugin = { name: 'share-test', start(started) { pluginCtx = started; } };
  const t = await testHost(undefined, [sharePlugin]);
  ctx.after(() => t.close());

  // 1. Windows forbids '?' on disk. Keep it in the remote preview on every platform.
  const local = t.topics.create({ title: 'Local Special' });
  const nestedRel = 'artifacts/一级/文 %2F +#?.html';
  const localRel = process.platform === 'win32' ? nestedRel.replace('?', '&') : nestedRel;
  const diskFile = join(local.dir, localRel);
  mkdirSync(dirname(diskFile), { recursive: true });
  writeFileSync(diskFile, '<h1>ok-nested</h1>', 'utf8');

  const localPreview = previewFile(local.id, { root: '0', name: '主题目录', dir: local.dir }, localRel);
  const previewRes = await fetch(t.host.url + localPreview);
  assert.equal(previewRes.status, 200);
  const previewHtml = await previewRes.text();
  assert.match(previewHtml, /<h1>ok-nested<\/h1>/);

  const contentRes = await fetch(t.host.url + coreApiPath('/api/topics/:id/works/content', { id: local.id }, {
    resource: topicPathResource(local.id, localRel),
  }));
  assert.equal(contentRes.status, 200);
  assert.equal(await contentRes.text(), '<h1>ok-nested</h1>');

  // Malformed percent-encoding in /p/ is refused (403), never 500.
  assert.equal((await fetch(t.host.url + '/p/%ZZ/0/artifacts/a.html')).status, 403);

  // 2. Remote topic URI (`share:alice/topic/top_x`) end-to-end: stop, upload, /p/ preview, and SSE subscription.
  const farId = 'share:alice/topic/top_x';
  const calls: Array<{ topicId: string; op: string; args: Record<string, unknown> }> = [];
  const uploads: Array<{ topicId: string; name: string; bytes: string }> = [];
  const relayedFiles: string[] = [];

  pluginCtx!.get('topics').attach({ id: farId, title: 'Remote Topic' });
  const resolver: Resolver = {
    allowed: () => ['channel.stop', 'messages.upload', 'channel.messages'],
    async invoke(topicId, op, args) {
      calls.push({ topicId, op, args });
      return { ok: true, forwarded: op };
    },
    upload(topicId, name, bytes) {
      uploads.push({ topicId, name, bytes: Buffer.from(bytes).toString('utf8') });
      return { path: 'attachments/' + name, name, size: bytes.length };
    },
    async content(_topicId, path) {
      relayedFiles.push(path);
      return { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' }, body: Readable.from(['<p>remote-nested</p>']) };
    },
  };
  const registered = pluginCtx!.get('entry').resolver('share', resolver);
  // Disposer runs before t.close() tears down runtime services (node:test after hooks run FIFO).
  try {
    // 2a. Remote stop (same URL restart.ts now emits via apiPath) & remote channel.messages forwarding
    const stopUrl = coreApiPath('/api/topics/:id/stop', { id: farId });
    assert.equal(stopUrl, '/api/topics/share%3Aalice%2Ftopic%2Ftop_x/stop');
    const stopRes = await fetch(t.host.url + stopUrl, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    assert.equal(stopRes.status, 200);
    assert.equal((await fetch(t.host.url + `/api/topics/${farId}/stop`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 404, 'unencoded remote topicId 404s');

    const msgUrl = coreApiPath('/api/topics/:id/messages', { id: farId }, { thread: 'msg_head', from: 1, before: 10, limit: 5, summary: true });
    const msgRes = await fetch(t.host.url + msgUrl);
    assert.equal(msgRes.status, 200);
    assert.equal(calls.at(-1)?.op, 'channel.messages');
    assert.equal(calls.at(-1)?.topicId, farId);
    assert.equal(calls.at(-1)?.args.id, farId);
    assert.equal(calls.at(-1)?.args.thread, 'msg_head');

    // 2b. Remote binary attachment upload (preserves application/octet-stream + ?name= query)
    const uploadName = '图 %2F +#?.png';
    const uploadUrl = coreApiPath('/api/topics/:id/attachments', { id: farId }, { name: uploadName });
    const uploadRes = await fetch(t.host.url + uploadUrl, {
      method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from('PNGDATA'),
    });
    assert.equal(uploadRes.status, 200);
    assert.deepEqual(uploads, [{ topicId: farId, name: uploadName, bytes: 'PNGDATA' }]);

    // 2c. Remote /p/ preview with nested special-char filename
    const farPreview = previewFile(farId, { root: '0', name: '主题目录', dir: '' }, nestedRel);
    assert.match(farPreview, /%252F%20%2B%23%3F\.html$/);
    const farPreviewRes = await fetch(t.host.url + farPreview);
    assert.equal(farPreviewRes.status, 200);
    assert.equal(await farPreviewRes.text(), '<p>remote-nested</p>');
    assert.equal(relayedFiles.at(-1), farPreview);

    // 2d. SSE /api/events subscription using apiPath preserves push delivery
    const sseAbort = new AbortController();
    const sseRes = await fetch(t.host.url + coreApiPath('/api/events', null, { events: 'messages', topics: farId }), {
      signal: sseAbort.signal,
    });
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = sseRes.body!.getReader();
    const firstChunk = await reader.read();
    assert.match(Buffer.from(firstChunk.value!).toString('utf8'), /event:\s*push\.connected/);
    sseAbort.abort();
  } finally {
    registered.dispose();
  }
});

test('regression: the 4 previously unencoded topicId call sites encode remote URIs properly', async () => {
  const farId = 'share:alice/topic/top_x';
  const encodedFar = encodeURIComponent(farId);
  const fetched: Array<[string, string]> = [];

  const scriptPaths = [
    'console/pdl/engine/i18n.js',
    'console/pdl/engine/core.js',
    'console/pdl/engine/proj.js',
    'console/pdl/engine/frame.js',
    'console/pdl/engine/units.js',
    'console/pdl/engine/pdl-view.js',
    'console/pdl/engine/pdl.js',
    'console/pdl/engine/tree.js',
    'console/pdl/platform/web-links.js',
    'console/pdl/library/markdown-text.js',
    'console/app/views.js',
    'console/app/api.js',
    'console/app/topic-status.js',
    'console/app/topic-nav.js',
    'console/app/plugins.js',
    'console/app/pages/messages.js',
    'console/app/pages/topic-settings.js',
  ];
  const ctx = createContext({
    console,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    requestAnimationFrame() {},
    navigator: { platform: 'MacIntel', userAgent: '' },
    location: { hash: '', origin: 'http://localhost:4170', hostname: 'localhost' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { visibilityState: 'visible', body: { classList: { toggle() {} } }, addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    MutationObserver: class { observe() {} },
    ResizeObserver: class {},
    history: { replaceState() {} },
    sharedApiPath: browserApiPath,
    fetched,
  });
  ctx.window.top = ctx.window;
  for (const rel of scriptPaths) {
    new Script(read(rel), { filename: rel }).runInContext(ctx);
  }
  await new Script(`(async () => {
    webSetApiPath(sharedApiPath);
    hlFetch = async function (method, path) {
      fetched.push([method, path]);
      return [];
    };
    hlSubscribe = () => Promise.resolve();
    render = () => {};

    // 1. console/app/api.js: hlRecheckFloorPages
    const topic = {
      id: ${JSON.stringify(farId)},
      messages: [
        { id: 'msg_head', seq: 10 },
        { id: 'msg_old_reply', seq: 11, thread: 'msg_head', floorEarlier: 0 },
      ],
    };
    const state = {
      through: 20,
      messages: [
        { id: 'msg_head', seq: 10 },
        { id: 'msg_new_reply', seq: 15, thread: 'msg_head', floorEarlier: 1 },
      ],
    };
    await hlRecheckFloorPages(topic, state, 1, new AbortController().signal);

    // 2. console/app/pages/messages.js: A.hlRetryDelivery
    await A.hlRetryDelivery({ id: ${JSON.stringify(farId)}, mid: 'msg/1#a' });

    // 3. console/app/pages/topic-settings.js: hlTsOptionsRead
    HL.topics.set(${JSON.stringify(farId)}, { id: ${JSON.stringify(farId)}, title: 'Far', parentId: 'root', tags: [], members: [], routing: { mode: 'recent' } });
    S.dialog = { kind: 'hlTopicSet' };
    const tsState = HU.topicSet = {
      id: ${JSON.stringify(farId)}, title: 'Far', parentId: 'root', tags: '', members: [],
      routingMode: 'recent', routingTarget: '', visibility: 'all', request: 0, groups: [], conflicts: [], optionsError: '',
    };
    await hlTsOptionsRead(tsState);
  })()`).runInContext(ctx);

  assert.deepEqual(JSON.parse(JSON.stringify(fetched)), [
    ['GET', `/api/topics/${encodedFar}/messages?thread=msg_head&from=11&before=12&limit=1&summary=true`],
    ['POST', `/api/topics/${encodedFar}/messages/msg%2F1%23a/retry`],
    ['GET', `/api/topics/${encodedFar}/ops`],
    ['POST', `/api/topics/${encodedFar}/options`],
  ]);
});

test('regression: declarative plugCall query serialization stays consistent with httpArgs, queryScope, and plugPushed', async () => {
  const ctx = createContext({
    console,
    URL,
    URLSearchParams,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    requestAnimationFrame() {},
    navigator: { platform: 'MacIntel', userAgent: '' },
    location: { hash: '', origin: 'http://localhost:4170', hostname: 'localhost' },
    localStorage: { getItem: () => null, setItem() {}, removeItem() {} },
    document: { visibilityState: 'visible', body: { classList: { toggle() {} } }, addEventListener() {}, getElementById: () => null, querySelector: () => null, querySelectorAll: () => [] },
    window: { addEventListener() {} },
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    MutationObserver: class { observe() {} },
    ResizeObserver: class {},
    history: { replaceState() {} },
    sharedApiPath: browserApiPath,
  });
  ctx.window.top = ctx.window;
  for (const rel of [
    'console/pdl/engine/i18n.js',
    'console/pdl/engine/core.js',
    'console/pdl/engine/proj.js',
    'console/pdl/engine/frame.js',
    'console/pdl/engine/units.js',
    'console/pdl/engine/pdl-view.js',
    'console/pdl/engine/pdl.js',
    'console/pdl/engine/tree.js',
    'console/pdl/platform/web-links.js',
    'console/pdl/library/markdown-text.js',
    'console/app/views.js',
    'console/app/api.js',
    'console/app/topic-status.js',
    'console/app/topic-nav.js',
    'console/app/plugins.js',
  ]) {
    new Script(read(rel), { filename: rel }).runInContext(ctx);
  }

  const input = {
    tags: ['one', 'two'],
    topic: 'share:alice/topic/top_x',
    blank: '',
    count: 0,
    archived: false,
    omitted: undefined,
  };
  ctx.__input = input;
  const result = await new Script(`(async () => {
    webSetApiPath(sharedApiPath);
    const seen = [];
    hlFetch = async function (method, path) {
      seen.push({ method, path });
      return { rev: 1, rows: ['initial'] };
    };
    render = () => {};
    const query = plugParams({
      tags: '@tags',
      topic: '@topic',
      blank: '@blank',
      count: '@count',
      archived: '@archived',
      omitted: '@omitted',
    }, {}, __input);
    const read = {
      key: 'fixture:list',
      plugin: 'fixture',
      request: { path: 'list', pushed: 'fixture.list' },
      query,
      topicId: '',
    };
    await plugRead(read);
    return {
      path: seen[0].path,
      clientScope: plugScope(query),
      initialValue: read.value,
      applyPush: (change) => ({ matched: plugPushed(read, change), value: read.value }),
    };
  })()`).runInContext(ctx) as {
    path: string;
    clientScope: string;
    initialValue: { rev: number; rows: string[] };
    applyPush: (change: { op: string; scope: string; items: unknown[] }) => { matched: boolean; value: { rev: number; rows: string[] } };
  };

  const url = new URL(result.path, 'http://localhost');
  assert.equal(url.pathname, '/api/plugins/fixture/list');
  const decoded = httpArgs(object({
    tags: { type: 'string' },
    topic: { type: 'string' },
    blank: { type: 'string' },
    count: { type: 'integer' },
    archived: { type: 'boolean' },
  }), {}, url.searchParams, undefined);
  assert.deepEqual(decoded, {
    tags: 'one,two',
    topic: 'share:alice/topic/top_x',
    blank: '',
    count: 0,
    archived: false,
  });

  const hostScope = queryScope(decoded);
  assert.equal(result.clientScope, hostScope);
  assert.equal(hostScope, 'archived=false&count=0&tags=one%2Ctwo&topic=share%3Aalice%2Ftopic%2Ftop_x');

  const pushed = result.applyPush({ op: 'replace', scope: hostScope, items: [{ rev: 2, rows: ['pushed'] }] });
  assert.equal(pushed.matched, true);
  assert.deepEqual(JSON.parse(JSON.stringify(pushed.value)), { rev: 2, rows: ['pushed'] });
});

test('regression: restart stalled-turn stop button encodes remote topicId and stops the live turn', async (ctx) => {
  const prevSupervised = process.env.HOSTLET_SUPERVISED;
  process.env.HOSTLET_SUPERVISED = '1';
  ctx.after(() => {
    if (prevSupervised === undefined) delete process.env.HOSTLET_SUPERVISED;
    else process.env.HOSTLET_SUPERVISED = prevSupervised;
  });

  let pluginCtx: Ctx | undefined;
  const sharePlugin: Plugin = { name: 'share-restart-test', start(started) { pluginCtx = started; } };
  const t = await testHost(undefined, [sharePlugin]);
  ctx.after(() => t.close());
  delete t.host.home.codeCommit;
  t.host.runtime._listen('host.restart', () => {});

  const farId = 'share:alice/topic/top_stall';
  const worker = t.members.save({ name: 'Worker', handle: 'worker', adapter: 'plain' });
  pluginCtx!.get('topics').attach({ id: farId, title: 'Remote Stall', members: [worker.id] });
  const { turnId } = t.a2a.runTurn({ topicId: farId, memberId: worker.id, text: async () => '!slow 10000\n!say NO_REPLY' });
  await until(() => t.a2a.live(farId).length === 1, 'remote turn starts');

  writePluginSettings(t.home, 'ops', { waitMinutes: 0.005 });
  const enqueue = await fetch(`${t.host.url}/api/host/restart`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ check: false }),
  });
  assert.equal(enqueue.status, 200);
  const choose = await fetch(`${t.host.url}/api/host/restart/choose`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ choice: 'now' }),
  });
  assert.equal(choose.status, 200);

  const notices = t.host.runtime.get('notices');
  await until(() => notices.list().some((n) => n.text.includes('仍暂停开新回合')), 'stalled restart hold times out');
  const res = await fetch(`${t.host.url}/api/host/restart`);
  const body = await res.json() as { waiting?: { phase?: string; detail?: { actions?: Array<{ method: string; path: string; body?: Record<string, unknown> }> } } };
  assert.equal(body.waiting?.phase, 'stalled');
  const stopAction = body.waiting?.detail?.actions?.find((a) => a.body?.turnId === turnId);
  assert.ok(stopAction, 'stalled restart exposes stop action for remote turn');
  assert.equal(stopAction.path, `/api/topics/${encodeURIComponent(farId)}/stop`);
  const stopped = await fetch(t.host.url + stopAction.path, {
    method: stopAction.method,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(stopAction.body),
  });
  assert.equal(stopped.status, 200);
  await until(() => t.a2a.live(farId).length === 0, 'stalled remote turn stops via encoded action.path');
});
