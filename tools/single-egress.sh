#!/usr/bin/env bash
# tools/single-egress.sh — the single-egress invariant, enforced rather than described (full-rss-sc4).
#
# egress.ts is the ONLY place this service may reach the network (full-rss-apm): it is what applies the
# private/reserved-target policy, the per-hop redirect re-validation and the byte caps. A stray `fetch(` in
# server.ts or feed.ts would bypass all of it, and no test would necessarily notice, because a stubbed
# globalThis.fetch in a suite makes the bypass look like working code. So the invariant gets a check:
# outside egress.ts, reaching the network is a build failure.
#
# WHAT "REACHING THE NETWORK" MEANS, and why it is not one pattern. JavaScript runtimes (Cloudflare Workers
# with `nodejs_compat`, Node.js) expose several outbound entry points, and a detector that knew only one
# spelling was the bug this file's header used to have (full-rss-bm0: raw socket APIs and a destructured
# `const { fetch: f } = globalThis` both passed). Three rules, all cheap and all in the fail-loud direction:
#
#   1. THE PLATFORM FETCH, spelled the ways TypeScript can reach it: `fetch(` as a call, fetch passed as a
#      value (`= fetch`, `(fetch)`, `[fetch`, `fn(fetch)`), the indirect `globalThis.fetch` / `self.fetch` /
#      `window.fetch` / `globalThis["fetch"]`, and a DESTRUCTURING or rename of it
#      (`const { fetch: f } = globalThis`), which is the spelling a rename slips through.
#   2. THE OTHER OUTBOUND APIs: `new WebSocket(`/`new EventSource(`/`new XMLHttpRequest(`,
#      `node:http(s)`/`http2`/`net`/`tls`/`dgram`/`dns`/`dns/promises` imports, `undici`, and
#      `cloudflare:sockets` raw TCP/TLS sockets. Every one of them bypasses egress.ts exactly as a stray
#      fetch does; DNS is the other half of the policy and its only legitimate caller is egress.ts.
#   3. ROGUE INBOUND LISTENERS: `addEventListener("fetch", ...)` and `createServer(`. This service is a
#      single ES Module Cloudflare Worker exported from `worker.ts`; no module may register a second listener
#      or spin up a raw socket server.
#
# SCOPE. Every `*.ts` file in the tree except two, where a reference is legitimate:
#   * egress.ts itself, the one implementation;
#   * tests/**, which replace globalThis.fetch with a stub on purpose (that is how the suites stay offline).
# A `.ts` file under tools/ is checked too - the rule is cheap to satisfy and there is no reason to carve out
# a second allowlist that could quietly grow to hide the thing it exists to catch.
#
# DELIBERATE LIMITS, all in the "fail loudly" direction:
#   * whole-line comments are skipped, so documentation may discuss the fetch it forbids - but a TRAILING
#     comment that spells `fetch(` still fails its line. Rewording such a comment is cheaper than a checker
#     clever enough to parse TypeScript.
#   * a string literal containing `fetch(` fails too. No such string should exist in this service.
#   * it is a grep, not a type-checker: an identifier assembled at runtime (`globalThis["fet" + "ch"]`) or
#     reached through a variable assigned elsewhere is out of reach. The claim this file makes is therefore
#     "these spellings fail", not "no other network path can exist" - THREAT_MODEL.md says the same
#     (full-rss-bm0).
#
# Usage: bash tools/single-egress.sh [root]        exit 0 = invariant holds, 1 = a reference was found
set -uo pipefail

HERE=$(cd "$(dirname "$(readlink -f "$0")")" && pwd)
ROOT=${1:-$(cd "$HERE/.." && pwd)}
EGRESS="$ROOT/egress.ts"

[ -d "$ROOT" ] || { echo "single-egress: no such directory: $ROOT" >&2; exit 1; }

# The platform fetch, spelled the ways TypeScript can reach it. Kept as one pattern so tools/single-egress.test.sh
# can prove each alternative fires - a lint nobody exercised is a lint that fails open.
PATTERN='(^|[^A-Za-z0-9_$.])fetch\(|(self|window|globalThis)[[:space:]]*(\.[[:space:]]*fetch|\[[[:space:]]*["'\'']fetch["'\''])|=[[:space:]]*fetch[[:space:]]*[;,)]|[(,][[:space:]]*fetch[[:space:]]*[),]|\{[^{}]*\bfetch\b[^{}]*\}[[:space:]]*=[^=]'

# The other ways out, and the DNS half of the policy. `node:`, `undici`, and `cloudflare:sockets` imports are
# matched on the specifier so `import("node:http")`, `import("node:dns/promises")`, `import("undici")`, and
# `import("cloudflare:sockets")` all count.
NETWORK_PATTERN='new[[:space:]]+(WebSocket|EventSource|XMLHttpRequest)[[:space:]]*\(|(^|[^A-Za-z0-9_$.])(WebSocket|EventSource)\(|["'\'']node:(http|https|http2|net|tls|dgram|dns(/promises)?)["'\'']|["'\'']cloudflare:sockets["'\'']|["'\'']undici["'\'']'

# Rogue inbound listeners: traffic enters only through worker.ts's ES Module export.
INBOUND_PATTERN='addEventListener[[:space:]]*\([[:space:]]*["'\'']fetch["'\'']|(^|[^A-Za-z0-9_$.])createServer[[:space:]]*\('

violations=0
report() { # $1 = file, $2 = line text, $3 = message
  echo "single-egress: ${1#"$ROOT"/}:$2" >&2
  [ -n "$3" ] && echo "single-egress:   $3" >&2
  violations=$((violations + 1))
}

while IFS= read -r -d '' file; do
  [ "$file" = "$EGRESS" ] && continue
  while IFS= read -r hit; do
    [ -z "$hit" ] && continue
    report "$file" "$hit" "the platform fetch lives in egress.ts"
  done < <(
    grep -nvE '^[[:space:]]*(//|/\*|\*)' "$file" 2>/dev/null |
      grep -E "$PATTERN" |
      sed 's|^\([0-9]*\):|\1:|'
  )
  while IFS= read -r hit; do
    [ -z "$hit" ] && continue
    report "$file" "$hit" "route it through egress.ts (guardedFetch/parseFetchableUrl)"
  done < <(
    grep -nvE '^[[:space:]]*(//|/\*|\*)' "$file" 2>/dev/null |
      grep -E "$NETWORK_PATTERN" |
      sed 's|^\([0-9]*\):|\1:|'
  )
  while IFS= read -r hit; do
    [ -z "$hit" ] && continue
    report "$file" "$hit" "HTTP ingress belongs in worker.ts's ES Module export"
  done < <(
    grep -nvE '^[[:space:]]*(//|/\*|\*)' "$file" 2>/dev/null |
      grep -E "$INBOUND_PATTERN" |
      sed 's|^\([0-9]*\):|\1:|'
  )
done < <(
  find "$ROOT" -name '*.ts' -not -name '*.d.ts' -type f \
    -not -path '*/.git/*' -not -path '*/node_modules/*' -not -path '*/.wrangler/*' \
    -not -path "$ROOT/tests/*" \
    -print0 | sort -z
)

if [ "$violations" -ne 0 ]; then
  echo "single-egress: FAIL — $violations network reference(s) outside egress.ts;" >&2
  echo "single-egress: route the request through guardedFetch/parseFetchableUrl instead (full-rss-apm)." >&2
  exit 1
fi
echo "single-egress: ok — no platform fetch or other network entry point outside egress.ts"
