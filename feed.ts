/*
  feed.ts - feed input parsing (RSS 1.0/2.0, Atom 1.0, and JSON Feed 1.0/1.1), bounded concurrent article
  expansion with optional Workers AI TL;DR summaries, safe keyword/length filtering, per-item diagnostics,
  and multi-format serialization (RSS 2.0, Atom 1.0, JSON Feed 1.1, and Markdown digest) under one shared
  set of security and size invariants (`MAX_ITEMS`, `MAX_DOCUMENT_BYTES`, `MAX_CHANNEL_FIELD_CHARS`).
*/

import { Rss } from "@feed/feed";
import { type Feed, parseFeed } from "@mikaelporttila/rss";
import {
  type ArticleCache,
  countWords,
  estimateReadingMinutes,
  fetchArticle,
  type FetchContentOptions,
  sanitizeArticleHtml,
  type SanitizePolicyOptions,
  sha256Hex,
} from "./content.ts";
import { sanitizeForLog } from "./log-sanitize.ts";
import { type AiTextGenerator, summarizeArticle } from "./summarize.ts";

export type FeedFormat = "rss" | "atom" | "json" | "md";

export type ExportFeedOptions = SanitizePolicyOptions & {
  /** Optional canonical URL of this expanded feed (emitted as rel="self" / feed_url). */
  selfFeedUrl?: string;
};

export type FeedFilterOptions = {
  /** Keep only items matching at least one keyword (case-insensitive substring). */
  include?: string[];
  /** Drop any item matching any keyword (case-insensitive substring). */
  exclude?: string[];
  /** Drop items whose final word count is below this threshold (0 = disabled). */
  minWords?: number;
};

