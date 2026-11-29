/*
  templates/client.ts - progressive-enhancement client script served at `/app.js`.

  Deliberately zero-dependency and zero-network (no outbound browser network calls at all), powering:
    * One-click Copy buttons (`[data-copy-target]` / `[data-copy-text]`) with accessible status updates
    * Live Feed URL preview builder on `/` (`[data-live-builder]`)
    * 100% client-side OPML parsing, per-feed checkbox selection, and instant `.opml` download on `/opml`
*/

export const CLIENT_SCRIPT = `(() => {
  const announce = (el, msg) => {
    const statusId = el.getAttribute("data-status-id");
    const target = statusId ? document.getElementById(statusId) : null;
    if (target) target.textContent = msg;
  };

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

  // Live feed URL builder on the homepage form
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
      const built = window.location.origin + "/?" + params.toString();
      if (out) out.textContent = built;
      if (copyBtn) copyBtn.setAttribute("data-copy-text", built);
      if (box) box.hidden = false;
    };
    form.addEventListener("input", update);
    form.addEventListener("change", update);
    update();
  }

  // Client-side OPML parser & bulk rewriter on /opml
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
    let feedNodes = [];

    const buildWrapped = (feedUrl) => {
      const data = new FormData(opmlForm);
      const params = new URLSearchParams();
      params.set("url", feedUrl);
      const format = String(data.get("format") || "rss");
      if (format !== "rss") params.set("format", format);
      const imagesVals = data.getAll("images");
      if (imagesVals.length > 0 && imagesVals[imagesVals.length - 1] === "0") {
        params.set("images", "0");
      }
      const linksVals = data.getAll("links");
      if (linksVals.length > 0 && linksVals[linksVals.length - 1] === "0") {
        params.set("links", "0");
      }
      const limit = String(data.get("limit") || "10");
      if (limit !== "10") params.set("limit", limit);
      const mode = String(data.get("mode") || "article");
      if (mode === "full") params.set("mode", "full");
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
      feedNodes = outlines;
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
})();
`;
