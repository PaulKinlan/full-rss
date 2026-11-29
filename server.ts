/*
  server.ts - the HTTP boundary: route requests, validate URLs, enforce rate limits and request deadlines,
  auto-discover feeds from website URLs, expand feeds/articles, handle conditional HTTP (ETag / 304 / HEAD),
  serve the editorial UI (`/`, `/preview`, `/article`, `/discover`, `/opml`, `/app.js`), and expose the
  Streamable HTTP MCP server (`/mcp`).

  Importing this module binds nothing and performs no I/O; `worker.ts` is the thin Cloudflare Workers
  entrypoint that wires KV, Cache API, Rate Limiter, and `ctx.waitUntil` (full-rss-11b).
*/

import process from "node:process";
import {
  type ArticleCache,
  computeExtractVariantKey,
  computePolicyKey,
  type ExtractMode,
  fetchArticle,
  type FetchContentOptions,
  sha256Hex,
} from "./content.ts";
import {
  discoverFeeds,
  discoverFeedsFromHtml,
  looksLikeHtml,
} from "./discover.ts";
import {
  BlockedUrlError,
  type FetchUrlOptions,
  guardedFetchWithUrl,
  parseFetchableUrl,
  parseSelfHosts,
  readCappedText,
  type ResolveDns,
  resolveSelfAddresses,
} from "./egress.ts";
import {
  computeFeedEtag,
  DEFAULT_MAX_ARTICLES,
  exportFeedAs,
  FEED_CONTENT_TYPES,
  type FeedFormat,
  MAX_ALLOWED_ARTICLES,
  parseAnyFeed,
  parseFilterKeywords,
  processFeedWithDiagnostics,
} from "./feed.ts";
import { sanitizeForLog } from "./log-sanitize.ts";
import { handleMcpRequest } from "./mcp.ts";
import {
  buildExpandedFeedUrl,
  MAX_OPML_BYTES,
  rewriteOpml,
} from "./opml.ts";
import { type AiTextGenerator, summarizeArticle } from "./summarize.ts";
import { renderArticlePage } from "./templates/article.ts";
import { CLIENT_SCRIPT } from "./templates/client.ts";
import { index } from "./templates/index.ts";
import { renderOpmlPage } from "./templates/opml.ts";
import {
  renderDiscoveryPage,
  renderPreviewPage,
} from "./templates/preview.ts";

// The most feed document we will read, decompressed (full-rss-apm).
const MAX_FEED_BYTES = 2 * 1024 * 1024;
// Aggregate whole-request deadline in addition to each outbound fetch's 10s per-hop timeout.
const REQUEST_TIMEOUT_MS = 30_000;
/** Feed Cache API TTL in seconds (5 minutes fresh + 10 minutes stale-while-revalidate). */
export const FEED_CACHE_TTL_SECONDS = 300;
const FEED_CACHE_SWR_SECONDS = 600;

/** Minimal interface matching Cloudflare Workers' native `RateLimit` binding. */
export type RateLimiter = {
  limit(options: { key: string }): Promise<{ success: boolean }>;
};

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
  /** Optional Cloudflare Cache API store for expanded feed responses. */
  feedCache?: Cache;
  /** Optional Cloudflare Rate Limiting binding protecting outbound-fetching routes. */
  rateLimiter?: RateLimiter;
  /** Optional Workers AI text summarizer for `?summary=1` TL;DR bullet points. */
  summarizer?: AiTextGenerator;
  /** Optional waitUntil callback for background cache writes (bound to ctx.waitUntil). */
  waitUntil?: (promise: Promise<unknown>) => void;
  /** Override aggregate request timeout in ms. */
  requestTimeoutMs?: number;
  /** Emit structured JSON logs for Cloudflare Workers Observability. */
  structuredLogs?: boolean;
};

const SELF_HOSTS_ENV = "FULL_RSS_SELF_HOSTS";
const SELF_ADDRESS_TTL_MS = 5 * 60_000;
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

const selfOriginsFromConfig = (explicitRaw?: string): string[] => {
  const raw = explicitRaw !== undefined
    ? explicitRaw
    : (process.env[SELF_HOSTS_ENV] ?? null);
  if (raw === configuredRaw) return configuredOrigins;
  const parsed = parseSelfHosts(raw ?? undefined);
  configuredRaw = raw;
  configuredOrigins = parsed;
  return parsed;
};

