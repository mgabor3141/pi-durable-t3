#!/usr/bin/env bash
# Build the package: the JS bundle (tsdown), the public declarations (tsc, pruned to what `bridge.d.ts` reaches), and
# THIRD_PARTY_LICENSES. Needs `pnpm setup:t3` first (T3's contracts and LICENSE come from vendor/).
set -euo pipefail
cd "$(dirname "$0")/.."
[ -f vendor/contracts/LICENSE ] || { echo "build: run 'pnpm setup:t3' first"; exit 1; }

command -v tsdown >/dev/null || { echo "build: tsdown is missing: the build needs this package's devDependencies (installing from git with --prod skips them: install once without --prod, then run 'pnpm install --prod')"; exit 1; }
tsdown -c build/tsdown.config.mjs
# Raw assets: rawAsset reads its page beside the bundle, not from src/ or vendor/. Keep it in dist/ so a git install
# and the packed tarball carry it too.
mkdir -p dist/auth
cp vendor/t3-server/auth/mcpOAuthError.raw.html dist/auth/mcpOAuthError.raw.html
# Declarations: tsc over src/, then keep only the files reachable from bridge.d.ts, with `.ts` specifiers rewritten
# to `.js`. (tsc 7 does not rewrite them.) Any type error fails the build.
# tsc writes a declaration for every export, also in files pruned below, and must name each inferred type. It cannot
# name Effect's types when this package is built under a `node_modules` directory (TS2883), which is where a git
# install builds it when pnpm's store is under one (pnpm/action-setup on GitHub runners: ~/setup-pnpm/node_modules).
# Exports whose inferred type needs such a name are marked `@internal`, and `stripInternal` leaves them out.
tsc -p build/tsconfig.build.json
node build/prune-types.mjs
# THIRD_PARTY_LICENSES: T3's license, then the npm packages the bundle carries (since T3 0.1.14 the Markdown parser that
# `@t3tools/shared` imports), whose notices ship with their code. Read first, so a package without a license file fails
# the build before the file is written.
bundled="$(bash build/bundled-licenses.sh dist/bridge.js)"
{
  echo "This package contains code from and derived from T3 Code (https://github.com/pingdotgg/t3code), tag $(. dev/t3-pin.sh; echo "$T3_TAG"):"
  echo "it bundles @t3tools/contracts, its protocol code (src/t3) replicates T3's server logic, and web/ is T3's built web app."
  echo "T3 Code is used under the following license:"
  echo
  cat vendor/contracts/LICENSE
  if [ -n "$bundled" ]; then
    echo
    echo "$bundled"
  fi
} > THIRD_PARTY_LICENSES
