/*
  feed.ts - the feed itself:
    * `processFeed` / `processFeedWithDiagnostics` expands up to `maxArticles` emittable items concurrently
      (bounded worker pool, smart skip for already-full content, per-item diagnostics) using `content.ts`.
    * `exportFeed` (RSS 2.0), `exportAtomFeed` (Atom 1.0), `exportJsonFeed` (JSON Feed 1.1),
      `exportMarkdownFeed` (Markdown digest), and `exportFeedAs` render a parsed feed under one shared set of
      security and size invariants (`MAX_ITEMS`, `MAX_DOCUMENT_BYTES`, `MAX_CHANNEL_FIELD_CHARS`, shared HTML
      sanitization, safe link/id filtering, and XML 1.0 character stripping).

  Parsing the incoming XML document is deliberately NOT here: that happens at the HTTP boundary in
  server.ts, which hands this module a parsed Feed (full-rss-11b, the ADR full-rss-7d0).
*/

import { Rss } from "@feed/feed";
import type { Feed } from "@mikaelporttila/rss";
import {
  type ArticleCache,
  countWords,
  fetchArticle,
  type FetchContentOptions,
  sanitizeArticleHtml,
  type SanitizePolicyOptions,
  sha256Hex,
} from "./content.ts";
import { sanitizeForLog } from "./log-sanitize.ts";

export type FeedFormat = "rss" | "atom" | "json" | "md";

export type ExportFeedOptions = SanitizePolicyOptions & {
  /** Optional canonical URL of this expanded feed (emitted as rel="self" / feed_url). */
  selfFeedUrl?: string;
};

export type ProcessFeedOptions = FetchContentOptions & {
  /** Maximum number of articles to expand (clamped to 1..15, default: 10). */
  maxArticles?: number;
  /** Maximum concurrent article fetches (clamped to 1..6, default: 4). */
  concurrency?: number;
  /** Force expansion even when the feed item already appears to contain full article content. */
  force?: boolean;
};

export type ItemExpansionStatus =
  | "expanded"
  | "cached"
  | "skipped_full"
  | "skipped_limit"
  | "skipped_no_link"
  | "fallback";

export type ItemDiagnostic = {
  title: string;
  link: string;
  published?: string;
  author?: string;
  categories: string[];
  status: ItemExpansionStatus;
  reason?: string;
  originalWords: number;
  finalWords: number;
  originalSummaryHtml: string;
  expandedHtml: string;
};

export type FeedDiagnostics = {
  totalItems: number;
  expandedCount: number;
  cachedCount: number;
  skippedFullCount: number;
  skippedLimitCount: number;
  fallbackCount: number;
  originalTotalWords: number;
  finalTotalWords: number;
  durationMs: number;
  items: ItemDiagnostic[];
};

export type ProcessFeedResult = {
  feed: Feed;
  diagnostics: FeedDiagnostics;
};

export const DEFAULT_MAX_ARTICLES = 10;
export const MAX_ALLOWED_ARTICLES = 15;
export const DEFAULT_CONCURRENCY = 4;
const MAX_CONCURRENCY = 6;
const FULL_CONTENT_MIN_CHARS = 1500;

/*
  Feed-supplied markup is untrusted input on its way to a reader: run every item and channel description
  through the shared sanitize-html policy from content.ts at the single export boundary (full-rss-9vl,
  full-rss-gab). Sanitization is idempotent under a fixed config, so already-sanitized expanded content is
  unchanged by the second pass.
*/
const sanitizeFeedHtml = (
  html: string | undefined,
  options?: SanitizePolicyOptions,
): string => sanitizeArticleHtml(html, options);

const ITEM_END = "    </item>\n";
const ATOM_ENTRY_END = "  </entry>\n";

const XML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&apos;",
};

export const escapeXml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => XML_ESCAPES[char] ?? char);

// Deliberately names the forbidden control characters of XML 1.0's Char production (full-rss-7kn).
const XML_ILLEGAL =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDFFF]/gu;

export const stripXmlIllegal = (xml: string): string =>
  xml.replace(XML_ILLEGAL, "");

type ItemAuthor = { name?: string; email?: string };

