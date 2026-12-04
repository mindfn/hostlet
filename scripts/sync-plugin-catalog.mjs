import { writeFile } from 'node:fs/promises';

const output = new URL('../site/plugins.json', import.meta.url);
const releases = await fetch('https://api.github.com/repos/mindfn/hostlet-plugins/releases?per_page=30', {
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
  const assets = (await releases.json()).filter((release) => !release.draft).flatMap((release) => release.assets);
  const catalog = assets.find((asset) => asset.name === 'plugins.json');
  if (catalog) {
    const response = await fetch(catalog.browser_download_url, { signal: AbortSignal.timeout(20_000) });
    if (!response.ok) throw new Error(`Downloading the plugin catalog failed: HTTP ${response.status}`);
    const data = await response.json();
    if (!Array.isArray(data?.plugins) || data.plugins.some((plugin) => typeof plugin?.package !== 'string')) {
      throw new Error('The released plugin catalog is invalid');
    }
    await writeFile(output, JSON.stringify(data, null, 2) + '\n');
  }
}
