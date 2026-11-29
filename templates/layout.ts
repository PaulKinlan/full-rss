/*
  templates/layout.ts - shared editorial HTML shell, design system CSS, and single-pass HTML escaping.

  Uses zero external fonts or scripts so CSP stays locked down (`default-src 'none'`, `script-src 'self'`,
  no inline scripts) and LCP is immediate.
*/

const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

/** Single-pass HTML escape so already-escaped entities are never double-escaped (full-rss-2n6). */
export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);

const encoder = new TextEncoder();

/** Stream an HTML string as a Web `ReadableStream<Uint8Array>`. */
export const toHtmlStream = (html: string): Promise<ReadableStream<Uint8Array>> => {
  const bytes = encoder.encode(html);
  return Promise.resolve(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  );
};

export type ActiveNav = "home" | "preview" | "article" | "opml";

export type PageOptions = {
  title: string;
  description: string;
  activeNav: ActiveNav;
  body: string;
  extraStyles?: string;
};

const BASE_CSS = `
:root {
  --bg-light: #faf8f4;
  --bg-dark: #131210;
  --surface-light: #ffffff;
  --surface-dark: #1c1a17;
  --surface-muted-light: #f2eee6;
  --surface-muted-dark: #24211d;
  --ink-light: #181715;
  --ink-dark: #f3efe7;
  --muted-light: #5c574f;
  --muted-dark: #a69e92;
  --border-light: #e2dcd0;
  --border-dark: #302c26;
  --accent-light: #c2410c;
  --accent-dark: #f97316;
  --accent-hover-light: #9a3412;
  --accent-hover-dark: #fb923c;
  --accent-ink-light: #ffffff;
  --accent-ink-dark: #131210;
  --ok-light: #166534;
  --ok-dark: #4ade80;
  --ok-bg-light: #ecfdf3;
  --ok-bg-dark: #132a1c;
  --warn-light: #9a3412;
  --warn-dark: #fdba74;
  --warn-bg-light: #fff7ed;
  --warn-bg-dark: #2c1a10;
  --err-light: #991b1b;
  --err-dark: #fca5a5;
  --err-bg-light: #fef2f2;
  --err-bg-dark: #2d1414;

  --bg: var(--bg-light);
  --surface: var(--surface-light);
  --surface-muted: var(--surface-muted-light);
  --ink: var(--ink-light);
  --muted: var(--muted-light);
  --border: var(--border-light);
  --accent: var(--accent-light);
  --accent-hover: var(--accent-hover-light);
  --accent-ink: var(--accent-ink-light);
  --ok: var(--ok-light);
  --ok-bg: var(--ok-bg-light);
  --warn: var(--warn-light);
  --warn-bg: var(--warn-bg-light);
  --err: var(--err-light);
  --err-bg: var(--err-bg-light);

  --font-serif: "Iowan Old Style", "Palatino Linotype", Palatino, Georgia, Cambria, serif;
  --font-sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  --radius: 10px;
  --radius-sm: 6px;
  --shadow: 0 1px 2px rgba(0, 0, 0, 0.04), 0 6px 24px rgba(0, 0, 0, 0.04);

  color-scheme: light dark;
}

@media (prefers-color-scheme: dark) {
  :root {
    --bg: var(--bg-dark);
    --surface: var(--surface-dark);
    --surface-muted: var(--surface-muted-dark);
    --ink: var(--ink-dark);
    --muted: var(--muted-dark);
    --border: var(--border-dark);
    --accent: var(--accent-dark);
    --accent-hover: var(--accent-hover-dark);
    --accent-ink: var(--accent-ink-dark);
    --ok: var(--ok-dark);
    --ok-bg: var(--ok-bg-dark);
    --warn: var(--warn-dark);
    --warn-bg: var(--warn-bg-dark);
    --err: var(--err-dark);
    --err-bg: var(--err-bg-dark);
    --shadow: 0 1px 2px rgba(0, 0, 0, 0.35), 0 8px 28px rgba(0, 0, 0, 0.25);
  }
}

@supports (color: light-dark(white, black)) {
  :root {
    --bg: light-dark(var(--bg-light), var(--bg-dark));
    --surface: light-dark(var(--surface-light), var(--surface-dark));
    --surface-muted: light-dark(var(--surface-muted-light), var(--surface-muted-dark));
    --ink: light-dark(var(--ink-light), var(--ink-dark));
    --muted: light-dark(var(--muted-light), var(--muted-dark));
    --border: light-dark(var(--border-light), var(--border-dark));
    --accent: light-dark(var(--accent-light), var(--accent-dark));
    --accent-hover: light-dark(var(--accent-hover-light), var(--accent-hover-dark));
    --accent-ink: light-dark(var(--accent-ink-light), var(--accent-ink-dark));
    --ok: light-dark(var(--ok-light), var(--ok-dark));
    --ok-bg: light-dark(var(--ok-bg-light), var(--ok-bg-dark));
    --warn: light-dark(var(--warn-light), var(--warn-dark));
    --warn-bg: light-dark(var(--warn-bg-light), var(--warn-bg-dark));
    --err: light-dark(var(--err-light), var(--err-dark));
    --err-bg: light-dark(var(--err-bg-light), var(--err-bg-dark));
  }
}

*, *::before, *::after { box-sizing: border-box; }

html {
  accent-color: var(--accent);
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 16px;
  line-height: 1.6;
  -webkit-text-size-adjust: 100%;
}

body {
  margin: 0;
  min-height: 100dvh;
  display: flex;
  flex-direction: column;
}

.wrap {
  width: 100%;
  max-width: 58rem;
  margin-inline: auto;
  padding-inline: 1.25rem;
}

.site-header {
  border-bottom: 1px solid var(--border);
  background: var(--surface);
}

.site-header-inner {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem 1.5rem;
  padding-block: 0.9rem;
}

.brand {
  display: inline-flex;
  align-items: baseline;
  gap: 0.5rem;
  text-decoration: none;
  color: var(--ink);
}

.brand-mark {
  font-family: var(--font-serif);
  font-weight: 700;
  font-size: 1.35rem;
  letter-spacing: -0.02em;
}

.brand-domain {
  font-family: var(--font-mono);
  font-size: 0.78rem;
  color: var(--accent);
}

.site-nav {
  display: flex;
  flex-wrap: wrap;
  gap: 0.25rem;
}

.site-nav a {
  text-decoration: none;
  color: var(--muted);
  font-size: 0.92rem;
  font-weight: 500;
  padding: 0.45rem 0.75rem;
  border-radius: var(--radius-sm);
  transition: color 0.15s ease, background-color 0.15s ease;
}

.site-nav a:hover {
  color: var(--ink);
  background: var(--surface-muted);
}

.site-nav a[aria-current="page"] {
  color: var(--ink);
  background: var(--surface-muted);
  font-weight: 600;
}

main {
  flex: 1;
  padding-block: 2.25rem 3.5rem;
}

h1, h2, h3 {
  font-family: var(--font-serif);
  line-height: 1.2;
  letter-spacing: -0.015em;
  margin-block: 0 0.75rem;
}

h1 { font-size: clamp(1.9rem, 4vw, 2.65rem); }
h2 { font-size: clamp(1.35rem, 2.5vw, 1.7rem); }
h3 { font-size: 1.15rem; }

p { margin-block: 0 1rem; }

a {
  color: var(--accent);
  text-underline-offset: 0.18em;
}

a:hover { color: var(--accent-hover); }

:focus-visible {
  outline: 3px solid var(--accent);
  outline-offset: 2px;
}

.lede {
  font-size: 1.08rem;
  color: var(--muted);
  max-width: 60ch;
  margin-block-end: 1.75rem;
}

.panel {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 1.5rem;
  box-shadow: var(--shadow);
  margin-block-end: 1.5rem;
}

.field {
  margin-block-end: 1rem;
}

.field label {
  display: block;
  font-weight: 600;
  font-size: 0.92rem;
  margin-block-end: 0.4rem;
}

.hint {
  display: block;
  font-size: 0.85rem;
  color: var(--muted);
  margin-block-start: 0.35rem;
}

input[type="url"],
input[type="text"],
input[type="number"],
select,
textarea {
  width: 100%;
  min-height: 48px;
  padding: 0.65rem 0.85rem;
  font-size: 1rem;
  font-family: inherit;
  color: var(--ink);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  transition: border-color 0.15s ease;
}

textarea {
  min-height: 9rem;
  font-family: var(--font-mono);
  font-size: 0.88rem;
  resize: vertical;
}

input:user-invalid,
textarea:user-invalid {
  border-color: var(--err);
}

@media (pointer: coarse) {
  input[type="url"], input[type="text"], select, .btn { min-height: 52px; }
}

.btn-row {
  display: flex;
  flex-wrap: wrap;
  gap: 0.65rem;
  align-items: center;
}

.btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4rem;
  min-height: 48px;
  padding: 0.65rem 1.15rem;
  font-size: 0.96rem;
  font-weight: 600;
  font-family: inherit;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border);
  background: var(--surface-muted);
  color: var(--ink);
  text-decoration: none;
  cursor: pointer;
  transition: background-color 0.15s ease, border-color 0.15s ease, transform 0.08s ease;
}

.btn:hover {
  border-color: var(--muted);
  color: var(--ink);
}

.btn:active { transform: translateY(1px); }

.btn-primary {
  background: var(--accent);
  border-color: var(--accent);
  color: var(--accent-ink);
}

.btn-primary:hover {
  background: var(--accent-hover);
  border-color: var(--accent-hover);
  color: var(--accent-ink);
}

.btn-sm {
  min-height: 36px;
  padding: 0.35rem 0.75rem;
  font-size: 0.85rem;
}

.warning,
.notice {
  border-radius: var(--radius-sm);
  padding: 0.9rem 1.1rem;
  margin-block: 0 1.25rem;
  font-size: 0.95rem;
  border: 1px solid;
}

p.warning,
.warning {
  color: var(--err);
  background: var(--err-bg);
  border-color: var(--err);
}

.notice {
  color: var(--ok);
  background: var(--ok-bg);
  border-color: var(--ok);
}

.options-disclosure {
  margin-block: 1rem 1.25rem;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  background: var(--bg);
}

.options-disclosure > summary {
  cursor: pointer;
  padding: 0.7rem 0.95rem;
  font-weight: 600;
  font-size: 0.92rem;
  color: var(--ink);
}

.options-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
  gap: 0.85rem 1rem;
  padding: 0.25rem 0.95rem 1rem;
  border-top: 1px solid var(--border);
}

.check-row {
  display: flex;
  align-items: center;
  gap: 0.5rem;
  min-height: 40px;
  font-size: 0.92rem;
  cursor: pointer;
}

.check-row input[type="checkbox"] {
  width: 1.1rem;
  height: 1.1rem;
  margin: 0;
}

.url-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 0.5rem;
  align-items: stretch;
  margin-block: 0.75rem 0.5rem;
}

.url-bar code,
.url-output {
  flex: 1 1 18rem;
  min-height: 44px;
  display: flex;
  align-items: center;
  padding: 0.55rem 0.8rem;
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  font-family: var(--font-mono);
  font-size: 0.84rem;
  overflow-x: auto;
  white-space: nowrap;
}

.pill-list {
  display: flex;
  flex-wrap: wrap;
  gap: 0.45rem;
  list-style: none;
  padding: 0;
  margin: 0.5rem 0 0;
}

.pill-link {
  display: inline-flex;
  align-items: center;
  padding: 0.35rem 0.7rem;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--surface-muted);
  color: var(--ink);
  text-decoration: none;
  font-size: 0.84rem;
  font-weight: 500;
}

.pill-link:hover {
  border-color: var(--accent);
  color: var(--accent);
}

.badge {
  display: inline-flex;
  align-items: center;
  padding: 0.18rem 0.55rem;
  border-radius: 999px;
  font-size: 0.76rem;
  font-weight: 600;
  font-family: var(--font-mono);
  background: var(--surface-muted);
  color: var(--muted);
  border: 1px solid var(--border);
}

.badge-ok { color: var(--ok); background: var(--ok-bg); border-color: var(--ok); }
.badge-warn { color: var(--warn); background: var(--warn-bg); border-color: var(--warn); }
.badge-err { color: var(--err); background: var(--err-bg); border-color: var(--err); }

.sr-status {
  font-size: 0.85rem;
  color: var(--ok);
  min-height: 1.2em;
}

.prose {
  max-width: 68ch;
  font-size: 1.02rem;
  line-height: 1.72;
  overflow-wrap: anywhere;
}

html.prose-serif .prose {
  font-family: var(--font-serif);
  font-size: 1.08rem;
}

html.prose-wide .prose {
  max-width: 82ch;
}

.theme-toggle {
  min-height: 36px;
  padding: 0.35rem 0.65rem;
  font-size: 0.84rem;
  font-family: inherit;
  font-weight: 500;
  color: var(--muted);
  background: var(--bg);
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.theme-toggle:hover {
  color: var(--ink);
  border-color: var(--muted);
}

.reader-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0.65rem 1rem;
  margin-block-end: 1rem;
}

.segmented {
  display: inline-flex;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
  overflow: hidden;
  background: var(--bg);
}

.segmented button {
  min-height: 34px;
  padding: 0.3rem 0.7rem;
  border: 0;
  border-inline-end: 1px solid var(--border);
  background: transparent;
  color: var(--muted);
  font-size: 0.82rem;
  font-weight: 600;
  font-family: inherit;
  cursor: pointer;
}

.segmented button:last-child { border-inline-end: 0; }
.segmented button[aria-pressed="true"] {
  background: var(--surface-muted);
  color: var(--ink);
}

.prose img {
  max-width: 100%;
  height: auto;
  border-radius: var(--radius-sm);
  display: block;
  margin-block: 1rem;
}

.prose pre {
  color-scheme: dark;
  background: #171614;
  color: #f3efe7;
  padding: 0.95rem 1.1rem;
  border-radius: var(--radius-sm);
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 0.86rem;
  line-height: 1.5;
}

.prose code {
  font-family: var(--font-mono);
  font-size: 0.88em;
  background: var(--surface-muted);
  padding: 0.1rem 0.35rem;
  border-radius: 4px;
}

.prose pre code {
  background: none;
  padding: 0;
  font-size: inherit;
}

.prose blockquote {
  margin-inline: 0;
  padding-inline-start: 1rem;
  border-inline-start: 3px solid var(--accent);
  color: var(--muted);
}

.prose table {
  width: 100%;
  border-collapse: collapse;
  margin-block: 1rem;
  font-size: 0.92rem;
}

.prose th,
.prose td {
  border: 1px solid var(--border);
  padding: 0.5rem 0.65rem;
  text-align: left;
}

.prose th { background: var(--surface-muted); }

.grid-2 {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(17rem, 1fr));
  gap: 1.25rem;
}

.site-footer {
  border-top: 1px solid var(--border);
  padding-block: 1.5rem;
  font-size: 0.88rem;
  color: var(--muted);
}

.site-footer-inner {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: 0.75rem 1.5rem;
}

.visually-hidden {
  position: absolute;
  clip-path: inset(50%);
  overflow: hidden;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  border: 0;
  white-space: nowrap;
}
`;