const itemAuthor = (author: ItemAuthor | undefined): string | undefined => {
  if (author == null) {
    return undefined;
  }
  const email = (author.email || "").trim();
  const name = (author.name || "").trim();
  if (email === "") {
    return name === "" ? undefined : name;
  }
  return name === "" ? email : `${email} (${name})`;
};

const itemCategories = (
  categories: { term?: string }[] | undefined,
): string[] =>
  (categories ?? [])
    .map((category) => (category.term ?? "").trim())
    .filter((term) => term !== "");

const ACTIVE_SCHEMES: ReadonlySet<string> = new Set([
  "javascript:",
  "vbscript:",
  "livescript:",
  "data:",
  "blob:",
  "filesystem:",
  "file:",
  "jar:",
  "about:",
  "view-source:",
  "chrome:",
  "chrome-extension:",
  "moz-extension:",
  "ms-msdt:",
  "search-ms:",
  "mocha:",
]);

const schemeOf = (value: string): string | null => {
  try {
    return new URL(value).protocol.toLowerCase();
  } catch {
    return null;
  }
};

/** A link this document may carry: http(s) exactly, otherwise nothing. */
export const safeLink = (raw: string | undefined): string => {
  const value = (raw ?? "").trim();
  const scheme = schemeOf(value);
  return scheme === "http:" || scheme === "https:" ? value : "";
};

/** An identifier this document may carry: anything a consumer cannot be made to act on. */
export const safeId = (raw: string | undefined): string => {
  const value = (raw ?? "").trim();
  return ACTIVE_SCHEMES.has(schemeOf(value) ?? "") ? "" : value;
};

type FeedItem = {
  title: string;
  link: string;
  id: string;
  updated: Date;
  description: string;
  content: { body: string; type: string };
};

type ItemMetadata = {
  author?: string;
  authorName?: string;
  authorEmail?: string;
  categories: string[];
};

type ChannelArgs = {
  title: string;
  description: string;
  link: string;
  authors: { name: string; email: string; link?: string }[];
};

type NormalizedFeed = {
  channel: ChannelArgs;
  items: { item: FeedItem; metadata: ItemMetadata }[];
};

class RssWithItemMetadata {
  #rss: { addItem(item: FeedItem): void; build(): string };
  #metadata: ItemMetadata[] = [];

  constructor(options: ChannelArgs) {
    this.#rss = new Rss(options);
  }

  addItemWithMetadata(item: FeedItem, metadata: ItemMetadata): void {
    this.#metadata.push(metadata);
    this.#rss.addItem(item);
  }

  build(): string {
    const xml = this.#rss.build();
    if (this.#metadata.length === 0) {
      return xml;
    }

    const parts = xml.split(ITEM_END);
    const itemCount = parts.length - 1;
    if (itemCount !== this.#metadata.length) {
      throw new Error(
        `feed: ${this.#metadata.length} item(s) were added but the built feed holds ${itemCount} - the RSS ` +
          `builder's item rendering changed, so an item's author would land on the wrong article (full-rss-fhy)`,
      );
    }

    let out = parts[0];
    for (let i = 0; i < itemCount; i++) {
      const { author, categories } = this.#metadata[i];
      if (author !== undefined) {
        out += `      <author>${escapeXml(author)}</author>\n`;
      }
      for (const category of categories) {
        out += `      <category>${escapeXml(category)}</category>\n`;
      }
      out += ITEM_END + parts[i + 1];
    }
    return out;
  }
}

/*
  The single entry-selection predicate for both bounded loops (full-rss-2t8).
*/
const isEmittable = (entry: Feed["entries"][number]): boolean =>
  entry.title != null;

const documentEncoder = new TextEncoder();

/** Aggregate UTF-8 byte bound on any exported feed document (full-rss-nb7). */
export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;

/** Per-field character cap on channel metadata to bound XML escape amplification (full-rss-s08). */
export const MAX_CHANNEL_FIELD_CHARS = 131_072;

const MAX_ITEMS = 200;

