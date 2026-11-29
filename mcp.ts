/*
  mcp.ts - Model Context Protocol (MCP) Streamable HTTP server for fullrss.dev (`POST /mcp`).

  Exposes three SSRF-hardened tools backed by the exact same egress guard, KV article cache, and byte caps
  as the public web service:
    * `discover_feeds`  - find RSS/Atom/JSON feeds on a public website
    * `expand_feed`     - fetch and expand a public RSS/Atom feed (or auto-discover from a site URL)
    * `extract_article` - fetch and extract a single public article as clean Markdown + metadata
*/

import {
  type ArticleCache,
  type ExtractMode,
  fetchArticle,
  type FetchContentOptions,
} from "./content.ts";
import { discoverFeeds, discoverFeedsFromHtml, looksLikeHtml } from "./discover.ts";
import {
  BlockedUrlError,
  type FetchUrlOptions,
  guardedFetchWithUrl,
  readCappedText,
} from "./egress.ts";
import {
  exportFeedAs,
  type FeedFormat,
  parseAnyFeed,
  parseFilterKeywords,
  processFeedWithDiagnostics,
} from "./feed.ts";
import { sanitizeForLog } from "./log-sanitize.ts";
import { type AiTextGenerator, summarizeArticle } from "./summarize.ts";

const MCP_PROTOCOL_VERSION = "2025-03-26";
const MAX_MCP_REQUEST_BYTES = 64 * 1024;
const MAX_FEED_BYTES = 2 * 1024 * 1024;

export type McpContext = {
  signal: AbortSignal;
  egressOptions: FetchUrlOptions;
  articleCache?: ArticleCache;
  summarizer?: AiTextGenerator;
  inFlight?: Map<string, Promise<string>>;
  structuredLogs?: boolean;
  serviceOrigin: string;
};

type JsonRpcRequest = {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
};

const MCP_HEADERS = {
  "content-type": "application/json; charset=utf-8",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'",
  "x-content-type-options": "nosniff",
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
};

const MCP_TOOLS = [
  {
    name: "discover_feeds",
    description:
      "Discover RSS, Atom, and JSON Feed URLs published by a public website URL.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public HTTP or HTTPS website or feed URL to inspect.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "expand_feed",
    description:
      "Fetch a public RSS/Atom feed (or auto-discover the primary feed from a website URL), extract full article contents, and return the expanded feed as JSON Feed 1.1, Markdown digest, RSS 2.0, or Atom 1.0.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public HTTP or HTTPS feed URL or website URL.",
        },
        format: {
          type: "string",
          enum: ["json", "md", "rss", "atom"],
          description: "Output format (default: json).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 15,
          description: "Maximum number of articles to expand (default: 5).",
        },
        images: {
          type: "boolean",
          description: "Include sanitized image tags/markdown (default: true).",
        },
        links: {
          type: "boolean",
          description: "Preserve clickable http(s) links (default: true).",
        },
        mode: {
          type: "string",
          enum: ["article", "full"],
          description: "Extraction mode: main article (default) or full body.",
        },
        summary: {
          type: "boolean",
          description:
            "Prepend a cached 2–3 bullet AI TL;DR summary to each expanded article (default: false).",
        },
        include: {
          type: "string",
          description:
            "Optional comma-separated keywords; keep only matching items.",
        },
        exclude: {
          type: "string",
          description:
            "Optional comma-separated keywords; drop matching items.",
        },
      },
      required: ["url"],
    },
  },
  {
    name: "extract_article",
    description:
      "Fetch a public article URL, run Mozilla Readability main-content extraction, and return clean Markdown plus metadata.",
    inputSchema: {
      type: "object",
      properties: {
        url: {
          type: "string",
          description: "Public HTTP or HTTPS article URL.",
        },
        images: {
          type: "boolean",
          description: "Include Markdown image links (default: true).",
        },
        links: {
          type: "boolean",
          description: "Preserve inline Markdown links (default: true).",
        },
        mode: {
          type: "string",
          enum: ["article", "full"],
          description: "Extraction mode: main article (default) or full body.",
        },
        summary: {
          type: "boolean",
          description: "Include an AI-generated TL;DR bullet list (default: false).",
        },
      },
      required: ["url"],
    },
  },
] as const;

const jsonRpcResult = (
  id: string | number | null,
  result: unknown,
  status = 200,
): Response =>
  new Response(
    JSON.stringify({ jsonrpc: "2.0", id, result }),
    { status, headers: MCP_HEADERS },
  );

const jsonRpcError = (
  id: string | number | null,
  code: number,
  message: string,
  status = 200,
): Response =>
  new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      error: { code, message: sanitizeForLog(message) },
    }),
    { status, headers: MCP_HEADERS },
  );

