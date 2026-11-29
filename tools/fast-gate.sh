#!/usr/bin/env bash
# tools/fast-gate.sh — the FAST tier: run the suites that cover what a change can affect, and FAIL LOUDLY
# on a changed file that maps to none.
#
# Why it exists (all of it is `~/fleet/docs/speed.md`, and all of it is measured on this fleet):
#   * R2: the fast gate is the implementer's gate and must be a strict subset of the full gate.
#   * R5: selection is affected-only and "the map fails loudly on an unmapped file"; independent suites run
#     in PARALLEL PROCESSES, because a test file is the unit of parallelism.
#   * R14: a repo whose fast gate has unmapped changed files is guessing.
#   * fleet-1n0z / roles/lessons.md: a changed/affected gate is a false-green generator with two failure
#     modes. (a) a changed module that maps to ZERO suites IS detectable from the mapping, and this script
#     detects it and exits non-zero. (b) a changed module that maps to SOME but not all of its covering
#     suites is NOT detectable by enumerating what ran — only an independent oracle (the full gate on the
#     merged union, or a coverage/contract check) can see that. Do not read this script's green as proof of
#     (b); it is proof of (a) only.
#
# Output contract — these exact lines are parsed by `~/fleet/remote/check-coverage.py`, which is what puts
# `suites`/`unmapped`/`omitted` into the cached `~/.fleet/checks/<tree>.fast.json` record a reviewer reads:
#   fast-gate: running: <suite>
#   fast-gate: passed: <suite>            (positive marker: this suite really executed)
#   fast-gate: failed: <suite>
#   fast-gate: unmapped: <path>           (the fail-loud case, and the process exits 1)
# Do not reformat those lines.
#
# Usage:
#   bash tools/fast-gate.sh                     # changed paths vs the merge-base with origin/main (or main)
#   bash tools/fast-gate.sh --changed src/a.ts  # repeatable; bypasses git entirely
#   bash tools/fast-gate.sh --list              # print the suites it WOULD run, run nothing
#   bash tools/fast-gate.sh --base <ref>        # compare against another base
#   FAST_GATE_JOBS=2 bash tools/fast-gate.sh    # cap parallel suites (default: 4)
#
# Exit codes: 0 = every selected suite passed (or nothing was affected); 1 = a suite failed, a suite ran no
# tests, a mapped suite is missing, or a changed file is unmapped. ANY non-zero is "unknown", never "green".
#
# A suite ending in .sh is run with bash; every other suite goes to FAST_GATE_RUNNER. A runner that exits 0
# without running a test case is a failure here, not a pass (see ran_no_tests below).
set -uo pipefail

HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
ROOT=$(cd "$HERE/.." && pwd)
MAP="$HERE/suite-map.tsv"
CONF="$HERE/gate.conf"

[ -f "$MAP" ]  || { echo "fast-gate: no $MAP — the map IS the gate; refusing to guess" >&2; exit 1; }
# An explicitly exported FAST_GATE_RUNNER wins over the profile's: capture it before sourcing gate.conf.
# (A plain assignment in gate.conf plus this capture, rather than a shell `${VAR:-default}` form there,
# because a scaffold placeholder inside a default form is parsed wrong - see tools/gate.conf.)
_ENV_FAST=${FAST_GATE_RUNNER-}
# shellcheck disable=SC1090
[ -f "$CONF" ] && . "$CONF"
[ -n "$_ENV_FAST" ] && FAST_GATE_RUNNER=$_ENV_FAST
FAST_GATE_RUNNER=${FAST_GATE_RUNNER:-npx vitest run}
JOBS=${FAST_GATE_JOBS:-4}

LIST=0; BASE="${FAST_GATE_BASE:-}"; EXPLICIT=()
while [ $# -gt 0 ]; do
  case $1 in
    --list)    LIST=1; shift ;;
    --changed) EXPLICIT+=("${2:?--changed needs a path}"); shift 2 ;;
    --base)    BASE="${2:?--base needs a ref}"; shift 2 ;;
    *)         echo "fast-gate: unknown argument '$1'" >&2; exit 2 ;;
  esac
done

