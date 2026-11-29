/*
  opml.ts - pure XML OPML 1.0/2.0 parser and bulk rewriter.

  Allows RSS users to upload or paste an OPML subscription list from Feedly, NetNewsWire, Reeder,
  Miniflux, or Inoreader and rewrite selected feeds to route through `https://fullrss.dev/?url=...`
  with chosen extraction options, while avoiding double-wrapping URLs that already point at this service.

  Performs zero network I/O and enforces a strict 2 MiB input budget.
*/

import { load } from "cheerio";
import { type FeedFormat, stripXmlIllegal } from "./feed.ts";

export const MAX_OPML_BYTES = 2 * 1024 * 1024;

export type OpmlFeedEntry = {
  title: string;
  xmlUrl: string;
  htmlUrl?: string;
  folder?: string;
  alreadyWrapped: boolean;
};

export type OpmlRewriteOptions = {
  /** Public origin of this service (e.g. "https://fullrss.dev"). */
  serviceOrigin: string;
  /** Optional allowlist of xmlUrls to wrap; when omitted, all valid http(s) feeds are wrapped. */
  selectedUrls?: ReadonlySet<string>;
  format?: FeedFormat;
  images?: boolean;
  links?: boolean;
  limit?: number;
  mode?: "article" | "full";
  summary?: boolean;
  include?: string;
  exclude?: string;
  minWords?: number;
};

export type OpmlRewriteResult = {
  xml: string;
  totalFeeds: number;
  wrappedCount: number;
  skippedCount: number;
  entries: OpmlFeedEntry[];
};

const isSafeHttpUrl = (raw: string): URL | null => {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username !== "" || parsed.password !== "") return null;
    return parsed;
  } catch {
    return null;
  }
};

const isSelfWrapped = (url: URL, serviceHost: string): boolean =>
  url.host.toLowerCase().replace(/\.$/, "") ===
    serviceHost.toLowerCase().replace(/\.$/, "");

/** Build a `fullrss.dev` expanded feed URL for a given upstream feed URL and options. */
export const buildExpandedFeedUrl = (
  serviceOrigin: string,
  feedUrl: string,
  options?: Omit<OpmlRewriteOptions, "serviceOrigin" | "selectedUrls">,
): string => {
  const base = serviceOrigin.replace(/\/+$/, "");
  const params = new URLSearchParams();
  params.set("url", feedUrl);
  if (options?.format && options.format !== "rss") {
    params.set("format", options.format);
  }
  if (options?.images === false) {
    params.set("images", "0");
  }
  if (options?.links === false) {
    params.set("links", "0");
  }
  if (
    options?.limit != null &&
    Number.isFinite(options.limit) &&
    options.limit !== 10
  ) {
    const clamped = Math.max(1, Math.min(15, Math.floor(options.limit)));
    params.set("limit", String(clamped));
  }
  if (options?.mode === "full") {
    params.set("mode", "full");
  }
  if (options?.summary === true) {
    params.set("summary", "1");
  }
  if (options?.include && options.include.trim()) {
    params.set("include", options.include.trim());
  }
  if (options?.exclude && options.exclude.trim()) {
    params.set("exclude", options.exclude.trim());
  }
  if (
    options?.minWords != null &&
    Number.isFinite(options.minWords) &&
    options.minWords > 0
  ) {
    params.set("minWords", String(Math.floor(options.minWords)));
  }
  return `${base}/?${params.toString()}`;
};

