/*
  server.ts - the HTTP side: validate ?url=, fetch the feed document, parse it, hand the parsed feed to
  feed.ts, and turn every outcome into a response. `serve()` owns the socket and opens the KV handle, so
  importing this module binds nothing; main.ts is the thin file Deno Deploy runs (full-rss-11b).

  We never cache the feed, we want any RSS reader to always get the latest feed. (TODO: maybe introduce some
  basic caching for the feed itself)
*/

import { parseFeed } from "@mikaelporttila/rss";
import { index } from "./templates/index.ts";
import {
  ARTICLE_CACHE_TTL_SECONDS,
  type ArticleCache,
  computePolicyKey,
  type FetchContentOptions,
  openKv,
  sha256Hex,
} from "./content.ts";
import { exportFeed, processFeed } from "./feed.ts";
import {
  BlockedUrlError,
  type FetchUrlOptions,
  guardedFetch,
  parseFetchableUrl,
  parseSelfHosts,
  readCappedText,
  type ResolveDns,
  resolveSelfAddresses,
} from "./egress.ts";
import { sanitizeForLog } from "./log-sanitize.ts";

// The most feed document we will read, decompressed. A feed that arrives larger than this is refused
// rather than buffered and parsed (full-rss-apm).
const MAX_FEED_BYTES = 2 * 1024 * 1024;
// The full feed, including DNS, redirects, body reads and up to ten sequential article expansions,
// has one budget in addition to each outbound fetch's per-hop timeout.
const REQUEST_TIMEOUT_MS = 30_000;

/** Runtime dependencies and options injected by Cloudflare Workers (or tests). */
export type HandleRequestOptions = {
  /** Override FULL_RSS_SELF_HOSTS (Workers passes env.FULL_RSS_SELF_HOSTS here). */
  selfHosts?: string;
  /** Override the article cache (Workers passes its KV-backed ArticleCache here). */
  articleCache?: ArticleCache;
  /** Optional per-request single-flight map (Workers creates one per request to avoid cross-request I/O). */
  inFlight?: Map<string, Promise<string>>;
  /** Optional per-request DNS answer memo for the default resolver (reduces DoH subrequests). */
  dnsCache?: Map<string, string[]>;
  /** Optional custom DNS resolver (primarily for tests). */
  resolveDns?: ResolveDns;
  /** Optional Cloudflare Cache API store for expanded RSS responses. */
  feedCache?: Cache;
  /** Optional waitUntil callback for background cache writes (bound to ctx.waitUntil). */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Override aggregate request timeout in ms. */
  requestTimeoutMs?: number;
  /** Emit structured JSON logs for Cloudflare Workers Observability. */
  structuredLogs?: boolean;
};

type DenoServerRuntime = {
  env?: { get(key: string): string | undefined };
  serve?: (handler: (req: Request) => Promise<Response>) => unknown;
};

const getDeno = (): DenoServerRuntime | undefined =>
  (globalThis as { Deno?: DenoServerRuntime }).Deno;

// Where this service names ITSELF. `req.url` cannot do it: it is built from the client's `Host` header (and an
// absolute-form request line overrides it), so a client sending `Host: attacker.example` made the
// self-expansion guard compare against the attacker's host and the amplification loop reopened (full-rss-647).
// Comma/whitespace-separated `host`, `host:port` or origin; every deployment that expands feeds should set it.
const SELF_HOSTS_ENV = "FULL_RSS_SELF_HOSTS";
// How long this service's own resolved addresses are reused. They change only on a redeploy, and one lookup
// per request would put a DNS round trip on the path of every expansion.
const SELF_ADDRESS_TTL_MS = 5 * 60_000;
// A failed lookup is retried soon rather than cached as "this service has no addresses".
const SELF_ADDRESS_RETRY_MS = 30_000;

let configuredRaw: string | null | undefined;
let configuredOrigins: string[] = [];

const logInfo = (
  message: string,
  structured: boolean | undefined,
  extra?: Record<string, unknown>,
): void => {
  if (structured) {
    console.log(
      JSON.stringify({ message: sanitizeForLog(message), ...extra }),
    );
  } else {
    console.log(sanitizeForLog(message));
  }
};

const logWarn = (
  message: string,
  structured: boolean | undefined,
): void => {
  if (structured) {
    console.warn(JSON.stringify({ message: sanitizeForLog(message) }));
  } else {
    console.warn(message);
  }
};

const logError = (
  message: string,
  structured: boolean | undefined,
  extra?: Record<string, unknown>,
): void => {
  if (structured) {
    console.error(
      JSON.stringify({ message: sanitizeForLog(message), ...extra }),
    );
  } else {
    console.error(sanitizeForLog(message));
  }
};

