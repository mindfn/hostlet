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

  for (const rawLine of match[1]!.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    const linkMatch = LINK_RE.exec(line);
    if (linkMatch) {
      const full = resolveContained(consoleDir, realRoot, linkMatch[1]!);
      if (!full) return null;
      cssPaths.push({ web: linkMatch[1]!, full });
      continue;
    }
    const scriptMatch = SCRIPT_RE.exec(line);
    if (scriptMatch) {
      const full = resolveContained(consoleDir, realRoot, scriptMatch[1]!);
      if (!full) return null;
      jsPaths.push({ web: scriptMatch[1]!, full });
      continue;
    }
    // Fail closed to original HTML order if any entry cannot be safely bundled without reordering.
    return null;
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

/** Negotiate br / gzip / identity per RFC 9110 §12.5.3; returns null when all encodings are unacceptable (406). */
export function negotiateEncoding(header: string | undefined): 'br' | 'gzip' | 'identity' | null {
  if (!header || !header.trim()) return 'identity';
  const weights = new Map<string, number>();
  for (const rawPart of header.split(',')) {
    const trimmed = rawPart.trim();
    if (!trimmed) continue;
    const [rawName, ...params] = trimmed.split(';');
    const name = rawName?.trim().toLowerCase();
    if (!name) continue;
    let q = 1;
    const qParam = params.map((p) => p.trim().toLowerCase()).find((p) => p.startsWith('q='));
    if (qParam !== undefined) {
      const val = qParam.slice(2);
      if (!/^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(val)) continue;
      q = Number(val);
    }
    const prev = weights.get(name);
    weights.set(name, prev === undefined ? q : Math.max(prev, q));
  }
  const wildcard = weights.get('*');
  const weightOf = (coding: 'br' | 'gzip' | 'identity'): number => {
    const explicit = weights.get(coding);
    if (explicit !== undefined) return explicit;
    if (wildcard !== undefined) return wildcard;
    return coding === 'identity' ? 0.0001 : 0;
  };
  let best: 'br' | 'gzip' | 'identity' | null = null;
  let bestWeight = 0;
  for (const coding of ['br', 'gzip', 'identity'] as const) {
    const w = weightOf(coding);
    if (w > bestWeight) {
      bestWeight = w;
      best = coding;
    }
  }
  return best;
}

function selectEncoding(asset: BundleAsset, acceptEncoding: string | undefined): { body: Buffer; encoding?: 'br' | 'gzip'; etag: string } | null {
  const chosen = negotiateEncoding(acceptEncoding);
  if (!chosen) return null;
  if (chosen === 'br') {
    asset.br ??= brotliCompressSync(asset.raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 5 } });
    return { body: asset.br, encoding: 'br', etag: `"${asset.hash}-br"` };
  }
  if (chosen === 'gzip') {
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

    const selected = selectEncoding(asset, raw.headers['accept-encoding']);
    if (!selected) {
      res.writeHead(406, { 'content-type': 'text/plain; charset=utf-8', 'vary': 'accept-encoding' });
      res.end(headOnly ? undefined : 'Not Acceptable');
      return HANDLED;
    }
    const { body, encoding, etag } = selected;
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
