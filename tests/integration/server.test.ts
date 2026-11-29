// tests/integration/server.test.ts — the routing contract of `server.ts`.
//
// The split (full-rss-11b) is what makes this testable: `handleRequest` takes a Request and returns a
// Response without a socket, so every outcome of the one public endpoint can be asserted in-process. This
// is the boundary tier — status codes, the content type of the feed, and the shape of the document a reader
// receives — not the unit tier (content.ts and feed.ts have their own suites).
//
// The upstream feed is stubbed: `globalThis.fetch` is replaced per test and restored in a `finally`, so this
// suite needs no network, no server and no KV, and it does not depend on any real site being up.
//
// Articles' full content is deliberately NOT asserted here: `fetchContent` requires an `ArticleCache`
// binding (tested end-to-end with Workers KV in `tests/worker/worker.test.ts`). The final test pins what
// matters in both worlds — an article that cannot be enriched must not remove the item from the feed.
import process from "node:process";
import { test } from "vitest";
import { assert, assertEqual, assertIncludes } from "../asserts.ts";
import {
  handleRequest,
  type HandleRequestOptions,
  validateSelfHostsConfig,
} from "../../server.ts";

const FEED = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>Routing Fixture</title>
  <description>Fixture</description>
  <link>https://example.com/</link>
  <item><title>First</title><link>https://example.com/first</link><guid>first</guid>
    <description>Summary one</description></item>
  <item><title>Second</title><link>https://example.com/second</link><guid>second</guid>
    <description>Summary two</description></item>
</channel></rss>`;

const FEED_WITHOUT_LINKS = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel>
  <title>No Links</title>
  <link>https://example.com/</link>
  <item><title>Linkless</title><guid>linkless</guid><description>No link to follow</description></item>
</channel></rss>`;

/** Replace `fetch` for the duration of `body`, then always restore it. */
async function withStubbedFetch(
  impl: (url: string) => Response,
  body: () => Promise<void>,
): Promise<void> {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request) =>
    Promise.resolve(
      impl(
        typeof input === "string"
          ? input
          : input instanceof URL
          ? input.href
          : input.url,
      ),
    )) as typeof globalThis.fetch;
  try {
    await body();
  } finally {
    globalThis.fetch = original;
  }
}

const PUBLIC_DNS = () => Promise.resolve(["93.184.216.34"]);

const get = (
  query = "",
  options?: HandleRequestOptions,
): Promise<Response> =>
  handleRequest(new Request(`http://localhost/${query}`), {
    resolveDns: PUBLIC_DNS,
    ...options,
  });

// The part of the policy every response carries, whatever the body is: a page, the feed, or the plain-text
// method rejection (full-rss-cl4). Asserted separately from the content type so each response can say what
// its own body is without restating the invariant.
const assertHardenedHeaders = (res: Response): void => {
  assertEqual(
    res.headers.get("x-content-type-options"),
    "nosniff",
    "MIME sniffing disabled",
  );
  assertEqual(res.headers.get("x-frame-options"), "DENY", "framing disabled");
  assertEqual(
    res.headers.get("referrer-policy"),
    "no-referrer",
    "no referrer leakage",
  );
};

const assertHtmlHeaders = (res: Response): void => {
  assertEqual(
    res.headers.get("content-type"),
    "text/html; charset=utf-8",
    "HTML content type",
  );
  assertEqual(
    res.headers.get("content-security-policy"),
    "default-src 'none'; style-src 'unsafe-inline'; script-src 'self'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
    "restrictive CSP with working local form, inline style, and same-origin script",
  );
  assertHardenedHeaders(res);
};

test("a non-GET request is refused with 405", async () => {
  const res = await handleRequest(
    new Request("http://localhost/", { method: "POST" }),
  );
  assertEqual(res.status, 405, "status");
  assertEqual(await res.text(), "Method not allowed", "body");
  // The rejection is a line of text, not a page, so it names its own content type - and, because it still
  // leaves this origin, it carries the same hardened policy as every other response (full-rss-cl4).
  assertEqual(
    res.headers.get("content-type"),
    "text/plain; charset=utf-8",
    "plain-text content type",
  );
  assertIncludes(
    res.headers.get("content-security-policy") ?? "",
    "default-src 'none'",
    "the rejection carries the CSP too",
  );
  assertHardenedHeaders(res);
});

