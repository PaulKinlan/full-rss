/*
  templates/preview.ts - interactive Feed Preview, Diagnostics, Subscribe bar, and Autodiscovery Picker.
*/

import type { DiscoveryResult } from "../discover.ts";
import type { FeedDiagnostics, FeedFormat, ItemDiagnostic } from "../feed.ts";
import { buildExpandedFeedUrl } from "../opml.ts";
import { escapeHtml, renderPage, toHtmlStream } from "./layout.ts";

export type PreviewOptions = {
  serviceOrigin: string;
  feedUrl: string;
  discoveredFrom?: string;
  channelTitle: string;
  channelDescription?: string;
  channelLink?: string;
  format: FeedFormat;
  images: boolean;
  links: boolean;
  limit: number;
  mode: "article" | "full";
  diagnostics: FeedDiagnostics;
};

const PREVIEW_CSS = `
.stats-strip {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem 1.25rem;
  padding: 0.85rem 1.1rem;
  background: var(--surface-muted);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  margin-block: 1rem 1.25rem;
  font-size: 0.88rem;
}

.stat-item strong {
  font-family: var(--font-mono);
  font-size: 0.95rem;
}

.article-card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1.5rem;
  margin-block-end: 1.5rem;
  box-shadow: var(--shadow);
}

.article-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0.45rem 0.75rem;
  font-size: 0.85rem;
  color: var(--muted);
  margin-block-end: 1rem;
}

.compare-box {
  margin-block-start: 1.15rem;
  border-top: 1px solid var(--border);
  padding-block-start: 0.85rem;
}

.compare-box summary {
  cursor: pointer;
  font-size: 0.88rem;
  font-weight: 600;
  color: var(--muted);
}

.compare-body {
  margin-block-start: 0.75rem;
  padding: 0.9rem 1rem;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-size: 0.92rem;
}

.feed-pick-card {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  align-items: center;
  gap: 0.75rem 1rem;
  padding: 1rem 1.15rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  margin-block-end: 0.75rem;
}

.diag-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 0.85rem;
  margin-block-start: 0.75rem;
}

.diag-table th,
.diag-table td {
  border-bottom: 1px solid var(--border);
  padding: 0.45rem 0.5rem;
  text-align: left;
}
`;

const statusBadge = (item: ItemDiagnostic): string => {
  switch (item.status) {
    case "expanded":
      return `<span class="badge badge-ok">Expanded · ${item.originalWords} → ${item.finalWords} words</span>`;
    case "cached":
      return `<span class="badge badge-ok">Cached · ${item.finalWords} words</span>`;
    case "skipped_full":
      return `<span class="badge">Already full · ${item.finalWords} words</span>`;
    case "skipped_limit":
      return `<span class="badge">Past limit</span>`;
    case "skipped_no_link":
      return `<span class="badge">No article link</span>`;
    case "fallback":
      return `<span class="badge badge-warn">Fallback${
        item.reason ? ` (${escapeHtml(item.reason)})` : ""
      }</span>`;
  }
};

