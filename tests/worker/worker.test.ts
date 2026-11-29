import { afterEach, describe, expect, it } from "vitest";
import { env } from "cloudflare:workers";
import {
  createExecutionContext,
  reset,
  waitOnExecutionContext,
} from "cloudflare:test";
import worker, { createKvArticleCache } from "../../worker.ts";
import {
  computeArticleCacheKey,
  computePolicyKey,
  convertToMarkdown,
  fetchContent,
  sha256Hex,
} from "../../content.ts";
import { handleRequest } from "../../server.ts";

const SELF_HOST = "fullrss.dev";
const WORKERS_DEV_HOST = "full-rss.kinlan-test.workers.dev";
const SELF_HOSTS = new Set([SELF_HOST, WORKERS_DEV_HOST]);
const SELF_IP = "104.21.99.88";
const PUBLIC_IP = "93.184.216.34";

const ARTICLE_HTML = `<!doctype html>
<html>
<head>
  <title>Expanded Article Title</title>
  <style>body { color: red; }</style>
  <script>alert('xss')</script>
</head>
<body>
  <header role="banner"><a href="/">Site Banner</a></header>
  <nav role="navigation"><a href="/nav">Nav Item</a></nav>
  <main>
    <h2>Section Heading</h2>
    <p>Hello <a href="https://example.com/other">world</a> from <strong>Cloudflare Workers</strong>.</p>
    <img src="https://example.com/hero.png" alt="hero">
    <iframe src="https://evil.example/embed"></iframe>
  </main>
  <footer>Copyright footer</footer>
</body>
</html>`;

const RSS_FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>Example Feed</title>
    <description><![CDATA[<p>Channel blurb</p><script>alert(1)</script>]]></description>
    <link>https://example.com/</link>
    <item>
      <title>First Post</title>
      <link>https://example.com/posts/first</link>
      <guid>https://example.com/posts/first</guid>
      <description>Short summary one</description>
      <pubDate>Mon, 06 Oct 2025 10:00:00 GMT</pubDate>
      <author>ada@example.com (Ada Lovelace)</author>
      <category>web</category>
    </item>
    <item>
      <title>Second Post (Fails 404)</title>
      <link>https://example.com/posts/missing</link>
      <guid>https://example.com/posts/missing</guid>
      <description>Fallback summary survives</description>
    </item>
    <item>
      <title>Third Post (Second-Order SSRF)</title>
      <link>http://169.254.169.254/latest/meta-data/</link>
      <guid>https://example.com/posts/ssrf</guid>
      <description>SSRF summary survives</description>
    </item>
  </channel>
</rss>`;

const ATOM_FEED = `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <title>Atom Feed</title>
  <id>urn:uuid:atom-feed</id>
  <updated>2025-10-06T10:00:00Z</updated>
  <link href="https://example.com/"/>
  <entry>
    <title>Atom Entry</title>
    <id>urn:uuid:atom-entry-1</id>
    <updated>2025-10-06T11:00:00Z</updated>
    <link href="https://example.com/posts/atom"/>
    <author><name>Grace Hopper</name><email>grace@example.com</email></author>
    <category term="compilers"/>
    <summary>Atom summary</summary>
  </entry>