test("no url renders the index page", async () => {
  const res = await get();
  assertEqual(res.status, 200, "status");
  assertHtmlHeaders(res);
  assertIncludes(
    await res.text(),
    '<form action="/" toolname="expand-rss-feed"',
    "the native GET form advertises its WebMCP tool",
  );
});

test("an unusable url is refused with 400 and the warning page", async () => {
  const res = await get("?url=not-a-url");
  assertEqual(res.status, 400, "status");
  assertHtmlHeaders(res);
  assertIncludes(
    await res.text(),
    '<p class="warning">Invalid URL parameter.',
    "the warning message",
  );
});

test("a url aimed at a private or local target is refused with 403", async () => {
  // The first-order SSRF: ?url= used to be fetched with a syntax check only. The guard refuses such
  // targets before any fetch (no stub needed - nothing may be fetched at all), and the boundary answer
  // is its own status so a requester can tell a typo (400) from a refused target (403).
  for (
    const url of [
      "http://127.0.0.1:8000/inside",
      "http://169.254.169.254/latest/meta-data/",
      "http://192.168.1.10/feed.xml",
      "https://localhost/feed.xml",
    ]
  ) {
    const res = await get(`?url=${encodeURIComponent(url)}`);
    assertEqual(res.status, 403, `status for ${url}`);
    assertHtmlHeaders(res);
    assertIncludes(
      await res.text(),
      "only public http(s) addresses are supported",
      "the warning message",
    );
  }
});

test("an IP literal is refused when the service cannot resolve its own addresses", async () => {
  // The wiring half of full-rss-pxq: egress.ts refuses an IP literal when `selfAddresses` is null. Passing a
  // failing DNS resolver models a deployment whose own lookup fails and must pass null rather than an empty
  // array - otherwise the literal guard is silently absent in exactly the deployments that need it. Nothing
  // may be fetched: the refusal happens while parsing the target.
  let fetches = 0;
  await withStubbedFetch(
    () => {
      fetches++;
      return new Response("unexpected", { status: 200 });
    },
    async () => {
      const res = await get("?url=http%3A%2F%2F93.184.216.34%2Ffeed.xml", {
        resolveDns: () => Promise.reject(new Error("DNS unavailable")),
      });
      assertEqual(res.status, 403, "status");
      assertHtmlHeaders(res);
      assertIncludes(
        await res.text(),
        "only public http(s) addresses are supported",
        "the refusal reaches the requester as a blocked target",
      );
      assertEqual(fetches, 0, "the literal was never fetched");
    },
  );
});

test("a url naming this service's own origin is refused with 403 and never fetched", async () => {
  // The first-order amplification: the requester asks this service to expand this service (full-rss-qxz). With
  // no FULL_RSS_SELF_HOSTS configured this suite runs the development fallback, where the origin that arrived
  // with the request is what the guard is given (see the Host-header test below for why a deployment must set
  // it).
  let fetches = 0;
  await withStubbedFetch(
    () => {
      fetches++;
      return new Response("unexpected", { status: 200 });
    },
    async () => {
      // The root-anchored (FQDN) spelling of the same host is the same service (full-rss-pbz).
      for (
        const self of [
          "https://service.test/?url=https%3A%2F%2Fevil.test%2Ffeed.xml",
          "https://service.test./?url=https%3A%2F%2Fevil.test%2Ffeed.xml",
        ]
      ) {
        const res = await handleRequest(
          new Request(`https://service.test/?url=${encodeURIComponent(self)}`),
          { resolveDns: PUBLIC_DNS },
        );
        assertEqual(res.status, 403, `status for ${self}`);
        assertHtmlHeaders(res);
        assertIncludes(
          await res.text(),
          "and not this service itself",
          "the warning names self-reference",
        );
      }
      assertEqual(fetches, 0, "the service did not fetch itself");
    },
  );
});

const envMap = process.env as Record<string, string | undefined>;

