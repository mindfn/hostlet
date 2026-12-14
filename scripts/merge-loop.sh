#!/usr/bin/env bash
# Test the exact candidate update, then apply it with the member's Hostlet review intent.
set -euo pipefail
script_dir=$(cd -- "$(dirname -- "$0")" && pwd -P)
# The gate helper comes from the software-dev plugin this machine installed, never from the checkout under test.
plugin_dir=${HOSTLET_DEV_PLUGIN:-${HOSTLET_HOME:-$HOME/.hostlet}/plugins/software-dev}
helper="$plugin_dir/scripts/hooks/review-gate.mjs"
if [ ! -f "$helper" ]; then
  echo "本机未安装 software-dev 插件：找不到 ${helper}。可用 HOSTLET_DEV_PLUGIN 指定已安装的插件目录" >&2
  exit 1
fi
if [ "${1:-}" = --apply ]; then
  exec node "$helper" apply "${2:?给出验证生成的文件}"
fi
if [ "${1:-}" = --prepare ]; then shift; fi
repo=$(cd -- "${HOSTLET_REPO:-$script_dir/..}" && pwd -P)
candidate=$(git -C "$repo" rev-parse --verify --end-of-options "${1:?给出候选提交号}^{commit}")
slot_script="$plugin_dir/scripts/dev-slot.mjs"
if [ -z "${HOSTLET_MERGE_LOOP_SLOTTED:-}" ] && [ -f "$slot_script" ]; then
  HOSTLET_MERGE_LOOP_SLOTTED=1 exec node "$slot_script" --label "merge-loop:${candidate:0:8}" -- bash "$0" --prepare "$candidate"
fi
git -C "$repo" fetch --quiet origin main
if ! git -C "$repo" merge-base --is-ancestor refs/remotes/origin/main refs/heads/main; then
  echo '请先同步 origin/main 再验证候选提交' >&2
  exit 1
fi
node "$helper" check "$repo" "$candidate"

scratch=$(mktemp -d "${HOSTLET_REVIEW_TMP:-${TMPDIR:-/tmp}}/hostlet-review.XXXXXX")
checkout="$scratch/checkout"
cleanup() { if [ -e "$checkout/.git" ]; then git -C "$repo" worktree remove --force "$checkout"; fi; }
trap cleanup EXIT
git -C "$repo" worktree add --detach --quiet "$checkout" main
old=$(git -C "$checkout" rev-parse HEAD)
git -C "$checkout" merge --no-edit "$candidate"
next=$(git -C "$checkout" rev-parse HEAD)
node "$helper" check "$repo" "$next" "$old"

node --input-type=module - "$repo" "$checkout" <<'NODE'
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

const [repo, checkout] = process.argv.slice(2).map((path) => resolve(path));
const sourceModules = join(repo, 'node_modules');
const modules = join(checkout, 'node_modules');
mkdirSync(modules, { recursive: true });
if (existsSync(sourceModules)) {
  for (const name of readdirSync(sourceModules)) {
    if (name === '@hostlet') continue;
    const source = join(sourceModules, name);
    const destination = join(modules, name);
    const stat = statSync(source, { throwIfNoEntry: false });
    if (stat?.isDirectory()) symlinkSync(source, destination, 'junction');
    else if (stat?.isFile()) copyFileSync(source, destination);
  }
}

const kit = join(checkout, 'packages', 'adapter-kit');
if (statSync(kit, { throwIfNoEntry: false })?.isDirectory()) {
  const scope = join(modules, '@hostlet');
  mkdirSync(scope);
  symlinkSync(kit, join(scope, 'adapter-kit'), 'junction');
}
NODE

logfile="$scratch/checks.log"
if ! (
  cd "$checkout"
  npm run typecheck && npm test && HOSTLET_PORT=0 node --conditions=source src/main.ts --home "$scratch/check-home" --check
) >"$logfile" 2>&1; then
  tail -40 "$logfile" >&2
  echo "完整验证日志 $logfile" >&2
  exit 1
fi
if [ "$(git -C "$repo" rev-parse refs/heads/main)" != "$old" ]; then
  echo '验证期间 main 已变化，按当前 main 重新验证' >&2
  exit 1
fi
node "$helper" prepare "$repo" "$old" "$next" "$logfile" "$scratch/verified.json"
