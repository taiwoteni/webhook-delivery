#!/usr/bin/env bash
# Checks that the Definition of Done files exist and the README has its required sections.
# Before init.sh has run, the project README is still in .template/.
set -euo pipefail

readme="README.md"
[ -d .template ] && readme=".template/README.md"

missing=0
fail() { echo "  missing: $1"; missing=1; }

for f in "$readme" LICENSE CHANGELOG.md SECURITY.md CONTRIBUTING.md \
         docs/architecture.md docs/failure-modes.md docs/case-study.md docs/progress.md \
         .github/workflows/ci.yml docker-compose.yml .env.example; do
  [ -f "$f" ] || fail "$f"
done

ls docs/decisions/0[0-9][0-9][1-9]-*.md >/dev/null 2>&1 || fail "a decision record in docs/decisions/ (beyond the template)"

for heading in "## The problem" "## Architecture" "## Quick start" "## Failure modes and limits" "## Future work"; do
  grep -qF "$heading" "$readme" || fail "'$heading' section in $readme"
done
grep -q '```mermaid' "$readme" || fail "a Mermaid diagram in $readme"

if [ "$missing" -ne 0 ]; then
  echo "Definition of Done check failed."
  exit 1
fi
echo "Definition of Done check passed."