/** Parse an OPML XML string into a list of discovered subscription entries. */
export const parseOpml = (
  opmlXml: string,
  serviceOrigin = "https://fullrss.dev",
): OpmlFeedEntry[] => {
  if (new TextEncoder().encode(opmlXml).byteLength > MAX_OPML_BYTES) {
    throw new Error(`OPML document exceeds the ${MAX_OPML_BYTES}-byte limit`);
  }
  const serviceHost = new URL(serviceOrigin).host;
  const $ = load(opmlXml, { xmlMode: true });
  if ($("opml").length === 0 && $("outline").length === 0) {
    throw new Error("Input does not appear to be a valid OPML document");
  }

  const entries: OpmlFeedEntry[] = [];
  $("outline[xmlUrl], outline[xmlurl]").each((_idx, el) => {
    const node = $(el);
    const rawXmlUrl = (node.attr("xmlUrl") ?? node.attr("xmlurl") ?? "").trim();
    const parsed = isSafeHttpUrl(rawXmlUrl);
    if (!parsed) return;

    const parent = node.parent();
    const folder =
      parent.length > 0 && parent[0]?.type === "tag" &&
      parent[0].name.toLowerCase() === "outline"
        ? (parent.attr("title") ?? parent.attr("text") ?? "").trim() || undefined
        : undefined;

    entries.push({
      title: (node.attr("title") ?? node.attr("text") ?? parsed.hostname).trim(),
      xmlUrl: parsed.href,
      htmlUrl: (node.attr("htmlUrl") ?? node.attr("htmlurl") ?? "").trim() ||
        undefined,
      folder,
      alreadyWrapped: isSelfWrapped(parsed, serviceHost),
    });
  });

  return entries;
};

/** Rewrite an OPML document so selected feed URLs route through `serviceOrigin`. */
export const rewriteOpml = (
  opmlXml: string,
  options: OpmlRewriteOptions,
): OpmlRewriteResult => {
  if (new TextEncoder().encode(opmlXml).byteLength > MAX_OPML_BYTES) {
    throw new Error(`OPML document exceeds the ${MAX_OPML_BYTES}-byte limit`);
  }
  const serviceHost = new URL(options.serviceOrigin).host;
  const $ = load(opmlXml, { xmlMode: true });
  if ($("opml").length === 0 && $("outline").length === 0) {
    throw new Error("Input does not appear to be a valid OPML document");
  }

  const entries: OpmlFeedEntry[] = [];
  let wrappedCount = 0;
  let skippedCount = 0;

  $("outline[xmlUrl], outline[xmlurl]").each((_idx, el) => {
    const node = $(el);
    const attrName = node.attr("xmlUrl") !== undefined ? "xmlUrl" : "xmlurl";
    const rawXmlUrl = (node.attr(attrName) ?? "").trim();
    const parsed = isSafeHttpUrl(rawXmlUrl);
    if (!parsed) {
      skippedCount++;
      return;
    }

    const parent = node.parent();
    const folder =
      parent.length > 0 && parent[0]?.type === "tag" &&
      parent[0].name.toLowerCase() === "outline"
        ? (parent.attr("title") ?? parent.attr("text") ?? "").trim() || undefined
        : undefined;

    const alreadyWrapped = isSelfWrapped(parsed, serviceHost);
    entries.push({
      title: (node.attr("title") ?? node.attr("text") ?? parsed.hostname).trim(),
      xmlUrl: parsed.href,
      htmlUrl: (node.attr("htmlUrl") ?? node.attr("htmlurl") ?? "").trim() ||
        undefined,
      folder,
      alreadyWrapped,
    });

    const isSelected = options.selectedUrls == null ||
      options.selectedUrls.has(parsed.href) ||
      options.selectedUrls.has(rawXmlUrl);

    if (alreadyWrapped || !isSelected) {
      skippedCount++;
      return;
    }

    const wrapped = buildExpandedFeedUrl(options.serviceOrigin, parsed.href, {
      format: options.format,
      images: options.images,
      links: options.links,
      limit: options.limit,
      mode: options.mode,
      summary: options.summary,
      include: options.include,
      exclude: options.exclude,
      minWords: options.minWords,
    });
    node.attr(attrName, wrapped);
    wrappedCount++;
  });

  return {
    xml: stripXmlIllegal($.xml()),
    totalFeeds: entries.length,
    wrappedCount,
    skippedCount,
    entries,
  };
};
