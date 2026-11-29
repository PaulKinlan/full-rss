/*
  discover.ts - website URL -> RSS / Atom / JSON Feed autodiscovery.

  All outbound requests route strictly through `egress.ts` (`guardedFetchWithUrl` + `readCappedText`),
  preserving the single-egress SSRF invariant.
*/

import { load } from "cheerio";
import {
  type FetchUrlOptions,
  guardedFetchWithUrl,
  readCappedText,
} from "./egress.ts";

export type DiscoveredFeed = {
  url: string;
  title: string;
  type: "rss" | "atom" | "json" | "xml";
  mimeType: string;
};

export type DiscoveryResult = {
  sourceUrl: string;
  pageTitle: string;
  feeds: DiscoveredFeed[];
};

const MAX_DISCOVERY_BYTES = 2 * 1024 * 1024;

const FEED_MIME_TYPES: Record<string, DiscoveredFeed["type"]> = {
  "application/rss+xml": "rss",
  "text/rss+xml": "rss",
  "application/atom+xml": "atom",
  "application/feed+json": "json",
  "application/json": "json",
  "application/xml": "xml",
  "text/xml": "xml",
};

const TYPE_PRIORITY: Record<DiscoveredFeed["type"], number> = {
  rss: 0,
  atom: 1,
  json: 2,
  xml: 3,
};

const resolveHttpUrl = (raw: string | undefined, baseUrl: string): string | null => {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed, baseUrl);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return parsed.href;
  } catch {
    return null;
  }
};

/** Heuristic check for whether a fetched document is an HTML page rather than an RSS/Atom XML feed. */
export const looksLikeHtml = (
  contentType: string | null | undefined,
  body: string,
): boolean => {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) {
    return true;
  }
  if (
    ct.includes("application/rss+xml") ||
    ct.includes("application/atom+xml") ||
    ct.includes("application/feed+json") ||
    ct.includes("application/xml") ||
    ct.includes("text/xml")
  ) {
    return false;
  }
  const head = body.slice(0, 512).trimStart().toLowerCase();
  return head.startsWith("<!doctype html") || head.startsWith("<html");
};

const classifyMime = (
  rawType: string | undefined,
  title: string,
): { kind: DiscoveredFeed["type"]; mime: string } | null => {
  const mime = (rawType ?? "").split(";")[0].trim().toLowerCase();
  const mapped = FEED_MIME_TYPES[mime];
  if (!mapped) return null;
  // Plain application/json on <link rel="alternate"> is sometimes oEmbed or WP-JSON; require feed cue.
  if (mime === "application/json") {
    const lowerTitle = title.toLowerCase();
    if (!lowerTitle.includes("feed") && !lowerTitle.includes("json")) {
      return null;
    }
  }
  return { kind: mapped, mime };
};

const LIKELY_FEED_HREF_RE =
  /(?:^|\/)(?:feed|rss|atom|index\.xml|rss\.xml|atom\.xml|feed\.xml|feed\.json|rss\.json)(?:\/)?(?:\?.*)?$/i;

/** Parse an HTML document and return deduplicated, prioritized feed URLs discovered in it. */
export const discoverFeedsFromHtml = (
  html: string,
  baseUrl: string,
): DiscoveryResult => {
  const $ = load(html);
  const pageTitle = $("title").first().text().trim();
  const seen = new Set<string>();
  const feeds: DiscoveredFeed[] = [];

  $("link[rel]").each((_idx, el) => {
    const link = $(el);
    const relTokens = (link.attr("rel") ?? "")
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean);
    if (!relTokens.includes("alternate")) return;

    const title = (link.attr("title") ?? "").trim();
    const classified = classifyMime(link.attr("type"), title);
    if (!classified) return;

    const href = resolveHttpUrl(link.attr("href"), baseUrl);
    if (!href || seen.has(href)) return;
    seen.add(href);

    feeds.push({
      url: href,
      title: title || pageTitle || href,
      type: classified.kind,
      mimeType: classified.mime,
    });
  });

  // Secondary fallback: if the page lacks <link rel="alternate">, scan same-origin <a> hints.
  if (feeds.length === 0) {
    let baseOrigin = "";
    try {
      baseOrigin = new URL(baseUrl).origin;
    } catch {
      baseOrigin = "";
    }
    $("a[href]").each((_idx, el) => {
      if (feeds.length >= 5) return;
      const anchor = $(el);
      const href = resolveHttpUrl(anchor.attr("href"), baseUrl);
      if (!href || seen.has(href)) return;
      try {
        const parsed = new URL(href);
        if (baseOrigin && parsed.origin !== baseOrigin) return;
        if (!LIKELY_FEED_HREF_RE.test(parsed.pathname)) return;
        seen.add(href);
        const text = anchor.text().trim();
        const lowerPath = parsed.pathname.toLowerCase();
        const type: DiscoveredFeed["type"] = lowerPath.includes("atom")
          ? "atom"
          : lowerPath.includes("json")
          ? "json"
          : "rss";
        feeds.push({
          url: href,
          title: text || pageTitle || href,
          type,
          mimeType: type === "atom"
            ? "application/atom+xml"
            : type === "json"
            ? "application/feed+json"
            : "application/rss+xml",
        });
      } catch {
        // Ignore unparseable hrefs.
      }
    });
  }

  feeds.sort((a, b) => TYPE_PRIORITY[a.type] - TYPE_PRIORITY[b.type]);

  return {
    sourceUrl: baseUrl,
    pageTitle,
    feeds,
  };
};

/** Fetch a public webpage through `egress.ts` and discover any RSS/Atom/JSON feeds linked from it. */
export const discoverFeeds = async (
  url: string,
  options?: FetchUrlOptions,
): Promise<DiscoveryResult> => {
  const { response, finalUrl } = await guardedFetchWithUrl(url, options);
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error(`Discovery target returned HTTP ${response.status}`);
  }
  const body = await readCappedText(response, MAX_DISCOVERY_BYTES);
  const contentType = response.headers.get("content-type") ?? "";

  if (!looksLikeHtml(contentType, body)) {
    // The URL itself already appears to be a feed document.
    const lower = contentType.toLowerCase();
    const type: DiscoveredFeed["type"] = lower.includes("atom")
      ? "atom"
      : lower.includes("json")
      ? "json"
      : "rss";
    return {
      sourceUrl: finalUrl.href,
      pageTitle: finalUrl.hostname,
      feeds: [
        {
          url: finalUrl.href,
          title: finalUrl.hostname,
          type,
          mimeType: lower.split(";")[0].trim() || "application/rss+xml",
        },
      ],
    };
  }

  return discoverFeedsFromHtml(body, finalUrl.href);
};