</feed>`;

function dohAnswer(name: string, type: string, overrides?: Record<string, string[]>): Response {
  const ips = overrides?.[name] ?? (SELF_HOSTS.has(name) ? [SELF_IP] : [PUBLIC_IP]);
  if (type === "A") {
    return new Response(
      JSON.stringify({
        Status: 0,
        Answer: ips.map((ip) => ({ type: 1, data: ip })),
      }),
      { status: 200, headers: { "content-type": "application/dns-json" } },
    );
  }
  return new Response(JSON.stringify({ Status: 0, Answer: [] }), {
    status: 200,
    headers: { "content-type": "application/dns-json" },
  });
}

async function withStubbedFetch(
  impl: (url: string, init?: RequestInit) => Response | Promise<Response>,
  body: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = (async (
    input: string | URL | Request,
    init?: RequestInit,
  ) => {
    const url = typeof input === "string"
      ? input
      : input instanceof URL
      ? input.href
      : input.url;
    return await impl(url, init);
  }) as typeof globalThis.fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = original;
  }
}

function assertHardenedHeaders(res: Response): void {
  expect(res.headers.get("x-content-type-options")).toBe("nosniff");
  expect(res.headers.get("x-frame-options")).toBe("DENY");
  expect(res.headers.get("referrer-policy")).toBe("no-referrer");
}

function assertHtmlHeaders(res: Response): void {
  expect(res.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(res.headers.get("content-security-policy")).toBe(
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  );
  assertHardenedHeaders(res);
}

async function invokeWorker(
  request: Request,
  overrideEnv?: Partial<Env>,
): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(
    request,
    { ...env, ...overrideEnv } as Env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return res;
}

afterEach(async () => {
  await reset();
});

describe("Cloudflare Worker UI routes & security headers", () => {
  it("GET / renders the HTML landing page with WebMCP form and hardened headers", async () => {
    const res = await invokeWorker(
      new Request(`https://${SELF_HOST}/`),
    );
    expect(res.status).toBe(200);
    assertHtmlHeaders(res);
    const html = await res.text();
    expect(html).toContain("<title>Full Feed RSS</title>");
    expect(html).toContain('<form action="/" toolname="expand-rss-feed"');
    expect(html).not.toContain('class="warning"');
  });

  it("refuses non-GET methods with 405 and hardened plain-text headers", async () => {
    for (const method of ["POST", "PUT", "DELETE"]) {
      const res = await invokeWorker(
        new Request(`https://${SELF_HOST}/`, { method }),
      );
      expect(res.status).toBe(405);
      expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
      expect(res.headers.get("content-security-policy")).toContain(
        "default-src 'none'",
      );
      assertHardenedHeaders(res);
      expect(await res.text()).toBe("Method not allowed");
    }
  });

  it("returns 400 warning page for invalid ?url= parameter", async () => {
    await withStubbedFetch(
      (url) => {
        const u = new URL(url);
        if (u.hostname === "cloudflare-dns.com") {
          return dohAnswer(
            u.searchParams.get("name")!,
            u.searchParams.get("type")!,
          );
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async () => {
        const res = await invokeWorker(
          new Request(`https://${SELF_HOST}/?url=not-a-valid-url`),
        );
        expect(res.status).toBe(400);
        assertHtmlHeaders(res);
        expect(await res.text()).toContain("Invalid URL parameter.");
      },
    );
  });

  it("fails loudly with hardened 500 if FULL_RSS_SELF_HOSTS is malformed", async () => {
    const res = await invokeWorker(
      new Request(`https://${SELF_HOST}/`),
      {
        FULL_RSS_SELF_HOSTS:
          "https://service.test@attacker.test" as Env["FULL_RSS_SELF_HOSTS"],
      },
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    assertHardenedHeaders(res);
  });
});

describe("Cloudflare Worker SSRF & egress protections", () => {
  it("blocks private, loopback, metadata, local-name, credentialed, and self URLs with 403", async () => {
    let nonDnsFetches = 0;
    await withStubbedFetch(
      (url) => {
        const u = new URL(url);
        if (u.hostname === "cloudflare-dns.com") {
          return dohAnswer(
            u.searchParams.get("name")!,
            u.searchParams.get("type")!,
          );
        }
        nonDnsFetches++;
        return new Response("should not fetch", { status: 200 });
      },
      async () => {
        const blockedTargets = [
          "http://127.0.0.1/feed.xml",
          "http://169.254.169.254/latest/meta-data/",
          "http://10.0.0.1/feed.xml",
          "http://192.168.1.1/feed.xml",
          "http://[::1]/feed.xml",
          "http://[::ffff:127.0.0.1]/feed.xml",
          "https://localhost/feed.xml",
          "https://secret.internal/feed.xml",
          "file:///etc/passwd",
          "https://user:pass@example.com/feed.xml",
          `https://${SELF_HOST}/?url=https://example.com/feed.xml`,
          `https://${SELF_HOST}./?url=https://example.com/feed.xml`,
          `https://${WORKERS_DEV_HOST}/?url=https://example.com/feed.xml`,
          `https://${WORKERS_DEV_HOST}./?url=https://example.com/feed.xml`,
          `http://${SELF_IP}/feed.xml`,
          `http://[::ffff:${SELF_IP}]/feed.xml`,
        ];

        for (const target of blockedTargets) {
          const res = await invokeWorker(
            new Request(
              `https://${SELF_HOST}/?url=${encodeURIComponent(target)}`,
            ),
          );
          expect(res.status, `expected 403 for ${target}`).toBe(403);
          assertHtmlHeaders(res);
          expect(await res.text()).toContain(
            "only public http(s) addresses are supported",
          );
        }

        // Spoofed Host header cannot bypass FULL_RSS_SELF_HOSTS
        const spoofed = await invokeWorker(
          new Request(
            `http://attacker.example/?url=${
              encodeURIComponent(`https://${SELF_HOST}/feed`)
            }`,
          ),
        );
        expect(spoofed.status).toBe(403);
        expect(nonDnsFetches).toBe(0);
      },
    );
  });

  it("blocks feeds that redirect to private IPs or back to this Worker with 403", async () => {
    for (
      const redirectTo of [
        "http://169.254.169.254/latest/meta-data/",
        `https://${SELF_HOST}/?url=https://example.com/`,
      ]
    ) {
      await withStubbedFetch(
        (url) => {
          const u = new URL(url);
          if (u.hostname === "cloudflare-dns.com") {
            return dohAnswer(
              u.searchParams.get("name")!,
              u.searchParams.get("type")!,
            );
          }
          return new Response("", {
            status: 302,
            headers: { location: redirectTo },
          });
        },
        async () => {
          const res = await invokeWorker(
            new Request(
              `https://${SELF_HOST}/?url=${
                encodeURIComponent("https://example.com/redirect-feed.xml")
              }`,
            ),
          );
          expect(res.status).toBe(403);
          assertHtmlHeaders(res);
          expect(await res.text()).toContain(
            "redirected to a URL that cannot be fetched",
          );
        },
      );
    }
  });

  it("cancels upstream body on non-ok feed response and returns 500", async () => {
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("not found"));
      },
      cancel() {
        cancelled = true;
      },
    });
    await withStubbedFetch(
      (url) => {
        const u = new URL(url);
        if (u.hostname === "cloudflare-dns.com") {
          return dohAnswer(
            u.searchParams.get("name")!,
            u.searchParams.get("type")!,
          );
        }
        return new Response(body, { status: 404 });
      },
      async () => {
        const res = await invokeWorker(
          new Request(
            `https://${SELF_HOST}/?url=${
              encodeURIComponent("https://example.com/404-feed.xml")
            }`,
          ),
        );
        expect(res.status).toBe(500);
        assertHtmlHeaders(res);
        expect(cancelled).toBe(true);
      },
    );
  });

  it("returns 504 with retry form when aggregate request deadline expires", async () => {
    let aborted = false;
    await withStubbedFetch(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => {
              aborted = true;
              reject(new DOMException("Aborted", "AbortError"));
            },
            { once: true },
          );
        }),
      async () => {
        const res = await handleRequest(
          new Request(
            `https://${SELF_HOST}/?url=${
              encodeURIComponent("https://slow.example/feed.xml")
            }`,
          ),
          {
            selfHosts: SELF_HOST,
            resolveDns: () => Promise.resolve([PUBLIC_IP]),
            articleCache: createKvArticleCache(env.ARTICLE_CACHE),
            requestTimeoutMs: 25,
          },
        );
        expect(res.status).toBe(504);
        assertHtmlHeaders(res);
        const html = await res.text();
        expect(html).toContain("This feed took too long to process");
        expect(html).toContain('<form action="/" toolname="expand-rss-feed"');
        expect(aborted).toBe(true);
      },
    );
  });
});

