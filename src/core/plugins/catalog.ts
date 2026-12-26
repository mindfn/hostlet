import { isNpmPackage } from './npm.ts';
import { PLUGIN_ID } from './plugin-manifest.ts';

export interface CatalogEntry {
  package: string;
  id?: string;
  hostlet?: string;
  name?: string;
  description?: string;
  icon?: string;
}

const CATALOG_LIMIT = 1024 * 1024;
const ICON_URL_LIMIT = 512;

function catalogId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return PLUGIN_ID.test(trimmed) ? trimmed : undefined;
}

function catalogIcon(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > ICON_URL_LIMIT) return undefined;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || url.username || url.password) return undefined;
  const normalized = url.toString();
  return normalized.length <= ICON_URL_LIMIT ? normalized : undefined;
}

async function readCatalog(address: string): Promise<CatalogEntry[]> {
  const url = new URL(address);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw new Error('目录源必须是没有内嵌凭据的 HTTP 或 HTTPS 地址');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(10_000), headers: { accept: 'application/json' } });
  if (!response.ok || !response.body) throw new Error(`目录请求失败（HTTP ${response.status}）`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > CATALOG_LIMIT) throw new Error('插件目录超过 1 MiB');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  const data: unknown = JSON.parse(Buffer.concat(chunks, size).toString('utf8'));
  if (!data || typeof data !== 'object' || !('plugins' in data) || !Array.isArray(data.plugins)) {
    throw new Error('需要包含 plugins 列表的 JSON 目录');
  }
  const plugins = new Map<string, CatalogEntry>();
  for (const item of data.plugins) {
    if (!item || !isNpmPackage(item.package) || plugins.has(item.package)) continue;
    const { name, description } = item;
    const hostlet = typeof item.hostlet === 'string' && item.hostlet.trim() ? item.hostlet.trim().slice(0, 256) : undefined;
    const id = catalogId(item.id);
    const icon = catalogIcon(item.icon);
    plugins.set(item.package, {
      package: item.package,
      ...(id ? { id } : {}),
      ...(hostlet ? { hostlet } : {}),
      ...(typeof name === 'string' && name.trim() ? { name: name.trim().slice(0, 160) } : {}),
      ...(typeof description === 'string' && description.trim() ? { description: description.trim().slice(0, 500) } : {}),
      ...(icon ? { icon } : {}),
    });
  }
  return Array.from(plugins.values());
}

export function pluginCatalog(addresses: string[]) {
  return Promise.all(Array.from(new Set(addresses), async (address) => {
    try {
      return { address, plugins: await readCatalog(address) };
    } catch (error) {
      return { address, plugins: [], error: error instanceof Error ? error.message : '目录请求失败' };
    }
  }));
}
