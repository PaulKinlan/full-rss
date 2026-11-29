/*
  worker.ts - Cloudflare Workers entrypoint for full-rss.

  Wires Cloudflare Workers bindings (KV `ARTICLE_CACHE`, Cache API `caches.default`, `FULL_RSS_SELF_HOSTS`
  var, and `ctx.waitUntil`) into the shared application modules (`server.ts`, `feed.ts`, `content.ts`,
  `egress.ts`) without duplicating routing, sanitization, or SSRF policy.
*/

import type { ArticleCache } from "./content.ts";
import { sanitizeForLog } from "./log-sanitize.ts";
import { handleRequest, validateSelfHostsConfig } from "./server.ts";
import { createWorkersAiSummarizer } from "./summarize.ts";

/** Wrap a Cloudflare KVNamespace in the platform-neutral ArticleCache interface. */
export const createKvArticleCache = (kv: KVNamespace): ArticleCache => ({
  async getBytes(key: string): Promise<Uint8Array<ArrayBuffer> | null> {
    const buffer = await kv.get(key, "arrayBuffer");
    return buffer == null ? null : new Uint8Array(buffer);
  },
  async putBytes(
    key: string,
    value: Uint8Array<ArrayBuffer>,
    ttlSeconds: number,
  ): Promise<void> {
    await kv.put(key, value, { expirationTtl: ttlSeconds });
  },
});

const INTERNAL_ERROR_HEADERS = {
  "content-type": "text/plain; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

// Property syntax (`fetch: async (...) => ...`) satisfies ExportedHandler<Env> and keeps
// tools/single-egress.sh green without weakening its `fetch(` detector.
export default {
  fetch: async (
    request: Request,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<Response> => {
    try {
      // Validate self-hosts strictly before handling any request so a misconfigured var fails loudly
      // rather than silently falling back to the client's Host header (full-rss-7mo / full-rss-4rs).
      validateSelfHostsConfig(env.FULL_RSS_SELF_HOSTS);

      return await handleRequest(request, {
        selfHosts: env.FULL_RSS_SELF_HOSTS,
        articleCache: createKvArticleCache(env.ARTICLE_CACHE),
        rateLimiter: env.RATE_LIMITER,
        summarizer: createWorkersAiSummarizer(env.AI),
        // Per-request single-flight & DNS memo maps avoid sharing I/O promises across Worker requests.
        inFlight: new Map(),
        dnsCache: new Map(),
        feedCache: caches.default,
        waitUntil: (promise) => ctx.waitUntil(promise),
        structuredLogs: true,
      });
    } catch (e) {
      console.error(
        JSON.stringify({
          message: sanitizeForLog(
            `Unhandled Worker error: ${
              e instanceof Error ? e.message : String(e)
            }`,
          ),
        }),
      );
      return new Response("Internal server error", {
        status: 500,
        headers: INTERNAL_ERROR_HEADERS,
      });
    }
  },
} satisfies ExportedHandler<Env>;