export const validateSelfHostsConfig = (explicitRaw?: string): string[] =>
  selfOriginsFromConfig(explicitRaw);

let warnedUnconfigured = false;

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

const selfAddressesFor = async (
  origins: readonly string[],
  options?: HandleRequestOptions,
): Promise<string[] | null> => {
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

// Hardened headers shared across every response leaving this origin.
const BASE_SECURITY_HEADERS = {
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
};

// Standard HTML pages: zero inline scripts (`script-src 'self'` allows `/app.js` only), no external framing.
const HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  ...BASE_SECURITY_HEADERS,
};

// Reader & preview pages: also allow sanitized publisher http(s) images while keeping zero referrer leakage.
const PREVIEW_HTML_HEADERS = {
  "content-type": "text/html; charset=utf-8",
  "content-security-policy":
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; img-src https: http:; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  ...BASE_SECURITY_HEADERS,
};

const FEED_HEADERS = {
  "content-type": "application/rss+xml",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  ...BASE_SECURITY_HEADERS,
};

const JSON_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  ...BASE_SECURITY_HEADERS,
};

const SCRIPT_HEADERS = {
  "content-type": "text/javascript; charset=utf-8",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "cache-control": "public, max-age=3600",
  ...BASE_SECURITY_HEADERS,
};

const htmlResponse = async (
  message: string | undefined,
  status = 200,
  prefillUrl?: string,
  headOnly = false,
): Promise<Response> =>
  new Response(
    headOnly ? null : await index(message, { url: prefillUrl }),
    { status, headers: HTML_HEADERS },
  );

const streamHtmlResponse = async (
  streamPromise: Promise<ReadableStream<Uint8Array>>,
  status = 200,
  headers: Record<string, string> = HTML_HEADERS,
  headOnly = false,
): Promise<Response> => {
  const stream = await streamPromise;
  if (headOnly) {
    await stream.cancel();
    return new Response(null, { status, headers });
  }
  return new Response(stream, { status, headers });
};

const textResponse = (
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response =>
  new Response(message, {
    status,
    headers: {
      ...HTML_HEADERS,
      "content-type": "text/plain; charset=utf-8",
      ...extraHeaders,
    },
  });

const parseFormatParam = (raw: string | null): FeedFormat => {
  switch ((raw ?? "").trim().toLowerCase()) {
    case "atom":
      return "atom";
    case "json":
      return "json";
    case "md":
    case "markdown":
      return "md";
    case "rss":
    default:
      return "rss";
  }
};

const parseBoolParam = (
  params: URLSearchParams,
  name: string,
  defaultValue: boolean,
): boolean => {
  const values = params.getAll(name);
  if (values.length === 0) return defaultValue;
  const last = values[values.length - 1].trim().toLowerCase();
  if (last === "0" || last === "false" || last === "no" || last === "off") {
    return false;
  }
  if (last === "1" || last === "true" || last === "yes" || last === "on") {
    return true;
  }
  return defaultValue;
};

const parseLimitParam = (raw: string | null): number => {
  if (!raw) return DEFAULT_MAX_ARTICLES;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n)) return DEFAULT_MAX_ARTICLES;
  return Math.max(1, Math.min(MAX_ALLOWED_ARTICLES, n));
};

const parseModeParam = (raw: string | null): ExtractMode =>
  (raw ?? "").trim().toLowerCase() === "full" ? "full" : "article";

const parseMinWordsParam = (raw: string | null): number => {
  if (!raw) return 0;
  const n = Number.parseInt(raw, 10);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.min(5000, n);
};

const matchesIfNoneMatch = (
  header: string | null,
  etag: string,
): boolean => {
  if (!header) return false;
  if (header.trim() === "*") return true;
  const normalize = (tag: string) => tag.trim().replace(/^W\//i, "");
  const expected = normalize(etag);
  return header.split(",").some((part) => normalize(part) === expected);
};

const clientKeyForRateLimit = (req: Request): string => {
  const cfIp = req.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;
  const xff = req.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) return xff;
  return "anonymous";
};

const checkRateLimit = async (
  req: Request,
  options?: HandleRequestOptions,
): Promise<boolean> => {
  if (!options?.rateLimiter) return true;
  try {
    const outcome = await options.rateLimiter.limit({
      key: clientKeyForRateLimit(req),
    });
    return outcome.success;
  } catch (e) {
    logError(`Rate limiter check failed: ${e}`, options?.structuredLogs);
    return true;
  }
};