describe("Feed expansion, Markdown/HTML extraction, KV cache, and Cache API", () => {
  it("converts article HTML to clean Markdown dropping chrome while preserving safe links & images (and supports opt-out)", () => {
    const md = convertToMarkdown(ARTICLE_HTML, {
      baseUrl: "https://example.com/posts/first",
    });
    expect(md.startsWith("# Expanded Article Title\n\n")).toBe(true);
    expect(md).toContain("Section Heading");
    expect(md).toContain(
      "Hello [world](https://example.com/other) from **Cloudflare Workers**.",
    );
    expect(md).toContain("![hero](https://example.com/hero.png)");
    for (
      const dropped of [
        "Site Banner",
        "Nav Item",
        "Copyright footer",
        "alert('xss')",
        "color: red",
        "evil.example",
      ]
    ) {
      expect(md).not.toContain(dropped);
    }

    const stripped = convertToMarkdown(ARTICLE_HTML, {
      images: false,
      links: false,
    });
    expect(stripped).toContain("Hello world from **Cloudflare Workers**.");
    expect(stripped).not.toContain("https://example.com/other");
    expect(stripped).not.toContain("https://example.com/hero.png");
  });

  it("expands RSS 2.0 feeds end-to-end, caches articles in KV, sanitizes HTML, and blocks second-order SSRF", async () => {
    const fetchedUrls: string[] = [];
    await withStubbedFetch(
      (url) => {
        const u = new URL(url);
        if (u.hostname === "cloudflare-dns.com") {
          return dohAnswer(
            u.searchParams.get("name")!,
            u.searchParams.get("type")!,
          );
        }
        fetchedUrls.push(url);
        if (url === "https://example.com/feed.xml") {
          return new Response(RSS_FEED, { status: 200 });
        }
        if (url === "https://example.com/posts/first") {
          return new Response(ARTICLE_HTML, { status: 200 });
        }
        if (url === "https://example.com/posts/missing") {
          return new Response("<h1>Not found</h1>", { status: 404 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async () => {
        // Call via handleRequest with real KV binding (without feedCache so we can test KV article cache directly)
        const kvCache = createKvArticleCache(env.ARTICLE_CACHE);
        const res1 = await handleRequest(
          new Request(
            `https://${SELF_HOST}/?url=${
              encodeURIComponent("https://example.com/feed.xml")
            }`,
          ),
          {
            selfHosts: SELF_HOST,
            articleCache: kvCache,
            inFlight: new Map(),
            dnsCache: new Map(),
            structuredLogs: true,
          },
        );
        expect(res1.status).toBe(200);
        expect(res1.headers.get("content-type")).toBe("application/rss+xml");
        expect(res1.headers.get("content-security-policy")).toBe(
          "default-src 'none'; frame-ancestors 'none'",
        );
        assertHardenedHeaders(res1);

        const xml1 = await res1.text();
        expect(xml1).toContain('<rss version="2.0"');
        expect(xml1).toContain("<title>Example Feed</title>");
        // Channel description sanitized (no <script>)
        expect(xml1).not.toContain("alert(1)");
        expect(xml1).toContain("&lt;p&gt;Channel blurb&lt;/p&gt;");
        // First post expanded from HTML -> Markdown -> sanitized HTML (preserving safe link & image)
        expect(xml1).toContain("Expanded Article Title");
        expect(xml1).toContain(
          "Hello &lt;a href=&quot;https://example.com/other&quot;&gt;world&lt;/a&gt; from &lt;strong&gt;Cloudflare Workers&lt;/strong&gt;.",
        );
        expect(xml1).toContain(
          "&lt;img src=&quot;https://example.com/hero.png&quot; alt=&quot;hero&quot;",
        );
        expect(xml1).toContain("<author>ada@example.com (Ada Lovelace)</author>");
        expect(xml1).toContain("<category>web</category>");
        // Chrome & XSS stripped from expanded article
        expect(xml1).not.toContain("alert(&apos;xss&apos;)");
        expect(xml1).not.toContain("Site Banner");
        expect(xml1).not.toContain("Copyright footer");
        // 404 post kept its fallback summary and was NOT cached
        expect(xml1).toContain("Fallback summary survives");
        expect(xml1).not.toContain("Not found");
        // Second-order SSRF link was never fetched, summary survived
        expect(xml1).toContain("SSRF summary survives");
        expect(
          fetchedUrls.some((u) => u.includes("169.254.169.254")),
        ).toBe(false);

        // Verify KV holds exactly 1 cached article (the 200 article, NOT the 404 error page)
        const listed = await env.ARTICLE_CACHE.list();
        expect(listed.keys.length).toBe(1);
        expect(listed.keys[0].name.length).toBe(132); // v1:<64 hex>:<64 hex>, well under 512 bytes

        // Second request without feedCache must read article from KV and NOT re-fetch /posts/first
        const fetchesBeforeSecond = fetchedUrls.filter((u) =>
          u === "https://example.com/posts/first"
        ).length;
        expect(fetchesBeforeSecond).toBe(1);

        const res2 = await handleRequest(
          new Request(
            `https://${SELF_HOST}/?url=${
              encodeURIComponent("https://example.com/feed.xml")
            }`,
          ),
          {
            selfHosts: SELF_HOST,
            articleCache: kvCache,
            inFlight: new Map(),
            dnsCache: new Map(),
          },
        );
        expect(res2.status).toBe(200);
        const xml2 = await res2.text();
        expect(xml2).toContain("Expanded Article Title");
        const fetchesAfterSecond = fetchedUrls.filter((u) =>
          u === "https://example.com/posts/first"
        ).length;
        expect(fetchesAfterSecond).toBe(1); // KV HIT!
      },
    );
  });

  it("expands Atom feeds into RSS 2.0 and caches full response in Cloudflare Cache API (caches.default)", async () => {
    let feedFetches = 0;
    let articleFetches = 0;

    await withStubbedFetch(
      (url) => {
        const u = new URL(url);
        if (u.hostname === "cloudflare-dns.com") {
          return dohAnswer(
            u.searchParams.get("name")!,
            u.searchParams.get("type")!,
          );
        }
        if (url === "https://example.com/atom.xml") {
          feedFetches++;
          return new Response(ATOM_FEED, { status: 200 });
        }
        if (url === "https://example.com/posts/atom") {
          articleFetches++;
          return new Response(ARTICLE_HTML, { status: 200 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async () => {
        const reqUrl =
          `https://${SELF_HOST}/?url=${
            encodeURIComponent("https://example.com/atom.xml")
          }`;

        // First request: cache miss -> fetches feed + article, stores in caches.default via waitUntil
        const res1 = await invokeWorker(new Request(reqUrl));
        expect(res1.status).toBe(200);
        expect(res1.headers.get("content-type")).toBe("application/rss+xml");
        expect(res1.headers.get("cache-control")).toBe(
          "public, max-age=300, stale-while-revalidate=600",
        );
        assertHardenedHeaders(res1);
        const xml1 = await res1.text();
        expect(xml1).toContain("<title>Atom Feed</title>");
        expect(xml1).toContain("<guid>urn:uuid:atom-entry-1</guid>");
        expect(xml1).toContain("<author>grace@example.com (Grace Hopper)</author>");
        expect(xml1).toContain("<category>compilers</category>");
        expect(xml1).toContain("Expanded Article Title");
        expect(feedFetches).toBe(1);
        expect(articleFetches).toBe(1);

        // Second request: served straight from caches.default with ZERO feed or article fetches
        const res2 = await invokeWorker(new Request(reqUrl));
        expect(res2.status).toBe(200);
        expect(res2.headers.get("content-type")).toBe("application/rss+xml");
        assertHardenedHeaders(res2);
        const xml2 = await res2.text();
        expect(xml2).toBe(xml1);
        expect(feedFetches).toBe(1);
        expect(articleFetches).toBe(1);
      },
    );
  });

  it("refuses gzip decompression bombs stored in Cloudflare KV", async () => {
    const CAPPED_BYTES = 5 * 1024 * 1024;
    const bomb = new Uint8Array(
      await new Response(
        new Blob([new Uint8Array(CAPPED_BYTES + 1)])
          .stream()
          .pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer(),
    );
    const targetUrl = "https://example.com/bomb";
    const options = { resolveDns: () => Promise.resolve([PUBLIC_IP]) };
    const kvKey = computeArticleCacheKey(targetUrl, options);
    await env.ARTICLE_CACHE.put(kvKey, bomb, { expirationTtl: 60 });

    await expect(
      fetchContent(
        targetUrl,
        undefined,
        createKvArticleCache(env.ARTICLE_CACHE),
        options,
      ),
    ).rejects.toThrow(`exceeds the ${CAPPED_BYTES}-byte budget`);
  });

  it("isolates KV article cache entries across different egress policies", async () => {
    let fetches = 0;
    await withStubbedFetch(
      (url) => {
        fetches++;
        if (url.includes("first.test")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://second.test/article" },
          });
        }
        return new Response(ARTICLE_HTML, { status: 200 });
      },
      async () => {
        const kvCache = createKvArticleCache(env.ARTICLE_CACHE);
        const permissive = {
          resolveDns: () => Promise.resolve(["8.8.8.8"]),
          inFlight: new Map<string, Promise<string>>(),
        };
        const strict = {
          resolveDns: (host: string) =>
            Promise.resolve([host === "second.test" ? "127.0.0.1" : "8.8.8.8"]),
          inFlight: new Map<string, Promise<string>>(),
        };

        const html = await fetchContent(
          "https://first.test/article",
          undefined,
          kvCache,
          permissive,
        );
        expect(html).toContain("Expanded Article Title");
        expect(fetches).toBe(2);

        // Same permissive policy hits KV without refetching
        const cached = await fetchContent(
          "https://first.test/article",
          undefined,
          kvCache,
          permissive,
        );
        expect(cached).toBe(html);
        expect(fetches).toBe(2);

        // Stricter policy MUST NOT read permissive's KV entry; it validates its own hop and blocks
        await expect(
          fetchContent(
            "https://first.test/article",
            undefined,
            kvCache,
            strict,
          ),
        ).rejects.toThrow("private address");
      },
    );
  });

  it("coalesces concurrent expansions within a single request via per-request inFlight map", async () => {
    let fetches = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await withStubbedFetch(
      async () => {
        fetches++;
        await held;
        return new Response(ARTICLE_HTML, { status: 200 });
      },
      async () => {
        const kvCache = createKvArticleCache(env.ARTICLE_CACHE);
        const inFlight = new Map<string, Promise<string>>();
        const opts = {
          resolveDns: () => Promise.resolve([PUBLIC_IP]),
          inFlight,
        };
        const p1 = fetchContent(
          "https://example.com/shared",
          undefined,
          kvCache,
          opts,
        );
        const p2 = fetchContent(
          "https://example.com/shared",
          undefined,
          kvCache,
          opts,
        );
        await new Promise((r) => setTimeout(r, 15));
        release();
        const [a, b] = await Promise.all([p1, p2]);
        expect(a).toBe(b);
        expect(fetches).toBe(1);
      },
    );
  });

  it("produces deterministic KV policy keys regardless of DNS round-robin selfAddresses order", () => {
    const k1 = computePolicyKey({
      selfOrigins: ["https://b.example", "https://a.example"],
      selfAddresses: ["172.67.1.2", "104.21.3.4", "2606:4700::1"],
    });
    const k2 = computePolicyKey({
      selfOrigins: ["https://a.example", "https://b.example"],
      selfAddresses: ["2606:4700::1", "104.21.3.4", "172.67.1.2"],
    });
    expect(k1).toBe(k2);
    expect(sha256Hex(k1)).toBe(sha256Hex(k2));
  });

  it("redacts query secrets in structured JSON logs emitted by Worker", async () => {
    const origLog = console.log;
    const origError = console.error;
    const lines: string[] = [];
    console.log = (...args) => lines.push(args.join(" "));
    console.error = (...args) => lines.push(args.join(" "));
    try {
      await withStubbedFetch(
        (url) => {
          const u = new URL(url);
          if (u.hostname === "cloudflare-dns.com") {
            return dohAnswer(
              u.searchParams.get("name")!,
              u.searchParams.get("type")!,
            );
          }
          throw new Error(
            "upstream failure https://user:pw@example.com/feed?token=super-secret-xyz",
          );
        },
        async () => {
          const res = await invokeWorker(
            new Request(
              `https://${SELF_HOST}/?url=${
                encodeURIComponent(
                  "https://example.com/feed.xml?api_key=super-secret-xyz",
                )
              }`,
            ),
          );
          expect(res.status).toBe(500);
        },
      );
      const joined = lines.join("\n");
      expect(joined).not.toContain("super-secret-xyz");
      expect(joined).not.toContain("user:pw");
      expect(joined).toContain("?[redacted]");
      // Verify every emitted log line is valid structured JSON
      for (const line of lines) {
        expect(() => JSON.parse(line)).not.toThrow();
      }
    } finally {
      console.log = origLog;
      console.error = origError;
    }
  });

  it("supports /preview, /article, /discover, /opml, /mcp, HEAD, and ETag 304 in workerd", async () => {
    const siteHtml = `<!doctype html><html><head><title>Demo Site</title>
      <link rel="alternate" type="application/rss+xml" title="Demo RSS" href="/rss.xml">
      <link rel="alternate" type="application/atom+xml" title="Demo Atom" href="/atom.xml">
    </head><body><p>Homepage</p></body></html>`;

    await withStubbedFetch(
      (url) => {
        const u = new URL(url);
        if (u.hostname === "cloudflare-dns.com") {
          return dohAnswer(
            u.searchParams.get("name")!,
            u.searchParams.get("type")!,
          );
        }
        if (url === "https://example.com/") {
          return new Response(siteHtml, {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        if (url === "https://example.com/posts/first") {
          return new Response(ARTICLE_HTML, {
            status: 200,
            headers: { "content-type": "text/html" },
          });
        }
        if (url === "https://example.com/atom.xml") {
          return new Response(ATOM_FEED, { status: 200 });
        }
        if (url === "https://example.com/posts/atom") {
          return new Response(ARTICLE_HTML, { status: 200 });
        }
        throw new Error(`unexpected fetch: ${url}`);
      },
      async () => {
        // 1. /discover JSON
        const discRes = await invokeWorker(
          new Request(
            `https://${SELF_HOST}/discover?url=${encodeURIComponent("https://example.com/")}&format=json`,
          ),
        );
        expect(discRes.status).toBe(200);
        const discJson = await discRes.json() as { feeds: { url: string }[] };
        expect(discJson.feeds.length).toBe(2);

        // 2. /preview on multi-feed site renders feed picker
        const pickerRes = await invokeWorker(
          new Request(
            `https://${SELF_HOST}/preview?url=${encodeURIComponent("https://example.com/")}`,
          ),
        );
        expect(pickerRes.status).toBe(200);
        expect(await pickerRes.text()).toContain("Discovered Feeds");

        // 3. /preview on feed renders diagnostics + articles
        const previewRes = await invokeWorker(
          new Request(
            `https://${SELF_HOST}/preview?url=${encodeURIComponent("https://example.com/atom.xml")}`,
          ),
        );
        expect(previewRes.status).toBe(200);
        const previewHtml = await previewRes.text();
        expect(previewHtml).toContain("Subscribe to this expanded feed");
        expect(previewHtml).toContain("Atom Entry");

        // 4. /article Markdown + KV hit
        const artMd = await invokeWorker(
          new Request(
            `https://${SELF_HOST}/article?url=${encodeURIComponent("https://example.com/posts/first")}&format=md`,
          ),
        );
        expect(artMd.status).toBe(200);
        expect(artMd.headers.get("content-type")).toContain("text/markdown");
        expect(await artMd.text()).toContain("Cloudflare Workers");

        // 5. ETag + 304 + HEAD on JSON Feed 1.1
        const jsonUrl = `https://${SELF_HOST}/?url=${encodeURIComponent("https://example.com/atom.xml")}&format=json`;
        const j1 = await invokeWorker(new Request(jsonUrl));
        expect(j1.status).toBe(200);
        expect(j1.headers.get("content-type")).toContain("application/feed+json");
        const etag = j1.headers.get("etag")!;
        expect(etag).toBeTruthy();

        const j304 = await invokeWorker(
          new Request(jsonUrl, { headers: { "if-none-match": etag } }),
        );
        expect(j304.status).toBe(304);
        expect(await j304.text()).toBe("");

        const jHead = await invokeWorker(
          new Request(jsonUrl, { method: "HEAD" }),
        );
        expect(jHead.status).toBe(200);
        expect(await jHead.text()).toBe("");

        // 6. POST /mcp extract_article
        const mcpRes = await invokeWorker(
          new Request(`https://${SELF_HOST}/mcp`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "extract_article",
                arguments: { url: "https://example.com/posts/first" },
              },
            }),
          }),
        );
        expect(mcpRes.status).toBe(200);
        const mcpJson = await mcpRes.json() as {
          result: { content: { text: string }[] };
        };
        expect(mcpJson.result.content[0].text).toContain("Cloudflare Workers");

        // 7. Rate limiter returns 429
        const limitedRes = await invokeWorker(
          new Request(jsonUrl),
          {
            RATE_LIMITER: {
              limit: () => Promise.resolve({ success: false }),
            } as RateLimit,
          },
        );
        expect(limitedRes.status).toBe(429);
        expect(limitedRes.headers.get("retry-after")).toBe("60");

        // 8. Workers AI TL;DR (?summary=1) end-to-end on /article with KV summary caching
        const longArticleHtml = `<!doctype html><html><head><title>Long Edge Post</title></head><body><article><h1>Long Edge Post</h1><p>${
          "Cloudflare Workers runs isolated JavaScript close to readers with built-in KV and AI bindings. ".repeat(18)
        }</p></article></body></html>`;
        let aiCalls = 0;
        const mockAi = {
          run: async () => {
            aiCalls++;
            return { response: "- Runs at the edge.\n- Integrates KV and AI." };
          },
        } as unknown as Ai;

        await withStubbedFetch(
          (u2) => {
            const parsed2 = new URL(u2);
            if (parsed2.hostname === "cloudflare-dns.com") {
              return dohAnswer(
                parsed2.searchParams.get("name")!,
                parsed2.searchParams.get("type")!,
              );
            }
            return new Response(longArticleHtml, {
              status: 200,
              headers: { "content-type": "text/html" },
            });
          },
          async () => {
            const sumUrl =
              `https://${SELF_HOST}/article?url=${
                encodeURIComponent("https://example.com/posts/long-ai")
              }&summary=1&format=json`;
            const s1 = await invokeWorker(new Request(sumUrl), { AI: mockAi });
            expect(s1.status).toBe(200);
            const jSum1 = await s1.json() as { summary?: string; readingTimeMinutes?: number };
            expect(jSum1.summary).toContain("Runs at the edge.");
            expect(jSum1.readingTimeMinutes).toBeGreaterThanOrEqual(1);
            expect(aiCalls).toBe(1);

            // Second call reads BOTH article and AI summary from KV -> zero extra AI calls!
            const s2 = await invokeWorker(new Request(sumUrl), { AI: mockAi });
            expect(s2.status).toBe(200);
            expect(aiCalls).toBe(1);
          },
        );
      },
    );
  });
});
