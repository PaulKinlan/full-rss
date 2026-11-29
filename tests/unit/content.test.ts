// tests/unit/content.test.ts — HTML -> markdown -> sanitized HTML for a fetched article.
//
// `convertToMarkdown` is the article transform: turndown plus a set of "drop this" rules (style, script,
// footer, iframe, head, img, input, nav, header, and any element with role=banner/navigation) and a
// keep-the-link-text-drop-the-href rule. `fetchContent` is the network + KV path; everything here stays
// offline using an injectable `ArticleCache`, an explicit `resolveDns` stub, and a stubbed `globalThis.fetch`.
//
// The cache READ/WRITE path is covered offline through the injectable `store` - including the decompression
// budget (full-rss-sc4) and per-policy cache isolation (full-rss-54i, full-rss-dtc). Live Cloudflare KV
// integration is also covered in `tests/worker/worker.test.ts`.
import { test, vi } from "vitest";
import {
  assert,
  assertEqual,
  assertExcludes,
  assertIncludes,
  assertRejects,
} from "../asserts.ts";
import {
  type ArticleCache,
  convertToMarkdown,
  extractArticleDetails,
  fetchContent,
} from "../../content.ts";

const PAGE = `<!doctype html>
<html>
<head><title>Post Title</title><style>body { color: red; }</style><script>analytics()</script></head>
<body>
  <nav role="navigation"><a href="/">Home</a></nav>
  <h1>Heading</h1>
  <p>Hello <a href="https://example.com/other">world</a>.</p>
  <img src="/x.png" alt="x">
  <footer>Footer text</footer>
</body>
</html>`;

const PUBLIC_DNS = { resolveDns: () => Promise.resolve(["93.184.216.34"]) };

test("convertToMarkdown prefixes the document title as a level-1 heading", () => {
  const markdown = convertToMarkdown(PAGE);
  assert(
    markdown.startsWith("# Post Title\n\n"),
    `the markdown to start with the page title heading, got ${
      JSON.stringify(markdown.slice(0, 40))
    }`,
  );
});

test("convertToMarkdown drops page chrome: style, script, nav, img and footer", () => {
  const markdown = convertToMarkdown(PAGE);
  for (
    const dropped of [
      "analytics()",
      "color: red",
      "Home",
      "Footer text",
      "<img",
      "<script",
    ]
  ) {
    assertExcludes(markdown, dropped, "dropped by the turndown rules");
  }
});

test("convertToMarkdown preserves safe links by default and unwraps them when links=false", () => {
  const withLinks = convertToMarkdown(PAGE, {
    baseUrl: "https://example.com/post",
  });
  assertIncludes(
    withLinks,
    "Hello [world](https://example.com/other).",
    "safe http(s) links are preserved by default",
  );
  assertIncludes(
    withLinks,
    "![x](https://example.com/x.png)",
    "relative images resolve against baseUrl by default",
  );

  const withoutLinksOrImages = convertToMarkdown(PAGE, {
    baseUrl: "https://example.com/post",
    links: false,
    images: false,
  });
  assertIncludes(withoutLinksOrImages, "Hello world.");
  assertExcludes(withoutLinksOrImages, "https://example.com/other");
  assertExcludes(withoutLinksOrImages, "https://example.com/x.png");
});

test("convertToMarkdown uses Readability to isolate main content, promote lazy images, drop tracking pixels, and preserve fenced code languages", () => {
  const articleHtml = `<!doctype html>
<html>
<head><title>Deep Dive — Example Blog</title></head>
<body>
  <nav><a href="/">Home</a></nav>
  <aside class="sidebar"><p>Subscribe to our newsletter spam widget.</p></aside>
  <article>
    <h1>Deep Dive</h1>
    <p>This is a detailed engineering article explaining Cloudflare Workers edge caching and Mozilla Readability extraction in depth.</p>
    <p>Second paragraph with a <a href="/guide">relative guide link</a> and a <a href="javascript:alert(1)">hostile link</a>.</p>
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" data-src="/assets/diagram.png" alt="Architecture">
    <img src="https://tracker.example/pixel.gif" width="1" height="1" alt="tracker">
    <pre><code class="language-ts">export const ok = true;</code></pre>
  </article>
  <footer>Copyright 2026</footer>
</body>
</html>`;

  const md = convertToMarkdown(articleHtml, {
    baseUrl: "https://example.com/posts/deep-dive",
    itemTitle: "Deep Dive",
  });
  assertIncludes(md, "[relative guide link](https://example.com/guide)");
  assertIncludes(md, "![Architecture](https://example.com/assets/diagram.png)");
  assertIncludes(md, "```ts\nexport const ok = true;\n```");
  assertExcludes(md, "javascript:alert");
  assertExcludes(md, "tracker.example/pixel.gif");
  assertExcludes(md, "Copyright 2026");
  // Leading duplicate H1 matching itemTitle is deduplicated
  assert(!md.startsWith("# Deep Dive"), "duplicate leading H1 is omitted");
});