const clampChannelText = (value: string): string => {
  if (value.length <= MAX_CHANNEL_FIELD_CHARS) return value;
  let end = MAX_CHANNEL_FIELD_CHARS;
  const code = value.charCodeAt(end - 1);
  if (code >= 0xd800 && code <= 0xdbff) end -= 1;
  return value.slice(0, end);
};

const normalizeFeed = (
  feed: Feed,
  options?: ExportFeedOptions,
): NormalizedFeed => {
  const parseAuthors = (
    author: undefined | typeof feed.author,
  ): [] | [{ name: string; email: string; link?: string }] => {
    if (author == null) return [];
    return [
      {
        name: author.name || "",
        email: author.email || "",
        link: author.uri,
      },
    ];
  };

  const channel: ChannelArgs = {
    title: clampChannelText(feed.title?.value || ""),
    description: clampChannelText(sanitizeFeedHtml(feed.description, options)),
    link: clampChannelText(safeLink(feed.links[0])),
    authors: parseAuthors(feed.author).map((author) => ({
      ...author,
      name: clampChannelText(String(author.name ?? "")),
      email: clampChannelText(String(author.email ?? "")),
      link: author.link == null
        ? undefined
        : clampChannelText(safeLink(String(author.link)) || ""),
    })),
  };

  const items: { item: FeedItem; metadata: ItemMetadata }[] = [];
  for (const entry of feed.entries) {
    if (items.length >= MAX_ITEMS) break;
    if (!isEmittable(entry)) continue;

    const content = sanitizeFeedHtml(entry.content?.value, options);
    const links = entry.links?.map((link) => link.href) || [];
    const date = entry.published || entry.updated || new Date();

    items.push({
      item: {
        title: entry.title?.value || "",
        description: sanitizeFeedHtml(entry.description?.value, options),
        link: safeLink(links[0]),
        id: safeId(entry.id),
        updated: date,
        content: {
          body: content,
          type: "html",
        },
      },
      metadata: {
        author: itemAuthor(entry.author),
        authorName: (entry.author?.name ?? "").trim() || undefined,
        authorEmail: (entry.author?.email ?? "").trim() || undefined,
        categories: itemCategories(entry.categories),
      },
    });
  }

  return { channel, items };
};

/**
 * Truncate any serialized document to the longest prefix of items fitting within MAX_DOCUMENT_BYTES.
 * Uses an exact byte walk on `delimiter` when provided, or binary search on `render(count)` otherwise.
 */
const fitDocumentToBudget = (
  totalCount: number,
  render: (count: number) => string,
  delimiter?: string,
): string => {
  const built = render(totalCount);
  if (
    documentEncoder.encode(built).byteLength <= MAX_DOCUMENT_BYTES ||
    totalCount === 0
  ) {
    return built;
  }

  let keep = totalCount;
  if (delimiter != null) {
    const parts = built.split(delimiter);
    const endBytes = documentEncoder.encode(delimiter).byteLength;
    let running = documentEncoder.encode(parts[parts.length - 1]).byteLength;
    keep = 0;
    for (let i = 0; i < totalCount; i++) {
      running += endBytes + documentEncoder.encode(parts[i]).byteLength;
      if (running > MAX_DOCUMENT_BYTES) break;
      keep = i + 1;
    }
  } else {
    let low = 0;
    let high = totalCount;
    while (low < high) {
      const mid = Math.ceil((low + high) / 2);
      const bytes = documentEncoder.encode(render(mid)).byteLength;
      if (bytes <= MAX_DOCUMENT_BYTES) {
        low = mid;
      } else {
        high = mid - 1;
      }
    }
    keep = low;
  }

  let doc = render(keep);
  let size = documentEncoder.encode(doc).byteLength;
  while (size > MAX_DOCUMENT_BYTES && keep > 0) {
    keep--;
    doc = render(keep);
    size = documentEncoder.encode(doc).byteLength;
  }
  return doc;
};

/** Export a parsed feed as RSS 2.0 XML (default format). */
export const exportFeed = (
  feed: Feed,
  options?: ExportFeedOptions,
): string => {
  const { channel, items } = normalizeFeed(feed, options);
  const render = (count: number): string => {
    const doc = new RssWithItemMetadata(channel);
    for (const { item, metadata } of items.slice(0, count)) {
      doc.addItemWithMetadata(item, metadata);
    }
    return doc.build();
  };
  return stripXmlIllegal(fitDocumentToBudget(items.length, render, ITEM_END));
};

