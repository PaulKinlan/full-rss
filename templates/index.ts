/*
  templates/index.ts - editorial landing & error page for fullrss.dev.

  Preserves the `Promise<ReadableStream<Uint8Array>>` contract, single-pass HTML escaping of `message`
  (full-rss-2n6), and WebMCP declarative form attributes (`expand-rss-feed`, `discover-feeds`).
*/

import { escapeHtml, renderPage, toHtmlStream } from "./layout.ts";

export type IndexTemplateOptions = {
  /** Pre-fill the URL field (e.g. on validation/timeout error so the user can edit & retry). */
  url?: string;
  /** Optional informational banner (non-error). */
  notice?: string;
};

const EXAMPLES = [
  {
    name: "Paul Kinlan",
    site: "paul.kinlan.me",
    url: "https://paul.kinlan.me/index.xml",
    note: "Web platform & AI engineering",
  },
  {
    name: "Hacker News",
    site: "news.ycombinator.com",
    url: "https://news.ycombinator.com/rss",
    note: "Link-only feed expanded to full articles",
  },
  {
    name: "Lobsters",
    site: "lobste.rs",
    url: "https://lobste.rs/rss",
    note: "Computing & systems stories",
  },
  {
    name: "BBC Technology",
    site: "feeds.bbci.co.uk",
    url: "https://feeds.bbci.co.uk/news/technology/rss.xml",
    note: "Summary-only news feed",
  },
];

const INDEX_CSS = `
.hero-kicker {
  font-family: var(--font-mono);
  font-size: 0.8rem;
  text-transform: uppercase;
  letter-spacing: 0.08em;
  color: var(--accent);
  margin-block-end: 0.5rem;
}

.examples-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(13rem, 1fr));
  gap: 0.75rem;
  margin-block-start: 0.75rem;
}

.example-card {
  display: block;
  padding: 0.9rem 1rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  text-decoration: none;
  color: var(--ink);
  transition: border-color 0.15s ease, transform 0.1s ease;
}

.example-card:hover {
  border-color: var(--accent);
  color: var(--ink);
  transform: translateY(-1px);
}

.example-card strong {
  display: block;
  font-size: 0.96rem;
  margin-block-end: 0.15rem;
}

.example-card span {
  display: block;
  font-size: 0.82rem;
  color: var(--muted);
}

.feature-list {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(15rem, 1fr));
  gap: 1.15rem;
  margin-block-start: 1.75rem;
}

.feature-item {
  border-top: 2px solid var(--border);
  padding-block-start: 0.85rem;
}

.feature-item h3 {
  font-size: 1.05rem;
  margin-block-end: 0.35rem;
}

.feature-item p {
  font-size: 0.92rem;
  color: var(--muted);
  margin: 0;
}

.code-inline {
  font-family: var(--font-mono);
  font-size: 0.85em;
  background: var(--surface-muted);
  padding: 0.1rem 0.35rem;
  border-radius: 4px;
}
`;

