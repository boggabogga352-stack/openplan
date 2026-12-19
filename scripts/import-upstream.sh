#!/usr/bin/env bash
# Mirror the upstream OpenPlan Desktop source into this repository.
#
# Usage:  ./scripts/import-upstream.sh [ref] [remote]
#   ref     upstream branch or tag (default: dev)
#   remote  git remote to push to (default: origin)
#
# Works from a local clone and does not need the GitHub API.

set -euo pipefail

REF="${1:-dev}"
REMOTE="${2:-origin}"
UPSTREAM="https://github.com/boggabogga352-stack/openplan"
WORK="$(mktemp -d)"

trap 'rm -rf "$WORK"' EXIT

echo "==> cloning $UPSTREAM ($REF)"
git clone --depth 1 --branch "$REF" "$UPSTREAM" "$WORK/upstream"

echo "==> syncing into $(pwd)"
rsync -a --delete --exclude='.git/' "$WORK/upstream/" ./ || true
# GitHub rejects .github/workflows/* pushes without the `workflow` OAuth scope,
# so the upstream workflows are kept under upstream-workflows/ instead.
mkdir -p upstream-workflows
cp -a .github/workflows/. upstream-workflows/ 2>/dev/null || true
rm -rf .github/workflows

git add -A
if git diff --cached --quiet; then
  echo "==> nothing to import, working tree already matches $REF"
  exit 0
fi

git commit -m "Import OpenPlan Desktop source from anomalyco/openplan@${REF}"
git push "$REMOTE" HEAD:main

echo "==> done"
