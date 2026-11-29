// tests/integration/worker-entry.test.ts — the entrypoint's import promise: importing it is side-effect free.
//
// `worker.ts` is the Cloudflare Workers entrypoint, and it must not perform network I/O, touch KV, or
// generate startup-time randomness when imported. Every domain module stays cleanly importable in tests
// without side effects.
import { test } from "vitest";
import { assert, assertEqual } from "../asserts.ts";

test("importing the Worker entrypoint performs no I/O and exposes the fetch handler", async () => {
  const originalFetch = globalThis.fetch;
  let fetched = 0;
  globalThis.fetch = (() => {
    fetched++;
    return Promise.reject(new Error("unexpected fetch at import time"));
  }) as typeof globalThis.fetch;
  try {
    const entry = await import("../../worker.ts");
    assertEqual(fetched, 0, "importing worker.ts triggers no outbound fetch");
    assert(
      typeof entry.default?.fetch === "function",
      "default export provides a Worker fetch handler",
    );
    assert(
      typeof entry.createKvArticleCache === "function",
      "createKvArticleCache adapter is exported",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