/** Export a parsed feed as Atom 1.0 XML under the exact same bounds and sanitization policy. */
export const exportAtomFeed = (
  feed: Feed,
  options?: ExportFeedOptions,
): string => {
  const { channel, items } = normalizeFeed(feed, options);
  const selfUrl = safeLink(options?.selfFeedUrl);
  const feedUpdated = (
    items[0]?.item.updated ??
    feed.updateDate ??
    new Date()
  ).toISOString();
  const feedId = safeId(feed.id) || selfUrl || channel.link || "urn:fullrss:feed";

  const render = (count: number): string => {
    const parts: string[] = [
      `<?xml version="1.0" encoding="UTF-8"?>\n`,
      `<feed xmlns="http://www.w3.org/2005/Atom">\n`,
      `  <title>${escapeXml(channel.title)}</title>\n`,
    ];
    if (channel.description) {
      parts.push(
        `  <subtitle type="html">${escapeXml(channel.description)}</subtitle>\n`,
      );
    }
    if (channel.link) {
      parts.push(
        `  <link rel="alternate" href="${escapeXml(channel.link)}"/>\n`,
      );
    }
    if (selfUrl) {
      parts.push(`  <link rel="self" href="${escapeXml(selfUrl)}"/>\n`);
    }
    parts.push(
      `  <id>${escapeXml(feedId)}</id>\n`,
      `  <updated>${feedUpdated}</updated>\n`,
      `  <generator uri="https://fullrss.dev">FullRSS</generator>\n`,
    );
    for (const author of channel.authors) {
      if (!author.name && !author.email) continue;
      parts.push(`  <author>\n`);
      if (author.name) {
        parts.push(`    <name>${escapeXml(author.name)}</name>\n`);
      }
      if (author.email) {
        parts.push(`    <email>${escapeXml(author.email)}</email>\n`);
      }
      if (author.link) {
        parts.push(`    <uri>${escapeXml(author.link)}</uri>\n`);
      }
      parts.push(`  </author>\n`);
    }

    for (const { item, metadata } of items.slice(0, count)) {
      const entryId = item.id || item.link || `urn:fullrss:item:${sha256Hex(item.title)}`;
      const body = item.content.body || item.description;
      parts.push(
        `  <entry>\n`,
        `    <title>${escapeXml(item.title)}</title>\n`,
      );
      if (item.link) {
        parts.push(`    <link rel="alternate" href="${escapeXml(item.link)}"/>\n`);
      }
      parts.push(
        `    <id>${escapeXml(entryId)}</id>\n`,
        `    <updated>${item.updated.toISOString()}</updated>\n`,
      );
      if (metadata.authorName || metadata.authorEmail || metadata.author) {
        parts.push(`    <author>\n`);
        parts.push(
          `      <name>${
            escapeXml(metadata.authorName || metadata.author || "")
          }</name>\n`,
        );
        if (metadata.authorEmail) {
          parts.push(
            `      <email>${escapeXml(metadata.authorEmail)}</email>\n`,
          );
        }
        parts.push(`    </author>\n`);
      }
      for (const category of metadata.categories) {
        parts.push(`    <category term="${escapeXml(category)}"/>\n`);
      }
      if (item.description) {
        parts.push(
          `    <summary type="html">${escapeXml(item.description)}</summary>\n`,
        );
      }
      if (body) {
        parts.push(
          `    <content type="html">${escapeXml(body)}</content>\n`,
        );
      }
      parts.push(ATOM_ENTRY_END);
    }

    parts.push(`</feed>\n`);
    return parts.join("");
  };

  return stripXmlIllegal(
    fitDocumentToBudget(items.length, render, ATOM_ENTRY_END),
  );
};