const toolSuccess = (text: string, structuredContent?: unknown) => ({
  content: [{ type: "text", text }],
  ...(structuredContent !== undefined ? { structuredContent } : {}),
});

const toolError = (message: string) => ({
  isError: true,
  content: [{ type: "text", text: sanitizeForLog(message) }],
});

const parseBoolean = (val: unknown, fallback: boolean): boolean =>
  typeof val === "boolean" ? val : fallback;

const parseMode = (val: unknown): ExtractMode =>
  val === "full" ? "full" : "article";

const parseFormat = (val: unknown): FeedFormat => {
  if (val === "rss" || val === "atom" || val === "json" || val === "md") {
    return val;
  }
  return "json";
};

const runTool = async (
  name: string,
  args: Record<string, unknown>,
  ctx: McpContext,
): Promise<ReturnType<typeof toolSuccess> | ReturnType<typeof toolError>> => {
  const url = typeof args.url === "string" ? args.url.trim() : "";
  if (!url) {
    return toolError("Missing required string argument: url");
  }

  try {
    if (name === "discover_feeds") {
      const discovery = await discoverFeeds(url, {
        ...ctx.egressOptions,
        signal: ctx.signal,
      });
      return toolSuccess(JSON.stringify(discovery, null, 2), discovery);
    }

    if (name === "extract_article") {
      const images = parseBoolean(args.images, true);
      const links = parseBoolean(args.links, true);
      const mode = parseMode(args.mode);
      const wantSummary = parseBoolean(args.summary, false);
      const fallbackStore: ArticleCache = ctx.articleCache ?? {
        getBytes: () => Promise.resolve(null),
        putBytes: () => Promise.resolve(),
      };
      const article = await fetchArticle(url, ctx.signal, fallbackStore, {
        ...ctx.egressOptions,
        inFlight: ctx.inFlight,
        structuredLogs: ctx.structuredLogs,
        images,
        links,
        mode,
      });
      const summary = wantSummary
        ? await summarizeArticle(article.title, article.markdown, {
          summarizer: ctx.summarizer,
          store: fallbackStore,
          structuredLogs: ctx.structuredLogs,
        })
        : null;
      const outputText = summary
        ? `**TL;DR**\n${summary.markdown}\n\n---\n\n${article.markdown}`
        : article.markdown;
      const payload = {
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
      };
      return toolSuccess(outputText, payload);
    }

    if (name === "expand_feed") {
      const format = parseFormat(args.format);
      const images = parseBoolean(args.images, true);
      const links = parseBoolean(args.links, true);
      const mode = parseMode(args.mode);
      const wantSummary = parseBoolean(args.summary, false);
      const include = parseFilterKeywords(
        typeof args.include === "string" ? args.include : undefined,
      );
      const exclude = parseFilterKeywords(
        typeof args.exclude === "string" ? args.exclude : undefined,
      );
      const rawLimit = typeof args.limit === "number" ? args.limit : 5;
      const limit = Math.max(1, Math.min(15, Math.floor(rawLimit)));

      let { response, finalUrl } = await guardedFetchWithUrl(url, {
        ...ctx.egressOptions,
        signal: ctx.signal,
      });
      if (!response.ok) {
        await response.body?.cancel();
        return toolError(`Feed URL returned HTTP ${response.status}`);
      }
      let rawText = await readCappedText(response, MAX_FEED_BYTES);
      let contentType = response.headers.get("content-type") ?? "";
      let resolvedFeedUrl = finalUrl.href;

      if (looksLikeHtml(contentType, rawText)) {
        const discovered = discoverFeedsFromHtml(rawText, finalUrl.href);
        if (discovered.feeds.length === 0) {
          return toolError(
            "URL returned an HTML page with no discoverable RSS/Atom feeds.",
          );
        }
        resolvedFeedUrl = discovered.feeds[0].url;
        const feedRes = await guardedFetchWithUrl(resolvedFeedUrl, {
          ...ctx.egressOptions,
          signal: ctx.signal,
        });
        if (!feedRes.response.ok) {
          await feedRes.response.body?.cancel();
          return toolError(
            `Discovered feed returned HTTP ${feedRes.response.status}`,
          );
        }
        resolvedFeedUrl = feedRes.finalUrl.href;
        contentType = feedRes.response.headers.get("content-type") ?? "";
        rawText = await readCappedText(feedRes.response, MAX_FEED_BYTES);
      }

      const parsed = await parseAnyFeed(rawText, contentType);
      const fallbackStore: ArticleCache = ctx.articleCache ?? {
        getBytes: () => Promise.resolve(null),
        putBytes: () => Promise.resolve(),
      };
      const contentOptions: FetchContentOptions = {
        ...ctx.egressOptions,
        inFlight: ctx.inFlight,
        structuredLogs: ctx.structuredLogs,
        images,
        links,
        mode,
      };
      const { feed, diagnostics } = await processFeedWithDiagnostics(
        parsed,
        ctx.signal,
        {
          ...contentOptions,
          maxArticles: limit,
          summary: wantSummary,
          summarizer: ctx.summarizer,
          filter: include.length > 0 || exclude.length > 0
            ? { include, exclude }
            : undefined,
        },
        fallbackStore,
      );
      const exported = exportFeedAs(feed, format, {
        images,
        links,
        selfFeedUrl: `${ctx.serviceOrigin}/?url=${
          encodeURIComponent(resolvedFeedUrl)
        }`,
      });
      return toolSuccess(exported.body, {
        feedUrl: resolvedFeedUrl,
        format,
        diagnostics: {
          totalItems: diagnostics.totalItems,
          expandedCount: diagnostics.expandedCount,
          cachedCount: diagnostics.cachedCount,
          skippedFullCount: diagnostics.skippedFullCount,
          filteredOutCount: diagnostics.filteredOutCount,
          summarizedCount: diagnostics.summarizedCount,
          fallbackCount: diagnostics.fallbackCount,
          durationMs: diagnostics.durationMs,
        },
      });
    }

    return toolError(`Unknown tool: ${name}`);
  } catch (e) {
    if (e instanceof BlockedUrlError) {
      return toolError(e.message);
    }
    return toolError(e instanceof Error ? e.message : String(e));
  }
};