/**
 * The configured self hosts, re-parsed only when the environment value changes (so a suite can set it).
 *
 * PARSE FIRST, ASSIGN AFTER. Caching the raw value before parsing it made a malformed configuration throw once
 * and then quietly return the previous (empty) origins, because the second read matched the cache key and
 * skipped the parse - i.e. the value the process would then guard with was "this service has no configured
 * hosts", which falls back to the client-chosen Host header, the very hole this configuration exists to close
 * (full-rss-4rs). A malformed value must throw on every read.
 */
const selfOriginsFromConfig = (explicitRaw?: string): string[] => {
  const raw = explicitRaw !== undefined
    ? explicitRaw
    : (getDeno()?.env?.get(SELF_HOSTS_ENV) ?? null);
  if (raw === configuredRaw) return configuredOrigins;
  const parsed = parseSelfHosts(raw ?? undefined);
  configuredRaw = raw;
  configuredOrigins = parsed;
  return parsed;
};

/**
 * Parse the configured self hosts now, and throw if they are malformed. `serve()` calls this BEFORE the
 * socket is bound, so a typo stops the process from starting: the alternative is a deployment that looks
 * healthy, answers the home page, and then fails every feed expansion with a 500 on the first request
 * (full-rss-7mo). The per-request path parses defensively too, which is what the suites exercise.
 */
export const validateSelfHostsConfig = (explicitRaw?: string): string[] =>
  selfOriginsFromConfig(explicitRaw);

let warnedUnconfigured = false;

/**
 * The hosts this service answers on. Configuration wins; the origin the request arrived on is only a
 * development fallback when nothing is configured, and it says so in the log once, because in that mode a
 * client-chosen `Host` decides what "this service" means (full-rss-647).
 */
const selfOriginsFor = (
  req: Request,
  options?: HandleRequestOptions,
): { origins: string[]; configured: boolean } => {
  const configured = selfOriginsFromConfig(options?.selfHosts);
  if (configured.length > 0) return { origins: configured, configured: true };
  if (!warnedUnconfigured) {
    warnedUnconfigured = true;
    logWarn(
      `${SELF_HOSTS_ENV} is not set: this service is identifying itself by the request's own Host header, which the client chooses. Set it to this service's public host(s) in any deployment.`,
      options?.structuredLogs,
    );
  }
  return { origins: [new URL(req.url).origin], configured: false };
};

let selfAddressCache:
  | { key: string; addresses: string[] | null; expiresAt: number }
  | undefined;

/**
 * This service's own addresses, for the IP-LITERAL spelling of it only (cached, best effort). A target's
 * resolved answers are never compared against these - see resolveSelfAddresses for why a shared CDN address
 * cannot establish identity (full-rss-og0).
 *
 * `null` means "this deployment has addresses, but not ones we could learn" - a failed lookup, no resolver
 * at all, or ANY ONE configured host that could not be resolved, because a partial answer would look complete
 * here and leave the failing host's own IP-literal spelling unguarded (full-rss-0b2). egress.ts treats that
 * as a reason to refuse an IP-literal target instead of letting one through
 * unexamined (full-rss-pxq). It is named rather than spelled as an empty array because an empty array is what a
 * caller passes when it supplies no self-identity at all, and that is a different claim.
 */
const selfAddressesFor = async (
  origins: readonly string[],
  options?: HandleRequestOptions,
): Promise<string[] | null> => {
  // Custom resolvers (used by tests) bypass the process-wide cache so each test sees its own resolver.
  const useCache = options?.resolveDns == null;
  const key = origins.join(",");
  const now = Date.now();
  if (
    useCache && selfAddressCache?.key === key &&
    now < selfAddressCache.expiresAt
  ) {
    return selfAddressCache.addresses;
  }
  let addresses: string[] | null = [];
  try {
    addresses = await resolveSelfAddresses(origins, options?.resolveDns);
  } catch (e) {
    logError(
      `Could not resolve this service's own addresses: ${e}`,
      options?.structuredLogs,
    );
  }
  const known = addresses != null && addresses.length > 0 ? addresses : null;
  if (known == null) {
    // Once per cache fill, not once per request: this is a degraded mode that changes what the service
    // answers (IP-literal targets are refused), so it must not be silent (full-rss-pxq).
    logError(
      `Could not determine this service's own addresses (${key}); IP-literal targets are refused until the lookup succeeds. Set ${SELF_HOSTS_ENV} to hostnames that resolve, or to the literals themselves.`,
      options?.structuredLogs,
    );
  }
  if (useCache) {
    selfAddressCache = {
      key,
      addresses: known,
      expiresAt: now +
        (known != null ? SELF_ADDRESS_TTL_MS : SELF_ADDRESS_RETRY_MS),
    };
  }
  return known;
};