/** Export a parsed feed as JSON Feed 1.1 under the exact same bounds and sanitization policy. */
export const exportJsonFeed = (
  feed: Feed,
  options?: ExportFeedOptions,
): string => {
  const { channel, items } = normalizeFeed(feed, options);
  const selfUrl = safeLink(options?.selfFeedUrl);

  const render = (count: number): string => {
    const authors = channel.authors
      .filter((a) => a.name || a.link)
      .map((a) => ({
        ...(a.name ? { name: a.name } : {}),
        ...(a.link ? { url: a.link } : {}),
      }));

    const doc: Record<string, unknown> = {
      version: "https://jsonfeed.org/version/1.1",
      title: channel.title,
      ...(channel.link ? { home_page_url: channel.link } : {}),
      ...(selfUrl ? { feed_url: selfUrl } : {}),
      ...(channel.description ? { description: channel.description } : {}),
      ...(authors.length > 0 ? { authors } : {}),
      items: items.slice(0, count).map(({ item, metadata }) => {
        const itemAuthors = metadata.author
          ? [{ name: metadata.authorName || metadata.author }]
          : undefined;
        return {
          id: item.id || item.link || sha256Hex(item.title),
          ...(item.link ? { url: item.link } : {}),
          title: item.title,
          ...(item.content.body
            ? { content_html: item.content.body }
            : item.description
            ? { content_html: item.description }
            : {}),
          ...(item.description ? { summary: item.description } : {}),
          date_published: item.updated.toISOString(),
          ...(itemAuthors ? { authors: itemAuthors } : {}),
          ...(metadata.categories.length > 0
            ? { tags: metadata.categories }
            : {}),
        };
      }),
    };
    return JSON.stringify(doc, null, 2);
  };

  return fitDocumentToBudget(items.length, render);
};

const htmlToPlainMarkdown = (html: string): string =>
  html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|li|blockquote|pre|tr)>/gi, "\n\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<h([1-6])[^>]*>/gi, (_m, level) => `${"#".repeat(Number(level))} `)
    .replace(/<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, "[$2]($1)")
    .replace(/<img[^>]+src="([^"]+)"[^>]*alt="([^"]*)"[^>]*\/?>/gi, "![$2]($1)")
    .replace(/<img[^>]+alt="([^"]*)"[^>]*src="([^"]+)"[^>]*\/?>/gi, "![$1]($2)")
    .replace(/<img[^>]+src="([^"]+)"[^>]*\/?>/gi, "![]($1)")
    .replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, "`$1`")
    .replace(/<(strong|b)[^>]*>([\s\S]*?)<\/(strong|b)>/gi, "**$2**")
    .replace(/<(em|i)[^>]*>([\s\S]*?)<\/(em|i)>/gi, "_$2_")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/** Export a parsed feed as a clean Markdown digest (ideal for offline reading & LLM pipelines). */
export const exportMarkdownFeed = (
  feed: Feed,
  options?: ExportFeedOptions,
): string => {
  const { channel, items } = normalizeFeed(feed, options);

  const render = (count: number): string => {
    const lines: string[] = [`# ${channel.title || "Feed Digest"}`];
    if (channel.link) lines.push("", `Source: ${channel.link}`);
    if (channel.description) {
      lines.push("", htmlToPlainMarkdown(channel.description));
    }
    lines.push("", "---");

    for (const { item, metadata } of items.slice(0, count)) {
      lines.push("", `## ${item.title}`);
      const meta: string[] = [];
      if (item.link) meta.push(`[Original](${item.link})`);
      if (metadata.author) meta.push(`By ${metadata.author}`);
      meta.push(item.updated.toISOString().slice(0, 10));
      if (metadata.categories.length > 0) {
        meta.push(metadata.categories.map((c) => `#${c}`).join(" "));
      }
      lines.push("", `_${meta.join(" · ")}_`);
      const body = item.content.body || item.description;
      if (body) {
        lines.push("", htmlToPlainMarkdown(body));
      }
      lines.push("", "---");
    }

    return lines.join("\n").trim() + "\n";
  };

  return fitDocumentToBudget(items.length, render);
};

export const FEED_CONTENT_TYPES: Record<FeedFormat, string> = {
  rss: "application/rss+xml",
  atom: "application/atom+xml; charset=utf-8",
  json: "application/feed+json; charset=utf-8",
  md: "text/markdown; charset=utf-8",
};

