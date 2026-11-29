# Full RSS

**Live service:** [https://fullrss.dev](https://fullrss.dev)

Full RSS is a standalone **Cloudflare Workers** service that takes any public RSS or Atom feed and returns a clean, sanitized RSS 2.0 feed containing the full content of each article.

---

## Features

- **RSS 2.0 & Atom expansion:** Parses incoming RSS and Atom feeds, fetches linked articles (up to 10 per request), and outputs a valid RSS 2.0 document carrying item authors, categories, safe links/GUIDs, and XML 1.0-clean output bounded at 200 items and 8 MiB.
- **Clean Markdown extraction & sanitization:** Converts fetched article HTML to Markdown using `cheerio` + `turndown` (via a `@mixmark-io/domino` Workers adapter in `lib/turndown-worker.ts`), stripping navigation, headers, footers, scripts, styles, iframes, and images, then renders and sanitizes HTML with `marked` + `sanitize-html`. Both expanded articles and publisher-supplied summaries/descriptions pass through the same `sanitize-html` policy.
- **WebMCP-enabled form:** The landing page (`GET /`) is a lightweight, zero-JS HTML form annotated with WebMCP attributes (`toolname="expand-rss-feed"`, `tooldescription`, `toolparamdescription`) so both browsers and WebMCP-capable agents can discover and invoke feed expansion natively.
- **Two-tier Cloudflare caching:**
  - **Workers KV (`ARTICLE_CACHE`):** Stores gzipped article Markdown for 60 seconds (`expirationTtl: 60`) under fixed 132-byte ASCII keys (`v1:<sha256(url)>:<sha256(policy)>`) that isolate entries by egress policy and verify decompressed size against a 5 MiB cap on every read.
  - **Cloudflare Cache API (`caches.default`):** Caches `200 OK` expanded RSS 2.0 responses at the edge for 60 seconds via `ctx.waitUntil` on custom domains (such as `fullrss.dev`), keyed by normalized feed URL and egress policy hash.
- **Structured observability:** Emits structured JSON logs with automatic credential masking, query/fragment redaction, control-character stripping, and length caps (`log-sanitize.ts`).

---

## Security & Egress Model

Fetching user-supplied feed URLs and publisher-supplied article links creates both first-order and second-order SSRF surfaces. Every outbound network request in the application passes through a single module — **`egress.ts`** — and is governed by the contract documented in [`THREAT_MODEL.md`](./THREAT_MODEL.md):

- **Single-egress invariant:** `tools/single-egress.sh` statically fails the build if any TypeScript file outside `egress.ts` (and `tests/`) references `fetch`, `WebSocket`, `EventSource`, `XMLHttpRequest`, `node:http(s)`/`net`/`tls`/`dgram`/`dns`, `undici`, `cloudflare:sockets`, or rogue listeners.
- **Target validation:** Refuses non-`http(s)` schemes, embedded credentials, local hostnames (`localhost`, `*.localhost`, `*.local`, `*.internal`), and all private/reserved/loopback/link-local/cloud-metadata IPv4 and IPv6 ranges (including IPv4-mapped, translated, compatible, NAT64, local-use NAT64 `64:ff9b:1::/48`, 6to4, and inverted-client Teredo addresses).
- **Fail-closed DoH DNS validation:** Queries Cloudflare DNS-over-HTTPS (`https://cloudflare-dns.com/dns-query`, RFC 8427) directly for both `A` and `AAAA` records, refusing any hostname with a private/reserved IP, a CNAME pointing to a local name, an empty answer set, or any partial/full lookup error (SERVFAIL, NXDOMAIN, timeout).
- **Per-hop redirect & budget enforcement:** Follows redirects manually (up to 5 hops), re-validating every hop through `parseFetchableUrl`, enforcing a 10-second per-hop timeout, a 30-second aggregate request deadline, and streaming byte caps (2 MiB feeds, 5 MiB articles, 5 MiB decompressed cache entries).
- **Self-expansion guard:** Refuses feed or article URLs pointing back at any configured host in `FULL_RSS_SELF_HOSTS` (or their resolved IP literals, failing closed on IP literals if self-addresses cannot be resolved), preventing recursive request amplification without trusting client-supplied `Host` headers.
- **Hardened HTTP headers:** Every response (`200`, `400`, `403`, `405`, `500`, `504`) sets strict `Content-Security-Policy`, `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, and `Referrer-Policy: no-referrer`.

See [`THREAT_MODEL.md`](./THREAT_MODEL.md) for the full threat model and accepted residuals.

---

## Usage

### Endpoints

| Request | Description |
| --- | --- |
| `GET /` | Renders the HTML landing page with the WebMCP-annotated feed form. |
| `GET /?url=<URL>` | Fetches the public RSS/Atom feed at `<URL>`, expands up to 10 articles, and returns `application/rss+xml`. |

### Examples

```sh
# Expand a public RSS feed
curl "https://fullrss.dev/?url=https%3A%2F%2Fpaul.kinlan.me%2Findex.xml"

# Verify SSRF protection (returns 403)
curl -i "https://fullrss.dev/?url=http%3A%2F%2F127.0.0.1%2F"
```

### Status Codes

| Status | Meaning |
| --- | --- |
| `200` | Landing page (`text/html`) or expanded RSS 2.0 feed (`application/rss+xml`). |
| `400` | Malformed `?url=` parameter. |
| `403` | Blocked target (private/local/reserved IP or DNS answer, non-`http(s)` scheme, credentials, self-reference, or blocked redirect hop). |
| `405` | Non-`GET` HTTP method. |
| `500` | Upstream feed fetch failure, invalid feed XML, or misconfigured `FULL_RSS_SELF_HOSTS`. |
| `504` | Aggregate 30-second processing deadline exceeded. |

---

## Configuration

Runtime configuration lives in [`wrangler.jsonc`](./wrangler.jsonc):

| Setting | Purpose |
| --- | --- |
| `FULL_RSS_SELF_HOSTS` (`vars`) | Comma/whitespace-separated `host`, `host:port`, or `http(s)` origins identifying **this deployment** (for example: `fullrss.dev,full-rss.kinlan-test.workers.dev`). **Always set this in production.** Malformed entries (credentials, paths, queries, fragments, or non-`http(s)` schemes) fail loudly before handling traffic. |
| `ARTICLE_CACHE` (`kv_namespaces`) | Cloudflare Workers KV namespace binding used for gzipped article Markdown caching (60-second TTL). |
| `routes` | Custom domain route (`fullrss.dev`, `custom_domain: true`). Attaching a custom domain also activates `caches.default` edge caching for expanded feeds. |
| `alias.turndown` | Aliases `turndown` to `./lib/turndown-worker.ts` so HTML-to-Markdown parsing uses `@mixmark-io/domino` cleanly inside `workerd`. |

---

## Local Development

Prerequisites: Node.js 22+ and a Cloudflare account (for deployment).

```sh
npm install
npm run cf-typegen   # regenerate worker-configuration.d.ts from wrangler.jsonc
npm run dev          # start local Wrangler dev server (http://localhost:8787)
```

Test locally:

```sh
curl "http://localhost:8787/?url=https%3A%2F%2Fpaul.kinlan.me%2Findex.xml"
```

---

## Testing & Verification

All unit, integration, and Cloudflare Workers (`workerd`) suites run offline under **Vitest** (`vitest.config.ts` defines the Node `unit` project and the `@cloudflare/vitest-pool-workers` `worker` project):

```sh
npm test                        # run all unit, integration, and workerd suites
npm run test:unit               # run unit & integration suites only (Node)
npm run test:worker             # run Cloudflare Workers suites only (workerd/Miniflare)
npm run typecheck               # TypeScript check across all source and test files
```

Static invariants and repository gates:

```sh
bash tools/single-egress.sh       # enforce the single-egress invariant across all source files
bash tools/single-egress.test.sh  # self-test the single-egress detector
bash tools/fast-gate.sh           # run affected suites for changed files (fails loudly on unmapped files)
bash tools/full-gate.sh           # full landing gate: typecheck + single-egress + all Vitest suites
```

### Architecture

| File | Responsibility |
| --- | --- |
| `worker.ts` | Cloudflare Workers entrypoint; wires `ARTICLE_CACHE` KV, `caches.default`, `FULL_RSS_SELF_HOSTS`, per-request maps, and `ctx.waitUntil`. |
| `server.ts` | HTTP routing, status codes, feed Cache API orchestration, request deadline, and hardened response headers. |
| `egress.ts` | Single outbound network boundary: URL/IP validation, Cloudflare DoH DNS checks, manual redirect loop, timeouts, and byte caps. |
| `log-sanitize.ts` | Linear-time log sanitizer: strips control characters/line separators, masks URL userinfo, redacts queries/fragments, and bounds length. |
| `feed.ts` | Feed processing (`processFeed`) and RSS 2.0 serialization (`exportFeed`), HTML sanitization, link/GUID filtering, XML 1.0 stripping, and item/byte caps. |
| `content.ts` | Article fetch, HTML -> Markdown -> sanitized HTML pipeline, gzip compression, bounded decompression, single-flight coalescing, and KV caching. |
| `templates/index.ts` | Zero-dependency streaming HTML landing/error page with WebMCP form attributes. |
| `lib/turndown-worker.ts` | Workers adapter pairing `turndown` with `@mixmark-io/domino`. |

---

## Deployment

To deploy your own instance on Cloudflare Workers:

1. Create a Workers KV namespace:
   ```sh
   npx wrangler kv namespace create full-rss-cache
   ```
2. Update `wrangler.jsonc` with your KV namespace `id`, your custom domain `routes` (optional), and your deployed hostnames in `vars.FULL_RSS_SELF_HOSTS`.
3. Regenerate Worker types and deploy:
   ```sh
   npm run cf-typegen
   npm run deploy
   ```
