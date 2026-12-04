#!/bin/sh
set -eu

if [ "$#" -gt 1 ]; then
  echo "Usage: sh install.sh [release.tgz | URL | npm-package@version]" >&2
  exit 2
fi
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' || ! command -v npm >/dev/null; then
  echo "Install Node.js 24 or newer with npm from https://nodejs.org first." >&2
  exit 1
fi

source=${1:-}
if [ -z "$source" ]; then
  adjacent=
  case "$0" in
    sh|*/sh|bash|*/bash|dash|*/dash|ash|*/ash|ksh|*/ksh|zsh|*/zsh|-*) ;;
    *)
      if [ -f "$0" ]; then
        adjacent=$(dirname "$0")/hostlet.tgz
      fi
      ;;
  esac
  if [ -n "$adjacent" ] && [ -f "$adjacent" ]; then
    source=$adjacent
  else
    download=$(mktemp -d)
    trap 'rm -rf "$download"' EXIT
    source=$download/hostlet.tgz
    url=https://github.com/mindfn/hostlet/releases/latest/download/hostlet.tgz
    if ! command -v curl >/dev/null || ! curl --fail --silent --show-error --location --proto '=https' --output "$source" "$url"; then
      if ! command -v gh >/dev/null; then
        echo "Could not download $url. Pass a local archive or use gh with repository read access." >&2
        exit 1
      fi
      gh release download --repo mindfn/hostlet --pattern hostlet.tgz --dir "$download" --clobber
    fi
  fi
fi
npm install --global -- "$source"
echo "Run hostlet, then open http://127.0.0.1:4170 in your browser."