# --- the base: origin/main, then main, then HEAD~1. Never silently "everything". ----------------------
if [ "${#EXPLICIT[@]}" -eq 0 ]; then
  if [ -z "$BASE" ]; then
    for b in origin/main main origin/master master; do
      git -C "$ROOT" rev-parse --verify --quiet "$b" >/dev/null 2>&1 && { BASE=$b; break; }
    done
  fi
  [ -n "$BASE" ] || { echo "fast-gate: no base ref (no origin/main, no main) and no --changed given" >&2; exit 1; }
  MB=$(git -C "$ROOT" merge-base "$BASE" HEAD) || { echo "fast-gate: cannot merge-base $BASE..HEAD" >&2; exit 1; }
  # Committed, STAGED, unstaged and untracked all count. A selector that MISSES a file you just wrote is the
  # defect this script exists to prevent, so over-inclusion is deliberate. `diff --name-only HEAD` (not the
  # bare form) is load-bearing: the bare form compares the worktree against the INDEX, so once a change is
  # staged it is invisible to both it and `$MB..HEAD` — measured 2026-10-12 while writing this file's own
  # suite: `git add -A` followed by the gate printed "no suites affected by 0 changed file(s)" and exited 0,
  # a green gate that had selected nothing, which is fleet-1n0z's false-green case with a trivial trigger.
  CHANGED=()
  while IFS= read -r _line; do
    CHANGED+=("$_line")
  done < <( { git -C "$ROOT" diff --name-only "$MB"..HEAD
              git -C "$ROOT" diff --name-only HEAD
              git -C "$ROOT" ls-files --others --exclude-standard; } 2>/dev/null \
            | sed '/^$/d' | sort -u )
else
  CHANGED=("${EXPLICIT[@]}")
fi

