/*
  templates/article.ts - single-article Readability reader page, AI TL;DR support, typography controls,
  and WebMCP `extract-article` form.
*/

import type { ArticleResult } from "../content.ts";
import { escapeHtml, renderPage, toHtmlStream } from "./layout.ts";

export type ArticlePageOptions = {
  serviceOrigin: string;
  url?: string;
  article?: ArticleResult;
  summaryHtml?: string;
  summary?: boolean;
  warning?: string;
  images?: boolean;
  links?: boolean;
  mode?: "article" | "full";
};

export const renderArticlePage = (
  opts: ArticlePageOptions,
): Promise<ReadableStream<Uint8Array>> => {
  const warning = opts.warning
    ? `<p class="warning" role="alert">${escapeHtml(opts.warning)}</p>`
    : "";
  const prefill = opts.url ? ` value="${escapeHtml(opts.url)}"` : "";
  const images = opts.images !== false;
  const links = opts.links !== false;
  const mode = opts.mode ?? "article";
  const wantSummary = opts.summary === true;

  const articleSection = opts.article && opts.url
    ? (() => {
      const params = new URLSearchParams({ url: opts.url });
      if (!images) params.set("images", "0");
      if (!links) params.set("links", "0");
      if (mode === "full") params.set("mode", "full");
      if (wantSummary) params.set("summary", "1");
      const mdUrl = `/article?${params.toString()}&format=md`;
      const jsonUrl = `/article?${params.toString()}&format=json`;
      return `
        <article class="panel">
          <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:0.75rem;padding-block-end:1rem;margin-block-end:1.25rem;border-bottom:1px solid var(--border);">
            <div style="display:flex;flex-wrap:wrap;gap:0.5rem;align-items:center;">
              <span class="badge badge-ok">${opts.article.wordCount.toLocaleString("en-US")} words</span>
              ${
        opts.article.readingTimeMinutes > 0
          ? `<span class="badge">~${opts.article.readingTimeMinutes} min read</span>`
          : ""
      }
              <span class="badge">Cache: ${opts.article.cacheStatus}</span>
              ${opts.article.byline ? `<span class="hint" style="margin:0;">By ${escapeHtml(opts.article.byline)}</span>` : ""}
              ${opts.article.siteName ? `<span class="hint" style="margin:0;">· ${escapeHtml(opts.article.siteName)}</span>` : ""}
              <a href="${escapeHtml(opts.article.finalUrl)}" rel="noopener noreferrer" style="font-size:0.88rem;">Original article ↗</a>
            </div>
            <div class="btn-row">
              <div class="segmented" role="group" aria-label="Reading font">
                <button type="button" data-prose-font="sans" aria-pressed="true">Sans</button>
                <button type="button" data-prose-font="serif" aria-pressed="false">Serif</button>
              </div>
              <button type="button" class="btn btn-sm" data-copy-target="article-md-source" data-status-id="article-copy-status">Copy Markdown</button>
              <a class="btn btn-sm" href="${escapeHtml(mdUrl)}">Raw .md</a>
              <a class="btn btn-sm" href="${escapeHtml(jsonUrl)}">JSON</a>
            </div>
          </div>
          <div id="article-copy-status" class="sr-status" aria-live="polite"></div>
          <textarea id="article-md-source" class="visually-hidden" readonly aria-hidden="true">${escapeHtml(opts.article.markdown)}</textarea>
          <div class="prose">
            ${opts.summaryHtml ? `${opts.summaryHtml}\n` : ""}${opts.article.html}
          </div>
        </article>`;
    })()
    : "";

  const body = `
    <h1>Article Reader</h1>
    <p class="lede">
      Extract any public webpage into clean, ad-free Markdown or sanitized HTML using the same Readability pipeline
      and 6-hour edge cache that powers Full Feed RSS.
    </p>
    ${warning}
    <section class="panel">
      <form action="/article" method="GET" toolname="extract-article" tooldescription="Extract the main article content from a public webpage URL as clean Markdown or HTML.">
        <div class="field">
          <label for="article-url">Article URL</label>
          <input type="url" id="article-url" name="url" toolparamdescription="Public HTTP or HTTPS URL of the article to extract" required placeholder="https://example.com/blog/post" autocomplete="url" inputmode="url"${prefill}>
        </div>
        <details class="options-disclosure">
          <summary>Extraction &amp; AI options</summary>
          <div class="options-grid">
            <div class="field">
              <label for="art-format">Response format</label>
              <select id="art-format" name="format">
                <option value="html" selected>Reader View (HTML)</option>
                <option value="md">Clean Markdown (.md)</option>
                <option value="json">Structured JSON</option>
              </select>
            </div>
            <div class="field">
              <label for="art-mode">Extraction mode</label>
              <select id="art-mode" name="mode">
                <option value="article"${mode === "article" ? " selected" : ""}>Main article (Readability)</option>
                <option value="full"${mode === "full" ? " selected" : ""}>Full cleaned body</option>
              </select>
            </div>
            <div class="field">
              <span style="display:block;font-weight:600;font-size:0.92rem;margin-block-end:0.4rem;">Content</span>
              <input type="hidden" name="images" value="0">
              <label class="check-row">
                <input type="checkbox" name="images" value="1"${images ? " checked" : ""}>
                Keep images
              </label>
              <input type="hidden" name="links" value="0">
              <label class="check-row">
                <input type="checkbox" name="links" value="1"${links ? " checked" : ""}>
                Keep links
              </label>
              <label class="check-row">
                <input type="checkbox" name="summary" value="1"${wantSummary ? " checked" : ""}>
                Prepend AI TL;DR bullets
              </label>
            </div>
          </div>
        </details>
        <button type="submit" class="btn btn-primary">Extract Article</button>
      </form>
    </section>
    ${articleSection}
  `;

  return toHtmlStream(
    renderPage({
      title: opts.article?.title
        ? `${opts.article.title} — Article Reader | Full Feed RSS`
        : "Article Reader | Full Feed RSS",
      description:
        "Extract clean Markdown and reader-friendly HTML from any public webpage URL.",
      activeNav: "article",
      body,
    }),
  );
};