test("a malformed FULL_RSS_SELF_HOSTS fails the boot check, not the first request", () => {
  // Regression (full-rss-7mo): the configuration was parsed lazily, so a typo produced a healthy-looking
  // deployment that refused every expansion with a 500. `validateSelfHostsConfig()` validates strictly and
  // fails loudly before handling any traffic.
  const previous = envMap.FULL_RSS_SELF_HOSTS;
  try {
    envMap.FULL_RSS_SELF_HOSTS = "https://service.test@attacker.test";
    let threw = false;
    try {
      validateSelfHostsConfig();
    } catch {
      threw = true;
    }
    assert(threw, "a credentialed entry fails the boot check");

    // And it must throw on EVERY read, not only the first: caching the raw value before parsing meant the
    // second call matched the cache and returned the previous (empty) origins, so the process would carry on
    // with "no configured hosts" and fall back to the client's Host header (full-rss-4rs).
    let threwAgain = false;
    try {
      validateSelfHostsConfig();
    } catch {
      threwAgain = true;
    }
    assert(
      threwAgain,
      "a malformed value throws on every read, not just the first",
    );

    envMap.FULL_RSS_SELF_HOSTS = "service.test,www.service.test";
    assertEqual(
      validateSelfHostsConfig().length,
      2,
      "a valid configuration passes the boot check",
    );

    delete envMap.FULL_RSS_SELF_HOSTS;
    assertEqual(
      validateSelfHostsConfig().length,
      0,
      "an unset configuration is not an error (the development fallback)",
    );
  } finally {
    if (previous === undefined) delete envMap.FULL_RSS_SELF_HOSTS;
    else envMap.FULL_RSS_SELF_HOSTS = previous;
  }
});

test("the client's Host header cannot decide what counts as this service", async () => {
  // Regression (full-rss-647). `req.url` is built from the client's Host header (an absolute-form request line
  // overrides it), so the guard used to compare against the ATTACKER's host: `Host: attacker.example` plus an
  // item pointing at the service's real host reopened the amplification loop, and no address check could see
  // it. Configuration is the only trustworthy statement of identity.
  const previous = envMap.FULL_RSS_SELF_HOSTS;
  envMap.FULL_RSS_SELF_HOSTS = "service.test";
  let fetches = 0;
  try {
    await withStubbedFetch(
      () => {
        fetches++;
        return new Response(FEED, { status: 200 });
      },
      async () => {
        // The spoofed Host, verbatim from the finding: the request URL says attacker.example, the target is
        // the real service.
        const spoofed = await handleRequest(
          new Request(
            `http://attacker.example/?url=${
              encodeURIComponent(
                `https://service.test/?url=${
                  encodeURIComponent("https://evil.test/feed.xml")
                }`,
              )
            }`,
          ),
          { resolveDns: PUBLIC_DNS },
        );
        assertEqual(
          spoofed.status,
          403,
          "the spoofed Host does not get to define us",
        );
        assertIncludes(
          await spoofed.text(),
          "and not this service itself",
          "the warning names self-reference",
        );
        assertEqual(fetches, 0, "the service did not fetch itself");

        // The converse matters as much: a request that ARRIVES on a foreign Host is not this service, so a
        // target on that foreign host is an ordinary feed and is not refused as self-reference.
        const foreign = await handleRequest(
          new Request(
            `http://attacker.example/?url=${
              encodeURIComponent("https://evil.test/feed.xml")
            }`,
          ),
          { resolveDns: PUBLIC_DNS },
        );
        assertEqual(
          foreign.status,
          200,
          "a foreign-host request still expands ordinary feeds",
        );
        assertEqual(fetches, 1, "the ordinary feed was fetched once");
      },
    );
  } finally {
    if (previous === undefined) delete envMap.FULL_RSS_SELF_HOSTS;
    else envMap.FULL_RSS_SELF_HOSTS = previous;
  }
});

test("a feed that redirects back to this service is refused with 403", async () => {
  // Redirect hops get the same policy as the first request, so a public feed that 302s back at us cannot
  // start the loop from the other end.
  await withStubbedFetch(
    () =>
      new Response("", {
        status: 302,
        headers: {
          location: "https://service.test/?url=https%3A%2F%2Fevil.test%2F",
        },
      }),
    async () => {
      const res = await handleRequest(
        new Request(
          "https://service.test/?url=" +
            encodeURIComponent("https://example.com/feed.xml"),
        ),
        { resolveDns: PUBLIC_DNS },
      );
      assertEqual(res.status, 403, "status");
      assertIncludes(
        await res.text(),
        "redirected to a URL that cannot be fetched",
        "the warning message",
      );
    },
  );
});

