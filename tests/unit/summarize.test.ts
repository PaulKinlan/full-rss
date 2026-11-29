// tests/unit/summarize.test.ts — optional AI TL;DR summary generation & KV caching (`summarize.ts`).
import { test } from "vitest";
import {
  assert,
  assertEqual,
  assertExcludes,
  assertIncludes,
} from "../asserts.ts";
import type { ArticleCache } from "../../content.ts";
import { type AiTextGenerator, summarizeArticle } from "../../summarize.ts";

const LONG_MARKDOWN = "# Deep Dive\n\n" +
  "Cloudflare Workers executes JavaScript at the network edge close to users with low cold-start latency. ".repeat(
    20,
  );

test("summarizeArticle generates sanitized bullets, caches in KV, and serves cached HIT without re-running AI", async () => {
  let calls = 0;
  const summarizer: AiTextGenerator = {
    generateSummary: async () => {
      calls++;
      return "- Runs JavaScript at the edge <script>alert(1)</script>.\n- Achieves low cold-start latency.\n- Ignores extra bullets.\n- Fourth bullet dropped.";
    },
  };
  const map = new Map<string, Uint8Array<ArrayBuffer>>();
  const store: ArticleCache = {
    getBytes: (k) => Promise.resolve(map.get(k) ?? null),
    putBytes: (k, v) => {
      map.set(k, v);
      return Promise.resolve();
    },
  };

  const first = await summarizeArticle("Deep Dive", LONG_MARKDOWN, {
    summarizer,
    store,
  });
  assert(first != null, "summary returned on miss");
  if (first == null) throw new Error("unreachable");
  assertEqual(first.cacheStatus, "MISS", "first call misses KV");
  assertEqual(calls, 1, "AI called once");
  assertIncludes(first.html, "<strong>TL;DR</strong>", "TL;DR heading");
  assertIncludes(first.html, "Runs JavaScript at the edge", "first bullet");
  assertExcludes(first.html, "<script", "scripts sanitized out of model output");
  assertExcludes(first.html, "Fourth bullet dropped", "capped at 3 bullets");

  const second = await summarizeArticle("Deep Dive", LONG_MARKDOWN, {
    summarizer,
    store,
  });
  assert(second != null, "summary returned on hit");
  if (second == null) throw new Error("unreachable");
  assertEqual(second.cacheStatus, "HIT", "second call hits KV");
  assertEqual(calls, 1, "AI not invoked again on KV hit");
  assertEqual(second.html, first.html, "cached summary matches");
});

test("summarizeArticle skips short articles and degrades cleanly on AI failure", async () => {
  let called = false;
  const summarizer: AiTextGenerator = {
    generateSummary: async () => {
      called = true;
      throw new Error("AI quota exceeded");
    },
  };

  const shortResult = await summarizeArticle("Short", "Just a short note.", {
    summarizer,
  });
  assertEqual(shortResult, null, "short article skipped");
  assertEqual(called, false, "AI not invoked for short article");

  const originalError = console.error;
  console.error = () => {};
  try {
    const failedResult = await summarizeArticle("Deep Dive", LONG_MARKDOWN, {
      summarizer,
    });
    assertEqual(failedResult, null, "AI error returns null instead of throwing");
    assertEqual(called, true, "AI was attempted");
  } finally {
    console.error = originalError;
  }
});
