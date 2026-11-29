// tests/unit/discover.test.ts — HTML website -> RSS / Atom / JSON Feed autodiscovery.
import { test } from "vitest";
import {
  assert,
  assertEqual,
  assertIncludes,
  assertRejects,
} from "../asserts.ts";
import {
  discoverFeeds,
  discoverFeedsFromHtml,
  looksLikeHtml,
} from "../../discover.ts";

const PUBLIC_DNS = { resolveDns: () => Promise.resolve(["93.184.216.34"]) };

test("looksLikeHtml distinguishes HTML pages from RSS/Atom XML", () => {
  assertEqual(looksLikeHtml("text/html; charset=utf-8", "<html>"), true, "text/html");
  assertEqual(looksLikeHtml("application/rss+xml", "<rss>"), false, "rss xml");
  assertEqual(looksLikeHtml("application/atom+xml", "<feed>"), false, "atom xml");
  assertEqual(looksLikeHtml("", "<!DOCTYPE html><html></html>"), true, "html doctype");
  assertEqual(looksLikeHtml("", '<?xml version="1.0"?><rss></rss>'), false, "xml decl");
});

test("discoverFeedsFromHtml resolves, deduplicates, and prioritizes RSS > Atom > JSON feeds", () => {
  const html = `<!doctype html>
<html>
<head>
  <title>Paul's Blog</title>
  <link rel="alternate" type="application/feed+json" title="JSON Feed" href="/feed.json">
  <link rel="alternate" type="application/atom+xml" title="Atom Feed" href="/atom.xml">
  <link rel="alternate" type="application/rss+xml" title="Main RSS" href="/index.xml">
  <link rel="alternate" type="application/rss+xml" title="Duplicate RSS" href="https://example.com/index.xml">
  <link rel="alternate" type="application/rss+xml" title="Bad Scheme" href="javascript:alert(1)">
  <link rel="stylesheet" href="/style.css">
</head>
<body><h1>Hello</h1></body>
</html>`;

  const result = discoverFeedsFromHtml(html, "https://example.com/blog/");
  assertEqual(result.pageTitle, "Paul's Blog", "page title");
  assertEqual(result.feeds.length, 3, "three unique valid feeds");
  assertEqual(result.feeds[0].type, "rss", "RSS prioritized first");
  assertEqual(result.feeds[0].url, "https://example.com/index.xml", "rss url");
  assertEqual(result.feeds[1].type, "atom", "Atom second");
  assertEqual(result.feeds[1].url, "https://example.com/atom.xml", "atom url");
  assertEqual(result.feeds[2].type, "json", "JSON Feed third");
  assertEqual(result.feeds[2].url, "https://example.com/feed.json", "json url");
});

test("discoverFeedsFromHtml falls back to same-origin feed links when no <link rel=alternate> exists", () => {
  const html = `<!doctype html><html><head><title>Minimal</title></head><body>
    <a href="/feed.xml">Subscribe via RSS</a>
    <a href="https://other.example/feed.xml">Other site</a>
  </body></html>`;

  const result = discoverFeedsFromHtml(html, "https://example.com/");
  assertEqual(result.feeds.length, 1, "only same-origin feed link picked");
  assertEqual(result.feeds[0].url, "https://example.com/feed.xml", "resolved feed url");
});

test("discoverFeeds routes through egress.ts and blocks private/self URLs", async () => {
  await assertRejects(
    () => discoverFeeds("http://127.0.0.1/blog", PUBLIC_DNS),
    "Blocked URL",
    "private target refused before fetch",
  );
  await assertRejects(
    () =>
      discoverFeeds("https://fullrss.dev/", {
        ...PUBLIC_DNS,
        selfOrigins: ["https://fullrss.dev"],
      }),
    "this service's own address",
    "self host refused before fetch",
  );
});

test("discoverFeeds fetches HTML via guardedFetchWithUrl and returns discovered feeds", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(
        '<!doctype html><html><head><title>News</title><link rel="alternate" type="application/rss+xml" href="/rss.xml"></head><body></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      ),
    )) as typeof globalThis.fetch;
  try {
    const res = await discoverFeeds("https://news.example/", PUBLIC_DNS);
    assert(res.feeds.length === 1, "one feed discovered");
    assertIncludes(res.feeds[0].url, "https://news.example/rss.xml");
  } finally {
    globalThis.fetch = originalFetch;
  }
});