/** Build the canonical service origin from trusted config (`FULL_RSS_SELF_HOSTS`), never a spoofed Host. */
const trustedServiceOrigin = (
  req: Request,
  selfOrigins: readonly string[],
  configured: boolean,
): string => {
  if (configured && selfOrigins.length > 0) {
    return selfOrigins[0];
  }
  return new URL(req.url).origin;
};

const buildEgressContext = async (
  req: Request,
  options?: HandleRequestOptions,
) => {
  const { origins: selfOrigins, configured: selfHostsConfigured } =
    selfOriginsFor(req, options);
  const selfAddresses = await selfAddressesFor(selfOrigins, options);
  const egressOptions: FetchUrlOptions = {
    selfOrigins,
    selfAddresses,
    resolveDns: options?.resolveDns,
    dnsCache: options?.dnsCache,
  };
  const serviceOrigin = trustedServiceOrigin(
    req,
    selfOrigins,
    selfHostsConfigured,
  );
  return { selfOrigins, selfHostsConfigured, egressOptions, serviceOrigin };
};

const handleOpmlPost = async (
  req: Request,
  serviceOrigin: string,
): Promise<Response> => {
  let rawBody: string;
  try {
    rawBody = await readCappedText(req as unknown as Response, MAX_OPML_BYTES);
  } catch {
    return await streamHtmlResponse(
      renderOpmlPage(
        serviceOrigin,
        "OPML document exceeds the 2 MiB size limit.",
      ),
      413,
    );
  }

  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  let opmlXml = rawBody;
  let format: FeedFormat = "rss";
  let images = true;
  let links = true;
  let limit = DEFAULT_MAX_ARTICLES;
  let mode: ExtractMode = "article";
  let summary = false;
  let include = "";
  let exclude = "";

  if (ct.includes("application/x-www-form-urlencoded")) {
    const params = new URLSearchParams(rawBody);
    opmlXml = params.get("opml") ?? "";
    format = parseFormatParam(params.get("format"));
    images = parseBoolParam(params, "images", true);
    links = parseBoolParam(params, "links", true);
    limit = parseLimitParam(params.get("limit"));
    mode = parseModeParam(params.get("mode"));
    summary = parseBoolParam(params, "summary", false);
    include = (params.get("include") ?? "").trim();
    exclude = (params.get("exclude") ?? "").trim();
  }

  if (!opmlXml.trim()) {
    return await streamHtmlResponse(
      renderOpmlPage(serviceOrigin, "Please provide OPML XML content."),
      400,
    );
  }

  try {
    const result = rewriteOpml(opmlXml, {
      serviceOrigin,
      format,
      images,
      links,
      limit,
      mode,
      summary,
      include: include || undefined,
      exclude: exclude || undefined,
    });
    return new Response(result.xml, {
      status: 200,
      headers: {
        ...FEED_HEADERS,
        "content-type": "text/x-opml; charset=utf-8",
        "content-disposition":
          'attachment; filename="fullrss-subscriptions.opml"',
        "x-fullrss-opml-total": String(result.totalFeeds),
        "x-fullrss-opml-wrapped": String(result.wrappedCount),
      },
    });
  } catch (e) {
    return await streamHtmlResponse(
      renderOpmlPage(
        serviceOrigin,
        e instanceof Error ? e.message : "Could not parse OPML document.",
      ),
      400,
    );
  }
};