export const index = (
  message: string | undefined,
  options?: IndexTemplateOptions,
): Promise<ReadableStream<Uint8Array>> => {
  const warning = message
    ? `<div role="alert"><p class="warning">${escapeHtml(message)}</p></div>`
    : "";
  const notice = options?.notice
    ? `<p class="notice">${escapeHtml(options.notice)}</p>`
    : "";
  const prefill = options?.url ? ` value="${escapeHtml(options.url)}"` : "";

  const exampleCards = EXAMPLES.map(
    (ex) => `
      <a class="example-card" href="/preview?url=${encodeURIComponent(ex.url)}">
        <strong>${escapeHtml(ex.name)}</strong>
        <span>${escapeHtml(ex.note)}</span>
      </a>`,
  ).join("");

  const body = `
    <p class="hero-kicker">Full-text RSS, Atom &amp; JSON Feed expander</p>
    <h1>Read the whole article, right inside your feed reader.</h1>
    <p class="lede">
      Paste any RSS/Atom feed — or just a website homepage — and Full Feed RSS fetches the underlying articles,
      strips page chrome with Mozilla Readability, preserves images and links safely, and serves clean RSS 2.0,
      Atom 1.0, JSON Feed 1.1, or Markdown.
    </p>

    ${warning}
    ${notice}

    <section class="panel" aria-labelledby="expand-heading" data-live-builder>
      <h2 id="expand-heading" class="visually-hidden">Expand an RSS feed</h2>
      <form action="/" toolname="expand-rss-feed" tooldescription="Fetch a public RSS feed and return an RSS feed with the full article contents.">
        <div class="field">
          <label for="url">Feed or website URL</label>
          <input type="url" id="url" name="url" toolparamdescription="Public HTTP or HTTPS URL of the RSS feed to expand" required placeholder="https://paul.kinlan.me or https://example.com/feed.xml" autocomplete="url" inputmode="url" enterkeyhint="go" aria-describedby="url-help"${prefill}>
          <span id="url-help" class="hint">Accepts direct RSS/Atom XML URLs or regular website URLs (auto-discovers feeds automatically).</span>
        </div>

        <details class="options-disclosure">
          <summary>Feed options (format, AI TL;DR, keyword filters, images, links, limit)</summary>
          <div class="options-grid">
            <div class="field">
              <label for="opt-format">Output format</label>
              <select id="opt-format" name="format">
                <option value="rss" selected>RSS 2.0 (default)</option>
                <option value="atom">Atom 1.0</option>
                <option value="json">JSON Feed 1.1</option>
                <option value="md">Markdown Digest</option>
              </select>
            </div>
            <div class="field">
              <label for="opt-limit">Articles to expand</label>
              <select id="opt-limit" name="limit">
                <option value="5">5 articles</option>
                <option value="10" selected>10 articles (default)</option>
                <option value="15">15 articles (max)</option>
              </select>
            </div>
            <div class="field">
              <label for="opt-mode">Extraction mode</label>
              <select id="opt-mode" name="mode">
                <option value="article" selected>Main article (Readability)</option>
                <option value="full">Full cleaned body</option>
              </select>
            </div>
            <div class="field">
              <span style="display:block;font-weight:600;font-size:0.92rem;margin-block-end:0.4rem;">Content</span>
              <input type="hidden" name="images" value="0">
              <label class="check-row">
                <input type="checkbox" name="images" value="1" checked>
                Keep article images
              </label>
              <input type="hidden" name="links" value="0">
              <label class="check-row">
                <input type="checkbox" name="links" value="1" checked>
                Keep inline links
              </label>
              <label class="check-row">
                <input type="checkbox" name="summary" value="1">
                Prepend AI TL;DR bullets
              </label>
            </div>
            <div class="field">
              <label for="opt-include">Include keywords (optional)</label>
              <input type="text" id="opt-include" name="include" placeholder="rust, cloudflare, wasm">
            </div>
            <div class="field">
              <label for="opt-exclude">Exclude keywords (optional)</label>
              <input type="text" id="opt-exclude" name="exclude" placeholder="sponsored, podcast, hiring">
            </div>
          </div>
        </details>

        <div class="btn-row">
          <button type="submit" formaction="/preview" class="btn btn-primary">Preview &amp; Subscribe</button>
          <button type="submit" class="btn">Open Feed</button>
          <button type="submit" formaction="/discover" class="btn">Discover Feeds</button>
        </div>
      </form>

      <div id="live-feed-box" hidden style="margin-block-start:1.25rem;padding-block-start:1rem;border-top:1px solid var(--border);">
        <strong style="font-size:0.88rem;">Direct reader subscription URL</strong>
        <div class="url-bar">
          <code id="live-feed-url" tabindex="0"></code>
          <button type="button" id="live-copy-btn" class="btn btn-sm" data-copy-text="" data-status-id="live-copy-status">Copy URL</button>
        </div>
        <div id="live-copy-status" class="sr-status" aria-live="polite"></div>
      </div>
    </section>

    <section class="panel" aria-labelledby="examples-heading">
      <h2 id="examples-heading">Try an example</h2>
      <p class="hint" style="margin-block-start:0;">Inspect live before/after expansion, word counts, and subscribe links in one click.</p>
      <div class="examples-grid">
        ${exampleCards}
      </div>
    </section>

    <section class="feature-list" aria-label="Capabilities">
      <div class="feature-item">
        <h3>Readability extraction</h3>
        <p>Isolates the real article, resolves relative images &amp; lazy-loaded media, preserves fenced code blocks and tables, and strips cookie banners &amp; scripts.</p>
      </div>
      <div class="feature-item">
        <h3>Site auto-discovery &amp; OPML</h3>
        <p>Paste any homepage to find its RSS/Atom feeds, or upgrade your whole reader library in seconds with the <a href="/opml">OPML Bulk Converter</a>.</p>
      </div>
      <div class="feature-item">
        <h3>Multi-format &amp; conditional HTTP</h3>
        <p>Outputs RSS 2.0, Atom 1.0, JSON Feed 1.1, and Markdown with <span class="code-inline">ETag</span> / <span class="code-inline">304 Not Modified</span> and <span class="code-inline">HEAD</span> support.</p>
      </div>
      <div class="feature-item">
        <h3>Hardened edge + MCP ready</h3>
        <p>Strict single-egress SSRF blocking, 6-hour KV article caching, WebMCP form tools, and a Streamable HTTP <a href="/mcp"><span class="code-inline">/mcp</span></a> endpoint for AI agents.</p>
      </div>
    </section>
  `;

  const html = renderPage({
    title: "Full Feed RSS",
    description:
      "Turn summary-only RSS and Atom feeds into clean, sanitized full-text RSS 2.0, Atom 1.0, JSON Feed 1.1, or Markdown feeds.",
    activeNav: "home",
    body,
    extraStyles: INDEX_CSS,
  });

  return toHtmlStream(html);
};