/** Export a parsed feed in the requested format along with its canonical Content-Type. */
export const exportFeedAs = (
  feed: Feed,
  format: FeedFormat,
  options?: ExportFeedOptions,
): { body: string; contentType: string } => {
  switch (format) {
    case "atom":
      return {
        body: exportAtomFeed(feed, options),
        contentType: FEED_CONTENT_TYPES.atom,
      };
    case "json":
      return {
        body: exportJsonFeed(feed, options),
        contentType: FEED_CONTENT_TYPES.json,
      };
    case "md":
      return {
        body: exportMarkdownFeed(feed, options),
        contentType: FEED_CONTENT_TYPES.md,
      };
    case "rss":
    default:
      return {
        body: exportFeed(feed, options),
        contentType: FEED_CONTENT_TYPES.rss,
      };
  }
};

/**
 * Compute a deterministic weak ETag for an exported feed document, stripping volatile build timestamps
 * so polling feed readers receive `304 Not Modified` when the underlying articles have not changed.
 */
export const computeFeedEtag = (body: string, format: FeedFormat): string => {
  const canonical = format === "rss"
    ? body.replace(/<lastBuildDate>[^<]*<\/lastBuildDate>/g, "")
    : body;
  return `W/"${sha256Hex(`${format}:${canonical}`).slice(0, 24)}"`;
};

const TRUNCATION_TAIL_RE =
  /(\[\s*(?:\.\.\.|…)\s*\]|\.\.\.|…|\b(?:read|continue|keep)\s+reading\b|\bview\s+full\s+(?:post|article)\b)\s*$/i;

/**
 * Detect whether an upstream feed item already carries substantial full content in `content:encoded` /
 * Atom `<content>`, so genuinely full-text feeds avoid redundant article fetches unless `force=1` is set.
 */
export const isLikelyFullContent = (entry: Feed["entries"][number]): boolean => {
  const rawContent = entry.content?.value;
  if (!rawContent) return false;
  const plain = rawContent.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (plain.length < FULL_CONTENT_MIN_CHARS) return false;
  if (TRUNCATION_TAIL_RE.test(plain)) return false;
  return true;
};

const clampLimit = (raw: number | undefined): number => {
  if (raw == null || !Number.isFinite(raw)) return DEFAULT_MAX_ARTICLES;
  return Math.max(1, Math.min(MAX_ALLOWED_ARTICLES, Math.floor(raw)));
};

const clampConcurrency = (raw: number | undefined): number => {
  if (raw == null || !Number.isFinite(raw)) return DEFAULT_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CONCURRENCY, Math.floor(raw)));
};

const conciseReason = (err: unknown): string => {
  const raw = err instanceof Error ? err.message : String(err);
  const safe = sanitizeForLog(raw);
  const httpMatch = safe.match(/HTTP\s+(\d{3})/);
  if (httpMatch) return `HTTP ${httpMatch[1]}`;
  if (safe.includes("Blocked URL")) return "Blocked URL";
  if (safe.includes("Abort") || safe.includes("timed out")) return "Timed out";
  if (safe.includes("exceeds the")) return "Over 5 MiB cap";
  return safe.slice(0, 80);
};