export type ProcessFeedOptions = FetchContentOptions & {
  /** Maximum number of articles to expand (clamped to 1..15, default: 10). */
  maxArticles?: number;
  /** Maximum concurrent article fetches (clamped to 1..6, default: 4). */
  concurrency?: number;
  /** Force expansion even when the feed item already appears to contain full article content. */
  force?: boolean;
  /** Optional keyword & minimum-word-count filter rules. */
  filter?: FeedFilterOptions;
  /** Prepend a cached 2–3 bullet AI TL;DR summary per expanded article (requires `summarizer`). */
  summary?: boolean;
  /** Injectable AI summarizer (Cloudflare Workers AI in production). */
  summarizer?: AiTextGenerator;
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
  readingTimeMinutes: number;
  leadImage?: string;
  summaryHtml?: string;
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
  filteredOutCount: number;
  summarizedCount: number;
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
const MAX_FILTER_KEYWORDS = 10;
const MAX_KEYWORD_LENGTH = 64;

/** Parse a comma-separated keyword list safely (bounded count & length, zero RegExp). */
export const parseFilterKeywords = (raw: string | null | undefined): string[] => {
  if (!raw) return [];
  return raw
    .split(",")
    .map((s) => s.trim().toLowerCase().slice(0, MAX_KEYWORD_LENGTH))
    .filter((s) => s.length > 0)
    .slice(0, MAX_FILTER_KEYWORDS);
};

// Track extracted lead images per parsed entry without mutating library-typed fields.
const entryLeadImages = new WeakMap<object, string>();

/**
 * Parse RSS 1.0/2.0, Atom 1.0, or JSON Feed 1.0/1.1 into the unified `Feed` representation.
 */
export const parseAnyFeed = async (
  rawText: string,
  contentType?: string | null,
): Promise<Feed> => {
  const ct = (contentType ?? "").toLowerCase();
  const trimmed = rawText.trimStart();
  const looksJson =
    ct.includes("application/feed+json") ||
    ct.includes("application/json") ||
    trimmed.startsWith("{");

  if (looksJson) {
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(rawText) as Record<string, unknown>;
    } catch {
      return await parseFeed(rawText);
    }
    const version = typeof parsed.version === "string" ? parsed.version : "";
    if (
      !version.startsWith("https://jsonfeed.org/version/") ||
      !Array.isArray(parsed.items)
    ) {
      throw new Error("JSON document is not a valid JSON Feed 1.0/1.1");
    }

    const firstAuthor = Array.isArray(parsed.authors) &&
        parsed.authors[0] &&
        typeof parsed.authors[0] === "object"
      ? (parsed.authors[0] as Record<string, unknown>)
      : parsed.author && typeof parsed.author === "object"
      ? (parsed.author as Record<string, unknown>)
      : undefined;

    const entries = parsed.items
      .filter((it): it is Record<string, unknown> =>
        it != null && typeof it === "object"
      )
      .map((item) => {
        const itemAuthorObj = Array.isArray(item.authors) &&
            item.authors[0] &&
            typeof item.authors[0] === "object"
          ? (item.authors[0] as Record<string, unknown>)
          : item.author && typeof item.author === "object"
          ? (item.author as Record<string, unknown>)
          : undefined;
        const rawUrl = typeof item.url === "string"
          ? item.url
          : typeof item.external_url === "string"
          ? item.external_url
          : undefined;
        const pubRaw = typeof item.date_published === "string"
          ? new Date(item.date_published)
          : undefined;
        const modRaw = typeof item.date_modified === "string"
          ? new Date(item.date_modified)
          : undefined;
        const published = pubRaw && !Number.isNaN(pubRaw.getTime())
          ? pubRaw
          : undefined;
        const updated = modRaw && !Number.isNaN(modRaw.getTime())
          ? modRaw
          : undefined;
        const contentHtml = typeof item.content_html === "string"
          ? item.content_html
          : typeof item.content_text === "string"
          ? `<p>${escapeXml(item.content_text).replace(/\n\n+/g, "</p><p>")}</p>`
          : undefined;
        const summary = typeof item.summary === "string" ? item.summary : undefined;
        const entry: Feed["entries"][number] = {
          id: typeof item.id === "string" ? item.id : rawUrl ?? "",
          title: typeof item.title === "string"
            ? { value: item.title }
            : undefined,
          description: summary ? { value: summary } : undefined,
          content: contentHtml ? { value: contentHtml } : undefined,
          links: rawUrl ? [{ href: rawUrl }] : [],
          published,
          updated,
          author: itemAuthorObj
            ? {
              name: typeof itemAuthorObj.name === "string"
                ? itemAuthorObj.name
                : undefined,
              uri: typeof itemAuthorObj.url === "string"
                ? itemAuthorObj.url
                : undefined,
            }
            : undefined,
          categories: Array.isArray(item.tags)
            ? item.tags
              .filter((t): t is string => typeof t === "string")
              .map((term) => ({ term }))
            : [],
        } as unknown as Feed["entries"][number];

        if (typeof item.image === "string" && safeLink(item.image)) {
          entryLeadImages.set(entry, item.image);
        }
        return entry;
      });

    const homeUrl = typeof parsed.home_page_url === "string"
      ? parsed.home_page_url
      : "";
    return {
      id: typeof parsed.feed_url === "string" ? parsed.feed_url : homeUrl,
      title: { value: typeof parsed.title === "string" ? parsed.title : "" },
      description: typeof parsed.description === "string"
        ? parsed.description
        : undefined,
      links: homeUrl ? [homeUrl] : [],
      author: firstAuthor
        ? {
          name: typeof firstAuthor.name === "string"
            ? firstAuthor.name
            : undefined,
          uri: typeof firstAuthor.url === "string" ? firstAuthor.url : undefined,
        }
        : undefined,
      entries,
    } as unknown as Feed;
  }

  return await parseFeed(rawText);
};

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

const XML_ILLEGAL =
  /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDFFF]/gu;

export const stripXmlIllegal = (xml: string): string =>
  xml.replace(XML_ILLEGAL, "");

type ItemAuthor = { name?: string; email?: string };