const handleRoutedRequest = async (
  req: Request,
  signal: AbortSignal,
  options?: HandleRequestOptions,
): Promise<Response> => {
  const parsedReqUrl = new URL(req.url);
  const { pathname, searchParams } = parsedReqUrl;
  const isHead = req.method === "HEAD";
  const isGetOrHead = req.method === "GET" || isHead;

  // Static progressive-enhancement script (`/app.js`).
  if (pathname === "/app.js") {
    if (!isGetOrHead) return textResponse("Method not allowed", 405);
    return new Response(isHead ? null : CLIENT_SCRIPT, {
      status: 200,
      headers: SCRIPT_HEADERS,
    });
  }

  // Streamable HTTP MCP endpoint (`/mcp`).
  if (pathname === "/mcp") {
    if (req.method === "POST") {
      if (!(await checkRateLimit(req, options))) {
        return new Response(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: {
              code: -32029,
              message: "Rate limit exceeded. Please retry in 60 seconds.",
            },
          }),
          {
            status: 429,
            headers: { ...JSON_HEADERS, "retry-after": "60" },
          },
        );
      }
    }
    const { egressOptions, serviceOrigin } = await buildEgressContext(
      req,
      options,
    );
    return await handleMcpRequest(req, {
      signal,
      egressOptions,
      articleCache: options?.articleCache,
      summarizer: options?.summarizer,
      inFlight: options?.inFlight,
      structuredLogs: options?.structuredLogs,
      serviceOrigin,
    });
  }

  // OPML bulk converter (`/opml`).
  if (pathname === "/opml") {
    const { origins, configured } = selfOriginsFor(req, options);
    const serviceOrigin = trustedServiceOrigin(req, origins, configured);
    if (isGetOrHead) {
      return await streamHtmlResponse(
        renderOpmlPage(serviceOrigin),
        200,
        HTML_HEADERS,
        isHead,
      );
    }
    if (req.method === "POST") {
      return await handleOpmlPost(req, serviceOrigin);
    }
    return textResponse("Method not allowed", 405);
  }

  // All remaining endpoints accept GET and HEAD only.
  if (!isGetOrHead) {
    return textResponse("Method not allowed", 405);
  }

  // Single-article reader (`/article`).
  if (pathname === "/article") {
    const url = searchParams.get("url")?.trim() ?? "";
    const { egressOptions, serviceOrigin } = await buildEgressContext(
      req,
      options,
    );
    const images = parseBoolParam(searchParams, "images", true);
    const links = parseBoolParam(searchParams, "links", true);
    const mode = parseModeParam(searchParams.get("mode"));
    const wantSummary = parseBoolParam(searchParams, "summary", false);
    const format = (searchParams.get("format") ?? "html").trim().toLowerCase();

    if (!url) {
      return await streamHtmlResponse(
        renderArticlePage({
          serviceOrigin,
          images,
          links,
          mode,
          summary: wantSummary,
        }),
        200,
        HTML_HEADERS,
        isHead,
      );
    }

    if (!(await checkRateLimit(req, options))) {
      return textResponse("Rate limit exceeded. Please retry shortly.", 429, {
        "retry-after": "60",
      });
    }

    try {
      await parseFetchableUrl(url, egressOptions);
    } catch (e) {
      if (e instanceof BlockedUrlError) {
        return await streamHtmlResponse(
          renderArticlePage({
            serviceOrigin,
            url,
            images,
            links,
            mode,
            warning:
              "This URL cannot be fetched: only public http(s) addresses are supported, not private, local or reserved networks - and not this service itself.",
          }),
          403,
          HTML_HEADERS,
          isHead,
        );
      }
      return await streamHtmlResponse(
        renderArticlePage({
          serviceOrigin,
          url,
          images,
          links,
          mode,
          warning: "Invalid URL parameter. Please enter a valid http(s) URL.",
        }),
        400,
        HTML_HEADERS,
        isHead,
      );
    }

    try {
      const fallbackStore: ArticleCache = options?.articleCache ?? {
        getBytes: () => Promise.resolve(null),
        putBytes: () => Promise.resolve(),
      };
      const article = await fetchArticle(url, signal, fallbackStore, {
        ...egressOptions,
        inFlight: options?.inFlight,
        structuredLogs: options?.structuredLogs,
        images,
        links,
        mode,
      });

      const summary = wantSummary
        ? await summarizeArticle(article.title, article.markdown, {
          summarizer: options?.summarizer,
          store: fallbackStore,
          structuredLogs: options?.structuredLogs,
        })
        : null;

      if (format === "md" || format === "markdown") {
        const mdBody = summary
          ? `> **TL;DR**\n>\n${
            summary.markdown.split("\n").map((l) => `> ${l}`).join("\n")
          }\n\n${article.markdown}`
          : article.markdown;
        const etag = `W/"${sha256Hex(mdBody).slice(0, 24)}"`;
        const headers = {
          ...FEED_HEADERS,
          "content-type": "text/markdown; charset=utf-8",
          etag,
          "x-fullrss-cache": article.cacheStatus,
        };
        if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
          return new Response(null, { status: 304, headers });
        }
        return new Response(isHead ? null : mdBody, {
          status: 200,
          headers,
        });
      }

      if (format === "json") {
        const payload = JSON.stringify(
          {
            url: article.finalUrl,
            title: article.title,
            byline: article.byline,
            siteName: article.siteName,
            leadImage: article.leadImage,
            wordCount: article.wordCount,
            readingTimeMinutes: article.readingTimeMinutes,
            cacheStatus: article.cacheStatus,
            ...(summary ? { summary: summary.markdown } : {}),
            markdown: article.markdown,
            html: summary ? `${summary.html}\n${article.html}` : article.html,
          },
          null,
          2,
        );
        return new Response(isHead ? null : payload, {
          status: 200,
          headers: { ...JSON_HEADERS, "x-fullrss-cache": article.cacheStatus },
        });
      }

      return await streamHtmlResponse(
        renderArticlePage({
          serviceOrigin,
          url,
          article,
          summaryHtml: summary?.html,
          summary: wantSummary,
          images,
          links,
          mode,
        }),
        200,
        PREVIEW_HTML_HEADERS,
        isHead,
      );
    } catch (e) {
      if (e instanceof BlockedUrlError) {
        return await streamHtmlResponse(
          renderArticlePage({
            serviceOrigin,
            url,
            images,
            links,
            mode,
            warning:
              "This article redirected to a URL that cannot be fetched (a private, local or reserved network address, or this service itself).",
          }),
          403,
          HTML_HEADERS,
          isHead,
        );
      }
      logError(`Failed to extract article: ${e}`, options?.structuredLogs);
      return await streamHtmlResponse(
        renderArticlePage({
          serviceOrigin,
          url,
          images,
          links,
          mode,
          warning: "Could not fetch or extract this article. Please check the URL.",
        }),
        500,
        HTML_HEADERS,
        isHead,
      );
    }
  }

  // Feed autodiscovery endpoint (`/discover`).
  if (pathname === "/discover") {
    const url = searchParams.get("url")?.trim() ?? "";
    if (!url) {
      return await htmlResponse(undefined, 200, undefined, isHead);
    }
    if (!(await checkRateLimit(req, options))) {
      return textResponse("Rate limit exceeded. Please retry shortly.", 429, {
        "retry-after": "60",
      });
    }
    const { egressOptions, serviceOrigin } = await buildEgressContext(
      req,
      options,
    );
    const wantsJson = searchParams.get("format") === "json" ||
      (req.headers.get("accept") ?? "").includes("application/json");

    try {
      await parseFetchableUrl(url, egressOptions);
    } catch (e) {
      const status = e instanceof BlockedUrlError ? 403 : 400;
      const msg = e instanceof BlockedUrlError
        ? "This URL cannot be fetched: only public http(s) addresses are supported, not private, local or reserved networks - and not this service itself."
        : "Invalid URL parameter. Please enter a valid URL e.g, https://paul.kinlan.me";
      if (wantsJson) {
        return new Response(JSON.stringify({ error: msg }), {
          status,
          headers: JSON_HEADERS,
        });
      }
      return await htmlResponse(msg, status, url, isHead);
    }

    try {
      const discovery = await discoverFeeds(url, { ...egressOptions, signal });
      if (wantsJson) {
        return new Response(
          isHead ? null : JSON.stringify(discovery, null, 2),
          { status: 200, headers: JSON_HEADERS },
        );
      }
      return await streamHtmlResponse(
        renderDiscoveryPage(discovery, serviceOrigin),
        200,
        HTML_HEADERS,
        isHead,
      );
    } catch (e) {
      if (e instanceof BlockedUrlError) {
        const msg =
          "This URL redirected to a URL that cannot be fetched (a private, local or reserved network address, or this service itself).";
        if (wantsJson) {
          return new Response(JSON.stringify({ error: msg }), {
            status: 403,
            headers: JSON_HEADERS,
          });
        }
        return await htmlResponse(msg, 403, url, isHead);
      }
      logError(`Failed to discover feeds: ${e}`, options?.structuredLogs);
      const msg = "There was an error scanning this website for feeds.";
      if (wantsJson) {
        return new Response(JSON.stringify({ error: msg }), {
          status: 500,
          headers: JSON_HEADERS,
        });
      }
      return await htmlResponse(msg, 500, url, isHead);
    }
  }

  // Feed expansion (`/`) and interactive feed preview (`/preview`).
  const isPreview = pathname === "/preview";
  if (pathname !== "/" && !isPreview) {
    return await htmlResponse(
      "Page not found. Enter a feed or website URL below.",
      404,
      undefined,
      isHead,
    );
  }

  const url = searchParams.get("url");
  if (!url) {
    return await htmlResponse(undefined, 200, undefined, isHead);
  }

  if (!(await checkRateLimit(req, options))) {
    if (isPreview) {
      return await htmlResponse(
        "Rate limit exceeded. Please wait a minute and try again.",
        429,
        url,
        isHead,
      );
    }
    return textResponse("Rate limit exceeded. Please retry in 60 seconds.", 429, {
      "retry-after": "60",
    });
  }

  const format = parseFormatParam(searchParams.get("format"));
  const images = parseBoolParam(searchParams, "images", true);
  const links = parseBoolParam(searchParams, "links", true);
  const limit = parseLimitParam(searchParams.get("limit"));
  const mode = parseModeParam(searchParams.get("mode"));
  const force = parseBoolParam(searchParams, "force", false);
  const autodiscover = parseBoolParam(searchParams, "autodiscover", true);
  const wantSummary = parseBoolParam(searchParams, "summary", false);
  const includeRaw = (searchParams.get("include") ?? "").trim();
  const excludeRaw = (searchParams.get("exclude") ?? "").trim();
  const includeKeywords = parseFilterKeywords(includeRaw);
  const excludeKeywords = parseFilterKeywords(excludeRaw);
  const minWords = parseMinWordsParam(searchParams.get("minWords"));

  const { selfHostsConfigured, egressOptions, serviceOrigin } =
    await buildEgressContext(req, options);

  let target: URL;
  try {
    target = await parseFetchableUrl(url, egressOptions);
  } catch (e) {
    if (e instanceof BlockedUrlError) {
      return await htmlResponse(
        "This URL cannot be fetched: only public http(s) addresses are supported, not private, local or reserved networks - and not this service itself.",
        403,
        url,
        isHead,
      );
    }
    return await htmlResponse(
      "Invalid URL parameter. Please enter a valid URL e.g, https://paul.kinlan.me/index.xml",
      400,
      url,
      isHead,
    );
  }

  // Consult Cloudflare Cache API for raw feed requests AFTER parseFetchableUrl succeeds.
  const feedCache = !isPreview && selfHostsConfigured
    ? options?.feedCache
    : undefined;
  let feedCacheKey: Request | undefined;
  if (feedCache != null) {
    const policyHash = sha256Hex(computePolicyKey(egressOptions));
    const filterKey = sha256Hex(
      `${includeKeywords.join(",")}|${excludeKeywords.join(",")}|${minWords}|s=${
        wantSummary ? "1" : "0"
      }`,
    ).slice(0, 16);
    const variant = `${computeExtractVariantKey({ mode, images, links })}&fmt=${format}&lim=${limit}&f=${
      force ? "1" : "0"
    }&fl=${filterKey}`;
    feedCacheKey = new Request(
      `https://full-rss.cache.internal/v3/feed?url=${
        encodeURIComponent(target.href)
      }&policy=${policyHash}&v=${encodeURIComponent(variant)}`,
      { method: "GET" },
    );
    try {
      const cached = await feedCache.match(feedCacheKey);
      if (cached != null) {
        logInfo(
          `Serving cached feed for ${url}`,
          options?.structuredLogs,
          { cache: "HIT", format },
        );
        const headers = new Headers(FEED_HEADERS);
        headers.set(
          "content-type",
          cached.headers.get("content-type") ?? FEED_CONTENT_TYPES[format],
        );
        for (
          const passthrough of [
            "cache-control",
            "etag",
            "x-fullrss-format",
            "x-fullrss-expanded",
            "x-fullrss-cached",
            "x-fullrss-fallback",
            "x-fullrss-filtered",
            "x-fullrss-summarized",
          ]
        ) {
          const val = cached.headers.get(passthrough);
          if (val != null) headers.set(passthrough, val);
        }
        headers.set("x-fullrss-cache", "HIT");

        const cachedEtag = headers.get("etag");
        if (
          cachedEtag != null &&
          matchesIfNoneMatch(req.headers.get("if-none-match"), cachedEtag)
        ) {
          await cached.body?.cancel();
          return new Response(null, { status: 304, headers });
        }
        if (isHead) {
          await cached.body?.cancel();
          return new Response(null, { status: 200, headers });
        }
        return new Response(cached.body, { status: 200, headers });
      }
    } catch (e) {
      logError(`Failed to read feed cache: ${e}`, options?.structuredLogs);
    }
  }

  logInfo(`Fetching feed from ${url}`, options?.structuredLogs);

  let feedXml: string;
  let feedContentType: string | null = null;
  let resolvedFeedUrl = target.href;
  let discoveredFrom: string | undefined;

  try {
    signal.throwIfAborted();
    const { response: feedResponse, finalUrl } = await guardedFetchWithUrl(
      target,
      { signal, ...egressOptions },
    );
    if (!feedResponse.ok) {
      await feedResponse.body?.cancel();
      return await htmlResponse(
        "There was an error fetching the feed. Please check the URL",
        500,
        url,
        isHead,
      );
    }
    resolvedFeedUrl = finalUrl.href;
    const rawBody = await readCappedText(feedResponse, MAX_FEED_BYTES);
    const upstreamCt = feedResponse.headers.get("content-type");
    feedContentType = upstreamCt;

    if (autodiscover && looksLikeHtml(upstreamCt, rawBody)) {
      const discovery = discoverFeedsFromHtml(rawBody, finalUrl.href);
      if (isPreview && discovery.feeds.length !== 1) {
        return await streamHtmlResponse(
          renderDiscoveryPage(discovery, serviceOrigin),
          200,
          HTML_HEADERS,
          isHead,
        );
      }
      if (discovery.feeds.length >= 1) {
        discoveredFrom = finalUrl.href;
        const chosenUrl = discovery.feeds[0].url;
        const second = await guardedFetchWithUrl(chosenUrl, {
          signal,
          ...egressOptions,
        });
        if (!second.response.ok) {
          await second.response.body?.cancel();
          return await htmlResponse(
            "There was an error fetching the discovered feed. Please check the URL",
            500,
            url,
            isHead,
          );
        }
        resolvedFeedUrl = second.finalUrl.href;
        feedContentType = second.response.headers.get("content-type");
        feedXml = await readCappedText(second.response, MAX_FEED_BYTES);
      } else {
        feedXml = rawBody;
      }
    } else {
      feedXml = rawBody;
    }
  } catch (e) {
    if (e instanceof BlockedUrlError) {
      return await htmlResponse(
        "This feed redirected to a URL that cannot be fetched (a private, local or reserved network address, or this service itself).",
        403,
        url,
        isHead,
      );
    }
    logError(`Failed to fetch the feed: ${e}`, options?.structuredLogs);
    return await htmlResponse(
      "There was an error fetching the feed. Please check the URL",
      500,
      url,
      isHead,
    );
  }

  try {
    const feed = await parseAnyFeed(feedXml, feedContentType);
    signal.throwIfAborted();
    const contentOptions: FetchContentOptions = {
      ...egressOptions,
      inFlight: options?.inFlight,
      structuredLogs: options?.structuredLogs,
      images,
      links,
      mode,
    };
    const { feed: fullFeed, diagnostics } = await processFeedWithDiagnostics(
      feed,
      signal,
      {
        ...contentOptions,
        maxArticles: limit,
        force,
        summary: wantSummary,
        summarizer: options?.summarizer,
        filter:
          includeKeywords.length > 0 || excludeKeywords.length > 0 || minWords > 0
            ? {
              include: includeKeywords,
              exclude: excludeKeywords,
              minWords,
            }
            : undefined,
      },
      options?.articleCache,
    );
    signal.throwIfAborted();

    logInfo(`Expanded feed ${resolvedFeedUrl}`, options?.structuredLogs, {
      cache: "MISS",
      format,
      totalItems: diagnostics.totalItems,
      expandedCount: diagnostics.expandedCount,
      cachedCount: diagnostics.cachedCount,
      skippedFullCount: diagnostics.skippedFullCount,
      filteredOutCount: diagnostics.filteredOutCount,
      summarizedCount: diagnostics.summarizedCount,
      fallbackCount: diagnostics.fallbackCount,
      durationMs: diagnostics.durationMs,
    });

    if (isPreview) {
      return await streamHtmlResponse(
        renderPreviewPage({
          serviceOrigin,
          feedUrl: resolvedFeedUrl,
          discoveredFrom,
          channelTitle: fullFeed.title?.value || resolvedFeedUrl,
          channelDescription: fullFeed.description,
          channelLink: fullFeed.links?.[0],
          format,
          images,
          links,
          limit,
          mode,
          summary: wantSummary,
          include: includeRaw,
          exclude: excludeRaw,
          minWords,
          diagnostics,
        }),
        200,
        PREVIEW_HTML_HEADERS,
        isHead,
      );
    }

    const selfFeedUrl = buildExpandedFeedUrl(serviceOrigin, resolvedFeedUrl, {
      format,
      images,
      links,
      limit,
      mode,
      summary: wantSummary,
      include: includeRaw || undefined,
      exclude: excludeRaw || undefined,
      minWords: minWords || undefined,
    });
    const exported = exportFeedAs(fullFeed, format, {
      images,
      links,
      selfFeedUrl,
    });
    const etag = computeFeedEtag(exported.body, format);

    const headers: Record<string, string> = {
      ...FEED_HEADERS,
      "content-type": exported.contentType,
      etag,
      "x-fullrss-format": format,
      "x-fullrss-expanded": String(
        diagnostics.expandedCount + diagnostics.cachedCount,
      ),
      "x-fullrss-cached": String(diagnostics.cachedCount),
      "x-fullrss-fallback": String(diagnostics.fallbackCount),
      "x-fullrss-cache": "MISS",
    };
    if (diagnostics.filteredOutCount > 0) {
      headers["x-fullrss-filtered"] = String(diagnostics.filteredOutCount);
    }
    if (diagnostics.summarizedCount > 0) {
      headers["x-fullrss-summarized"] = String(diagnostics.summarizedCount);
    }
    if (feedCache != null) {
      headers["cache-control"] =
        `public, max-age=${FEED_CACHE_TTL_SECONDS}, stale-while-revalidate=${FEED_CACHE_SWR_SECONDS}`;
    }

    const fullResponse = new Response(exported.body, { status: 200, headers });

    if (feedCache != null && feedCacheKey != null) {
      const putPromise = feedCache.put(feedCacheKey, fullResponse.clone())
        .catch((e) => {
          logError(
            `Failed to write feed cache: ${e}`,
            options?.structuredLogs,
          );
        });
      if (options?.waitUntil != null) {
        options.waitUntil(putPromise);
      } else {
        await putPromise;
      }
    }

    if (matchesIfNoneMatch(req.headers.get("if-none-match"), etag)) {
      await fullResponse.body?.cancel();
      return new Response(null, { status: 304, headers });
    }
    if (isHead) {
      await fullResponse.body?.cancel();
      return new Response(null, { status: 200, headers });
    }
    return fullResponse;
  } catch (e) {
    logError(
      `Failed to parse feed or item: ${e}`,
      options?.structuredLogs,
    );
    return await htmlResponse(
      "There was an error parsing the feed or an item in the feed. Please check the URL is a valid feed",
      500,
      url,
      isHead,
    );
  }
};

