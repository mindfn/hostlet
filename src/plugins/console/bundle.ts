import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { join, normalize, sep } from 'node:path';
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { HANDLED, HttpError } from 'hostlet/sdk';
import type { Ctx } from 'hostlet/sdk';

const TEMPLATE_RE = /<template\s+id="console-assets">([\s\S]*?)<\/template>/;
const LINK_RE = /^<link\s+rel="stylesheet"\s+href="(\/[^"?#]+)">$/;
const SCRIPT_RE = /^<script\s+src="(\/[^"?#]+)"><\/script>$/;
const ASSET_NAME_RE = /^console\.[0-9a-f]{12}\.(?:css|js)$/;
const MAX_KEPT_ASSETS = 6;

interface BundleAsset {
  file: string;
  hash: string;
  mime: string;
  raw: Buffer;
  gz?: Buffer;
  br?: Buffer;
}

interface BundleSnapshot {
  fingerprint: string;
  indexPath: string;
  cssFiles: string[];
  jsFiles: string[];
  cssAsset: BundleAsset;
  jsAsset: BundleAsset;
  html: Buffer;
}

function resolveContained(root: string, realRoot: string, webPath: string): string | null {
  const rel = normalize(webPath).replace(/^([/\\])+/, '');
  const full = join(root, rel);
  if (!full.startsWith(root + sep)) return null;
  if (!existsSync(full)) return null;
  const stat = statSync(full);
  if (!stat.isFile()) return null;
  if (!realpathSync(full).startsWith(realRoot + sep)) return null;
  return full;
}

function statSignature(files: string[]): string {
  return files.map((file) => {
    const stat = statSync(file);
    return `${stat.mtimeMs}:${stat.size}`;
  }).join('|');
}

function shortHash(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex').slice(0, 12);
}

/** Parse console/index.html's <template id="console-assets"> and build concatenated CSS + JS bundles. */
export function buildConsoleBundle(consoleDir: string): BundleSnapshot | null {
  const indexPath = join(consoleDir, 'index.html');
  if (!existsSync(indexPath)) return null;
  const realRoot = realpathSync(consoleDir);
  const rawHtml = readFileSync(indexPath, 'utf8');
  const match = TEMPLATE_RE.exec(rawHtml);
  if (!match) return null;

  const cssPaths: { web: string; full: string }[] = [];
  const jsPaths: { web: string; full: string }[] = [];
  const extras: string[] = [];

  for (const rawLine of match[1]!.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const linkMatch = LINK_RE.exec(line);
    if (linkMatch) {
      const full = resolveContained(consoleDir, realRoot, linkMatch[1]!);
      if (full) { cssPaths.push({ web: linkMatch[1]!, full }); continue; }
    }
    const scriptMatch = SCRIPT_RE.exec(line);
    if (scriptMatch) {
      const full = resolveContained(consoleDir, realRoot, scriptMatch[1]!);
      if (full) { jsPaths.push({ web: scriptMatch[1]!, full }); continue; }
    }
    extras.push(line);
  }

  if (!cssPaths.length && !jsPaths.length) return null;

  const cssRaw = Buffer.from(
    cssPaths.map(({ web, full }) => `/* ${web} */\n${readFileSync(full, 'utf8')}`).join('\n'),
    'utf8',
  );
  const jsRaw = Buffer.from(
    jsPaths.map(({ web, full }) => `/* ${web} */\n${readFileSync(full, 'utf8')}`).join('\n;\n'),
    'utf8',
  );

  const cssHash = shortHash(cssRaw);
  const jsHash = shortHash(jsRaw);
  const cssFile = `console.${cssHash}.css`;
  const jsFile = `console.${jsHash}.js`;

  const tags: string[] = [];
  if (cssPaths.length) tags.push(`<link rel="stylesheet" href="/assets/${cssFile}">`);
  if (jsPaths.length) tags.push(`<script src="/assets/${jsFile}"></script>`);
  tags.push(...extras);

  const rewritten = rawHtml.slice(0, match.index)
    + `<template id="console-assets">\n${tags.join('\n')}\n</template>`
    + rawHtml.slice(match.index + match[0].length);

  const cssFiles = cssPaths.map((item) => item.full);
  const jsFiles = jsPaths.map((item) => item.full);
  const fingerprint = statSignature([indexPath, ...cssFiles, ...jsFiles]);

  return {
    fingerprint,
    indexPath,
    cssFiles,
    jsFiles,
    cssAsset: { file: cssFile, hash: cssHash, mime: 'text/css; charset=utf-8', raw: cssRaw },
    jsAsset: { file: jsFile, hash: jsHash, mime: 'text/javascript; charset=utf-8', raw: jsRaw },
    html: Buffer.from(rewritten, 'utf8'),
  };
}