test("a feed that redirects to a private target is refused with 403", async () => {
  await withStubbedFetch(
    () =>
      new Response("", {
        status: 302,
        headers: { location: "http://10.0.0.5/admin" },
      }),
    async () => {
      const res = await get("?url=https://example.com/feed.xml");
      assertEqual(res.status, 403, "status");
      assertHtmlHeaders(res);
      assertIncludes(
        await res.text(),
        "redirected to a URL that cannot be fetched",
        "the warning message",
      );
    },
  );
});

test("the aggregate request deadline aborts the upstream fetch and returns 504", async () => {
  const original = globalThis.fetch;
  let aborted = false;
  globalThis.fetch =
    ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("Aborted", "AbortError"));
        }, { once: true });
      })) as typeof globalThis.fetch;
  try {
    const res = await handleRequest(
      new Request("http://localhost/?url=https://example.com/feed.xml"),
      { requestTimeoutMs: 20, resolveDns: PUBLIC_DNS },
    );
    assertEqual(res.status, 504, "deadline status");
    assertHtmlHeaders(res);
    const html = await res.text();
    assertIncludes(
      html,
      '<p class="warning">This feed took too long',
      "timeout warning",
    );
    assertIncludes(
      html,
      '<form action="/" toolname="expand-rss-feed"',
      "retry form",
    );
    assertEqual(aborted, true, "outbound fetch was aborted");
  } finally {
    globalThis.fetch = original;
  }
});

test("a feed that cannot be fetched is a 500 with the warning page", async () => {
  await withStubbedFetch(
    () => new Response("gone", { status: 404 }),
    async () => {
      const res = await get("?url=https://example.com/feed.xml");
      assertEqual(res.status, 500, "status");
      assertHtmlHeaders(res);
      assertIncludes(
        await res.text(),
        "There was an error fetching the feed",
        "the warning message",
      );
    },
  );
});

test("a non-ok feed response's body is cancelled before the 500 is returned", async () => {
  // tm-unreleased-upstream-body: an unconsumed body pins the upstream connection in the fetch pool
  // until GC, so a run of failing upstreams holds sockets for responses nobody reads. The stub's
  // stream cancel callback is the only observable of 'the body was released', so that is the assert.
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode("gone"));
    },
    cancel() {
      cancelled = true;
    },
  });
  await withStubbedFetch(
    () => new Response(body, { status: 404 }),
    async () => {
      const res = await get("?url=https://example.com/feed.xml");
      assertEqual(res.status, 500, "the client still gets the warning page");
      await res.text();
    },
  );
  assert(cancelled, "the upstream body was cancelled, not left for GC");
});

test("feed URL and fetch-error logs redact query credentials", async () => {
  const log = console.log;
  const error = console.error;
  const lines: string[] = [];
  console.log = (...parts) => lines.push(parts.join(" "));
  console.error = (...parts) => lines.push(parts.join(" "));
  try {
    const secret = "feed-secret-123";
    await withStubbedFetch(
      () => {
        throw new Error(
          `upstream failed https://example.com/feed?q=a b&token=${secret}`,
        );
      },
      async () => {
        const url = `https://example.com/feed?q=a b&api_key=${secret}`;
        const res = await get(`?url=${encodeURIComponent(url)}`);
        assertEqual(res.status, 500, "fetch error status");
      },
    );
    assertIncludes(lines.join("\n"), "?[redacted]", "query removed from logs");
    if (lines.join("\n").includes(secret)) {
      throw new Error("feed secret leaked to logs");
    }
  } finally {
    console.log = log;
    console.error = error;
  }
});

test("a parse error is logged as one sanitized line", async () => {
  const error = console.error;
  const lines: string[] = [];
  console.error = (...parts) => lines.push(parts.join(" "));
  try {
    await withStubbedFetch(
      () =>
        new Response(
          "not an XML feed\r\nEVIL: forged line ?token=parse-secret-123",
        ),
      async () => {
        const res = await get("?url=https://example.com/feed.xml");
        assertEqual(res.status, 500, "parse error status");
        assertHtmlHeaders(res);
      },
    );
    assertIncludes(
      lines.join("\n"),
      "Failed to parse feed or item:",
      "parse error logged",
    );
    if (lines.join("\n").includes("parse-secret-123")) {
      throw new Error("parse secret leaked to logs");
    }
    assertEqual(lines.length, 1, "parse error occupies one log line");
  } finally {
    console.error = error;
  }
});

