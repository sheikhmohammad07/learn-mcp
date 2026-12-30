#!/usr/bin/env bash
# Architecture boundary check for step-16.
# What it CAN catch: the specific string/import patterns named below, when they
# appear outside the files the rule allows.
# What it CANNOT catch: indirect violations (dynamic imports, renamed helpers,
# SQL built at runtime), semantic leaks, or any boundary not listed here.
# This script fails (non-zero) on any violation AND fails if a required folder is
# missing or a search errors, so a broken check never looks like a pass.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

fail() { echo "ARCHITECTURE VIOLATION: $1" >&2; exit 1; }
need_dir() { [ -d "$1" ] || fail "required folder missing: $1 (check cannot run)"; }

need_dir src
need_dir test
need_dir scripts

search() {
  # $1=pattern $2+=paths/globs handled by caller via grep
  local pattern="$1"
  shift
  local out
  set +e
  out=$(grep -RInE "$pattern" "$@" 2>/tmp/arch_grep_err.txt)
  local status=$?
  set -e
  if [ $status -eq 0 ]; then
    printf '%s\n' "$out"
    return 0
  fi
  if [ $status -eq 1 ]; then
    return 1
  fi
  cat /tmp/arch_grep_err.txt >&2 || true
  fail "search failed (grep exit $status) for pattern: $pattern"
}

# Rule 1: Tool input schemas must never accept tenant/user identity from the caller.
# The tenant comes only from the verified token (resolveTenantContext).
if search '\borgId\b|\buserId\b' src/tool-input-schemas.ts >/tmp/arch_match.txt; then
  echo "--- rule 1 matches ---"; cat /tmp/arch_match.txt
  fail "tool input schemas contain orgId/userId (Rule 1: tenant identity is never tool input)"
fi

# Rule 2: Only tenant-db.ts may open tenant transactions / set the RLS tenant.
if search "set_config\\('app\\.tenant_id'|query\\(\"BEGIN\"\\)|query\\('BEGIN'\\)|query\\(\"COMMIT\"\\)|query\\('COMMIT'\\)|query\\(\"ROLLBACK\"\\)|query\\('ROLLBACK'\\)" src --exclude='tenant-db.ts' >/tmp/arch_match.txt; then
  echo "--- rule 2 matches ---"; cat /tmp/arch_match.txt
  fail "tenant transaction/RLS context set outside src/tenant-db.ts (Rule 2)"
fi

# Rule 3: Only tenant.ts may compose the raw org: key/name prefix.
if search '"org:"|`org:' src --exclude='tenant.ts' >/tmp/arch_match.txt; then
  echo "--- rule 3 matches ---"; cat /tmp/arch_match.txt
  fail "raw tenant key prefix composed outside src/tenant.ts (Rule 3: use tenantKey/tenantObjectName)"
fi

# Rule 4: Tool/UI entry surfaces must not import the pg driver directly.
if search "from \"pg\"|from 'pg'" src/index.ts src/auth-pages.ts src/mcp-cors.ts >/tmp/arch_match.txt; then
  echo "--- rule 4 matches ---"; cat /tmp/arch_match.txt
  fail "entry/UI surface imports pg directly (Rule 4: use tenant-db/domain modules)"
fi

# Rule 5: No tool input schema may be defined outside tool-input-schemas.ts.
if search 'toolInputSchemas\s*=' src --exclude='tool-input-schemas.ts' >/tmp/arch_match.txt; then
  echo "--- rule 5 matches ---"; cat /tmp/arch_match.txt
  fail "toolInputSchemas defined outside src/tool-input-schemas.ts (Rule 5)"
fi

echo "Architecture check passed (5 rules)."
