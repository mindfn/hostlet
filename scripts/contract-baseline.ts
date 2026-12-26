/**
 * Freeze what this version offers to plugins and pages, for `tests/contract.test.ts` to hold later changes to.
 * Part of the release commit, after the version is raised: `node --conditions=source scripts/contract-baseline.ts`.
 * The breaks registered since the last release are printed for the release notes, and the list starts empty again.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { baselineFile, breaksFile, currentContract, packageVersion, type ReleasedContract } from '../tests/contract.ts';

const release = packageVersion();
const last = existsSync(baselineFile) ? (JSON.parse(readFileSync(baselineFile, 'utf8')) as ReleasedContract).release : undefined;
if (last === release) {
  console.error(`${release} is already frozen. An intended break goes into ${breaksFile} with its reason; the baseline only moves with the version.`);
  process.exit(1);
}
const contract = await currentContract();
/** One line per operation and per list, so that a diff names what changed. */
const lines = (group: object) => Object.entries(group).map(([name, value]) => `  ${JSON.stringify(name)}: ${JSON.stringify(value)}`).join(',\n');
writeFileSync(baselineFile, `{\n"release": ${JSON.stringify(release)},\n${(['exports', 'members', 'ops'] as const).map((key) => `"${key}": {\n${lines(contract[key])}\n}`).join(',\n')}\n}\n`);
if (existsSync(breaksFile)) for (const [what, why] of Object.entries(JSON.parse(readFileSync(breaksFile, 'utf8')))) console.log(`- ${what}: ${why}`);
writeFileSync(breaksFile, '{}\n');
console.log(`Froze ${release}: ${Object.keys(contract.ops).length} operations.`);
