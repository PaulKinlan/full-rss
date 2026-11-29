# Full Feed RSS (`fullrss.dev`)

**Live service:** [https://fullrss.dev](https://fullrss.dev)

Full Feed RSS is a standalone **Cloudflare Workers** service that turns summary-only RSS/Atom feeds—or any website homepage—into clean, sanitized, full-text **RSS 2.0**, **Atom 1.0**, **JSON Feed 1.1**, or **Markdown**, with an editorial web previewer, single-article reader, OPML bulk converter, WebMCP form tools, and a Streamable HTTP MCP server (`/mcp`).

---

## Features

- **Readability-powered article extraction (`content.ts`):** Uses `@mozilla/readability` over `linkedom/worker` (with semantic `<article>` / `<main>` fallbacks) to isolate the real article content, strip sidebars/nav/cookie banners/1×1 tracking pixels, promote lazy-loaded images (`data-src`, `data-original`, `srcset`), resolve relative image/link URLs against the post-redirect URL, preserve fenced code blocks with language hints and GFM tables, and deduplicate redundant leading `<h1>` titles.
- **Multi-format output & conditional HTTP (`feed.ts`, `server.ts`):**
  - Supports **RSS 2.0** (`?format=rss`, default), **Atom 1.0** (`?format=atom`), **JSON Feed 1.1** (`?format=json`), and **Markdown digests** (`?format=md`).
  - Emits deterministic weak `ETag` headers, honors `If-None-Match` (`304 Not Modified`), and supports `HEAD` requests for polling feed readers.
  - Bounded concurrent article fetching (`CONCURRENCY = 4`, configurable `?limit=1..15`, default `10`) plus smart skip for items whose upstream `content:encoded` is already full-text (`?force=1` to override).
- **Website → feed autodiscovery (`discover.ts`):** Paste any website URL (such as `https://paul.kinlan.me`) into `/`, `/preview`, or `/discover` to automatically discover `<link rel="alternate">` RSS, Atom, and JSON feeds.
- **Editorial UI, Previewer & Diagnostics (`templates/`):**
  - Responsive light/dark UI (`prefers-color-scheme` + `light-dark()`) with zero external fonts and zero inline scripts.
  - **`/preview?url=...`:** Interactive reader preview showing before/after summary comparisons, per-item expansion diagnostics (`expanded`, `cached`, `already full`, `fallback`, word-count delta, latency), copyable subscription URLs, and one-click reader links (`feed://`, Feedbin, Inoreader, Feedly, NewsBlur).
  - **`/article?url=...`:** Clean single-article reader supporting HTML preview, raw Markdown (`?format=md`), and JSON (`?format=json`).
  - **`/opml`:** Bulk OPML subscription converter that runs locally in-browser (zero server upload) with a stateless `POST /opml` server fallback.
- **WebMCP & Remote Streamable HTTP MCP (`mcp.ts`):**
  - Declarative WebMCP form tools (`expand-rss-feed`, `discover-feeds`, `extract-article`) for agent-capable browsers.
  - Streamable HTTP JSON-RPC 2.0 MCP endpoint at `POST /mcp` (`GET /mcp` for capabilities) exposing `discover_feeds`, `expand_feed`, and `extract_article` behind the full SSRF guard and edge cache.
- **Two-tier Cloudflare caching + Rate Limiting:**
  - **Workers KV (`ARTICLE_CACHE`):** Caches gzipped extracted Markdown for **6 hours** (`expirationTtl: 21600`) under fixed 132-byte ASCII keys (`v2:<sha256(url)>:<sha256(policy|variant)>`) with capped 5 MiB decompression and re-sanitization on every read.
  - **Cloudflare Cache API (`caches.default`):** Caches `200 OK` expanded feeds for **5 minutes** with `stale-while-revalidate=600` (`ctx.waitUntil`).
  - **Cloudflare Rate Limiting (`RATE_LIMITER`):** 60 requests / 60 seconds per client IP across all outbound-fetching routes (`429 Too Many Requests` + `Retry-After: 60`).

---

## Security & Egress Model

Every outbound network request in the application routes exclusively through **`egress.ts`** and is governed by [`THREAT_MODEL.md`](./THREAT_MODEL.md):

- **Single-egress invariant:** `tools/single-egress.sh` statically fails the build if any TypeScript file outside `egress.ts` (and `tests/`) references `fetch`, `WebSocket`, `EventSource`, `XMLHttpRequest`, `node:http(s)`/`net`/`tls`/`dgram`/`dns`, `undici`, `cloudflare:sockets`, or rogue listeners.
- **SSRF & self-expansion guard:** Refuses non-`http(s)` schemes, credentials, local names (`localhost`, `*.local`, `*.internal`), private/reserved/loopback/link-local/metadata IPv4 & IPv6 ranges (including mapped, NAT64, local-use NAT64, 6to4, and Teredo), and URLs targeting `FULL_RSS_SELF_HOSTS` or their resolved IP literals.
- **Fail-closed Cloudflare DoH validation:** Resolves both `A` and `AAAA` via `https://cloudflare-dns.com/dns-query` (RFC 8427), checking CNAME targets and failing closed on partial or full DNS errors.
- **Per-hop redirect & memory/time budgets:** Manual redirect loop (max 5 hops, re-validated per hop), 10-second per-hop timeout, 30-second aggregate deadline, and streaming byte caps (2 MiB feeds/OPML, 5 MiB articles/decompressed cache, 64 KiB MCP bodies, 8 MiB exported feeds, 200 max items).
- **Hardened headers & log redaction:** Strict CSP (`script-src 'self'` with zero inline scripts), `nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, and linear-time query/credential redaction in structured JSON logs (`log-sanitize.ts`).

---

## Endpoints & Query Parameters

| Endpoint | Methods | Description |
| --- | --- | --- |
| `/` | `GET`, `HEAD` | Editorial landing page & live subscription URL builder. |
| `/?url=<URL>` | `GET`, `HEAD` | Expand an RSS/Atom feed (or auto-discover from a site URL). |
| `/preview?url=<URL>` | `GET`, `HEAD` | Interactive feed preview, before/after comparison, diagnostics, and subscribe links. |
| `/discover?url=<URL>` | `GET`, `HEAD` | Website → feed autodiscovery (HTML picker or `?format=json`). |
| `/article?url=<URL>` | `GET`, `HEAD` | Single-article reader (`html` default, `?format=md`, or `?format=json`). |
| `/opml` | `GET`, `HEAD`, `POST` | Interactive OPML bulk converter (`POST /opml` returns rewritten `.opml`). |
| `/mcp` | `GET`, `HEAD`, `POST` | Streamable HTTP MCP server (`discover_feeds`, `expand_feed`, `extract_article`). |
| `/app.js` | `GET`, `HEAD` | Zero-dependency, zero-network progressive enhancement script. |

### Feed Query Parameters (`/?url=...` and `/preview?url=...`)

| Parameter | Values | Default |
| --- | --- | --- |
| `format` | `rss`, `atom`, `json`, `md` | `rss` |
| `images` | `1`, `0` | `1` (keep sanitized `http(s)` images) |
| `links` | `1`, `0` | `1` (keep sanitized `http(s)`/`mailto:` links) |
| `limit` | `1`–`15` | `10` |
| `mode` | `article` (Readability), `full` (cleaned body) | `article` |
| `summary` | `1`, `0` | `0` (prepend cached 2–3 bullet Workers AI TL;DR) |
| `include` | comma-separated keywords | *(none)* |
| `exclude` | comma-separated keywords | *(none)* |
| `minWords` | integer `0`–`5000` | `0` |
| `force` | `1`, `0` | `0` (skip items already containing full content) |
| `autodiscover` | `1`, `0` | `1` |

### Examples

```sh
# Expand a feed as RSS 2.0 (or auto-discover from a website homepage)
curl "https://fullrss.dev/?url=https%3A%2F%2Fpaul.kinlan.me"

# Expand as JSON Feed 1.1 with up to 5 articles and no images
curl "https://fullrss.dev/?url=https%3A%2F%2Fnews.ycombinator.com%2Frss&format=json&limit=5&images=0"

# Extract a single article as clean Markdown
curl "https://fullrss.dev/article?url=https%3A%2F%2Fpaul.kinlan.me%2F&format=md"

# List MCP tools over Streamable HTTP
curl -X POST "https://fullrss.dev/mcp" \
  -H "content-type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

---

## Local Development & Testing

Prerequisites: Node.js 22+ and a Cloudflare account (for deployment).

```sh
npm install
npm run cf-typegen   # regenerate worker-configuration.d.ts from wrangler.jsonc
npm run dev          # start local Wrangler dev server (http://localhost:8787)
```

Run the offline test suites and static invariants:

```sh
npm test                          # all unit, integration, and workerd Vitest suites
npm run typecheck                 # TypeScript strict check
bash tools/single-egress.sh       # enforce single-egress invariant
bash tools/full-gate.sh           # full landing gate (typecheck + single-egress + all Vitest)
```

---

## Architecture

| File | Responsibility |
| --- | --- |
| `worker.ts` | Cloudflare Workers entrypoint wiring `ARTICLE_CACHE`, `RATE_LIMITER`, `caches.default`, `FULL_RSS_SELF_HOSTS`, and `ctx.waitUntil`. |
| `server.ts` | HTTP routing, rate limiting, conditional HTTP (`ETag`/`304`/`HEAD`), Cache API, request deadline, and hardened response headers. |
| `egress.ts` | Single outbound network boundary (`parseFetchableUrl`, `guardedFetchWithUrl`, `guardedFetch`, DoH DNS checks, capped streams). |
| `content.ts` | Article extraction (`@mozilla/readability` + `linkedom/worker` + `cheerio` + `turndown`), metadata (byline/leadImage/readingTime), shared HTML sanitizer, single-flight coalescing, and 6-hour KV cache. |
| `summarize.ts` | Optional Workers AI (`@cf/meta/llama-3.2-3b-instruct`) TL;DR bullet summarization with 6-hour KV caching and HTML sanitization. |
| `feed.ts` | Unified input parsing (RSS 1.0/2.0, Atom 1.0, JSON Feed 1.0/1.1), bounded concurrent expansion, keyword/minWords filtering, diagnostics, and RSS 2.0 / Atom 1.0 / JSON Feed 1.1 / Markdown exporters. |
| `discover.ts` | Website HTML → RSS/Atom/JSON Feed autodiscovery via `egress.ts`. |
| `opml.ts` | Pure XML OPML 1.0/2.0 parser and bulk rewriter (2 MiB cap, zero network I/O). |
| `mcp.ts` | Streamable HTTP MCP JSON-RPC 2.0 endpoint (`/mcp`). |
| `templates/*.ts` | Editorial HTML templates (`layout.ts`, `index.ts`, `preview.ts`, `article.ts`, `opml.ts`) and zero-network `/app.js` (`client.ts`). |
| `log-sanitize.ts` | Linear-time log sanitizer redacting credentials, queries, fragments, and control characters. |
| `lib/turndown-worker.ts` | Workers adapter pairing `turndown` with `@mixmark-io/domino`. |

---

## Deployment

```sh
npm run cf-typegen
npm run deploy
```
