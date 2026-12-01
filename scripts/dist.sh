#!/usr/bin/env bash
# Package the workbench for someone else to try: a zip of the code, nothing of yours.
#
# The zip is made by `git archive` from a commit, so it holds exactly what is
# committed and nothing else: not your library (that lives in
# ~/.research-workbench, outside the checkout), not .venv or node_modules, not
# uncommitted edits, not untracked files like .claude/. Then
# scripts/privacy_check.py opens the zip and looks for anything that slipped in
# anyway — a database, a PDF, one of your API keys, your home path or e-mail —
# and deletes the zip if it finds one.
#
# usage: scripts/dist.sh [REF]      REF defaults to HEAD
set -euo pipefail

cd "$(dirname "$0")/.."
REF="${1:-HEAD}"

if [ "$REF" = "HEAD" ] && ! git diff --quiet HEAD -- 2>/dev/null; then
  echo "  Note: you have uncommitted changes. They are NOT in the package —"
  echo "  it is built from the last commit. Commit first to include them."
  echo
fi

VERSION="$(git describe --tags --always "$REF")"
NAME="research-workbench-$VERSION"
OUT="build/dist"
mkdir -p "$OUT"
ZIP="$OUT/$NAME.zip"
rm -f "$ZIP"

git archive --format=zip --prefix="$NAME/" -o "$ZIP" "$REF"

if ! python3 scripts/privacy_check.py "$ZIP"; then
  rm -f "$ZIP"
  exit 1
fi

echo "  ✓ $ZIP  ($(du -h "$ZIP" | cut -f1), $(unzip -Z1 "$ZIP" | grep -vc '/$') files, from $(git rev-parse --short "$REF"))"
echo
echo "  Send that zip. TESTERS.md inside it says how to start."
