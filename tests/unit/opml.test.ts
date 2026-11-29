// tests/unit/opml.test.ts — pure XML OPML parser and bulk rewriter.
import { test } from "vitest";
import {
  assertEqual,
  assertExcludes,
  assertIncludes,
} from "../asserts.ts";
import {
  buildExpandedFeedUrl,
  parseOpml,
  rewriteOpml,
} from "../../opml.ts";

const SAMPLE_OPML = `<?xml version="1.0" encoding="UTF-8"?>
<opml version="2.0">
  <head><title>My Subscriptions</title></head>
  <body>
    <outline text="Tech" title="Tech">
      <outline text="Paul Kinlan" title="Paul Kinlan" type="rss" xmlUrl="https://paul.kinlan.me/index.xml" htmlUrl="https://paul.kinlan.me/"/>
      <outline text="Already Wrapped" type="rss" xmlUrl="https://fullrss.dev/?url=https%3A%2F%2Fexample.com%2Ffeed.xml"/>
    </outline>
    <outline text="News" type="rss" xmlUrl="https://news.example/rss.xml"/>
    <outline text="Hostile" type="rss" xmlUrl="javascript:alert(1)"/>
  </body>
</opml>`;

test("buildExpandedFeedUrl encodes non-default options concisely", () => {
  assertEqual(
    buildExpandedFeedUrl("https://fullrss.dev", "https://example.com/rss.xml"),
    "https://fullrss.dev/?url=https%3A%2F%2Fexample.com%2Frss.xml",
    "default url omits default params",
  );
  assertEqual(
    buildExpandedFeedUrl("https://fullrss.dev/", "https://example.com/rss.xml", {
      format: "json",
      images: false,
      links: false,
      limit: 5,
      mode: "full",
    }),
    "https://fullrss.dev/?url=https%3A%2F%2Fexample.com%2Frss.xml&format=json&images=0&links=0&limit=5&mode=full",
    "custom options encoded cleanly",
  );
});

test("parseOpml extracts valid http(s) feeds with folder names and marks already-wrapped entries", () => {
  const entries = parseOpml(SAMPLE_OPML, "https://fullrss.dev");
  assertEqual(entries.length, 3, "skips javascript: entry, keeps 3 http(s) feeds");
  assertEqual(entries[0].title, "Paul Kinlan", "entry title");
  assertEqual(entries[0].folder, "Tech", "parent folder name");
  assertEqual(entries[0].alreadyWrapped, false, "unwrapped entry");
  assertEqual(entries[1].alreadyWrapped, true, "detects already-wrapped fullrss.dev URL");
  assertEqual(entries[2].folder, undefined, "top-level entry has no folder");
});

test("rewriteOpml wraps selected feeds without double-wrapping existing fullrss.dev URLs", () => {
  const result = rewriteOpml(SAMPLE_OPML, {
    serviceOrigin: "https://fullrss.dev",
    format: "atom",
    images: false,
  });
  assertEqual(result.totalFeeds, 3, "total valid feeds");
  assertEqual(result.wrappedCount, 2, "wraps the two unwrapped feeds");
  assertEqual(result.skippedCount, 2, "skips already-wrapped + hostile scheme");
  assertIncludes(
    result.xml,
    "https://fullrss.dev/?url=https%3A%2F%2Fpaul.kinlan.me%2Findex.xml&amp;format=atom&amp;images=0",
  );
  assertIncludes(
    result.xml,
    "https://fullrss.dev/?url=https%3A%2F%2Fnews.example%2Frss.xml&amp;format=atom&amp;images=0",
  );
  assertExcludes(
    result.xml,
    "fullrss.dev%2F%3Furl",
    "never double-wraps fullrss.dev feeds",
  );
});

test("rewriteOpml respects explicit selectedUrls subset", () => {
  const result = rewriteOpml(SAMPLE_OPML, {
    serviceOrigin: "https://fullrss.dev",
    selectedUrls: new Set(["https://news.example/rss.xml"]),
  });
  assertEqual(result.wrappedCount, 1, "only selected feed wrapped");
  assertIncludes(result.xml, 'xmlUrl="https://paul.kinlan.me/index.xml"');
  assertIncludes(
    result.xml,
    'xmlUrl="https://fullrss.dev/?url=https%3A%2F%2Fnews.example%2Frss.xml"',
  );
});

test("parseOpml rejects non-OPML input", () => {
  let threw = false;
  try {
    parseOpml("<html><body>not opml</body></html>");
  } catch {
    threw = true;
  }
  assertEqual(threw, true, "non-OPML throws");
});