const itemAuthor = (author: ItemAuthor | undefined): string | undefined => {
  if (author == null) return undefined;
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

export const safeLink = (raw: string | undefined): string => {
  const value = (raw ?? "").trim();
  const scheme = schemeOf(value);
  return scheme === "http:" || scheme === "https:" ? value : "";
};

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
  image?: string;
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
    if (this.#metadata.length === 0) return xml;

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

const isEmittable = (entry: Feed["entries"][number]): boolean =>
  entry.title != null;

const documentEncoder = new TextEncoder();

export const MAX_DOCUMENT_BYTES = 8 * 1024 * 1024;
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

  const allowImages = options?.images !== false;
  const items: { item: FeedItem; metadata: ItemMetadata }[] = [];
  for (const entry of feed.entries) {
    if (items.length >= MAX_ITEMS) break;
    if (!isEmittable(entry)) continue;

    const content = sanitizeFeedHtml(entry.content?.value, options);
    const links = entry.links?.map((link) => link.href) || [];
    const date = entry.published || entry.updated || new Date();
    const rawImg = allowImages ? entryLeadImages.get(entry) : undefined;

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
        image: rawImg ? safeLink(rawImg) || undefined : undefined,
      },
    });
  }

  return { channel, items };
};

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
          ...(metadata.image ? { image: metadata.image } : {}),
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

export const computeFeedEtag = (body: string, format: FeedFormat): string => {
  const canonical = format === "rss"
    ? body.replace(/<lastBuildDate>[^<]*<\/lastBuildDate>/g, "")
    : body;
  return `W/"${sha256Hex(`${format}:${canonical}`).slice(0, 24)}"`;
};

const TRUNCATION_TAIL_RE =
  /(\[\s*(?:\.\.\.|…)\s*\]|\.\.\.|…|\b(?:read|continue|keep)\s+reading\b|\bview\s+full\s+(?:post|article)\b)\s*$/i;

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

const haystackMatchesAny = (haystack: string, keywords: readonly string[]): boolean => {
  const lower = haystack.toLowerCase();
  return keywords.some((kw) => kw.length > 0 && lower.includes(kw));
};