/** Handle `GET /mcp` discovery metadata and `POST /mcp` Streamable HTTP JSON-RPC 2.0 requests. */
export const handleMcpRequest = async (
  req: Request,
  ctx: McpContext,
): Promise<Response> => {
  if (req.method === "GET" || req.method === "HEAD") {
    const info = {
      name: "fullrss.dev",
      version: "2.0.0",
      protocolVersion: MCP_PROTOCOL_VERSION,
      transport: "streamable-http",
      endpoint: `${ctx.serviceOrigin}/mcp`,
      description:
        "SSRF-hardened RSS/Atom feed autodiscovery, full-text feed expansion, and article extraction MCP server.",
      tools: MCP_TOOLS.map((t) => ({
        name: t.name,
        description: t.description,
      })),
    };
    return new Response(
      req.method === "HEAD" ? null : JSON.stringify(info, null, 2),
      { status: 200, headers: MCP_HEADERS },
    );
  }

  if (req.method !== "POST") {
    return new Response("Method not allowed", {
      status: 405,
      headers: {
        ...MCP_HEADERS,
        "content-type": "text/plain; charset=utf-8",
        allow: "GET, HEAD, POST",
      },
    });
  }

  let bodyText: string;
  try {
    bodyText = await readCappedText(req as unknown as Response, MAX_MCP_REQUEST_BYTES);
  } catch {
    return jsonRpcError(null, -32600, "Request body exceeds 64 KiB limit", 413);
  }

  let rpc: JsonRpcRequest;
  try {
    const parsed = JSON.parse(bodyText);
    if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return jsonRpcError(null, -32600, "Invalid JSON-RPC request object", 400);
    }
    rpc = parsed as JsonRpcRequest;
  } catch {
    return jsonRpcError(null, -32700, "Parse error: invalid JSON", 400);
  }

  const id = rpc.id ?? null;
  const method = rpc.method;

  if (rpc.jsonrpc !== "2.0" || typeof method !== "string") {
    return jsonRpcError(id, -32600, "Invalid JSON-RPC 2.0 envelope", 400);
  }

  // Notifications carry no `id` and expect 202 Accepted.
  if (method.startsWith("notifications/")) {
    return new Response(null, { status: 202, headers: MCP_HEADERS });
  }

  if (method === "initialize") {
    return jsonRpcResult(id, {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {
        tools: { listChanged: false },
      },
      serverInfo: {
        name: "fullrss.dev",
        version: "2.0.0",
      },
      instructions:
        "Use discover_feeds to find RSS/Atom feeds on a site, expand_feed to fetch full-text articles from a feed, and extract_article to turn any public webpage into clean Markdown.",
    });
  }

  if (method === "ping") {
    return jsonRpcResult(id, {});
  }

  if (method === "tools/list") {
    return jsonRpcResult(id, { tools: MCP_TOOLS });
  }

  if (method === "tools/call") {
    const toolName = typeof rpc.params?.name === "string"
      ? rpc.params.name
      : "";
    const toolArgs =
      rpc.params?.arguments != null &&
      typeof rpc.params.arguments === "object" &&
      !Array.isArray(rpc.params.arguments)
        ? (rpc.params.arguments as Record<string, unknown>)
        : {};
    if (!toolName) {
      return jsonRpcError(id, -32602, "Missing tool name in params.name");
    }
    const result = await runTool(toolName, toolArgs, ctx);
    return jsonRpcResult(id, result);
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
};
