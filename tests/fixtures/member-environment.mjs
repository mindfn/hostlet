import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const keys = [
  'HOSTLET_MEMBER_ID', 'HOSTLET_MEMBER_HANDLE', 'HOSTLET_MEMBER_NAME',
  'GIT_AUTHOR_NAME', 'GIT_AUTHOR_EMAIL', 'HOSTLET_FIXTURE_ADAPTER',
];
const nested = `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.map((key) => process.env[key] ?? null)))`;
writeFileSync(join(process.env.HOSTLET_FIXTURE_ENV_DIR, `${process.pid}.json`), JSON.stringify({
  args: process.argv.slice(2, 4),
  env: keys.map((key) => process.env[key] ?? null),
  scriptEnv: JSON.parse(execFileSync(process.execPath, ['-e', nested], { encoding: 'utf8' })),
}));