// Every rendered page (including errors and the deadline retry page) uses the same policy. The index has
// one inline style and no scripts; allow that style without allowing any script or external resource.
//
// This is the policy, not a page's policy: every response this service writes carries it, and only the
// content type changes with the body (see textResponse below).
const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

// The RSS document is served to feed readers, so it carries no HTML policy - but it still leaves this origin,
// and a browser that opens it directly must not sniff it into something executable or frame this service.
// Same reason as HTML_HEADERS: the factory's feed-response finding (full-rss-bxs).
const FEED_HEADERS = {
  "content-type": "application/rss+xml",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

const htmlResponse = async (
  message: string | undefined,
  status = 200,
): Promise<Response> =>
  new Response(await index(message), { status, headers: HTML_HEADERS });

/*
  The one response whose body is not a document: a rejection is one line of plain text, so it says so in its
  content type instead of pretending to be HTML - but it still leaves this origin, so it carries the same
  hardened policy every other response carries (full-rss-cl4). It used to be a bare
  `new Response("Method not allowed", { status: 405 })`: the only response a browser could sniff into another
  type or frame, and the factory finding tm-response-header-invariant-bypass is exactly that gap between the
  header sets a page and a feed got and the one nothing gave.
*/
const textResponse = (message: string, status: number): Response =>
  new Response(message, {
    status,
    headers: { ...HTML_HEADERS, "content-type": "text/plain; charset=utf-8" },
  });

const handleFeedRequest = async (
  req: Request,
  signal: AbortSignal,
  options?: HandleRequestOptions,
): Promise<Response> => {
  if (req.method !== "GET") {
    return textResponse("Method not allowed", 405);
  }

  const { searchParams } = new URL(req.url);
  const url = searchParams.get("url");

  if (!url) {
    return htmlResponse(undefined);
  }

  // The hosts this service answers on, AND the addresses they resolve to, and nothing here may fetch either: a
  // feed or article URL that points back at us is this service expanding itself, ten items at a time
  // (full-rss-qxz). Both come from configuration, never from the request - see SELF_HOSTS_ENV (full-rss-647).
  const { origins: selfOrigins, configured: selfHostsConfigured } =
    selfOriginsFor(req, options);
  const selfAddresses = await selfAddressesFor(selfOrigins, options);
  const egressOptions: FetchUrlOptions = {
    selfOrigins,
    selfAddresses,
    resolveDns: options?.resolveDns,
    dnsCache: options?.dnsCache,
  };

  // What we may fetch is egress.ts's decision: a typo keeps the historical 400, a target this service must
  // not fetch (private network, localhost, credentials, non-http) gets its own 403 (full-rss-apm).
  let target: URL;
  try {
    target = await parseFetchableUrl(url, egressOptions);
  } catch (e) {
    if (e instanceof BlockedUrlError) {
      return htmlResponse(
        "This URL cannot be fetched: only public http(s) addresses are supported, not private, local or reserved networks - and not this service itself.",
        403,
      );
    }
    return htmlResponse(
      "Invalid URL parameter. Please enter a valid URL e.g, https://paul.kinlan.me/index.xml",
      400,
    );
  }

  // Only consult the Cloudflare Cache API AFTER parseFetchableUrl succeeds AND when FULL_RSS_SELF_HOSTS is
  // explicitly configured (so the egress policy is stable across requests). Key includes the SHA-256 of the
  // egress policy so different policies can never share a cached expanded feed.
  const feedCache = selfHostsConfigured ? options?.feedCache : undefined;
  let feedCacheKey: Request | undefined;
  if (feedCache != null) {
    const policyHash = sha256Hex(computePolicyKey(egressOptions));
    feedCacheKey = new Request(
      `https://full-rss.cache.internal/v1/feed?url=${
        encodeURIComponent(target.href)
      }&policy=${policyHash}`,
      { method: "GET" },
    );
    try {
      const cached = await feedCache.match(feedCacheKey);
      if (cached != null) {
        logInfo(
          `Serving cached feed for ${url}`,
          options?.structuredLogs,
          { cache: "HIT" },
        );
        const headers = new Headers(FEED_HEADERS);
        const cacheControl = cached.headers.get("cache-control");
        if (cacheControl != null) {
          headers.set("cache-control", cacheControl);
        }
        return new Response(cached.body, { status: 200, headers });
      }
    } catch (e) {
      logError(
        `Failed to read feed cache: ${e}`,
        options?.structuredLogs,
      );
    }
  }

  logInfo(`Fetching feed from ${url}`, options?.structuredLogs);

  // guardedFetch re-validates every redirect hop and bounds each request in time; readCappedText bounds
  // the document in memory. A timeout, an unreachable host or an oversized feed all land in the catch.
  let feedXml: string;
  try {
    signal.throwIfAborted();
    const feedResponse = await guardedFetch(target, {
      signal,
      ...egressOptions,
    });
    if (!feedResponse.ok) {
      // Release the upstream socket before answering (tm-unreleased-upstream-body): an unconsumed body
      // pins the pooled connection until GC, and under load a run of 404/500 upstreams would hold sockets
      // for responses nobody reads. The article path (content.ts) and the redirect hops (egress.ts) cancel
      // for the same reason; this was the one return that did not.
      await feedResponse.body?.cancel();
      return htmlResponse(
        "There was an error fetching the feed. Please check the URL",
        500,
      );
    }
    feedXml = await readCappedText(feedResponse, MAX_FEED_BYTES);
  } catch (e) {
    if (e instanceof BlockedUrlError) {
      // The feed redirected somewhere this service must not follow.
      return htmlResponse(
        "This feed redirected to a URL that cannot be fetched (a private, local or reserved network address, or this service itself).",
        403,
      );
    }
    logError(`Failed to fetch the feed: ${e}`, options?.structuredLogs);
    return htmlResponse(
      "There was an error fetching the feed. Please check the URL",
      500,
    );
  }

  try {
    const feed = await parseFeed(feedXml);
    signal.throwIfAborted();
    const contentOptions: FetchContentOptions = {
      ...egressOptions,
      inFlight: options?.inFlight,
      structuredLogs: options?.structuredLogs,
    };
    const fullFeed = await processFeed(
      feed,
      signal,
      contentOptions,
      options?.articleCache,
    );
    signal.throwIfAborted();

    const headers = feedCache != null
      ? {
        ...FEED_HEADERS,
        "cache-control": `public, max-age=${ARTICLE_CACHE_TTL_SECONDS}`,
      }
      : FEED_HEADERS;
    const response = new Response(exportFeed(fullFeed), { headers });

    if (feedCache != null && feedCacheKey != null) {
      const putPromise = feedCache.put(feedCacheKey, response.clone()).catch(
        (e) => {
          logError(
            `Failed to write feed cache: ${e}`,
            options?.structuredLogs,
          );
        },
      );
      if (options?.waitUntil != null) {
        options.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    }

    return response;
  } catch (e) {
    logError(
      `Failed to parse feed or item: ${e}`,
      options?.structuredLogs,
    );
    return htmlResponse(
      "There was an error parsing the feed or an item in the feed. Please check the URL is a valid feed",
      500,
    );
  }
};

export const handleRequest = async (
  req: Request,
  requestTimeoutMsOrOptions: number | HandleRequestOptions = REQUEST_TIMEOUT_MS,
): Promise<Response> => {
  const options = typeof requestTimeoutMsOrOptions === "number"
    ? undefined
    : requestTimeoutMsOrOptions;
  const requestTimeoutMs = typeof requestTimeoutMsOrOptions === "number"
    ? requestTimeoutMsOrOptions
    : (requestTimeoutMsOrOptions.requestTimeoutMs ?? REQUEST_TIMEOUT_MS);

  // The home page and method rejection do no upstream work; only expansion needs a deadline.
  if (req.method !== "GET" || !new URL(req.url).searchParams.get("url")) {
    return handleFeedRequest(req, new AbortController().signal, options);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  let onAbort: (() => void) | undefined;
  const expired = new Promise<Response>((resolve, reject) => {
    onAbort = () => {
      htmlResponse("This feed took too long to process. Please try again.", 504)
        .then(resolve, reject);
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    // Racing bounds even non-cancellable work (DNS, KV, parsing). The losing promise remains observed,
    // so a late failure cannot become an unhandled rejection.
    return await Promise.race([
      handleFeedRequest(req, controller.signal, options),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort!);
  }
};

export const serve = async (): Promise<void> => {
  // Fail here, not on the first request: a malformed FULL_RSS_SELF_HOSTS is a deployment error, and a
  // process that starts and then refuses every expansion is worse than one that refuses to start
  // (full-rss-7mo).
  validateSelfHostsConfig();
  // Open the KV handle at boot and only at boot: an unavailable KV must fail here, loudly, instead of
  // failing per article inside processFeed's error handling (which would silently degrade every feed to
  // summaries only).
  await openKv();
  const denoServe = getDeno()?.serve;
  if (typeof denoServe !== "function") {
    throw new Error("Deno.serve is unavailable in this runtime");
  }
  denoServe((req) => handleRequest(req));
};
