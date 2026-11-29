/*
  content.ts - one article: fetch it, extract clean main content with Mozilla Readability (falling back to
  semantic containers), extract lightweight metadata (byline, siteName, leadImage, readingTimeMinutes),
  convert to Markdown, cache gzipped derived payload in Cloudflare Workers KV, and sanitize rendered HTML
  at the read boundary.

  Nothing here knows about feeds or HTTP; the caller hands it a URL (full-rss-11b, full-rss-7d0).
  We never cache source HTML: we cache only derived Markdown + sanitized metadata strings, gzipped.
*/

import crypto from "node:crypto";
import { Readability } from "@mozilla/readability";
import { load } from "cheerio";
import { parseHTML } from "linkedom/worker";
import { marked } from "marked";
import sanitizeHtml from "sanitize-html";
import TurndownService from "turndown";
import {
  type FetchUrlOptions,
  guardedFetchWithUrl,
  parseFetchableUrl,
  readCappedStream,
  readCappedText,
} from "./egress.ts";
import { sanitizeForLog } from "./log-sanitize.ts";

/** Article KV cache TTL in seconds (6 hours — published articles rarely change minute-to-minute). */
export const ARTICLE_CACHE_TTL_SECONDS = 6 * 60 * 60;

/** Platform-neutral binary article cache (backed by Cloudflare Workers KV). */
export type ArticleCache = {
  getBytes(key: string): Promise<Uint8Array<ArrayBuffer> | null>;
  putBytes(
    key: string,
    value: Uint8Array<ArrayBuffer>,
    ttlSeconds: number,
  ): Promise<void>;
};

export type ExtractMode = "article" | "full";

export type SanitizePolicyOptions = {
  /** Preserve sanitized http(s) <img> elements (default: true). */
  images?: boolean;
  /** Preserve sanitized http(s)/mailto <a href> links (default: true). */
  links?: boolean;
};

export type ExtractOptions = SanitizePolicyOptions & {
  /** Main-content extraction via Readability ("article", default) or full cleaned body ("full"). */
  mode?: ExtractMode;
  /** Post-redirect article URL used to resolve relative image/link URLs safely. */
  baseUrl?: string;
  /** Optional feed item title so a redundant leading H1 matching the item title can be omitted. */
  itemTitle?: string;
};

export type FetchContentOptions = FetchUrlOptions & ExtractOptions & {
  /**
   * Optional request-scoped single-flight map. Cloudflare Workers passes a fresh Map per HTTP request so
   * duplicate article links within one feed coalesce without sharing I/O promises across Worker requests.
   */
  inFlight?: Map<string, Promise<string>>;
  /** Emit structured JSON logs (used in Cloudflare Workers Observability). */
  structuredLogs?: boolean;
};

export type ExtractedArticlePayload = {
  markdown: string;
  title: string;
  byline?: string;
  siteName?: string;
  leadImage?: string;
};

export type ArticleResult = {
  /** Sanitized HTML ready for RSS/Atom/JSON Feed or browser preview. */
  html: string;
  /** Clean Markdown representation of the article. */
  markdown: string;
  /** Extracted article title (if present). */
  title: string;
  /** Extracted article author/byline (if present). */
  byline?: string;
  /** Extracted site/publication name (if present). */
  siteName?: string;
  /** First safe absolute http(s) lead/hero image URL (if present and images enabled). */
  leadImage?: string;
  /** Approximate word count of the extracted article. */
  wordCount: number;
  /** Estimated reading time in minutes (~225 wpm). */
  readingTimeMinutes: number;
  /** Whether this read was served from the KV article cache or fetched fresh. */
  cacheStatus: "HIT" | "MISS";
  /** Final URL after any redirects (or the requested URL on a cache hit). */
  finalUrl: string;
};

// The most article we will read, decompressed (full-rss-apm).
const MAX_ARTICLE_BYTES = 5 * 1024 * 1024;

export const sha256Hex = (value: string): string =>
  crypto.createHash("sha256").update(value).digest("hex");