export const renderPage = (options: PageOptions): string => {
  const navItem = (href: string, label: string, key: ActiveNav): string =>
    `<a href="${href}"${
      options.activeNav === key ? ' aria-current="page"' : ""
    }>${label}</a>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="color-scheme" content="light dark">
  <meta name="description" content="${escapeHtml(options.description)}">
  <title>${escapeHtml(options.title)}</title>
  <style>${BASE_CSS}${options.extraStyles ?? ""}</style>
  <script src="/app.js" defer></script>
</head>
<body>
  <header class="site-header">
    <div class="wrap site-header-inner">
      <a href="/" class="brand">
        <span class="brand-mark">Full Feed RSS</span>
        <span class="brand-domain">fullrss.dev</span>
      </a>
      <nav class="site-nav" aria-label="Primary">
        ${navItem("/", "Feeds", "home")}
        ${navItem("/article", "Article Reader", "article")}
        ${navItem("/opml", "OPML Converter", "opml")}
        <a href="/mcp">MCP</a>
        <button type="button" id="theme-toggle" class="theme-toggle" aria-pressed="false" hidden>Dark mode</button>
      </nav>
    </div>
  </header>
  <main class="wrap">
    ${options.body}
  </main>
  <footer class="site-footer">
    <div class="wrap site-footer-inner">
      <p>Created by <a href="https://paul.kinlan.me/">Paul Kinlan</a> · Hosted on Cloudflare Workers</p>
      <p><a href="/opml">OPML Converter</a> · <a href="/article">Article Reader</a> · <a href="/mcp">MCP Endpoint</a></p>
    </div>
  </footer>
</body>
</html>`;
};