is_exempt() { # $1 = path ; true iff an `!` row matches it
  local pat
  while IFS=$'\t' read -r pat _; do
    # NOTE: the pattern side of `[[ ]]` must stay UNQUOTED or it is compared as a literal string.
    # (Measured: `[[ "$f" == "${pat#!}" ]]` matched nothing, so every exemption was silently inert and
    # every doc-only change was reported as an unmapped changed file.)
    case $pat in \!*) [ -n "${pat#!}" ] || continue; [[ $1 == ${pat#!} ]] && return 0 ;; esac
  done < "$MAP"
  return 1
}

suites_for() { # $1 = path -> newline-separated suites (empty = unmapped)
  local pat rest
  # A changed suite maps to itself. R14 names this exact case.
  case $1 in tests/*.test.ts|tests/*.test.tsx|tests/*.test.js) echo "$1"; return ;; esac
  # ACCUMULATE every matching row, do not stop at the first (fleet-w7so). The old `return` after the first
  # hit meant a row APPENDED for a module that already had one was silently ignored - so a lane could add
  # coverage to suite-map.tsv, see the gate stay green, and believe its new suite ran. That is a false green
  # in the core gate of every project scaffolded from here, which is the one failure this file exists to
  # prevent. Rows are additive; the caller de-duplicates, so naming a suite twice is harmless.
  while IFS=$'\t' read -r pat rest; do
    case $pat in ''|\#*|\!*) continue ;; esac
    if [[ $1 == $pat ]]; then
      printf '%s\n' $rest          # word-split on purpose: one row names several suites
    fi
  done < "$MAP"
  return
}

UNMAPPED=(); EXEMPT_COUNT=0; SELECTED=()
for f in ${CHANGED[@]+"${CHANGED[@]}"}; do
  got=$(suites_for "$f")
  if [ -n "$got" ]; then
    while IFS= read -r s; do [ -n "$s" ] && SELECTED+=("$s"); done <<<"$got"
  elif is_exempt "$f"; then
    EXEMPT_COUNT=$((EXEMPT_COUNT + 1))
  else
    UNMAPPED+=("$f")
  fi
done

# --- fail loudly on anything unmapped, BEFORE running a subset that would look green ------------------
if [ "${#UNMAPPED[@]}" -gt 0 ]; then
  for f in $(printf '%s\n' "${UNMAPPED[@]}" | sort -u); do echo "fast-gate: unmapped: $f"; done
  echo "fast-gate: FAIL - ${#UNMAPPED[@]} changed file(s) map to no suite in tools/suite-map.tsv." >&2
  echo "fast-gate: a changed module that maps to zero suites is exactly the false-green case fleet-1n0z" >&2
  echo "fast-gate: describes. Add a row to tools/suite-map.tsv naming EVERY suite that covers the file," >&2
  echo "fast-gate: or - if the file genuinely has no suite - add an exemption and say why in the comment." >&2
  exit 1
fi

_SEL_RAW=("${SELECTED[@]+"${SELECTED[@]}"}")
SELECTED=()
while IFS= read -r _line; do
  SELECTED+=("$_line")
done < <(printf '%s\n' ${_SEL_RAW[@]+"${_SEL_RAW[@]}"} | sed '/^$/d' | sort -u)

if [ "${#SELECTED[@]}" -eq 0 ]; then
  echo "fast-gate: no suites affected by ${#CHANGED[@]} changed file(s) (${EXEMPT_COUNT} exempt)"
  exit 0
fi

if [ "$LIST" -eq 1 ]; then
  printf '%s\n' "${SELECTED[@]}"
  exit 0
fi

# --- run them, one process per suite, bounded parallelism ---------------------------------------------
TMP=$(mktemp -d); trap 'rm -rf "$TMP"' EXIT
MISSING=()
for s in "${SELECTED[@]}"; do [ -f "$ROOT/$s" ] || MISSING+=("$s"); done
if [ "${#MISSING[@]}" -gt 0 ]; then
  printf 'fast-gate: missing: %s\n' "${MISSING[@]}"
  echo "fast-gate: FAIL - ${#MISSING[@]} suite(s) named in tools/suite-map.tsv do not exist; the map is" >&2
  echo "fast-gate: stale (a renamed or deleted suite reads as green forever otherwise). Fix the map." >&2
  exit 1
fi

printf 'fast-gate: running: %s\n' "${SELECTED[@]}"

# A suite that RAN NOTHING is not a green suite. A test runner handed a file with no test cases (or a shell
# script it cannot execute) can exit 0 without proving anything — which is how this gate once reported
# "passed: tools/fast-gate.test.sh" while never running it (full-rss-q9q, and full-rss-514 for what the suite
# found when finally run by hand). Two rules follow: a .sh suite is executed with bash, and any suite whose
# log shows an all-zero or empty test summary fails, whatever the exit code said.
ran_no_tests() {
  if grep -qE 'No test (files|suite) found' "$1" 2>/dev/null; then
    return 0
  fi
  if grep -qE 'Tests[[:space:]]+0 passed' "$1" 2>/dev/null; then
    return 0
  fi
  grep -qE '[0-9]+ passed \| [0-9]+ failed' "$1" 2>/dev/null &&
    ! grep -qE '[1-9][0-9]* (passed|failed|ignored)' "$1" 2>/dev/null
}

n=0
for s in "${SELECTED[@]}"; do
  key=$(printf '%s' "$s" | tr '/.' '__')
  if [ "${s##*.}" = sh ]; then
    ( cd "$ROOT" && bash "$s" >"$TMP/$key.log" 2>&1; echo $? >"$TMP/$key.rc" ) &
  else
    ( cd "$ROOT" && $FAST_GATE_RUNNER "$s" >"$TMP/$key.log" 2>&1; echo $? >"$TMP/$key.rc" ) &
  fi
  n=$((n + 1))
  if [ "$n" -ge "$JOBS" ]; then
    if [ "${BASH_VERSINFO[0]:-0}" -gt 4 ] || { [ "${BASH_VERSINFO[0]:-0}" -eq 4 ] && [ "${BASH_VERSINFO[1]:-0}" -ge 3 ]; }; then
      wait -n
      n=$((n - 1))
    else
      wait
      n=0
    fi
  fi
done
wait

rc=0
for s in "${SELECTED[@]}"; do
  key=$(printf '%s' "$s" | tr '/.' '__')
  s_rc=$(cat "$TMP/$key.rc" 2>/dev/null)
  if [ "$s_rc" = 0 ] && ran_no_tests "$TMP/$key.log"; then
    echo "fast-gate: failed: $s"
    echo "    ran no tests: the runner exited 0 without running one (a suite that cannot fail cannot pass)" >&2
    sed 's/^/    /' "$TMP/$key.log" 2>/dev/null | tail -20
    rc=1
  elif [ "$s_rc" = 0 ]; then
    echo "fast-gate: passed: $s"
  else
    echo "fast-gate: failed: $s"
    sed 's/^/    /' "$TMP/$key.log" 2>/dev/null | tail -40
    rc=1
  fi
done
[ "$rc" -eq 0 ] && echo "fast-gate: PASS (${#SELECTED[@]} suite(s), ${#CHANGED[@]} changed file(s))" \
                || echo "fast-gate: FAIL (see the suite logs above)" >&2
exit $rc