test("article enrichment errors do not log article query credentials", async () => {
  const error = console.error;
  const lines: string[] = [];
  console.error = (...parts) => lines.push(parts.join(" "));
  try {
    await withStubbedFetch(
      () =>
        new Response(FEED.replace(
          "https://example.com/first",
          "https://example.com/first?q=a b&amp;token=article-secret-123",
        )),
      async () => {
        const res = await get("?url=https://example.com/feed.xml");
        assertEqual(
          res.status,
          200,
          "feed survives article enrichment failure",
        );
      },
    );
    assertIncludes(lines.join("\n"), "?[redacted]", "article query removed");
    if (lines.join("\n").includes("article-secret-123")) {
      throw new Error("article secret leaked to logs");
    }
  } finally {
    console.error = error;
  }
});

test("a valid feed comes back as RSS 2.0 with every item", async () => {
  await withStubbedFetch(
    () => new Response(FEED_WITHOUT_LINKS, { status: 200 }),
    async () => {
      const res = await get("?url=https://example.com/feed.xml");
      assertEqual(res.status, 200, "status");
      assertEqual(
        res.headers.get("content-type"),
        "application/rss+xml",
        "content type",
      );
      assertEqual(
        res.headers.get("content-security-policy"),
        "default-src 'none'; frame-ancestors 'none'",
        "the RSS document is not a script, style or frame context",
      );
      assertEqual(
        res.headers.get("x-content-type-options"),
        "nosniff",
        "MIME sniffing disabled on the feed",
      );
      assertEqual(
        res.headers.get("x-frame-options"),
        "DENY",
        "the feed cannot frame this service",
      );
      assertEqual(
        res.headers.get("referrer-policy"),
        "no-referrer",
        "no referrer leakage from the feed",
      );
      const xml = await res.text();
      assertIncludes(xml, "<title>No Links</title>", "the channel title");
      assertIncludes(xml, "<title>Linkless</title>", "the item");
    },
  );
});

test("an article that cannot be enriched does not remove its item from the feed", async () => {
  await withStubbedFetch(
    (url) =>
      new Response(url.includes("feed.xml") ? FEED : "not an article", {
        status: 200,
      }),
    async () => {
      // `handleRequest` must not reject even though enriching each article needs KV and a second fetch.
      const res = await get("?url=https://example.com/feed.xml");
      assertEqual(res.status, 200, "status");
      const xml = await res.text();
      assertIncludes(
        xml,
        "<title>Routing Fixture</title>",
        "the channel title",
      );
      assertIncludes(xml, "<title>First</title>", "the first item");
      assertIncludes(xml, "<title>Second</title>", "the second item");
      assertIncludes(
        xml,
        "<link>https://example.com/first</link>",
        "the first item's link",
      );
    },
  );
});

test("supports HEAD, ETag, and 304 Not Modified on feed responses", async () => {
  await withStubbedFetch(
    () => new Response(FEED_WITHOUT_LINKS, { status: 200 }),
    async () => {
      const first = await get("?url=https://example.com/feed.xml");
      assertEqual(first.status, 200, "initial GET status");
      const etag = first.headers.get("etag");
      assert(Boolean(etag), "feed carries an ETag header");

      const head = await handleRequest(
        new Request("http://localhost/?url=https://example.com/feed.xml", {
          method: "HEAD",
        }),
        { resolveDns: PUBLIC_DNS },
      );
      assertEqual(head.status, 200, "HEAD status");
      assertEqual(await head.text(), "", "HEAD returns empty body");
      assertEqual(head.headers.get("etag"), etag, "HEAD carries identical ETag");

      const notMod = await handleRequest(
        new Request("http://localhost/?url=https://example.com/feed.xml", {
          headers: { "if-none-match": etag! },
        }),
        { resolveDns: PUBLIC_DNS },
      );
      assertEqual(notMod.status, 304, "matching If-None-Match returns 304");
      assertEqual(await notMod.text(), "", "304 returns empty body");
      assertHardenedHeaders(notMod);
    },
  );
});

