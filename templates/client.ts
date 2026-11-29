/*
  templates/client.ts - progressive-enhancement client script served at `/app.js`.

  Deliberately zero-dependency and zero-network (no outbound browser network calls at all), powering:
    * 2-state Light / Dark theme toggle (system preference vs opposite theme, synced to <meta name="color-scheme">)
    * Reader typography toggles (Sans/Serif font & Standard/Wide reading width, persisted in localStorage)
    * One-click Copy buttons (`[data-copy-target]` / `[data-copy-text]`) with accessible status updates
    * Live Feed URL preview builder on `/` (`[data-live-builder]`)
    * Live article keyword search filter on `/preview` (`[data-article-filter]`)
    * 100% client-side OPML parsing, per-feed checkbox selection, and instant `.opml` download on `/opml`
    * Feature-detected imperative WebMCP tool registration (`navigator.modelContext`)
*/

export const CLIENT_SCRIPT = `(() => {
  const announce = (el, msg) => {
    const statusId = el.getAttribute("data-status-id");
    const target = statusId ? document.getElementById(statusId) : null;
    if (target) target.textContent = msg;
  };

  // 1. Two-state Light / Dark theme toggle (follows system preference by default, pins opposite on click)
  const themeBtn = document.getElementById("theme-toggle");
  const metaScheme = document.querySelector('meta[name="color-scheme"]');
  const darkQuery = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const applyScheme = (pinned) => {
    const sysDark = darkQuery ? darkQuery.matches : false;
    const effectiveDark = pinned === "dark" ? true : pinned === "light" ? false : sysDark;
    if (metaScheme) metaScheme.setAttribute("content", pinned || "light dark");
    document.documentElement.style.colorScheme = pinned || "light dark";
    if (themeBtn) {
      themeBtn.hidden = false;
      themeBtn.textContent = effectiveDark ? "Light mode" : "Dark mode";
      themeBtn.setAttribute("aria-pressed", String(Boolean(pinned)));
    }
  };
  let savedScheme = null;
  try { savedScheme = localStorage.getItem("fullrss-color-scheme"); } catch {}
  applyScheme(savedScheme === "light" || savedScheme === "dark" ? savedScheme : null);
  if (darkQuery && darkQuery.addEventListener) {
    darkQuery.addEventListener("change", () => {
      let cur = null;
      try { cur = localStorage.getItem("fullrss-color-scheme"); } catch {}
      applyScheme(cur === "light" || cur === "dark" ? cur : null);
    });
  }
  if (themeBtn) {
    themeBtn.addEventListener("click", () => {
      const sysDark = darkQuery ? darkQuery.matches : false;
      let cur = null;
      try { cur = localStorage.getItem("fullrss-color-scheme"); } catch {}
      const opposite = sysDark ? "light" : "dark";
      const next = cur ? null : opposite;
      try {
        if (next) localStorage.setItem("fullrss-color-scheme", next);
        else localStorage.removeItem("fullrss-color-scheme");
      } catch {}
      applyScheme(next);
    });
  }

  // 2. Reader typography controls (Sans/Serif & Standard/Wide measure)
  const applyTypography = () => {
    let font = "sans";
    let width = "standard";
    try {
      font = localStorage.getItem("fullrss-prose-font") || "sans";
      width = localStorage.getItem("fullrss-prose-width") || "standard";
    } catch {}
    document.documentElement.classList.toggle("prose-serif", font === "serif");
    document.documentElement.classList.toggle("prose-wide", width === "wide");
    document.querySelectorAll("[data-prose-font]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-prose-font") === font));
    });
    document.querySelectorAll("[data-prose-width]").forEach((btn) => {
      btn.setAttribute("aria-pressed", String(btn.getAttribute("data-prose-width") === width));
    });
  };
  applyTypography();
  document.addEventListener("click", (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const fontBtn = target.closest("[data-prose-font]");
    if (fontBtn) {
      const val = fontBtn.getAttribute("data-prose-font") || "sans";
      try { localStorage.setItem("fullrss-prose-font", val); } catch {}
      applyTypography();
      return;
    }
    const widthBtn = target.closest("[data-prose-width]");
    if (widthBtn) {
      const val = widthBtn.getAttribute("data-prose-width") || "standard";
      try { localStorage.setItem("fullrss-prose-width", val); } catch {}
      applyTypography();
    }
  });

  // 3. One-click Copy buttons
  document.addEventListener("click", async (event) => {
    const btn = event.target instanceof Element ? event.target.closest("[data-copy-text], [data-copy-target]") : null;
    if (!btn) return;
    let text = btn.getAttribute("data-copy-text") || "";
    const targetId = btn.getAttribute("data-copy-target");
    if (!text && targetId) {
      const node = document.getElementById(targetId);
      if (node) text = ("value" in node ? node.value : node.textContent) || "";
    }
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text.trim());
      const prev = btn.textContent;
      btn.textContent = "Copied";
      announce(btn, "Copied to clipboard.");
      setTimeout(() => { btn.textContent = prev; }, 1800);
    } catch {
      announce(btn, "Copy failed — select and copy manually.");
    }
  });

  // 4. Shared form option URL builder
  const appendFeedOptions = (params, data) => {
    const format = String(data.get("format") || "rss");
    if (format && format !== "rss") params.set("format", format);
    const imagesVals = data.getAll("images");
    if (imagesVals.length > 0 && imagesVals[imagesVals.length - 1] === "0") {
      params.set("images", "0");
    }
    const linksVals = data.getAll("links");
    if (linksVals.length > 0 && linksVals[linksVals.length - 1] === "0") {
      params.set("links", "0");
    }
    const limit = String(data.get("limit") || "10");
    if (limit && limit !== "10") params.set("limit", limit);
    const mode = String(data.get("mode") || "article");
    if (mode === "full") params.set("mode", "full");
    if (data.get("summary") === "1") params.set("summary", "1");
    const inc = String(data.get("include") || "").trim();
    if (inc) params.set("include", inc);
    const exc = String(data.get("exclude") || "").trim();
    if (exc) params.set("exclude", exc);
  };

  // 5. Live feed URL builder on the homepage form
  const builderRoot = document.querySelector("[data-live-builder]");
  const form = builderRoot instanceof HTMLFormElement
    ? builderRoot
    : builderRoot?.querySelector("form");
  if (form instanceof HTMLFormElement) {
    const out = document.getElementById("live-feed-url");
    const box = document.getElementById("live-feed-box");
    const copyBtn = document.getElementById("live-copy-btn");
    const update = () => {
      const data = new FormData(form);
      const rawUrl = String(data.get("url") || "").trim();
      if (!rawUrl) {
        if (box) box.hidden = true;
        return;
      }
      const params = new URLSearchParams();
      params.set("url", rawUrl);
      appendFeedOptions(params, data);
      const built = window.location.origin + "/?" + params.toString();
      if (out) out.textContent = built;
      if (copyBtn) copyBtn.setAttribute("data-copy-text", built);
      if (box) box.hidden = false;
    };
    form.addEventListener("input", update);
    form.addEventListener("change", update);
    update();
  }

  // 6. Live client-side article filter on /preview
  const filterInput = document.querySelector("[data-article-filter]");
  if (filterInput instanceof HTMLInputElement) {
    const cards = Array.from(document.querySelectorAll("[data-article-card]"));
    const status = document.getElementById("preview-filter-status");
    const applyFilter = () => {
      const q = filterInput.value.trim().toLowerCase();
      let shown = 0;
      cards.forEach((card) => {
        const hay = (card.getAttribute("data-search") || "") + " " + (card.textContent || "").toLowerCase();
        const match = !q || hay.includes(q);
        card.hidden = !match;
        if (match) shown++;
      });
      if (status) {
        status.textContent = q ? "Showing " + shown + " of " + cards.length + " article(s) matching \\"" + q + "\\"." : "";
      }
    };
    filterInput.addEventListener("input", applyFilter);
  }

  // 7. Client-side OPML parser & bulk rewriter on /opml
  const opmlForm = document.getElementById("opml-form");
  if (opmlForm instanceof HTMLFormElement) {
    const fileInput = document.getElementById("opml-file");
    const textarea = document.getElementById("opml-xml");
    const listWrap = document.getElementById("opml-feed-list");
    const listBox = document.getElementById("opml-feeds-container");
    const summaryEl = document.getElementById("opml-summary");
    const downloadBtn = document.getElementById("opml-download-btn");
    const copyXmlBtn = document.getElementById("opml-copy-btn");
    const selectAllBtn = document.getElementById("opml-select-all");
    const selectNoneBtn = document.getElementById("opml-select-none");
    let parsedDoc = null;

    const buildWrapped = (feedUrl) => {
      const data = new FormData(opmlForm);
      const params = new URLSearchParams();
      params.set("url", feedUrl);
      appendFeedOptions(params, data);
      return window.location.origin + "/?" + params.toString();
    };

    const serializeRewritten = () => {
      if (!parsedDoc) return "";
      const clone = parsedDoc.cloneNode(true);
      const outlines = Array.from(clone.querySelectorAll("outline[xmlUrl], outline[xmlurl]"));
      const checks = listBox ? Array.from(listBox.querySelectorAll('input[type="checkbox"][data-feed-index]')) : [];
      const selected = new Set(
        checks.filter((c) => c.checked).map((c) => Number(c.getAttribute("data-feed-index")))
      );
      let wrapped = 0;
      outlines.forEach((node, idx) => {
        const attr = node.hasAttribute("xmlUrl") ? "xmlUrl" : "xmlurl";
        const raw = (node.getAttribute(attr) || "").trim();
        let parsedUrl;
        try { parsedUrl = new URL(raw); } catch { return; }
        if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") return;
        if (parsedUrl.host.toLowerCase() === window.location.host.toLowerCase()) return;
        if (!selected.has(idx)) return;
        node.setAttribute(attr, buildWrapped(parsedUrl.href));
        wrapped++;
      });
      if (summaryEl) {
        summaryEl.textContent = "Ready: " + wrapped + " of " + outlines.length + " feed(s) selected to route through " + window.location.host + ".";
      }
      return new XMLSerializer().serializeToString(clone);
    };

    const renderFeeds = () => {
      if (!(textarea instanceof HTMLTextAreaElement) || !listBox || !listWrap) return;
      const raw = textarea.value.trim();
      if (!raw) {
        listWrap.hidden = true;
        parsedDoc = null;
        return;
      }
      const doc = new DOMParser().parseFromString(raw, "text/xml");
      if (doc.querySelector("parsererror")) {
        listWrap.hidden = false;
        listBox.textContent = "Could not parse XML — check that the file is valid OPML.";
        parsedDoc = null;
        return;
      }
      const outlines = Array.from(doc.querySelectorAll("outline[xmlUrl], outline[xmlurl]"));
      parsedDoc = doc;
      listBox.textContent = "";
      if (outlines.length === 0) {
        listWrap.hidden = false;
        listBox.textContent = "No <outline xmlUrl=\\"...\\"> feeds found in this document.";
        return;
      }
      outlines.forEach((node, idx) => {
        const rawUrl = (node.getAttribute("xmlUrl") || node.getAttribute("xmlurl") || "").trim();
        const title = (node.getAttribute("title") || node.getAttribute("text") || rawUrl).trim();
        let already = false;
        try {
          already = new URL(rawUrl).host.toLowerCase() === window.location.host.toLowerCase();
        } catch {}
        const label = document.createElement("label");
        label.className = "opml-row";
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = !already;
        cb.disabled = already;
        cb.setAttribute("data-feed-index", String(idx));
        const info = document.createElement("span");
        const strong = document.createElement("strong");
        strong.textContent = title;
        const small = document.createElement("small");
        small.textContent = already ? " (already via fullrss.dev)" : " — " + rawUrl;
        info.appendChild(strong);
        info.appendChild(small);
        label.appendChild(cb);
        label.appendChild(info);
        listBox.appendChild(label);
      });
      listWrap.hidden = false;
      serializeRewritten();
    };

    if (fileInput instanceof HTMLInputElement) {
      fileInput.addEventListener("change", async () => {
        const file = fileInput.files?.[0];
        if (!file || !(textarea instanceof HTMLTextAreaElement)) return;
        textarea.value = await file.text();
        renderFeeds();
      });
    }
    if (textarea) textarea.addEventListener("input", renderFeeds);
    opmlForm.addEventListener("change", () => { if (parsedDoc) serializeRewritten(); });

    if (selectAllBtn && listBox) {
      selectAllBtn.addEventListener("click", () => {
        listBox.querySelectorAll('input[type="checkbox"]:not(:disabled)').forEach((c) => { c.checked = true; });
        serializeRewritten();
      });
    }
    if (selectNoneBtn && listBox) {
      selectNoneBtn.addEventListener("click", () => {
        listBox.querySelectorAll('input[type="checkbox"]:not(:disabled)').forEach((c) => { c.checked = false; });
        serializeRewritten();
      });
    }
    if (downloadBtn) {
      downloadBtn.addEventListener("click", () => {
        const xml = serializeRewritten();
        if (!xml) return;
        const blob = new Blob([xml], { type: "text/x-opml; charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "fullrss-subscriptions.opml";
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      });
    }
    if (copyXmlBtn) {
      copyXmlBtn.addEventListener("click", async () => {
        const xml = serializeRewritten();
        if (!xml) return;
        try {
          await navigator.clipboard.writeText(xml);
          if (summaryEl) summaryEl.textContent = "Copied rewritten OPML XML to clipboard.";
        } catch {
          if (summaryEl) summaryEl.textContent = "Copy failed — use Download OPML instead.";
        }
      });
    }
  }

  // 8. Imperative WebMCP tool registration (feature-detected, zero network calls)
  const mc = typeof navigator !== "undefined" && navigator.modelContext;
  if (mc && typeof mc.registerTool === "function") {
    try {
      mc.registerTool({
        name: "build_fullrss_url",
        description: "Build a Full Feed RSS subscription URL with format, AI TL;DR summary, and keyword filter options.",
        inputSchema: {
          type: "object",
          properties: {
            url: { type: "string", description: "Public HTTP or HTTPS feed or website URL." },
            format: { type: "string", enum: ["rss", "atom", "json", "md"] },
            summary: { type: "boolean" },
            include: { type: "string" },
            exclude: { type: "string" },
            limit: { type: "integer" }
          },
          required: ["url"]
        },
        execute: (args) => {
          const params = new URLSearchParams();
          params.set("url", String(args?.url || ""));
          if (args?.format && args.format !== "rss") params.set("format", String(args.format));
          if (args?.summary) params.set("summary", "1");
          if (args?.include) params.set("include", String(args.include));
          if (args?.exclude) params.set("exclude", String(args.exclude));
          if (args?.limit && Number(args.limit) !== 10) params.set("limit", String(args.limit));
          const feedUrl = window.location.origin + "/?" + params.toString();
          const previewUrl = window.location.origin + "/preview?" + params.toString();
          return { feedUrl, previewUrl };
        }
      });
    } catch {}
  }
})();
`;
