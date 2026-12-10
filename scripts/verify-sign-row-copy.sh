#!/usr/bin/env bash
# LIST-STATUS-1 (Aramo-Sign-List-Status-1-Directive-v1_0-LOCKED) L-5 — one row-status rule.
#
# What an Agreements row says ("Needs your signature", "Waiting for others", …) is decided ONCE in
# @aramo/sign-client (agreementRowDisplay). This wall fails when those phrases appear as string
# literals or stand-alone JSX text in the two clients (apps/sign-web/src, mobile/sign/src), outside
# tests and generated code, so the rule cannot be copied into a screen again.
#
# ALLOWLIST: screens that are NOT a list row and legitimately say these words (directive §6), each
# entry `path|phrase|reason`. Adding an entry is a reviewed change.
#
# Usage: scripts/verify-sign-row-copy.sh            (check the repo)
#        scripts/verify-sign-row-copy.sh --self-test (prove the wall fails on a planted literal)
set -euo pipefail

PHRASES='Needs your signature|Waiting for you\b|Waiting for others|Not your turn yet|You signed|Not sent'

ALLOWLIST=(
  "apps/sign-web/src/guest/App.tsx|You signed|signing-complete page title, not a list row"
  "mobile/sign/src/features/signing/SigningFlow.tsx|You signed|signing-complete page title, not a list row"
  "mobile/sign/src/screens/envelope/ReceivedEnvelopeScreen.tsx|You signed|the recipient's own status facts on the received-envelope page"
  "mobile/sign/src/screens/envelope/ReceivedEnvelopeScreen.tsx|Not your turn yet|the recipient's own status facts on the received-envelope page"
)

scan() {
  local root="$1"
  shift
  # A phrase inside quotes / backticks, or alone on a JSX text line.
  grep -rnE --include='*.ts' --include='*.tsx' \
    "([\"'\`])(${PHRASES})|^[[:space:]]*(${PHRASES})[[:space:]]*$" "$@" 2>/dev/null |
    grep -vE '/__tests__/|\.spec\.tsx?:|\.test\.tsx?:|/generated/' |
    grep -vE '^[^:]+:[0-9]+:[[:space:]]*(//|/\*|\*)' |
    sed "s#^${root}/##" || true
}

allowed() {
  local line="$1" entry path phrase
  for entry in "${ALLOWLIST[@]}"; do
    path="${entry%%|*}"
    phrase="${entry#*|}"
    phrase="${phrase%%|*}"
    if [[ "$line" == "$path:"* && "$line" == *"$phrase"* ]]; then return 0; fi
  done
  return 1
}

check() {
  local root="$1" bad=0 line
  shift
  while IFS= read -r line; do
    [[ -z "$line" ]] && continue
    if ! allowed "$line"; then
      echo "verify-sign-row-copy: row-status copy outside @aramo/sign-client: $line"
      bad=1
    fi
  done < <(cd "$root" && scan "$root" "$@")
  return "$bad"
}

if [[ "${1:-}" == "--self-test" ]]; then
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  mkdir -p "$tmp/apps/sign-web/src" "$tmp/mobile/sign/src/__tests__"
  echo "export const x = 'Waiting for others · 1 of 2 signed';" > "$tmp/apps/sign-web/src/Row.tsx"
  echo "export const ok = 'Waiting for your signature';" > "$tmp/mobile/sign/src/ok.ts"
  echo "expect(x).toBe('Needs your signature');" > "$tmp/mobile/sign/src/__tests__/row.test.ts"
  echo "  // the Home card \"Needs your signature\" opens Action required" > "$tmp/mobile/sign/src/comment.ts"
  if check "$tmp" apps/sign-web/src mobile/sign/src >/dev/null; then
    echo "verify-sign-row-copy self-test FAILED: a planted literal was not caught"
    exit 1
  fi
  rm "$tmp/apps/sign-web/src/Row.tsx"
  if ! check "$tmp" apps/sign-web/src mobile/sign/src; then
    echo "verify-sign-row-copy self-test FAILED: a clean tree was refused"
    exit 1
  fi
  echo "verify-sign-row-copy self-test: OK"
  exit 0
fi

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
if check "$ROOT" apps/sign-web/src mobile/sign/src; then
  echo "verify-sign-row-copy: OK (row-status copy lives only in @aramo/sign-client)"
else
  echo "Move the copy into @aramo/sign-client (agreementRowDisplay), or add a reviewed ALLOWLIST entry."
  exit 1
fi