/*
  Expand up to `maxArticles` emittable entries concurrently using a bounded worker pool, applying
  keyword/word-count filtering and optional AI TL;DR summaries while preserving feed order & fallback safety.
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
  const includeKeywords = (options?.filter?.include ?? [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, MAX_FILTER_KEYWORDS);
  const excludeKeywords = (options?.filter?.exclude ?? [])
    .map((k) => k.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, MAX_FILTER_KEYWORDS);
  const minWords = Math.max(0, Math.floor(options?.filter?.minWords ?? 0));
  const wantSummary = options?.summary === true && options?.summarizer != null;

  const sanitizeOpts: SanitizePolicyOptions = {
    images: options?.images !== false,
    links: options?.links !== false,
  };

  type ExpandTask = {
    entry: Feed["entries"][number];
    url: string;
    diagIndex: number;
  };

  const entryDiagPairs: { entry: Feed["entries"][number]; diag: ItemDiagnostic }[] = [];
  const tasks: ExpandTask[] = [];
  let budgeted = 0;
  let filteredOutCount = 0;

  for (const item of feed.entries) {
    if (entryDiagPairs.length >= MAX_ITEMS) break;
    if (!isEmittable(item)) continue;

    const title = item.title?.value || "";
    const categories = itemCategories(item.categories);
    const originalRawHtml = item.content?.value || item.description?.value || "";
    const preSearchText = `${title} ${categories.join(" ")} ${originalRawHtml.replace(/<[^>]+>/g, " ")}`;

    // Pre-filter `exclude` keywords before spending an article fetch slot.
    if (
      excludeKeywords.length > 0 &&
      haystackMatchesAny(preSearchText, excludeKeywords)
    ) {
      filteredOutCount++;
      continue;
    }

    const rawLink = item.links?.[0]?.href;
    const link = safeLink(rawLink);
    const originalSummaryHtml = sanitizeFeedHtml(originalRawHtml, sanitizeOpts);
    const originalWords = countWords(originalSummaryHtml);
    const publishedDate = item.published || item.updated;

    const diag: ItemDiagnostic = {
      title,
      link,
      published: publishedDate ? publishedDate.toISOString() : undefined,
      author: itemAuthor(item.author),
      categories,
      status: "skipped_no_link",
      originalWords,
      finalWords: originalWords,
      readingTimeMinutes: estimateReadingMinutes(originalWords),
      leadImage: entryLeadImages.get(item),
      originalSummaryHtml,
      expandedHtml: originalSummaryHtml,
    };

    const diagIndex = entryDiagPairs.length;
    entryDiagPairs.push({ entry: item, diag });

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
  let summarizedCount = 0;
  const workerCount = Math.min(concurrency, tasks.length);

  const runWorker = async (): Promise<void> => {
    while (true) {
      signal?.throwIfAborted();
      const idx = cursor++;
      if (idx >= tasks.length) break;
      const { entry, url, diagIndex } = tasks[idx];
      const diag = entryDiagPairs[diagIndex].diag;

      if (entry.content == null) {
        entry.content = {};
      }

      try {
        const result = await fetchArticle(url, signal, store, {
          ...options,
          itemTitle: diag.title,
        });
        let finalHtml = result.html;

        if (wantSummary && options?.summarizer) {
          const summary = await summarizeArticle(
            diag.title || result.title,
            result.markdown,
            {
              summarizer: options.summarizer,
              store,
              structuredLogs: options?.structuredLogs,
            },
          );
          if (summary) {
            diag.summaryHtml = summary.html;
            finalHtml = `${summary.html}\n${finalHtml}`;
            summarizedCount++;
          }
        }

        entry.content.value = finalHtml;
        if (!diag.author && result.byline) {
          diag.author = result.byline;
          if (!entry.author) {
            entry.author = { name: result.byline };
          }
        }
        if (result.leadImage) {
          diag.leadImage = result.leadImage;
          entryLeadImages.set(entry, result.leadImage);
        }

        diag.status = result.cacheStatus === "HIT" ? "cached" : "expanded";
        diag.expandedHtml = finalHtml;
        diag.finalWords = result.wordCount;
        diag.readingTimeMinutes = result.readingTimeMinutes;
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

  // Apply post-expansion filters (`include`, `exclude` on expanded text, and `minWords`).
  const hasFilters =
    includeKeywords.length > 0 || excludeKeywords.length > 0 || minWords > 0;
  const survivingEntries: Feed["entries"] = [];
  const survivingDiags: ItemDiagnostic[] = [];

  for (const { entry, diag } of entryDiagPairs) {
    if (hasFilters) {
      const fullText = `${diag.title} ${diag.categories.join(" ")} ${
        diag.expandedHtml.replace(/<[^>]+>/g, " ")
      }`;
      if (
        excludeKeywords.length > 0 &&
        haystackMatchesAny(fullText, excludeKeywords)
      ) {
        filteredOutCount++;
        continue;
      }
      if (
        includeKeywords.length > 0 &&
        !haystackMatchesAny(fullText, includeKeywords)
      ) {
        filteredOutCount++;
        continue;
      }
      if (minWords > 0 && diag.finalWords < minWords) {
        filteredOutCount++;
        continue;
      }
    }
    survivingEntries.push(entry);
    survivingDiags.push(diag);
  }

  if (hasFilters) {
    feed.entries = survivingEntries;
  }

  let expandedCount = 0;
  let cachedCount = 0;
  let skippedFullCount = 0;
  let skippedLimitCount = 0;
  let fallbackCount = 0;
  let originalTotalWords = 0;
  let finalTotalWords = 0;

  for (const d of survivingDiags) {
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
      totalItems: survivingDiags.length,
      expandedCount,
      cachedCount,
      skippedFullCount,
      skippedLimitCount,
      fallbackCount,
      filteredOutCount,
      summarizedCount,
      originalTotalWords,
      finalTotalWords,
      durationMs: Date.now() - startedAt,
      items: survivingDiags,
    },
  };
};

export const processFeed = async (
  feed: Feed,
  signal?: AbortSignal,
  egressOptions?: ProcessFeedOptions,
  store?: ArticleCache,
): Promise<Feed> =>
  (await processFeedWithDiagnostics(feed, signal, egressOptions, store)).feed;