const logInfo = (
  message: string,
  extra: Record<string, unknown>,
  structured: boolean | undefined,
): void => {
  if (structured) {
    console.log(JSON.stringify({ message: sanitizeForLog(message), ...extra }));
  } else {
    console.log(sanitizeForLog(message), ...Object.values(extra));
  }
};

const logError = (
  message: string,
  structured: boolean | undefined,
): void => {
  if (structured) {
    console.error(JSON.stringify({ message: sanitizeForLog(message) }));
  } else {
    console.error(sanitizeForLog(message));
  }
};

const HTTP_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);
const LINK_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

/** Resolve a possibly relative URL against `baseUrl` and require an allowlisted scheme. */
export const resolveSafeUrl = (
  raw: string | undefined | null,
  baseUrl?: string,
  allowedSchemes: ReadonlySet<string> = HTTP_SCHEMES,
): string | null => {
  const trimmed = (raw ?? "").trim();
  if (trimmed === "" || trimmed.startsWith("#")) return null;
  try {
    const parsed = baseUrl ? new URL(trimmed, baseUrl) : new URL(trimmed);
    if (!allowedSchemes.has(parsed.protocol.toLowerCase())) return null;
    if (parsed.username !== "" || parsed.password !== "") return null;
    return parsed.href;
  } catch {
    return null;
  }
};

const firstSrcsetUrl = (srcset: string | undefined): string | null => {
  if (!srcset) return null;
  const first = srcset.split(",")[0]?.trim();
  if (!first) return null;
  return first.split(/\s+/)[0] ?? null;
};

/** Strip common `<title>` site suffixes like "Post Title — Site Name" or "Post Title • Author". */
const stripSiteSuffix = (title: string): string => {
  const cleaned = title.replace(/\s+/g, " ").trim();
  const match = cleaned.match(/^(.{12,}?)\s+(?:\u2022|\u2014|\u2013|\||::)\s+.+$/);
  return match ? match[1].trim() : cleaned;
};

const normalizeTokens = (value: string): string[] =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9\u00c0-\u024f]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

/**
 * True when an extracted heading/title duplicates the feed item's title — handles exact matches,
 * `"Post Title — Site Name"` suffixes, and minor headline edits via token overlap (Jaccard >= 0.72).
 */
const titlesMatch = (docTitle: string, itemTitle?: string): boolean => {
  if (!docTitle || !itemTitle) return false;
  const docTokens = normalizeTokens(stripSiteSuffix(docTitle));
  const itemTokens = normalizeTokens(itemTitle);
  if (docTokens.length === 0 || itemTokens.length === 0) return false;

  const docJoined = docTokens.join(" ");
  const itemJoined = itemTokens.join(" ");
  if (docJoined === itemJoined) return true;
  if (
    itemJoined.length >= 6 &&
    (docJoined.startsWith(`${itemJoined} `) || itemJoined.startsWith(`${docJoined} `))
  ) {
    return true;
  }

  const docSet = new Set(docTokens);
  const itemSet = new Set(itemTokens);
  let overlap = 0;
  for (const t of docSet) {
    if (itemSet.has(t)) overlap++;
  }
  const union = docSet.size + itemSet.size - overlap;
  return union > 0 && overlap / union >= 0.72;
};

