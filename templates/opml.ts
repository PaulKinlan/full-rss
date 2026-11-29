/*
  templates/opml.ts - OPML bulk subscription converter UI.

  Runs 100% locally in the browser when JS is enabled (`/app.js`) and falls back seamlessly to stateless
  `POST /opml` conversion on the Worker when JS is disabled.
*/

import { escapeHtml, renderPage, toHtmlStream } from "./layout.ts";

const OPML_CSS = `
.opml-list {
  max-height: 22rem;
  overflow-y: auto;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
  padding: 0.5rem;
  margin-block: 0.75rem 1rem;
}

.opml-row {
  display: flex;
  align-items: flex-start;
  gap: 0.6rem;
  padding: 0.45rem 0.5rem;
  border-radius: 4px;
  font-size: 0.9rem;
  cursor: pointer;
}

.opml-row:hover { background: var(--surface-muted); }

.opml-row input[type="checkbox"] {
  margin-top: 0.2rem;
  width: 1.05rem;
  height: 1.05rem;
  flex-shrink: 0;
}

.opml-row small {
  color: var(--muted);
  word-break: break-all;
}
`;

export const renderOpmlPage = (
  serviceOrigin: string,
  warningMessage?: string,
): Promise<ReadableStream<Uint8Array>> => {
  const warning = warningMessage
    ? `<p class="warning" role="alert">${escapeHtml(warningMessage)}</p>`
    : "";

  const body = `
    <h1>OPML Bulk Converter</h1>
    <p class="lede">
      Upgrade your entire RSS library at once. Load an OPML export from NetNewsWire, Feedly, Reeder, Miniflux,
      or Inoreader, pick which feeds to expand through <code>${escapeHtml(serviceOrigin)}</code>, and export a
      ready-to-import OPML file. Conversion runs locally in your browser with zero server storage.
    </p>
    ${warning}
    <section class="panel">
      <form id="opml-form" action="/opml" method="POST">
        <div class="field">
          <label for="opml-file">Choose an OPML file (.opml or .xml)</label>
          <input type="file" id="opml-file" accept=".opml,.xml,text/xml,application/xml">
          <span class="hint">Or paste raw OPML XML below. Feeds already routed through fullrss.dev are left untouched.</span>
        </div>

        <div class="field">
          <label for="opml-xml">OPML XML</label>
          <textarea id="opml-xml" name="opml" required placeholder="&lt;?xml version=&quot;1.0&quot; encoding=&quot;UTF-8&quot;?&gt;&#10;&lt;opml version=&quot;2.0&quot;&gt;&#10;  &lt;body&gt;&#10;    &lt;outline text=&quot;Example&quot; xmlUrl=&quot;https://example.com/rss.xml&quot;/&gt;&#10;  &lt;/body&gt;&#10;&lt;/opml&gt;"></textarea>
        </div>

        <details class="options-disclosure">
          <summary>Options for converted feed URLs</summary>
          <div class="options-grid">
            <div class="field">
              <label for="opml-format">Output format</label>
              <select id="opml-format" name="format">
                <option value="rss" selected>RSS 2.0 (default)</option>
                <option value="atom">Atom 1.0</option>
                <option value="json">JSON Feed 1.1</option>
              </select>
            </div>
            <div class="field">
              <label for="opml-limit">Max articles per feed</label>
              <select id="opml-limit" name="limit">
                <option value="5">5 articles</option>
                <option value="10" selected>10 articles</option>
                <option value="15">15 articles</option>
              </select>
            </div>
            <div class="field">
              <label for="opml-mode">Extraction mode</label>
              <select id="opml-mode" name="mode">
                <option value="article" selected>Main article (Readability)</option>
                <option value="full">Full cleaned body</option>
              </select>
            </div>
            <div class="field">
              <span style="display:block;font-weight:600;font-size:0.92rem;margin-block-end:0.4rem;">Content</span>
              <input type="hidden" name="images" value="0">
              <label class="check-row">
                <input type="checkbox" name="images" value="1" checked>
                Keep images
              </label>
              <input type="hidden" name="links" value="0">
              <label class="check-row">
                <input type="checkbox" name="links" value="1" checked>
                Keep links
              </label>
              <label class="check-row">
                <input type="checkbox" name="summary" value="1">
                Prepend AI TL;DR bullets
              </label>
            </div>
            <div class="field">
              <label for="opml-include">Include keywords</label>
              <input type="text" id="opml-include" name="include" placeholder="optional comma list">
            </div>
            <div class="field">
              <label for="opml-exclude">Exclude keywords</label>
              <input type="text" id="opml-exclude" name="exclude" placeholder="sponsored, hiring">
            </div>
          </div>
        </details>

        <div id="opml-feed-list" hidden>
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0.5rem;">
            <strong style="font-size:0.94rem;">Select feeds to expand</strong>
            <div class="btn-row">
              <button type="button" id="opml-select-all" class="btn btn-sm">Select all</button>
              <button type="button" id="opml-select-none" class="btn btn-sm">Select none</button>
            </div>
          </div>
          <div id="opml-feeds-container" class="opml-list"></div>
          <p id="opml-summary" class="sr-status" aria-live="polite" style="margin-block-end:0.85rem;"></p>
          <div class="btn-row" style="margin-block-end:1rem;">
            <button type="button" id="opml-download-btn" class="btn btn-primary">Download Converted OPML</button>
            <button type="button" id="opml-copy-btn" class="btn">Copy XML</button>
          </div>
        </div>

        <noscript>
          <button type="submit" class="btn btn-primary">Convert &amp; Download OPML</button>
        </noscript>
        <div class="hint" style="margin-block-start:0.5rem;">
          Prefer server-side conversion or using curl? <button type="submit" class="btn btn-sm" style="margin-inline-start:0.35rem;">Convert via Server (POST /opml)</button>
        </div>
      </form>
    </section>
  `;

  return toHtmlStream(
    renderPage({
      title: "OPML Bulk Converter | Full Feed RSS",
      description:
        "Bulk-convert RSS reader OPML subscriptions to expand summary-only feeds through fullrss.dev.",
      activeNav: "opml",
      body,
      extraStyles: OPML_CSS,
    }),
  );
};