const needsRequestDeadline = (req: Request): boolean => {
  const { pathname, searchParams } = new URL(req.url);
  if (pathname === "/mcp" && req.method === "POST") return true;
  if (
    (req.method === "GET" || req.method === "HEAD") &&
    (pathname === "/" ||
      pathname === "/preview" ||
      pathname === "/article" ||
      pathname === "/discover") &&
    Boolean(searchParams.get("url"))
  ) {
    return true;
  }
  return false;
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

  if (!needsRequestDeadline(req)) {
    return handleRoutedRequest(req, new AbortController().signal, options);
  }

  const parsedUrl = new URL(req.url);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), requestTimeoutMs);
  let onAbort: (() => void) | undefined;
  const expired = new Promise<Response>((resolve, reject) => {
    onAbort = () => {
      if (parsedUrl.pathname === "/mcp") {
        resolve(
          new Response(
            JSON.stringify({
              jsonrpc: "2.0",
              id: null,
              error: {
                code: -32004,
                message: "Request timed out after deadline.",
              },
            }),
            { status: 504, headers: JSON_HEADERS },
          ),
        );
        return;
      }
      htmlResponse(
        "This feed took too long to process. Please try again.",
        504,
        parsedUrl.searchParams.get("url") ?? undefined,
        req.method === "HEAD",
      ).then(resolve, reject);
    };
    controller.signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([
      handleRoutedRequest(req, controller.signal, options),
      expired,
    ]);
  } finally {
    clearTimeout(timer);
    controller.signal.removeEventListener("abort", onAbort!);
  }
};
