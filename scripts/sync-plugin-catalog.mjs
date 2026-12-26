import { mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ICON_ASSET_NAME = /^icon-[a-z0-9][a-z0-9._-]{0,63}\.(svg|png|webp|jpe?g)$/i;
const ICON_MAX_BYTES = 256 * 1024;
const SITE_ICON_BASE = 'https://hostlet.dev/plugin-icons/';

const siteDir = fileURLToPath(new URL('../site', import.meta.url));
const output = join(siteDir, 'plugins.json');
const iconsDir = join(siteDir, 'plugin-icons');

const releases = await fetch('https://api.github.com/repos/mindfn/Hostlet-plugins/releases?per_page=30', {
  headers: {
    accept: 'application/vnd.github+json',
    ...(process.env.GH_TOKEN ? { authorization: 'Bearer ' + process.env.GH_TOKEN } : {}),
  },
  signal: AbortSignal.timeout(20_000),
});
if (releases.status === 404) {
  console.log('Plugin releases are not public yet. Using the initial catalog.');
} else {
  if (!releases.ok) throw new Error(`Reading plugin releases failed: HTTP ${releases.status}`);
  const published = (await releases.json()).filter((release) => !release.draft);
  const releaseWithCatalog = published.find((release) => Array.isArray(release.assets) && release.assets.some((asset) => asset.name === 'plugins.json'));
  const catalog = releaseWithCatalog?.assets.find((asset) => asset.name === 'plugins.json');
  if (catalog) {
    const response = await fetch(catalog.browser_download_url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`Downloading the plugin catalog failed: HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data?.plugins) || data.plugins.some((plugin) =>
      typeof plugin?.package !== 'string' ||
      (plugin.hostlet !== undefined && (typeof plugin.hostlet !== 'string' || !plugin.hostlet.trim())))) {
      throw new Error('The released plugin catalog is invalid');
    }

    const iconAssetsByUrl = new Map();
    const iconAssetsByName = new Map();
    for (const asset of releaseWithCatalog.assets) {
      if (typeof asset?.name === 'string' && ICON_ASSET_NAME.test(asset.name) && typeof asset.browser_download_url === 'string') {
        iconAssetsByUrl.set(asset.browser_download_url.toLowerCase(), asset);
        iconAssetsByName.set(asset.name.toLowerCase(), asset);
      }
    }

    await rm(iconsDir, { recursive: true, force: true });
    const syncedIcons = new Set();
    for (const plugin of data.plugins) {
      if (typeof plugin.icon !== 'string' || !plugin.icon.trim()) continue;
      let matched = iconAssetsByUrl.get(plugin.icon.trim().toLowerCase());
      if (!matched) {
        try {
          const base = new URL(plugin.icon.trim()).pathname.split('/').pop()?.toLowerCase() || '';
          matched = iconAssetsByName.get(base);
        } catch {
          matched = undefined;
        }
      }
      if (!matched) continue;
      if (!syncedIcons.has(matched.name)) {
        const iconRes = await fetch(matched.browser_download_url, { signal: AbortSignal.timeout(20_000) });
        if (!iconRes.ok) throw new Error(`Downloading plugin icon ${matched.name} failed: HTTP ${iconRes.status}`);
        const buf = Buffer.from(await iconRes.arrayBuffer());
        if (buf.byteLength > ICON_MAX_BYTES) throw new Error(`Plugin icon ${matched.name} exceeds ${ICON_MAX_BYTES} bytes`);
        await mkdir(iconsDir, { recursive: true });
        await writeFile(join(iconsDir, matched.name), buf);
        syncedIcons.add(matched.name);
      }
      plugin.icon = SITE_ICON_BASE + matched.name;
    }

    await writeFile(output, JSON.stringify(data, null, 2) + '\n');
    console.log(`Synced ${data.plugins.length} catalog plugins and ${syncedIcons.size} icons.`);
  }
}
