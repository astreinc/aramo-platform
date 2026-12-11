#!/usr/bin/env bash
# PLAN-NAMES-1 (Aramo-Sign-Plan-Names-1-Directive-v1_0-LOCKED + A2) PN-3 — plan names live in ONE place.
#
# A plan's name is the catalog's `Plan.name`, renamed by an Owner in the console. Screens and messages
# show the name the server sends; they never type one. This wall fails when a Sign plan name (old or
# new) appears inside a string literal in source (apps/*/src, mobile/sign/src, libs/*/src), outside
# tests, generated code and comments, so a renamed plan can never keep an old name on some screen.
#
# Usage: scripts/verify-plan-name-literals.sh            (check the repo)
#        scripts/verify-plan-name-literals.sh --self-test (prove the wall fails on a planted literal)
set -euo pipefail

NAMES='Free Personal|Standard Business|Standard Professional|Personal Free|Personal Standard|Business Standard|Business Professional'

scan() {
  grep -rnE --include='*.ts' --include='*.tsx' "([\"'\`])[^\"'\`]*(${NAMES})" "$@" 2>/dev/null |
    grep -vE '/__tests__/|/tests/|\.spec\.tsx?:|\.test\.tsx?:|/generated/' |
    grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|/\*|\*)' || true
}

check() {
  local root="$1" out
  shift
  out="$(cd "$root" && scan "$@")"
  if [[ -n "$out" ]]; then
    while IFS= read -r line; do echo "verify-plan-name-literals: typed plan name: $line"; done <<< "$out"
    return 1
  fi
  return 0
}

if [[ "${1:-}" == "--self-test" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/apps/x/src" "$tmp/libs/y/src/__tests__"
  echo "export const t = 'Upgrade to Business Standard';" > "$tmp/apps/x/src/Bad.tsx"
  echo "export const ok = plan.name;" > "$tmp/apps/x/src/ok.ts"
  echo "expect(x).toBe('Personal Standard');" > "$tmp/libs/y/src/__tests__/a.test.ts"
  echo "  // the Business Professional plan needs ATS" > "$tmp/libs/y/src/comment.ts"
  if check "$tmp" apps libs >/dev/null; then
    echo "verify-plan-name-literals self-test FAILED: a planted literal was not caught"
    exit 1
  fi
  rm "$tmp/apps/x/src/Bad.tsx"
  if ! check "$tmp" apps libs; then
    echo "verify-plan-name-literals self-test FAILED: a clean tree was refused"
    exit 1
  fi
  echo "verify-plan-name-literals self-test: OK"
  exit 0
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
dirs=()
for d in "$ROOT"/apps/*/src "$ROOT"/libs/*/src "$ROOT"/mobile/sign/src; do [[ -d "$d" ]] && dirs+=("${d#"$ROOT"/}"); done
if check "$ROOT" "${dirs[@]}"; then
  echo "verify-plan-name-literals: OK (plan names come only from the catalog)"
else
  echo "Show the plan name the server sends (Plan.name), or word the copy without naming a plan."
  exit 1
fi
