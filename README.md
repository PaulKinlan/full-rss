# Full RSS

## Description

Full RSS takes an RSS or Atom feed and returns an RSS 2.0 feed containing the
full content of each article. It runs on **Cloudflare Workers** (`worker.ts`,
with Workers KV for gzipped article caching and `caches.default` for expanded
feed caching) and remains compatible with **Deno** (`main.ts`, with Deno KV).

## Features

- Fetches and processes RSS and Atom feeds to include full article content.
- Converts HTML content to Markdown (`cheerio` + `turndown`) and renders
  sanitized HTML (`marked` + `sanitize-html`).
- Caches gzipped article Markdown in Cloudflare KV (`ARTICLE_CACHE`, 60s
  `expirationTtl`) and expanded RSS responses in `caches.default` (60s TTL on
  custom domains).
- Strict SSRF, redirect, DNS, byte-cap, and self-expansion egress protections
  (`egress.ts`, documented in `THREAT_MODEL.md`).

## Cloudflare Workers (Primary Deployment)

### Setup & Development

```sh
npm install
npm run cf-typegen   # generate worker-configuration.d.ts from wrangler.jsonc
npm run typecheck    # TypeScript check
npm test             # Vitest + @cloudflare/vitest-pool-workers inside workerd
npm run dev          # local wrangler dev server
npm run deploy       # deploy to Cloudflare Workers
```

Configuration lives in `wrangler.jsonc`:

- **Entrypoint:** `worker.ts`
- **KV Namespace:** `ARTICLE_CACHE` -> `full-rss-cache`
- **Vars:** `FULL_RSS_SELF_HOSTS` (set to the deployed Worker host(s) so the
  self-expansion guard never relies on client-controlled `Host` headers)
- **Observability:** Workers Logs & Traces enabled (`head_sampling_rate: 1`)
- **Module alias:** `turndown` -> `./lib/turndown-worker.ts` (uses
  `@mixmark-io/domino` in Workers instead of turndown's browser build)

## Deno (Legacy / Local Compatibility)

1. Install [Deno](https://deno.land/).
2. Clone this repository.

## Usage

To start the server, run the following command:

```sh
deno run --unstable-kv --allow-net --allow-env main.ts
```

`--unstable-kv` is required: `Deno.openKv` is still an unstable API in the
pinned toolchain (Deno 2.9.7), and without the flag the process exits at boot
with `TypeError: Deno.openKv is not a function`.

Each remaining flag is measured, not habitual (full-rss-apm):

- `--allow-env` is whole-read, deliberately: importing the application pulls in
  npm CJS dependencies (undici, via cheerio and `@mikaelporttila/rss`) whose
  module-init code probes `process.env` (`NODE_V8_COVERAGE`, `UNDICI_NO_FG`), so
  a variable whitelist breaks on the next dependency bump with a `NotCapable`
  error far from the change that caused it. No code here writes to the
  environment.
- `--allow-read` and `--allow-write` are gone: boot plus a KV set/get round trip
  succeeds without them, because the default KV database lives under `DENO_DIR`
  and is not reached through the permission-gated filesystem APIs.
- `--allow-net` stays broad because fetching arbitrary public feeds and articles
  is the product. The egress filter is therefore the application layer, not the
  runtime: every outbound URL (the requester's `?url=` and every article link
  inside a fetched feed) goes through `egress.ts`, which refuses non-http(s)
  schemes, credentials, private, local, link-local or reserved targets
  (including a name that resolves to one) and the service's own host (a feed or
  article pointing back at us would make us expand ourselves), re-validates
  every redirect hop, bounds each request with a 10-second timeout, and caps how
  much of a response is buffered. Only a 2xx article response is converted and
  cached; an error page is not stored as an article.

### Configuration

| Variable              | What it is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `FULL_RSS_SELF_HOSTS` | Comma/whitespace-separated `host`, `host:port` or origin entries naming **this deployment**: `full-rss.example.com,www.full-rss.example.com`. A feed or article that points back at any of them — or at their addresses spelled as an IP literal — is refused (and while this service cannot resolve its own addresses, any IP-literal target is refused rather than checked, `full-rss-pxq`), because expanding itself is a request tree, ten items per level. **Set it in every deployment.** It cannot be derived from the request: `req.url` is built from the client's `Host` header, so a client could otherwise choose what "this service" means and point items at the real host (full-rss-647). Unset, the service falls back to the request's own origin and logs a warning once. A malformed value (a userinfo, path, query or fragment) or a non-http(s) origin (`file://host`, `data://host` — those parse to an opaque origin that can never match a request, so the guard would silently match nothing, full-rss-pm1) is a **boot failure**: the process refuses to start rather than serve a deployment that refuses every expansion. |

## Tests and gates

```sh
bash tools/fast-gate.sh   # changed/affected suites only — the gate for a single change
bash tools/full-gate.sh   # type-check plus every suite — the gate for a landing
```

Both are driven from one place, `tools/gate.conf`, and both run under
`deno test`; neither downloads anything. The fast gate selects suites from
`tools/suite-map.tsv` and **fails loudly** when a changed file maps to no suite,
so a new module needs a row there (the file's header explains the rules).
`fleet-check`/`fleet-check --fast` on the project VM run exactly these two
commands (`tools/check.conf`).

The landing gate also runs the static half: `deno check` on every module,
`deno lint` over the tree and `deno fmt --check` (`tools/gate.conf`'s
`STATIC_CMD`). Each of the three was added in the change that made it pass - the
tree was formatted in one whitespace-only commit (11 of 13 files) before the
format check joined, and lint went green first - so none of them is a red the
reader learns to ignore.

`deno.json` names **exact** dependency versions (`npm:cheerio@1.0.0`, not
`npm:cheerio@^1.0.0`) and `deno check` runs with `--frozen-lockfile`
(full-rss-w5z). Without the flag Deno's default is to _update_ `deno.lock` when
the import map asks for something the lock does not hold — so a dependency
change would resolve and rewrite the lock during the very check meant to catch
it, and the tree a reviewer reads would not be the dependency set that ran.

Unit suites live in `tests/unit/` and boundary (routing) suites in
`tests/integration/` (`deno test --allow-env tests`). Nothing binds a port or
opens KV at import time — `serve()` opens the KV handle and `main.ts` only calls
it under `import.meta.main` — so every domain function is importable from a
test. The application is split so that a change to one concern cannot collide
with another:

| file                     | what it owns                                                            |
| ------------------------ | ----------------------------------------------------------------------- |
| `worker.ts`              | the Cloudflare Workers entrypoint; wires KV, Cache API, and `waitUntil` |
| `lib/turndown-worker.ts` | Workers `@mixmark-io/domino` adapter aliased for `turndown`             |
| `main.ts`                | the entrypoint Deno Deploy runs; boot only                              |
| `server.ts`              | HTTP routing, status codes, feed cache, and the socket (`serve()`)      |
| `egress.ts`              | every outbound fetch: target validation, DNS/DoH, redirects, caps       |
| `log-sanitize.ts`        | attacker-controlled text made safe to log (`sanitizeForLog`)            |
| `feed.ts`                | a parsed feed to the RSS 2.0 document (`exportFeed`, `processFeed`)     |
| `content.ts`             | article fetch, HTML to markdown, gzipped KV cache (`fetchContent`)      |
| `templates/index.ts`     | the HTML landing/error page                                             |

## Endpoints

- `GET /?url=<URL>`: Fetches the full content of each article in the RSS feed at
  the specified URL.

```sh
curl "http://localhost:8000/?url=https://example.com/rss"
```