/*
  Expand up to `maxArticles` emittable entries concurrently using a bounded worker pool, collecting per-item
  and aggregate diagnostics while preserving feed order and fallback safety.
*/
export const processFeedWithDiagnostics = async (
  feed: Feed,
  signal?: AbortSignal,
  options?: ProcessFeedOptions,
  store?: ArticleCache,
): Promise<ProcessFeedResult> => {
  const startedAt = Date.now();
  const maxArticles = clampLimit(options?.maxArticles);
  const concurrency = clampConcurrency(options?.concurrency);
  const force = options?.force === true;

  const sanitizeOpts: SanitizePolicyOptions = {
    images: options?.images !== false,
    links: options?.links !== false,
  };

  type ExpandTask = {
    entry: Feed["entries"][number];
    url: string;
    diagIndex: number;
  };

  const diagnosticsItems: ItemDiagnostic[] = [];
  const tasks: ExpandTask[] = [];
  let budgeted = 0;

  for (const item of feed.entries) {
    if (diagnosticsItems.length >= MAX_ITEMS) break;
    if (!isEmittable(item)) continue;

    const title = item.title?.value || "";
    const rawLink = item.links?.[0]?.href;
    const link = safeLink(rawLink);
    const originalRawHtml = item.content?.value || item.description?.value || "";
    const originalSummaryHtml = sanitizeFeedHtml(originalRawHtml, sanitizeOpts);
    const originalWords = countWords(originalSummaryHtml);
    const publishedDate = item.published || item.updated;

    const diag: ItemDiagnostic = {
      title,
      link,
      published: publishedDate ? publishedDate.toISOString() : undefined,
      author: itemAuthor(item.author),
      categories: itemCategories(item.categories),
      status: "skipped_no_link",
      originalWords,
      finalWords: originalWords,
      originalSummaryHtml,
      expandedHtml: originalSummaryHtml,
    };

    const diagIndex = diagnosticsItems.length;
    diagnosticsItems.push(diag);

    if (item.links == null || item.links.length === 0 || rawLink == null) {
      diag.status = "skipped_no_link";
      continue;
    }

    if (!force && isLikelyFullContent(item)) {
      diag.status = "skipped_full";
      continue;
    }

    if (budgeted >= maxArticles) {
      diag.status = "skipped_limit";
      continue;
    }

    budgeted++;
    tasks.push({ entry: item, url: rawLink, diagIndex });
  }

  let cursor = 0;
  const workerCount = Math.min(concurrency, tasks.length);

  const runWorker = async (): Promise<void> => {
    while (true) {
      signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= tasks.length) break;
      const { entry, url, diagIndex } = tasks[idx];
      const diag = diagnosticsItems[diagIndex];

      if (entry.content == null) {
        entry.content = {};
      }

      try {
        const result = await fetchArticle(url, signal, store, {
          ...options,
          itemTitle: diag.title,
        });
        entry.content.value = result.html;
        diag.status = result.cacheStatus === "HIT" ? "cached" : "expanded";
        diag.expandedHtml = result.html;
        diag.finalWords = result.wordCount;
      } catch (e) {
        if (signal?.aborted) throw e;
        diag.status = "fallback";
        diag.reason = conciseReason(e);
        if (options?.structuredLogs) {
          console.error(
            JSON.stringify({
              message: sanitizeForLog(
                `Failed to fetch content for ${url}, ${e}`,
              ),
            }),
          );
        } else {
          console.error(
            sanitizeForLog(`Failed to fetch content for ${url}, ${e}`),
          );
        }
      }
    }
  };

  if (workerCount > 0) {
    await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  }

  let expandedCount = 0;
  let cachedCount = 0;
  let skippedFullCount = 0;
  let skippedLimitCount = 0;
  let fallbackCount = 0;
  let originalTotalWords = 0;
  let finalTotalWords = 0;

  for (const d of diagnosticsItems) {
    originalTotalWords += d.originalWords;
    finalTotalWords += d.finalWords;
    if (d.status === "expanded") expandedCount++;
    else if (d.status === "cached") cachedCount++;
    else if (d.status === "skipped_full") skippedFullCount++;
    else if (d.status === "skipped_limit") skippedLimitCount++;
    else if (d.status === "fallback") fallbackCount++;
  }

  return {
    feed,
    diagnostics: {
      totalItems: diagnosticsItems.length,
      expandedCount,
      cachedCount,
      skippedFullCount,
      skippedLimitCount,
      fallbackCount,
      originalTotalWords,
      finalTotalWords,
      durationMs: Date.now() - startedAt,
      items: diagnosticsItems,
    },
  };
};

/** Process the feed and attempt to fetch the full content of each article. */
export const processFeed = async (
  feed: Feed,
  signal?: AbortSignal,
  egressOptions?: ProcessFeedOptions,
  store?: ArticleCache,
): Promise<Feed> =>
  (await processFeedWithDiagnostics(feed, signal, egressOptions, store)).feed;