/** Approximate word count from plain text or Markdown. */
export const countWords = (text: string): number => {
  const stripped = text
    .replace(/<[^>]+>/g, " ")
    .replace(/```[\s\S]*?```/g, " code ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/[#*_>`~|-]+/g, " ")
    .trim();
  if (!stripped) return 0;
  return stripped.split(/\s+/).filter(Boolean).length;
};

export const estimateReadingMinutes = (wordCount: number): number =>
  wordCount <= 0 ? 0 : Math.max(1, Math.round(wordCount / 225));

const BASE_ALLOWED_TAGS: readonly string[] = [
  ...new Set([
    ...sanitizeHtml.defaults.allowedTags,
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "figure",
    "figcaption",
    "del",
    "s",
    "ins",
    "sup",
    "sub",
    "hr",
    "pre",
    "code",
    "table",
    "thead",
    "tbody",
    "tfoot",
    "tr",
    "th",
    "td",
    "blockquote",
  ]),
];

/**
 * Shared sanitize-html policy used by BOTH `content.ts` (expanded articles) and `feed.ts` (fallback/summary
 * markup and channel blurbs) so every byte reaching a reader passes the same strict allowlist.
 */
export const getSanitizeOptions = (
  options?: SanitizePolicyOptions,
): sanitizeHtml.IOptions => {
  const allowImages = options?.images !== false;
  const allowLinks = options?.links !== false;

  const allowedTags = allowImages
    ? [...BASE_ALLOWED_TAGS, "img"]
    : BASE_ALLOWED_TAGS.filter((t) => t !== "img");

  const allowedAttributes: Record<string, sanitizeHtml.AllowedAttribute[]> = {
    a: allowLinks ? ["href", "title"] : [],
    code: ["class"],
    th: ["colspan", "rowspan"],
    td: ["colspan", "rowspan"],
    ol: ["start"],
  };
  if (allowImages) {
    allowedAttributes.img = ["src", "alt", "title", "width", "height"];
  }

  return {
    allowedTags,
    allowedAttributes,
    allowedClasses: {
      code: [/^language-[a-z0-9_+-]+$/i],
    },
    allowedSchemes: ["http", "https", "mailto"],
    allowedSchemesByTag: {
      a: ["http", "https", "mailto"],
      img: ["http", "https"],
    },
    allowProtocolRelative: false,
    disallowedTagsMode: "discard",
    transformTags: {
      img: (tagName, attribs) => {
        const safeSrc = resolveSafeUrl(attribs.src, undefined, HTTP_SCHEMES);
        if (!safeSrc) {
          return { tagName, attribs: {} };
        }
        return { tagName, attribs: { ...attribs, src: safeSrc } };
      },
      a: (tagName, attribs) => {
        if (!allowLinks) return { tagName, attribs: {} };
        const safeHref = resolveSafeUrl(attribs.href, undefined, LINK_SCHEMES);
        if (!safeHref) {
          const { href: _drop, ...rest } = attribs;
          return { tagName, attribs: rest };
        }
        return { tagName, attribs: { ...attribs, href: safeHref } };
      },
    },
    exclusiveFilter: (frame) => {
      if (frame.tag === "img" && !frame.attribs.src) return true;
      return false;
    },
  };
};

/** Sanitize HTML markup under the shared reader-safe allowlist. */
export const sanitizeArticleHtml = (
  html: string | undefined,
  options?: SanitizePolicyOptions,
): string => sanitizeHtml(html ?? "", getSanitizeOptions(options));

const extractCodeLanguage = (
  node: {
    getAttribute(name: string): string | null;
    firstElementChild?: { getAttribute(name: string): string | null } | null;
  },
): string => {
  const candidates = [
    node.getAttribute("class") ?? "",
    node.firstElementChild?.getAttribute("class") ?? "",
  ];
  for (const cls of candidates) {
    const match = cls.match(/(?:^|\s)(?:language|lang)-([a-z0-9_+-]+)/i);
    if (match) return match[1].toLowerCase();
  }
  return "";
};

const isTrackingPixel = (
  widthAttr: string | undefined,
  heightAttr: string | undefined,
): boolean => {
  const w = widthAttr ? Number.parseInt(widthAttr, 10) : NaN;
  const h = heightAttr ? Number.parseInt(heightAttr, 10) : NaN;
  if (w === 0 || h === 0) return true;
  if (w === 1 && h === 1) return true;
  return false;
};

const SKIP_LINK_TEXT_RE = /^skip\s+to\s+(?:the\s+)?(?:main\s+)?(?:content|article|navigation|body)\b/i;

/** Extract the title from a leading `# Heading` line of Markdown, if present. */
export const extractMarkdownTitle = (markdown: string): string => {
  const match = markdown.match(/^\s*#\s+([^\n]+)/);
  return match ? match[1].trim() : "";
};

const deduplicateLeadingHeading = (
  markdown: string,
  itemTitle?: string,
): string => {
  if (!itemTitle) return markdown;
  const match = markdown.match(/^\s*#\s+([^\n]+)\n+/);
  if (!match) return markdown;
  if (titlesMatch(match[1].trim(), itemTitle)) {
    return markdown.slice(match[0].length).trimStart();
  }
  return markdown;
};

/** Extract clean Markdown plus lightweight article metadata (byline, siteName, leadImage). */
export const extractArticleDetails = (
  html: string,
  options?: ExtractOptions,
): ExtractedArticlePayload => {
  const allowImages = options?.images !== false;
  const allowLinks = options?.links !== false;
  const mode: ExtractMode = options?.mode ?? "article";
  const baseUrl = options?.baseUrl;

  const $ = load(html);
  const rawOgTitle = ($('meta[property="og:title"]').attr("content") ?? "").trim();
  const rawHtmlTitle = ($("title").first().text() ?? "").trim();
  const htmlTitle = rawOgTitle || stripSiteSuffix(rawHtmlTitle) || rawHtmlTitle;
  const metaAuthor = (
    $('meta[name="author"]').attr("content") ||
    $('meta[property="article:author"]').attr("content") ||
    ""
  ).trim();
  const metaSiteName = (
    $('meta[property="og:site_name"]').attr("content") || ""
  ).trim();
  const metaImage = allowImages
    ? resolveSafeUrl(
      $('meta[property="og:image"]').attr("content") ||
        $('meta[name="twitter:image"]').attr("content"),
      baseUrl,
      HTTP_SCHEMES,
    )
    : null;

  // Strip non-content / unsafe chrome and accessibility skip-links before Readability runs.
  $(
    "script, style, noscript, template, iframe, object, embed, input, button, select, textarea, nav, header, footer, [role='banner'], [role='navigation'], .skip-link, .skip-to-content, .skip-nav, .sr-only, .visually-hidden",
  ).remove();

  $("a").each((_idx, el) => {
    const anchor = $(el);
    const href = (anchor.attr("href") ?? "").trim();
    const text = anchor.text().trim();
    if (href.startsWith("#") && SKIP_LINK_TEXT_RE.test(text)) {
      anchor.remove();
      return;
    }
    if (!allowLinks) {
      anchor.removeAttr("href");
      return;
    }
    const resolved = resolveSafeUrl(href, baseUrl, LINK_SCHEMES);
    if (resolved == null) {
      anchor.removeAttr("href");
    } else {
      anchor.attr("href", resolved);
    }
  });

  $("img").each((_idx, el) => {
    const img = $(el);
    if (!allowImages || isTrackingPixel(img.attr("width"), img.attr("height"))) {
      img.remove();
      return;
    }
    const rawSrc = img.attr("src") ?? "";
    const candidate =
      rawSrc && !rawSrc.trim().toLowerCase().startsWith("data:")
        ? rawSrc
        : img.attr("data-src") ||
          img.attr("data-original") ||
          img.attr("data-lazy-src") ||
          img.attr("data-actualsrc") ||
          firstSrcsetUrl(img.attr("data-srcset")) ||
          firstSrcsetUrl(img.attr("srcset")) ||
          rawSrc;
    const resolved = resolveSafeUrl(candidate, baseUrl, HTTP_SCHEMES);
    if (resolved == null) {
      img.remove();
      return;
    }
    img.attr("src", resolved);
  });

  let extractedHtml = "";
  let extractedTitle = htmlTitle;
  let byline = metaAuthor || undefined;
  let siteName = metaSiteName || undefined;

  if (mode === "article") {
    try {
      const cleanedDocHtml = $.html();
      const { document } = parseHTML(cleanedDocHtml);
      const parsed = new Readability(document, {
        keepClasses: true,
        charThreshold: 120,
      }).parse();
      if (parsed?.content && (parsed.textContent ?? "").trim().length > 0) {
        extractedHtml = parsed.content;
        if (parsed.title && parsed.title.trim() !== "") {
          extractedTitle = stripSiteSuffix(parsed.title.trim());
        }
        if (parsed.byline && parsed.byline.trim() !== "") {
          byline = parsed.byline.trim().slice(0, 120);
        }
        if (parsed.siteName && parsed.siteName.trim() !== "") {
          siteName = parsed.siteName.trim().slice(0, 120);
        }
      }
    } catch {
      // Fall back to semantic containers on malformed DOM.
    }
  }

  if (!extractedHtml) {
    extractedHtml =
      (mode === "article"
        ? $("article").first().html() ||
          $("main").first().html() ||
          $('[role="main"]').first().html()
        : null) ||
      $("body").first().html() ||
      "";
  }

  let leadImage: string | undefined;
  if (allowImages) {
    const $ex = load(extractedHtml);
    const firstImg = resolveSafeUrl(
      $ex("img").first().attr("src"),
      baseUrl,
      HTTP_SCHEMES,
    );
    leadImage = firstImg ?? metaImage ?? undefined;
  }

  const turndown = new TurndownService({
    headingStyle: "atx",
    codeBlockStyle: "fenced",
    bulletListMarker: "-",
    emDelimiter: "_",
  });

  turndown.addRule("drop-chrome", {
    filter: [
      "style",
      "script",
      "noscript",
      "iframe",
      "object",
      "embed",
      "head",
      "input",
      "nav",
      "header",
      "footer",
      "svg",
    ],
    replacement: () => "",
  });

  turndown.addRule("drop-landmarks", {
    filter: (node: { getAttribute(name: string): string | null }) => {
      const role = node.getAttribute("role");
      return role === "banner" || role === "navigation";
    },
    replacement: () => "",
  });

  turndown.addRule("fenced-code-with-lang", {
    filter: (node: {
      nodeName: string;
      firstElementChild?: { nodeName: string } | null;
    }) =>
      node.nodeName === "PRE" &&
      node.firstElementChild?.nodeName === "CODE",
    replacement: (
      _content: string,
      node: {
        getAttribute(name: string): string | null;
        firstElementChild?: {
          getAttribute(name: string): string | null;
          textContent?: string | null;
        } | null;
        textContent?: string | null;
      },
    ) => {
      const lang = extractCodeLanguage(node);
      const rawCode = (node.firstElementChild?.textContent ?? node.textContent ?? "")
        .replace(/^\n+|\n+$/g, "");
      const fence = rawCode.includes("```") ? "~~~~" : "```";
      return `\n\n${fence}${lang}\n${rawCode}\n${fence}\n\n`;
    },
  });

  if (!allowImages) {
    turndown.addRule("drop-images", {
      filter: ["img"],
      replacement: () => "",
    });
  } else {
    turndown.addRule("safe-images", {
      filter: ["img"],
      replacement: (
        _content: string,
        node: { getAttribute(name: string): string | null },
      ) => {
        const src = resolveSafeUrl(
          node.getAttribute("src"),
          baseUrl,
          HTTP_SCHEMES,
        );
        if (!src) return "";
        const alt = (node.getAttribute("alt") ?? "")
          .replace(/[\r\n]+/g, " ")
          .replace(/[[\]]/g, "")
          .trim();
        const safeSrc = src.replace(/\)/g, "%29").replace(/\s+/g, "%20");
        return `![${alt}](${safeSrc})`;
      },
    });
  }

  if (!allowLinks) {
    turndown.addRule("unwrap-links", {
      filter: ["a"],
      replacement: (content: string) => content,
    });
  } else {
    turndown.addRule("safe-links", {
      filter: ["a"],
      replacement: (
        content: string,
        node: { getAttribute(name: string): string | null },
      ) => {
        const text = content.trim();
        if (!text) return "";
        const href = resolveSafeUrl(
          node.getAttribute("href"),
          baseUrl,
          LINK_SCHEMES,
        );
        if (!href) return text;
        const safeHref = href.replace(/\)/g, "%29").replace(/\s+/g, "%20");
        return `[${text}](${safeHref})`;
      },
    });
  }

  turndown.addRule("figcaption", {
    filter: ["figcaption"],
    replacement: (content: string) => {
      const text = content.trim();
      return text ? `\n\n_${text}_\n\n` : "";
    },
  });

  turndown.addRule("gfm-table-cell", {
    filter: ["th", "td"],
    replacement: (content: string) =>
      ` ${content.trim().replace(/\n+/g, " ").replace(/\|/g, "\\|")} |`,
  });
  turndown.addRule("gfm-table-row", {
    filter: ["tr"],
    replacement: (
      content: string,
      node: {
        parentNode?: { nodeName?: string } | null;
        previousElementSibling?: unknown;
        childNodes?: ArrayLike<{ nodeName?: string }>;
      },
    ) => {
      const row = `|${content}\n`;
      const isHeaderRow =
        node.parentNode?.nodeName === "THEAD" ||
        (node.previousElementSibling == null &&
          Array.from(node.childNodes ?? []).some((c) => c.nodeName === "TH"));
      if (!isHeaderRow) return row;
      const cellCount = Array.from(node.childNodes ?? []).filter(
        (c) => c.nodeName === "TH" || c.nodeName === "TD",
      ).length;
      if (cellCount === 0) return row;
      return `${row}|${" --- |".repeat(cellCount)}\n`;
    },
  });
  turndown.addRule("gfm-table", {
    filter: ["table", "thead", "tbody", "tfoot"],
    replacement: (content: string, node: { nodeName: string }) =>
      node.nodeName === "TABLE" ? `\n\n${content.trim()}\n\n` : content,
  });

  let markdown = turndown.turndown(extractedHtml).trim();
  const hasLeadingH1 = /^#\s+/.test(markdown);

  if (
    extractedTitle &&
    !hasLeadingH1 &&
    !titlesMatch(extractedTitle, options?.itemTitle)
  ) {
    markdown = `# ${extractedTitle}\n\n${markdown}`;
  } else if (hasLeadingH1 && options?.itemTitle) {
    markdown = deduplicateLeadingHeading(markdown, options.itemTitle);
  }

  return {
    markdown: markdown.trim(),
    title: extractedTitle,
    byline,
    siteName,
    leadImage,
  };
};

export const convertToMarkdown = (
  html: string,
  options?: ExtractOptions,
): string => extractArticleDetails(html, options).markdown;

type CachedArticleEnvelope = {
  v: 3;
  md: string;
  title?: string;
  byline?: string;
  siteName?: string;
  leadImage?: string;
};

const encodeCachedEnvelope = (payload: ExtractedArticlePayload): string =>
  JSON.stringify({
    v: 3,
    md: payload.markdown,
    ...(payload.title ? { title: payload.title } : {}),
    ...(payload.byline ? { byline: payload.byline } : {}),
    ...(payload.siteName ? { siteName: payload.siteName } : {}),
    ...(payload.leadImage ? { leadImage: payload.leadImage } : {}),
  } satisfies CachedArticleEnvelope);

const decodeCachedEnvelope = (raw: string): ExtractedArticlePayload => {
  if (raw.startsWith('{"v":3,')) {
    try {
      const parsed = JSON.parse(raw) as Partial<CachedArticleEnvelope>;
      if (parsed && parsed.v === 3 && typeof parsed.md === "string") {
        return {
          markdown: parsed.md,
          title: typeof parsed.title === "string"
            ? parsed.title
            : extractMarkdownTitle(parsed.md),
          byline: typeof parsed.byline === "string" ? parsed.byline : undefined,
          siteName: typeof parsed.siteName === "string"
            ? parsed.siteName
            : undefined,
          leadImage: typeof parsed.leadImage === "string"
            ? resolveSafeUrl(parsed.leadImage, undefined, HTTP_SCHEMES) ?? undefined
            : undefined,
        };
      }
    } catch {
      // Fall through to plain Markdown interpretation.
    }
  }
  return {
    markdown: raw,
    title: extractMarkdownTitle(raw),
  };
};

const decompressPayload = async (
  content: Uint8Array<ArrayBuffer>,
): Promise<string> =>
  await readCappedStream(
    new Response(content).body!.pipeThrough(new DecompressionStream("gzip")),
    MAX_ARTICLE_BYTES,
  );

/** Render Markdown into sanitized HTML under the active content policy. */
export const renderMarkdownToSafeHtml = async (
  markdown: string,
  options?: SanitizePolicyOptions & { itemTitle?: string },
): Promise<string> => {
  const effectiveMd = deduplicateLeadingHeading(markdown, options?.itemTitle);
  const rendered = await marked.parse(effectiveMd, { gfm: true, breaks: false });
  return sanitizeArticleHtml(rendered, options);
};

const inFlightArticles = new Map<string, Promise<string>>();

const policyIdentities = new WeakMap<object, number>();
let nextPolicyIdentity = 0;

const policyIdentity = (value: object | undefined): string => {
  if (value == null) return "default";
  let identity = policyIdentities.get(value);
  if (identity == null) {
    identity = ++nextPolicyIdentity;
    policyIdentities.set(value, identity);
  }
  return `${identity}`;
};

let processNonce: string | undefined;
const getProcessNonce = (): string => (processNonce ??= crypto.randomUUID());

const resolverKey = (resolveDns: FetchUrlOptions["resolveDns"]): string =>
  resolveDns == null
    ? "default"
    : `custom:${getProcessNonce()}:${policyIdentity(resolveDns)}`;

export const computePolicyKey = (options: FetchUrlOptions): string => {
  const origins = [...new Set(options.selfOrigins ?? [])].sort().join(",");
  const addresses = options.selfAddresses === null
    ? String.fromCharCode(0) + "unknown"
    : [...new Set(options.selfAddresses ?? [])].sort().join(",");
  return `${origins}|${addresses}|` + resolverKey(options.resolveDns);
};

export const computeExtractVariantKey = (options?: ExtractOptions): string => {
  const mode: ExtractMode = options?.mode ?? "article";
  const images = options?.images !== false ? "1" : "0";
  const links = options?.links !== false ? "1" : "0";
  return `m=${mode}&i=${images}&l=${links}`;
};

const singleFlightKey = (
  urlHash: string,
  options: FetchUrlOptions,
  variantKey: string,
  store: ArticleCache | undefined,
): string =>
  `${urlHash}|${computePolicyKey(options)}|${variantKey}|${
    policyIdentity(store)
  }`;

/** Compute the fixed 132-byte ASCII KV key for an article + egress policy + extraction variant. */
export const computeArticleCacheKey = (
  url: string,
  egressOptions: FetchUrlOptions,
  extractOptions?: ExtractOptions,
): string => {
  const urlHash = sha256Hex(url);
  const policyAndVariant = `${computePolicyKey(egressOptions)}|${
    computeExtractVariantKey(extractOptions)
  }`;
  return `v3:${urlHash}:${sha256Hex(policyAndVariant)}`;
};

const compressText = async (text: string): Promise<Uint8Array<ArrayBuffer>> => {
  const stringStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(text));
      controller.close();
    },
  });
  const compressedStream = stringStream.pipeThrough(
    new CompressionStream("gzip"),
  );
  const chunks: Uint8Array[] = [];
  let totalSize = 0;
  const reader = compressedStream.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalSize += value.byteLength;
  }
  const concatenated = new Uint8Array(totalSize);
  let offset = 0;
  for (const chunk of chunks) {
    concatenated.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return concatenated;
};