test("supports multi-format output: atom, json (JSON Feed 1.1), and md", async () => {
  await withStubbedFetch(
    () => new Response(FEED_WITHOUT_LINKS, { status: 200 }),
    async () => {
      const atomRes = await get("?url=https://example.com/feed.xml&format=atom");
      assertEqual(atomRes.status, 200, "atom status");
      assertIncludes(
        atomRes.headers.get("content-type") ?? "",
        "application/atom+xml",
        "atom content-type",
      );
      assertIncludes(await atomRes.text(), '<feed xmlns="http://www.w3.org/2005/Atom">');

      const jsonRes = await get("?url=https://example.com/feed.xml&format=json");
      assertEqual(jsonRes.status, 200, "json status");
      assertIncludes(
        jsonRes.headers.get("content-type") ?? "",
        "application/feed+json",
        "json feed content-type",
      );
      const parsed = JSON.parse(await jsonRes.text());
      assertEqual(parsed.version, "https://jsonfeed.org/version/1.1", "json feed version");
      assertEqual(parsed.title, "No Links", "json feed title");
      assertEqual(parsed.items.length, 1, "json feed item count");

      const mdRes = await get("?url=https://example.com/feed.xml&format=md");
      assertEqual(mdRes.status, 200, "md status");
      assertIncludes(
        mdRes.headers.get("content-type") ?? "",
        "text/markdown",
        "markdown content-type",
      );
      assertIncludes(await mdRes.text(), "# No Links");
    },
  );
});

test("auto-discovers feed from a website homepage URL on / and /preview", async () => {
  const siteHtml = `<!doctype html><html><head><title>Site</title>
    <link rel="alternate" type="application/rss+xml" title="Site RSS" href="/rss.xml">
  </head><body><h1>Welcome</h1></body></html>`;
  await withStubbedFetch(
    (url) => {
      if (url === "https://example.com/") {
        return new Response(siteHtml, {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (url === "https://example.com/rss.xml") {
        return new Response(FEED_WITHOUT_LINKS, {
          status: 200,
          headers: { "content-type": "application/rss+xml" },
        });
      }
      return new Response("not found", { status: 404 });
    },
    async () => {
      const feedRes = await get("?url=https://example.com/");
      assertEqual(feedRes.status, 200, "auto-discovered feed returns 200");
      assertEqual(
        feedRes.headers.get("content-type"),
        "application/rss+xml",
        "auto-discovered content-type",
      );
      assertIncludes(await feedRes.text(), "<title>No Links</title>");

      const previewRes = await handleRequest(
        new Request("http://localhost/preview?url=https://example.com/"),
        { resolveDns: PUBLIC_DNS },
      );
      assertEqual(previewRes.status, 200, "preview status");
      assertIncludes(
        previewRes.headers.get("content-security-policy") ?? "",
        "img-src https: http:",
        "preview allows sanitized publisher images",
      );
      const previewHtml = await previewRes.text();
      assertIncludes(previewHtml, "Auto-discovered feed");
      assertIncludes(previewHtml, "No Links");
    },
  );
});

test("serves /app.js, /opml GET & POST, and enforces rate limits with 429", async () => {
  const jsRes = await handleRequest(new Request("http://localhost/app.js"));
  assertEqual(jsRes.status, 200, "/app.js status");
  assertIncludes(jsRes.headers.get("content-type") ?? "", "text/javascript");
  assertHardenedHeaders(jsRes);

  const opmlGet = await handleRequest(new Request("http://localhost/opml"));
  assertEqual(opmlGet.status, 200, "GET /opml status");
  assertHtmlHeaders(opmlGet);

  const sampleOpml = `<?xml version="1.0"?><opml version="2.0"><body><outline text="Blog" xmlUrl="https://example.com/feed.xml"/></body></opml>`;
  const opmlPost = await handleRequest(
    new Request("http://localhost/opml", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ opml: sampleOpml, format: "json" }).toString(),
    }),
    { selfHosts: "fullrss.dev" },
  );
  assertEqual(opmlPost.status, 200, "POST /opml status");
  assertIncludes(
    await opmlPost.text(),
    "https://fullrss.dev/?url=https%3A%2F%2Fexample.com%2Ffeed.xml&amp;format=json",
    "OPML xmlUrl rewritten with trusted service origin",
  );

  const limited = await get("?url=https://example.com/feed.xml", {
    rateLimiter: { limit: () => Promise.resolve({ success: false }) },
  });
  assertEqual(limited.status, 429, "rate limiter returns 429");
  assertEqual(limited.headers.get("retry-after"), "60", "retry-after header");
  assertHardenedHeaders(limited);
});