const readerDeepLinks = (feedUrl: string): string => {
  const encoded = encodeURIComponent(feedUrl);
  const feedScheme = feedUrl.replace(/^https?:\/\//i, "feed://");
  const links = [
    { label: "Default Reader (feed://)", href: feedScheme },
    { label: "Feedbin", href: `https://feedbin.com/?subscribe=${encoded}` },
    { label: "Inoreader", href: `https://www.inoreader.com/?add_feed=${encoded}` },
    { label: "Feedly", href: `https://feedly.com/i/subscription/feed/${encoded}` },
    { label: "NewsBlur", href: `https://www.newsblur.com/?url=${encoded}` },
  ];
  return links
    .map(
      (l) =>
        `<li><a class="pill-link" href="${escapeHtml(l.href)}" rel="noopener noreferrer">${escapeHtml(l.label)}</a></li>`,
    )
    .join("");
};

export const renderPreviewPage = (
  opts: PreviewOptions,
): Promise<ReadableStream<Uint8Array>> => {
  const feedOptions = {
    format: opts.format,
    images: opts.images,
    links: opts.links,
    limit: opts.limit,
    mode: opts.mode,
  };
  const subscribeUrl = buildExpandedFeedUrl(
    opts.serviceOrigin,
    opts.feedUrl,
    feedOptions,
  );
  const rssUrl = buildExpandedFeedUrl(opts.serviceOrigin, opts.feedUrl, {
    ...feedOptions,
    format: "rss",
  });
  const atomUrl = buildExpandedFeedUrl(opts.serviceOrigin, opts.feedUrl, {
    ...feedOptions,
    format: "atom",
  });
  const jsonUrl = buildExpandedFeedUrl(opts.serviceOrigin, opts.feedUrl, {
    ...feedOptions,
    format: "json",
  });
  const mdUrl = buildExpandedFeedUrl(opts.serviceOrigin, opts.feedUrl, {
    ...feedOptions,
    format: "md",
  });

  const d = opts.diagnostics;
  const wordDelta = Math.max(0, d.finalTotalWords - d.originalTotalWords);
  const discoveredNotice = opts.discoveredFrom
    ? `<p class="notice">Auto-discovered feed <code>${escapeHtml(opts.feedUrl)}</code> from <code>${escapeHtml(opts.discoveredFrom)}</code>.</p>`
    : "";

  const diagRows = d.items
    .map(
      (item, idx) => `
      <tr>
        <td>${idx + 1}</td>
        <td>${escapeHtml(item.title || "(untitled)")}</td>
        <td>${statusBadge(item)}</td>
        <td>${item.originalWords} → ${item.finalWords}</td>
      </tr>`,
    )
    .join("");

  const articlesHtml = d.items
    .map((item) => {
      const dateStr = item.published ? item.published.slice(0, 10) : "";
      const titleHtml = item.link
        ? `<a href="${escapeHtml(item.link)}" rel="noopener noreferrer">${escapeHtml(item.title)}</a>`
        : escapeHtml(item.title);
      const cats = item.categories
        .slice(0, 5)
        .map((c) => `<span class="badge">${escapeHtml(c)}</span>`)
        .join(" ");
      const hasComparison =
        (item.status === "expanded" || item.status === "cached") &&
        item.originalSummaryHtml.trim() !== "";

      return `
      <article class="article-card">
        <h2>${titleHtml}</h2>
        <div class="article-meta">
          ${statusBadge(item)}
          ${dateStr ? `<time datetime="${escapeHtml(item.published ?? "")}">${escapeHtml(dateStr)}</time>` : ""}
          ${item.author ? `<span>By ${escapeHtml(item.author)}</span>` : ""}
          ${item.link ? `<a href="/article?url=${encodeURIComponent(item.link)}">Reader view</a>` : ""}
          ${cats}
        </div>
        <div class="prose">
          ${item.expandedHtml || "<p><em>No content available for this item.</em></p>"}
        </div>
        ${
          hasComparison
            ? `<details class="compare-box">
                <summary>Compare original feed summary (${item.originalWords} words)</summary>
                <div class="compare-body prose">${item.originalSummaryHtml}</div>
              </details>`
            : ""
        }
      </article>`;
    })
    .join("");

  const body = `
    ${discoveredNotice}

    <header style="margin-block-end:1.5rem;">
      <h1>${escapeHtml(opts.channelTitle || "Expanded Feed Preview")}</h1>
      ${
        opts.channelLink
          ? `<p class="hint" style="margin-block-start:0;">Source: <a href="${escapeHtml(opts.channelLink)}" rel="noopener noreferrer">${escapeHtml(opts.channelLink)}</a></p>`
          : ""
      }
    </header>

    <section class="panel" aria-labelledby="subscribe-heading">
      <h2 id="subscribe-heading">Subscribe to this expanded feed</h2>
      <div class="url-bar">
        <code id="subscribe-url" tabindex="0">${escapeHtml(subscribeUrl)}</code>
        <button type="button" class="btn btn-primary btn-sm" data-copy-target="subscribe-url" data-status-id="sub-copy-status">Copy Feed URL</button>
        <a class="btn btn-sm" href="${escapeHtml(subscribeUrl)}">Open Raw</a>
      </div>
      <div id="sub-copy-status" class="sr-status" aria-live="polite"></div>

      <div style="margin-block-start:0.9rem;">
        <strong style="font-size:0.84rem;color:var(--muted);">Formats:</strong>
        <ul class="pill-list">
          <li><a class="pill-link" href="${escapeHtml(rssUrl)}">RSS 2.0</a></li>
          <li><a class="pill-link" href="${escapeHtml(atomUrl)}">Atom 1.0</a></li>
          <li><a class="pill-link" href="${escapeHtml(jsonUrl)}">JSON Feed 1.1</a></li>
          <li><a class="pill-link" href="${escapeHtml(mdUrl)}">Markdown Digest</a></li>
        </ul>
      </div>

      <div style="margin-block-start:0.9rem;">
        <strong style="font-size:0.84rem;color:var(--muted);">Open in RSS reader:</strong>
        <ul class="pill-list">
          ${readerDeepLinks(rssUrl)}
        </ul>
      </div>

      <details class="options-disclosure" style="margin-block-end:0;">
        <summary>Adjust extraction options</summary>
        <form action="/preview" method="GET" style="padding:0.25rem 0.95rem 1rem;border-top:1px solid var(--border);">
          <input type="hidden" name="url" value="${escapeHtml(opts.feedUrl)}">
          <div class="options-grid" style="padding:0.75rem 0;border:0;">
            <div class="field">
              <label for="pv-format">Subscribe format</label>
              <select id="pv-format" name="format">
                <option value="rss"${opts.format === "rss" ? " selected" : ""}>RSS 2.0</option>
                <option value="atom"${opts.format === "atom" ? " selected" : ""}>Atom 1.0</option>
                <option value="json"${opts.format === "json" ? " selected" : ""}>JSON Feed 1.1</option>
                <option value="md"${opts.format === "md" ? " selected" : ""}>Markdown Digest</option>
              </select>
            </div>
            <div class="field">
              <label for="pv-limit">Max articles</label>
              <select id="pv-limit" name="limit">
                <option value="5"${opts.limit === 5 ? " selected" : ""}>5 articles</option>
                <option value="10"${opts.limit === 10 ? " selected" : ""}>10 articles</option>
                <option value="15"${opts.limit === 15 ? " selected" : ""}>15 articles</option>
              </select>
            </div>
            <div class="field">
              <label for="pv-mode">Extraction mode</label>
              <select id="pv-mode" name="mode">
                <option value="article"${opts.mode === "article" ? " selected" : ""}>Main article (Readability)</option>
                <option value="full"${opts.mode === "full" ? " selected" : ""}>Full cleaned body</option>
              </select>
            </div>
            <div class="field">
              <span style="display:block;font-weight:600;font-size:0.92rem;margin-block-end:0.4rem;">Content</span>
              <input type="hidden" name="images" value="0">
              <label class="check-row">
                <input type="checkbox" name="images" value="1"${opts.images ? " checked" : ""}>
                Keep images
              </label>
              <input type="hidden" name="links" value="0">
              <label class="check-row">
                <input type="checkbox" name="links" value="1"${opts.links ? " checked" : ""}>
                Keep links
              </label>
            </div>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">Re-run Preview</button>
        </form>
      </details>
    </section>

    <section aria-label="Expansion diagnostics">
      <div class="stats-strip">
        <span class="stat-item"><strong>${d.expandedCount + d.cachedCount}</strong> expanded (${d.cachedCount} cached)</span>
        <span class="stat-item"><strong>${d.skippedFullCount}</strong> already full</span>
        <span class="stat-item"><strong>${d.fallbackCount}</strong> fallback</span>
        <span class="stat-item"><strong>+${wordDelta.toLocaleString("en-US")}</strong> words added</span>
        <span class="stat-item"><strong>${d.durationMs} ms</strong></span>
      </div>
      <details class="options-disclosure">
        <summary>Per-item expansion report (${d.totalItems} items)</summary>
        <div style="padding:0 0.95rem 1rem;overflow-x:auto;">
          <table class="diag-table">
            <thead>
              <tr><th>#</th><th>Article</th><th>Status</th><th>Words</th></tr>
            </thead>
            <tbody>${diagRows}</tbody>
          </table>
        </div>
      </details>
    </section>

    <section aria-label="Expanded articles">
      ${articlesHtml || '<p class="panel">This feed currently has no titled items to display.</p>'}
    </section>
  `;

  return toHtmlStream(
    renderPage({
      title: `${opts.channelTitle || "Feed"} — Preview | Full Feed RSS`,
      description: `Full-text RSS preview and subscription link for ${opts.channelTitle || opts.feedUrl}.`,
      activeNav: "preview",
      body,
      extraStyles: PREVIEW_CSS,
    }),
  );
};

export const renderDiscoveryPage = (
  discovery: DiscoveryResult,
  serviceOrigin: string,
  warningMessage?: string,
): Promise<ReadableStream<Uint8Array>> => {
  const warning = warningMessage
    ? `<p class="warning" role="alert">${escapeHtml(warningMessage)}</p>`
    : "";

  const feedCards = discovery.feeds
    .map((feed, idx) => {
      const expandedUrl = buildExpandedFeedUrl(serviceOrigin, feed.url);
      const codeId = `disc-url-${idx}`;
      return `
        <div class="feed-pick-card">
          <div>
            <span class="badge badge-ok">${escapeHtml(feed.type.toUpperCase())}</span>
            <strong style="margin-inline-start:0.45rem;">${escapeHtml(feed.title)}</strong>
            <div class="hint" style="margin-block-start:0.25rem;"><code>${escapeHtml(feed.url)}</code></div>
            <span id="${codeId}" class="visually-hidden">${escapeHtml(expandedUrl)}</span>
          </div>
          <div class="btn-row">
            <a class="btn btn-primary btn-sm" href="/preview?url=${encodeURIComponent(feed.url)}">Preview &amp; Subscribe</a>
            <a class="btn btn-sm" href="${escapeHtml(expandedUrl)}">Open RSS</a>
            <button type="button" class="btn btn-sm" data-copy-target="${codeId}" data-status-id="disc-status">Copy URL</button>
          </div>
        </div>`;
    })
    .join("");

  const body = `
    <h1>Discovered Feeds</h1>
    <p class="lede">
      Found <strong>${discovery.feeds.length}</strong> feed${discovery.feeds.length === 1 ? "" : "s"} on
      <a href="${escapeHtml(discovery.sourceUrl)}" rel="noopener noreferrer">${escapeHtml(discovery.pageTitle || discovery.sourceUrl)}</a>.
    </p>
    ${warning}
    <section class="panel">
      ${
        discovery.feeds.length > 0
          ? `${feedCards}<div id="disc-status" class="sr-status" aria-live="polite"></div>`
          : `<p>No RSS, Atom, or JSON feeds were advertised on this page. Try pasting the direct feed XML URL instead, or read this page with the <a href="/article?url=${encodeURIComponent(discovery.sourceUrl)}">Article Reader</a>.</p>`
      }
    </section>

    <section class="panel">
      <h2>Discover feeds on another site</h2>
      <form action="/discover" method="GET" toolname="discover-feeds" tooldescription="Discover RSS, Atom, and JSON feeds advertised by a public website.">
        <div class="field">
          <label for="discover-url">Website URL</label>
          <input type="url" id="discover-url" name="url" toolparamdescription="Public HTTP or HTTPS website URL to scan for feeds" required value="${escapeHtml(discovery.sourceUrl)}">
        </div>
        <button type="submit" class="btn btn-primary">Discover Feeds</button>
      </form>
    </section>
  `;

  return toHtmlStream(
    renderPage({
      title: `Discover Feeds — ${discovery.pageTitle || discovery.sourceUrl} | Full Feed RSS`,
      description: `RSS and Atom feeds discovered on ${discovery.sourceUrl}.`,
      activeNav: "preview",
      body,
      extraStyles: PREVIEW_CSS,
    }),
  );
};
