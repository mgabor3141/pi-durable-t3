#!/usr/bin/env bash
# The license of every npm package the bundle carries, for THIRD_PARTY_LICENSES: rolldown marks each module it bundles
# with a `//#region <path>` line, relative to this directory (tsdown runs from it). A bundled package without a license
# file fails the build, so its code is never published without its notice.
#   build/bundled-licenses.sh <bundle.js>
set -euo pipefail
export LC_ALL=C
here="$(cd "$(dirname "$0")" && pwd)"
BUNDLE="${1:?usage: bundled-licenses.sh <bundle.js>}"

regions="$(grep -o '^//#region \.\./node_modules/[^ ]*' "$BUNDLE" || true)"
# pnpm's layout is the one this repository installs with; a module from anywhere else under node_modules would be a
# package this script cannot name.
stray="$(grep -v '^//#region \.\./node_modules/\.pnpm/[^/]*/node_modules/' <<<"$regions" | grep . || true)"
[ -z "$stray" ] || { echo "build: $BUNDLE bundles a module outside pnpm's layout: ${stray%%$'\n'*}" >&2; exit 1; }
packages="$(sed -E 's#^//\#region \.\./(node_modules/\.pnpm/[^/]+/node_modules/(@[^/]+/)?[^/]+)/.*#\1#' <<<"$regions" | grep . | sort -u || true)"
[ -n "$packages" ] || exit 0

out=""
for package in $packages; do
	dir="$here/../$package"
	licenses="$(find "$dir" -maxdepth 1 -type f -iname 'licen[cs]e*' | sort)"
	[ -n "$licenses" ] || { echo "build: $BUNDLE bundles ${package##*/node_modules/}, which has no license file in $dir" >&2; exit 1; }
	version="$(node -p 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8")).version' "$dir/package.json")"
	out+=$'\n'"--- ${package##*/node_modules/} $version ---"$'\n\n'
	for license in $licenses; do out+="$(cat "$license")"$'\n'; done
done
echo "It also bundles these npm packages, each under its own license:"
printf '%s' "$out"
