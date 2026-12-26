#!/bin/bash
# Prepare a self-contained code release. No user data or secrets are read.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
out="${1:?pass a new output directory}"
mkdir "$out"
out="$(cd "$out" && pwd -P)"
pnpm build:team
mkdir "$out/agy"
for file in runtime/*.mjs runtime/*.py runtime/start-bridge runtime/stream-logs runtime/model-catalog.json; do
  case "$file" in *.test.mjs|*-check.mjs|*/offline-fixture.mjs|*/test_*.py) continue ;; esac
  git ls-files --error-unmatch -- "$file" >/dev/null
  cp "$file" "$out/"
done
cp runtime/agy/run.py "$out/agy/"
cp configs/paperclip-team.example.json package.json pnpm-lock.yaml "$out/"
mkdir "$out/build"
cp runtime/build/*.js "$out/build/"
# The TypeScript compiler is also used during mutation testing.
(cd "$out" && pnpm install --frozen-lockfile --prod=false --ignore-scripts && node -e "import('./team-runtime.mjs')" )