test("extractArticleDetails strips skip-links, extracts byline/siteName/leadImage, and fuzzy-deduplicates headline edits", () => {
  const html = `<!doctype html>
<html>
<head>
  <title>If you want failover to work, use it often • Benjamin Cane</title>
  <meta name="author" content="Benjamin Cane">
  <meta property="og:site_name" content="Ben's Notes">
  <meta property="og:image" content="https://example.com/og-hero.jpg">
</head>
<body>
  <a href="#main" class="skip-link">Skip to main content</a>
  <a href="#content">Skip to content</a>
  <article>
    <h1>If you want failover to work, use it often • Benjamin Cane</h1>
    <p>Failover systems only stay trustworthy when teams exercise them continuously in production environments.</p>
    <p>Regular drills expose hidden assumptions before an actual outage occurs.</p>
  </article>
</body>
</html>`;

  const details = extractArticleDetails(html, {
    baseUrl: "https://example.com/posts/failover",
    itemTitle: "If you want failover to work well, use it often",
  });
  assertExcludes(details.markdown, "Skip to main content", "skip link removed");
  assertExcludes(details.markdown, "Skip to content", "second skip link removed");
  assert(
    !details.markdown.startsWith("# If you want failover"),
    "fuzzy-matching duplicate H1 with bullet site suffix is deduplicated",
  );
  assertEqual(details.byline, "Benjamin Cane", "byline extracted");
  assertEqual(details.siteName, "Ben's Notes", "site name extracted");
  assertEqual(
    details.leadImage,
    "https://example.com/og-hero.jpg",
    "og:image fallback extracted as leadImage",
  );
});

test("convertToMarkdown converts headings to markdown", () => {
  const markdown = convertToMarkdown(
    "<html><head><title>T</title></head><body><h1>Heading</h1></body></html>",
  );
  assertIncludes(markdown, "Heading");
  assertExcludes(markdown, "<h1>");
});

test("a failed cache write still returns converted article without an unhandled rejection", async () => {
  const originalFetch = globalThis.fetch;
  const originalError = console.error;
  const errors: string[] = [];
  const url = "https://example.com/post?token=secret-value";
  globalThis.fetch =
    ((_input: string | URL | Request) =>
      Promise.resolve(new Response(PAGE))) as typeof globalThis.fetch;
  console.error = (...parts) => errors.push(parts.join(" "));
  const store: ArticleCache = {
    getBytes: () => Promise.resolve(null),
    putBytes: () => Promise.reject(new Error("cache write failed")),
  };
  try {
    const html = await fetchContent(url, undefined, store, PUBLIC_DNS);
    assertIncludes(
      html,
      'Hello <a href="https://example.com/other">world</a>.',
      "converted article survives cache failure",
    );
    assertIncludes(
      errors.join("\n"),
      "cache write failed",
      "failure is logged",
    );
    assertExcludes(
      errors.join("\n"),
      "secret-value",
      "cache error hides query secret",
    );
  } finally {
    globalThis.fetch = originalFetch;
    console.error = originalError;
  }
});

test("a cached article that decompresses past the byte cap is refused", async () => {
  // content.ts caches gzip, and the read back used to be an unbounded `.text()`: a few kilobytes in KV could
  // expand to gigabytes in memory, undoing the cap the fetch itself enforces. The decompressed text is now
  // read under the same 5 MiB budget (full-rss-sc4). Fixture: 5 MiB + 1 of zeroes, which gzips to ~5 kB.
  const CAPPED_BYTES = 5 * 1024 * 1024;
  const gzipped = new Uint8Array(
    await new Response(
      new Blob([new Uint8Array(CAPPED_BYTES + 1)]).stream().pipeThrough(
        new CompressionStream("gzip"),
      ),
    ).arrayBuffer(),
  );
  const store: ArticleCache = {
    getBytes: () => Promise.resolve(gzipped),
    putBytes: () => Promise.resolve(),
  };
  await assertRejects(
    () =>
      fetchContent("https://example.com/huge", undefined, store, PUBLIC_DNS),
    `exceeds the ${CAPPED_BYTES}-byte budget`,
    "a cached article that expands past the cap",
  );
});