function acceptsEncoding(header: string | undefined, encoding: string): boolean {
  if (!header) return false;
  for (const part of header.split(',')) {
    const [rawName, ...params] = part.trim().toLowerCase().split(';');
    if (rawName?.trim() !== encoding) continue;
    const qParam = params.map((p) => p.trim()).find((p) => p.startsWith('q='));
    const q = qParam ? Number(qParam.slice(2)) : 1;
    return Number.isFinite(q) && q > 0;
  }
  return false;
}

function selectEncoding(asset: BundleAsset, acceptEncoding: string | undefined): { body: Buffer; encoding?: 'br' | 'gzip'; etag: string } {
  if (acceptsEncoding(acceptEncoding, 'br')) {
    asset.br ??= brotliCompressSync(asset.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
    return { body: asset.br, encoding: 'br', etag: `"${asset.hash}-br"` };
  }
  if (acceptsEncoding(acceptEncoding, 'gzip')) {
    asset.gz ??= gzipSync(asset.raw);
    return { body: asset.gz, encoding: 'gzip', etag: `"${asset.hash}-gz"` };
  }
  return { body: asset.raw, etag: `"${asset.hash}"` };
}

function matchesEtag(ifNoneMatch: string | undefined, etag: string): boolean {
  if (!ifNoneMatch) return false;
  if (ifNoneMatch.trim() === '*') return true;
  return ifNoneMatch.split(',').some((tag) => tag.trim().replace(/^W\//, '') === etag);
}

/**
 * Serve the console's static CSS/JS inside <template id="console-assets"> as two content-hashed,
 * compressed, privately cacheable bundles while keeping raw files available (and ?raw=1 for debugging).
 */
export function registerConsoleBundles(ctx: Ctx, consoleDir: string): void {
  const indexPath = join(consoleDir, 'index.html');
  if (!existsSync(indexPath)) return;

  let current: BundleSnapshot | null = null;
  const assets = new Map<string, BundleAsset>();

  function remember(asset: BundleAsset): void {
    assets.delete(asset.file);
    assets.set(asset.file, asset);
    while (assets.size > MAX_KEPT_ASSETS) {
      const oldest = assets.keys().next().value;
      if (oldest) assets.delete(oldest);
    }
  }

  function snapshot(): BundleSnapshot | null {
    if (current) {
      try {
        const nextSig = statSignature([current.indexPath, ...current.cssFiles, ...current.jsFiles]);
        if (nextSig === current.fingerprint) return current;
      } catch {
        // A file was removed or replaced; fall through to rebuild.
      }
    }
    const built = buildConsoleBundle(consoleDir);
    current = built;
    if (built) {
      remember(built.cssAsset);
      remember(built.jsAsset);
    }
    return current;
  }

  function serveIndex(query: URLSearchParams, res: ServerResponse, headOnly: boolean): typeof HANDLED {
    // Keep upstream gateway's no-store on remote origins; use no-cache on direct local access.
    const cacheControl = res.getHeader('cache-control') ? String(res.getHeader('cache-control')) : 'no-cache';
    const body = query.get('raw') === '1' ? readFileSync(indexPath) : (snapshot()?.html ?? readFileSync(indexPath));
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': cacheControl,
      'content-length': String(body.length),
    });
    res.end(headOnly ? undefined : body);
    return HANDLED;
  }

  function serveAsset(file: string, raw: IncomingMessage, res: ServerResponse, headOnly: boolean): typeof HANDLED {
    if (!ASSET_NAME_RE.test(file)) throw new HttpError(404, 'not found');
    let asset = assets.get(file);
    if (!asset) {
      snapshot();
      asset = assets.get(file);
    }
    if (!asset) throw new HttpError(404, '资源已更新，请刷新页面');

    const { body, encoding, etag } = selectEncoding(asset, raw.headers['accept-encoding']);
    const headers: Record<string, string> = {
      'content-type': asset.mime,
      'cache-control': 'private, max-age=31536000, immutable',
      'etag': etag,
      'vary': 'accept-encoding',
      'x-content-type-options': 'nosniff',
      ...(encoding ? { 'content-encoding': encoding } : {}),
    };
    if (matchesEtag(raw.headers['if-none-match'], etag)) {
      res.writeHead(304, headers).end();
      return HANDLED;
    }
    res.writeHead(200, { ...headers, 'content-length': String(body.length) });
    res.end(headOnly ? undefined : body);
    return HANDLED;
  }

  const entry = ctx.get('entry');
  ctx.effect(entry.route('GET', '/', ({ query, res }) => serveIndex(query, res, false)));
  ctx.effect(entry.route('HEAD', '/', ({ query, res }) => serveIndex(query, res, true)));
  ctx.effect(entry.route('GET', '/index.html', ({ query, res }) => serveIndex(query, res, false)));
  ctx.effect(entry.route('HEAD', '/index.html', ({ query, res }) => serveIndex(query, res, true)));
  ctx.effect(entry.route('GET', '/assets/:file', ({ params, raw, res }) => serveAsset(params.file!, raw, res, false)));
  ctx.effect(entry.route('HEAD', '/assets/:file', ({ params, raw, res }) => serveAsset(params.file!, raw, res, true)));
}
