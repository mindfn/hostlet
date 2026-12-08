import { readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO = 'mindfn/hostlet';
const NPM_PACKAGE = 'hostlet';
const defaultSiteDir = fileURLToPath(new URL('../site', import.meta.url));
const defaultCuratedPath = fileURLToPath(new URL('../docs/release-notes.json', import.meta.url));

function fallbackSummary(body) {
  const lines = String(body || '')
    .split(/\r?\n/)
    .map((line) => line.replace(/^#+\s*/, '').replace(/^[-*]\s+/, '').trim())
    .filter((line) => line && !/^Full Changelog:/i.test(line) && !/^What's Changed$/i.test(line));
  return lines.slice(0, 3);
}

async function readCuratedByTag(curatedPath) {
  try {
    const raw = JSON.parse(await readFile(curatedPath, 'utf8'));
    return new Map(
      (Array.isArray(raw?.releases) ? raw.releases : [])
        .filter((item) => typeof item?.tag === 'string' && item.tag.trim())
        .map((item) => [item.tag.trim(), item]),
    );
  } catch (err) {
    if (err && err.code === 'ENOENT') return new Map();
    throw err;
  }
}

export async function syncReleases({
  curatedPath = defaultCuratedPath,
  outputPath = join(defaultSiteDir, 'releases.json'),
  githubReleasesUrl = `https://api.github.com/repos/${REPO}/releases?per_page=30`,
  npmRegistryUrl = `https://registry.npmjs.org/${NPM_PACKAGE}`,
  token = process.env.GH_TOKEN,
  fetchImpl = fetch,
} = {}) {
  const curatedByTag = await readCuratedByTag(curatedPath);

  const ghRes = await fetchImpl(githubReleasesUrl, {
    headers: {
      accept: 'application/vnd.github+json',
      ...(token ? { authorization: 'Bearer ' + token } : {}),
    },
    signal: AbortSignal.timeout(20_000),
  });

  if (ghRes.status === 404) {
    const empty = { latest: null, releases: [] };
    await writeFile(outputPath, JSON.stringify(empty, null, 2) + '\n');
    return empty;
  }
  if (!ghRes.ok) {
    throw new Error(`Reading hostlet releases failed: HTTP ${ghRes.status}`);
  }

  const ghBody = await ghRes.json();
  const published = (Array.isArray(ghBody) ? ghBody : [])
    .filter((rel) => !rel.draft && typeof rel.tag_name === 'string' && rel.tag_name.trim());

  if (published.length === 0) {
    const empty = { latest: null, releases: [] };
    await writeFile(outputPath, JSON.stringify(empty, null, 2) + '\n');
    return empty;
  }

  const npmRes = await fetchImpl(npmRegistryUrl, {
    headers: { accept: 'application/vnd.npm.install-v1+json' },
    signal: AbortSignal.timeout(20_000),
  });

  if (npmRes.status === 404) {
    const empty = { latest: null, releases: [] };
    await writeFile(outputPath, JSON.stringify(empty, null, 2) + '\n');
    return empty;
  }
  if (!npmRes.ok) {
    throw new Error(`Reading npm package metadata failed: HTTP ${npmRes.status}`);
  }

  const npmDoc = await npmRes.json();
  const npmVersions = (npmDoc && typeof npmDoc.versions === 'object' && npmDoc.versions !== null)
    ? npmDoc.versions
    : {};
  const npmDistLatest = typeof npmDoc?.['dist-tags']?.latest === 'string'
    ? npmDoc['dist-tags'].latest.trim()
    : '';

  const merged = [];
  for (const rel of published) {
    const tag = rel.tag_name.trim();
    const version = tag.replace(/^v/, '');
    if (!Object.hasOwn(npmVersions, version)) continue;

    const date = typeof rel.published_at === 'string' ? rel.published_at.slice(0, 10) : '';
    const url = typeof rel.html_url === 'string'
      ? rel.html_url
      : `https://github.com/${REPO}/releases/tag/${encodeURIComponent(tag)}`;
    const npmUrl = `https://www.npmjs.com/package/${NPM_PACKAGE}/v/${encodeURIComponent(version)}`;
    const curated = curatedByTag.get(tag);

    if (curated) {
      merged.push({
        ...curated,
        version,
        tag,
        date: date || curated.date || '',
        url,
        npmUrl: curated.npmUrl || npmUrl,
      });
      continue;
    }

    const bullets = fallbackSummary(rel.body);
    const heading = (typeof rel.name === 'string' && rel.name.trim()) ? rel.name.trim() : `Hostlet ${tag}`;
    merged.push({
      version,
      tag,
      date,
      url,
      npmUrl,
      title: { en: heading, zh: heading },
      summary: {
        en: bullets[0] || `Published ${tag} on GitHub Releases and npm.`,
        zh: bullets[0] || `已在 GitHub Releases 与 npm 发布 ${tag}。`,
      },
      highlights: {
        en: bullets,
        zh: bullets,
      },
    });
  }

  if (npmDistLatest) {
    const idx = merged.findIndex((item) => item.version === npmDistLatest);
    if (idx > 0) {
      const [item] = merged.splice(idx, 1);
      merged.unshift(item);
    }
  }

  const result = {
    latest: merged[0]?.version ?? null,
    releases: merged,
  };
  await writeFile(outputPath, JSON.stringify(result, null, 2) + '\n');
  return result;
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const result = await syncReleases();
  if (result.releases.length === 0) {
    console.log('No verified public releases on both GitHub Releases and npm. Wrote empty site/releases.json.');
  } else {
    console.log(`Synced ${result.releases.length} verified public releases (latest: ${result.latest}).`);
  }
}