test("a 2xx article is converted and cached", async () => {
  // The positive half of the pair below: the status check must not stop a normal article from reaching the
  // cache.
  const originalFetch = globalThis.fetch;
  const writes: Array<[string, Uint8Array<ArrayBuffer>, number]> = [];
  globalThis.fetch =
    (() => Promise.resolve(new Response(PAGE))) as typeof globalThis.fetch;
  const store: ArticleCache = {
    getBytes: () => Promise.resolve(null),
    putBytes: (key, value, ttlSeconds) => {
      writes.push([key, value, ttlSeconds]);
      return Promise.resolve();
    },
  };
  try {
    const html = await fetchContent(
      "https://example.com/post",
      undefined,
      store,
      PUBLIC_DNS,
    );
    assertIncludes(
      html,
      'Hello <a href="https://example.com/other">world</a>.',
      "the converted article",
    );
    assertEqual(writes.length, 1, "the 2xx article is cached once");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a non-2xx article response is neither converted nor cached", async () => {
  // A 404/500 body is an error page, not the article: converting it would cache that page as the article's
  // full content for the whole TTL, and a cached error is indistinguishable from real content to everyone
  // who asks for that URL afterwards (full-rss-qxz). The fetch fails instead, so feed.ts keeps the feed's
  // own summary for the item.
  const originalFetch = globalThis.fetch;
  const writes: unknown[] = [];
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response("<html><body><h1>Not found</h1></body></html>", {
        status: 404,
      }),
    )) as typeof globalThis.fetch;
  const store: ArticleCache = {
    getBytes: () => Promise.resolve(null),
    putBytes: (key, value) => {
      writes.push([key, value]);
      return Promise.resolve();
    },
  };
  try {
    await assertRejects(
      () =>
        fetchContent(
          "https://example.com/missing",
          undefined,
          store,
          PUBLIC_DNS,
        ),
      "HTTP 404",
      "a 404 article response",
    );
    assertEqual(writes.length, 0, "nothing was cached for a non-2xx article");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a 304 is not an article either", async () => {
  // `ok` is 200-299: a 304 carries no body to convert, and caching the empty markdown would be worse than
  // failing the expansion.
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(null, { status: 304 }),
    )) as typeof globalThis.fetch;
  const store: ArticleCache = {
    getBytes: () => Promise.resolve(null),
    putBytes: () => Promise.resolve(),
  };
  try {
    await assertRejects(
      () =>
        fetchContent(
          "https://example.com/not-modified",
          undefined,
          store,
          PUBLIC_DNS,
        ),
      "HTTP 304",
      "a 304 article response",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an article URL on this service's own host is refused before any fetch or cache read", async () => {
  // The second-order amplification loop: the feed's item links back at this service, which would expand it
  // again, ten items at a time (full-rss-qxz). The refusal happens in egress.ts, so it precedes both the
  // network and the KV read.
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  let cacheReads = 0;
  globalThis.fetch = (() => {
    fetched++;
    return Promise.resolve(new Response(PAGE));
  }) as typeof globalThis.fetch;
  const store: ArticleCache = {
    getBytes: () => {
      cacheReads++;
      return Promise.resolve(null);
    },
    putBytes: () => Promise.resolve(),
  };
  try {
    await assertRejects(
      () =>
        fetchContent(
          "https://service.test/?url=https%3A%2F%2Fevil.test%2Ffeed.xml",
          undefined,
          store,
          { selfOrigins: ["https://service.test"] },
        ),
      "this service's own address",
      "an article link back at this service",
    );
    assertEqual(fetched, 0, "this service never fetched itself");
    assertEqual(cacheReads, 0, "the cache was not consulted first");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an egress policy does not block articles on other hosts", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch =
    (() => Promise.resolve(new Response(PAGE))) as typeof globalThis.fetch;
  const store: ArticleCache = {
    getBytes: () => Promise.resolve(null),
    putBytes: () => Promise.resolve(),
  };
  try {
    const html = await fetchContent(
      "https://example.com/post",
      undefined,
      store,
      { ...PUBLIC_DNS, selfOrigins: ["https://service.test"] },
    );
    assertIncludes(
      html,
      'Hello <a href="https://example.com/other">world</a>.',
      "a public article still expands",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("fetchContent rejects a URL that cannot be parsed, before any network call", async () => {
  await assertRejects(
    () => fetchContent("not a url"),
    "Invalid URL not a url",
    "fetchContent",
  );
});

test("fetchContent refuses a private or local article URL, before any network call", async () => {
  // The second-order SSRF lived here: an attacker's feed could point an article link at localhost or a
  // cloud metadata address and this service would fetch it. egress.ts now refuses such targets up front
  // (full-rss-apm), and no fetch stub is needed to prove it - nothing may be fetched at all.
  for (
    const url of [
      "http://127.0.0.1/articles/1",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.5:8080/inside",
      "http://[::1]/article",
      "https://localhost/article",
      "file:///etc/passwd",
    ]
  ) {
    await assertRejects(
      () => fetchContent(url),
      "Blocked URL",
      `${url} to be refused`,
    );
  }
});

/*
  Concurrent expansions of one article are ONE piece of work (full-rss-ca7, the factory finding
  tm-no-singleflight-article-conversion). A feed that names the same article twice, or two requests for the
  same cold feed arriving together, otherwise repeat the capped read, the turndown conversion, the gzip and the
  cache write per caller, with every copy holding its own buffers at the same moment.

  These tests drive the injectable `store`, so they need no KV and no network: the only upstream work they
  count is the stubbed `fetch`, and the only cache work they count is the stub's `putBytes`.
*/
const countingStore = (writes: { count: number }): ArticleCache => ({
  getBytes: () => Promise.resolve(null),
  putBytes: () => {
    writes.count++;
    return Promise.resolve();
  },
});

test("concurrent expansions of one article share a single fetch", async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async () => {
    fetches++;
    await held; // keep the first expansion open until the second caller has joined it
    return new Response(PAGE);
  }) as typeof globalThis.fetch;
  const writes = { count: 0 };
  const store = countingStore(writes);
  const url = "https://example.com/single-flight";
  try {
    const first = fetchContent(url, undefined, store, PUBLIC_DNS);
    // Let the first call reach the in-flight map before the second one looks for it.
    await new Promise((resolve) => setTimeout(resolve, 1));
    const second = fetchContent(url, undefined, store, PUBLIC_DNS);
    release();
    const [a, b] = await Promise.all([first, second]);
    assertEqual(fetches, 1, "one upstream fetch for two concurrent callers");
    assertEqual(writes.count, 1, "one cache write");
    assertIncludes(
      a,
      'Hello <a href="https://example.com/other">world</a>.',
      "the article is converted",
    );
    assertEqual(a, b, "both callers get the same document");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a failed expansion is shared with waiters but not remembered", async () => {
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async () => {
    fetches++;
    await held; // overlap the two callers, exactly as two slow upstream fetches would
    return new Response("error page", { status: 500 });
  }) as typeof globalThis.fetch;
  const writes = { count: 0 };
  const store = countingStore(writes);
  const url = "https://example.com/single-flight-error";
  try {
    const first = fetchContent(url, undefined, store, PUBLIC_DNS);
    await new Promise((resolve) => setTimeout(resolve, 1));
    const second = fetchContent(url, undefined, store, PUBLIC_DNS);
    release();
    const [a, b] = await Promise.allSettled([first, second]);
    assertEqual(a.status, "rejected", "the first caller sees the failure");
    assertEqual(b.status, "rejected", "the waiting caller sees it too");
    assertEqual(fetches, 1, "the failure was not fetched twice");
    // The entry is removed when the run settles, so the next caller tries again rather than re-reading a
    // remembered failure.
    await assertRejects(
      () => fetchContent(url, undefined, store, PUBLIC_DNS),
      "HTTP 500",
      "a later call expands the article again",
    );
    assertEqual(fetches, 2, "the failure is not kept in the in-flight map");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("callers under different egress policies do not share one expansion", async () => {
  // The policy decides which redirect hops an expansion may follow, so two callers must not be handed an
  // article whose hop decisions were made against the other caller's configuration (full-rss-647).
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = (() => {
    fetches++;
    return Promise.resolve(new Response(PAGE));
  }) as typeof globalThis.fetch;
  const writes = { count: 0 };
  const store = countingStore(writes);
  const url = "https://example.com/two-policies";
  try {
    const [a, b] = await Promise.all([
      fetchContent(url, undefined, store, {
        ...PUBLIC_DNS,
        selfOrigins: ["https://one.test"],
      }),
      fetchContent(url, undefined, store, {
        ...PUBLIC_DNS,
        selfOrigins: ["https://two.test"],
      }),
    ]);
    assertEqual(fetches, 2, "each policy expands the article on its own");
    assertEqual(a, b, "the article itself is of course the same");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("callers that both miss the cache still coalesce", async () => {
  // The registration race: the cache read is a suspension point, so two callers arriving together can both
  // find the in-flight map empty, both read the cache, and then both start an expansion - measured as three
  // fetches of one article from three concurrent requests for one cold feed. The lookup and the registration
  // therefore happen in one uninterrupted block after the cache read, and a slow cache read is what makes the
  // difference visible here.
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async () => {
    fetches++;
    await held;
    return new Response(PAGE);
  }) as typeof globalThis.fetch;
  const writes = { count: 0 };
  const slowStore: ArticleCache = {
    getBytes: () =>
      new Promise((resolve) => setTimeout(() => resolve(null), 20)),
    putBytes: () => {
      writes.count++;
      return Promise.resolve();
    },
  };
  const url = "https://example.com/slow-cache-read";
  try {
    const first = fetchContent(url, undefined, slowStore, PUBLIC_DNS);
    const second = fetchContent(url, undefined, slowStore, PUBLIC_DNS);
    await new Promise((resolve) => setTimeout(resolve, 40));
    release();
    const [a, b] = await Promise.all([first, second]);
    assertEqual(fetches, 1, "a slow cache read does not defeat coalescing");
    assertEqual(writes.count, 1, "one cache write");
    assertEqual(a, b, "both callers get the same document");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("callers with different DNS policies do not share one expansion", async () => {
  // The resolver is part of the egress policy: it is what each redirect hop is validated against. Sharing one
  // fetch between a lax caller and a strict one handed the strict caller an article fetched through a hop its
  // own policy refuses (full-rss-515, found reviewing full-rss-ca7): here the article redirects to a host the
  // strict resolver maps to loopback.
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  let release: () => void = () => {};
  const held = new Promise<void>((resolve) => (release = resolve));
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetches++;
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("first.test")) {
      await held;
      return new Response(null, {
        status: 302,
        headers: { location: "https://second.test/article" },
      });
    }
    return new Response(PAGE);
  }) as typeof globalThis.fetch;
  const writes = { count: 0 };
  const store = countingStore(writes);
  const url = "https://first.test/article";
  const permissive = { resolveDns: () => Promise.resolve(["8.8.8.8"]) };
  const strict = {
    resolveDns: (host: string) =>
      Promise.resolve([host === "second.test" ? "127.0.0.1" : "8.8.8.8"]),
  };
  try {
    const laxCall = fetchContent(url, undefined, store, permissive);
    await new Promise((resolve) => setTimeout(resolve, 1));
    const strictCall = fetchContent(url, undefined, store, strict);
    release();
    const [lax, strictResult] = await Promise.allSettled([laxCall, strictCall]);
    assertEqual(lax.status, "fulfilled", "the permissive caller succeeds");
    assertEqual(
      strictResult.status,
      "rejected",
      "the strict caller keeps its own redirect policy",
    );
    assert(
      String((strictResult as PromiseRejectedResult).reason).includes(
        "private address",
      ),
      "and refuses the hop its own resolver blocks",
    );
    // The same resolver SHARED by two callers is the same policy, so they still coalesce - the key identifies
    // the resolver instance, it does not disable coalescing whenever one is supplied.
    const before = fetches;
    const a = fetchContent(url, undefined, store, permissive);
    const b = fetchContent(url, undefined, store, permissive);
    await Promise.all([a, b]);
    // One expansion is two upstream fetches (the article and its redirect target); two coalesced callers are
    // still two, and two separate expansions would be four.
    assertEqual(
      fetches - before,
      2,
      "two callers with the same resolver still share one expansion",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a cached article is not served across egress policies", async () => {
  // The in-flight fix covered concurrent callers; the CACHE was still keyed by the URL alone, so a lax caller
  // could fill it and a strict caller was then handed that article without its own redirect policy ever being
  // consulted (full-rss-54i, found reviewing full-rss-515). The bytes in the cache are the product of a fetch
  // whose hops were validated under the policy that fetched them, so the policy is part of the cache key.
  const originalFetch = globalThis.fetch;
  let fetches = 0;
  globalThis.fetch = ((input: string | URL | Request) => {
    fetches++;
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("first.test")) {
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://second.test/article" },
        }),
      );
    }
    return Promise.resolve(new Response(PAGE));
  }) as typeof globalThis.fetch;
  // A real store: it returns what was written, so the second call is a genuine cache hit.
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  const store: ArticleCache = {
    getBytes: (key) => Promise.resolve(entries.get(key) ?? null),
    putBytes: (key, value) => {
      entries.set(key, value);
      return Promise.resolve();
    },
  };
  const url = "https://first.test/article";
  const permissive = { resolveDns: () => Promise.resolve(["8.8.8.8"]) };
  const strict = {
    resolveDns: (host: string) =>
      Promise.resolve([host === "second.test" ? "127.0.0.1" : "8.8.8.8"]),
  };
  try {
    const lax = await fetchContent(url, undefined, store, permissive);
    assertIncludes(
      lax,
      'Hello <a href="https://example.com/other">world</a>.',
      "the lax caller gets the article",
    );
    assertEqual(entries.size, 1, "and caches it");
    // The same policy reads that entry back: no second fetch.
    const again = await fetchContent(url, undefined, store, permissive);
    assertEqual(again, lax, "the permissive caller gets its cached article");
    const fetchesBeforeStrict = fetches;
    // A stricter policy must not be served it: its own redirect check refuses the hop.
    await assertRejects(
      () => fetchContent(url, undefined, store, strict),
      "private address",
      "the strict caller refuses the cached hop it would refuse live",
    );
    assertEqual(
      fetches,
      fetchesBeforeStrict + 1,
      "the strict caller ran its own expansion (its first leg) instead of reading the other " +
        "policy's entry, and the refused hop was never fetched",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("a restart does not let a new process read an old resolver's cache", async () => {
  // The resolver's identity is an ordinal that only means anything inside one process, while the cache it takes
  // part in (Workers KV) survives a restart. Resetting Vitest's module registry stands in for a fresh isolate
  // or process, so the second instance assigns its ordinal 1 to a DIFFERENT resolver, exactly as a fresh
  // process would (full-rss-dtc, found reviewing full-rss-54i).
  const originalFetch = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("first.test")) {
      return Promise.resolve(
        new Response(null, {
          status: 302,
          headers: { location: "https://second.test/article" },
        }),
      );
    }
    return Promise.resolve(new Response(PAGE));
  }) as typeof globalThis.fetch;
  const entries = new Map<string, Uint8Array<ArrayBuffer>>();
  const sharedStore: ArticleCache = {
    getBytes: (key) => Promise.resolve(entries.get(key) ?? null),
    putBytes: (key, value) => {
      entries.set(key, value);
      return Promise.resolve();
    },
  };
  const url = "https://first.test/article";
  const permissive = { resolveDns: () => Promise.resolve(["8.8.8.8"]) };
  const strict = {
    resolveDns: (host: string) =>
      Promise.resolve([host === "second.test" ? "127.0.0.1" : "8.8.8.8"]),
  };
  try {
    vi.resetModules();
    const beforeRestart = await import("../../content.ts");
    const lax = await beforeRestart.fetchContent(
      url,
      undefined,
      sharedStore,
      permissive,
    );
    assertIncludes(
      lax,
      'Hello <a href="https://example.com/other">world</a>.',
      "the lax process caches the article",
    );
    assertEqual(entries.size, 1, "and leaves it in the persistent cache");
    // The "new process": same persisted cache, a brand-new module instance.
    vi.resetModules();
    const afterRestart = await import("../../content.ts");
    await assertRejects(
      () => afterRestart.fetchContent(url, undefined, sharedStore, strict),
      "private address",
      "the new process applies its own resolver instead of reading the old entry",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