/**
 * Fetch, extract, cache, and sanitize a single article, returning sanitized HTML, clean Markdown,
 * reading time, byline/siteName/leadImage metadata, and cache status.
 */
export const fetchArticle = async (
  url: string,
  signal?: AbortSignal,
  store?: ArticleCache,
  options?: FetchContentOptions,
): Promise<ArticleResult> => {
  const egressOptions: FetchUrlOptions = {
    resolveDns: options?.resolveDns,
    selfOrigins: options?.selfOrigins,
    selfAddresses: options?.selfAddresses,
    dnsCache: options?.dnsCache,
    signal: signal ?? options?.signal,
  };

  const target = await parseFetchableUrl(url, egressOptions);

  if (store == null) {
    throw new Error("No article cache store configured");
  }

  const extractOptions: ExtractOptions = {
    mode: options?.mode ?? "article",
    images: options?.images !== false,
    links: options?.links !== false,
  };
  const variantKey = computeExtractVariantKey(extractOptions);
  const urlHash = sha256Hex(url);
  const flightMap = options?.inFlight ?? inFlightArticles;
  const flightKey = singleFlightKey(urlHash, egressOptions, variantKey, store);

  const buildResult = async (
    rawEnvelope: string,
    cacheStatus: "HIT" | "MISS",
    finalUrl: string,
  ): Promise<ArticleResult> => {
    const decoded = decodeCachedEnvelope(rawEnvelope);
    const html = await renderMarkdownToSafeHtml(decoded.markdown, {
      images: extractOptions.images,
      links: extractOptions.links,
      itemTitle: options?.itemTitle,
    });
    const wordCount = countWords(decoded.markdown);
    return {
      html,
      markdown: decoded.markdown,
      title: decoded.title || extractMarkdownTitle(decoded.markdown),
      byline: decoded.byline,
      siteName: decoded.siteName,
      leadImage: extractOptions.images ? decoded.leadImage : undefined,
      wordCount,
      readingTimeMinutes: estimateReadingMinutes(wordCount),
      cacheStatus,
      finalUrl,
    };
  };

  const inFlight = flightMap.get(flightKey);
  if (inFlight != null) {
    const envelope = await inFlight;
    return await buildResult(envelope, "MISS", target.href);
  }

  const kvKey = computeArticleCacheKey(url, egressOptions, extractOptions);

  let cachedBytes: Uint8Array<ArrayBuffer> | null = null;
  try {
    cachedBytes = await store.getBytes(kvKey);
  } catch (e) {
    logError(
      `Failed to read cached article: ${e}; ${url}`,
      options?.structuredLogs,
    );
  }

  if (cachedBytes != null) {
    const rawEnvelope = await decompressPayload(cachedBytes);
    return await buildResult(rawEnvelope, "HIT", target.href);
  }

  const raced = flightMap.get(flightKey);
  if (raced != null) {
    const envelope = await raced;
    return await buildResult(envelope, "MISS", target.href);
  }

  let resolvedFinalUrl = target.href;

  const expansion = (async (): Promise<string> => {
    const { response, finalUrl } = await guardedFetchWithUrl(
      target,
      egressOptions,
    );
    resolvedFinalUrl = finalUrl.href;

    if (response.ok === false) {
      await response.body?.cancel();
      throw new Error(`article fetch returned HTTP ${response.status}`);
    }

    const rawHtml = await readCappedText(response, MAX_ARTICLE_BYTES);
    const details = extractArticleDetails(rawHtml, {
      ...extractOptions,
      baseUrl: finalUrl.href,
    });
    const serialized = encodeCachedEnvelope(details);

    const compressed = await compressText(serialized);
    logInfo(
      url,
      { compressedBytes: compressed.byteLength },
      options?.structuredLogs,
    );

    try {
      await store.putBytes(kvKey, compressed, ARTICLE_CACHE_TTL_SECONDS);
    } catch (e) {
      logError(
        `Failed to cache article: ${e}; ${url}`,
        options?.structuredLogs,
      );
    }

    return await decompressPayload(compressed);
  })();

  flightMap.set(flightKey, expansion);
  try {
    const envelope = await expansion;
    return await buildResult(envelope, "MISS", resolvedFinalUrl);
  } finally {
    flightMap.delete(flightKey);
  }
};

/** Fetch, extract, cache, and return sanitized HTML for a single article URL. */
export const fetchContent = async (
  url: string,
  signal?: AbortSignal,
  store?: ArticleCache,
  options?: FetchContentOptions,
): Promise<string> =>
  (await fetchArticle(url, signal, store, options)).html;
