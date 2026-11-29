// tests/unit/mcp.test.ts — Streamable HTTP MCP endpoint (`mcp.ts`).
import { test } from "vitest";
import { assert, assertEqual, assertIncludes } from "../asserts.ts";
import { handleMcpRequest, type McpContext } from "../../mcp.ts";

const PUBLIC_DNS = () => Promise.resolve(["93.184.216.34"]);

const makeCtx = (): McpContext => ({
  signal: new AbortController().signal,
  egressOptions: {
    resolveDns: PUBLIC_DNS,
    selfOrigins: ["https://fullrss.dev"],
  },
  serviceOrigin: "https://fullrss.dev",
});

const postRpc = (body: unknown, ctx = makeCtx()): Promise<Response> =>
  handleMcpRequest(
    new Request("https://fullrss.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: typeof body === "string" ? body : JSON.stringify(body),
    }),
    ctx,
  );

test("GET /mcp returns discovery metadata with hardened headers", async () => {
  const res = await handleMcpRequest(
    new Request("https://fullrss.dev/mcp"),
    makeCtx(),
  );
  assertEqual(res.status, 200, "GET /mcp status");
  assertEqual(res.headers.get("x-content-type-options"), "nosniff", "nosniff");
  assertEqual(res.headers.get("x-frame-options"), "DENY", "frame deny");
  const json = await res.json() as { name: string; tools: { name: string }[] };
  assertEqual(json.name, "fullrss.dev", "server name");
  assertEqual(json.tools.length, 3, "three tools listed");
});

test("POST /mcp handles initialize, notifications/initialized, ping, and tools/list", async () => {
  const initRes = await postRpc({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-03-26" },
  });
  assertEqual(initRes.status, 200, "initialize status");
  const initJson = await initRes.json() as {
    result: { serverInfo: { name: string } };
  };
  assertEqual(initJson.result.serverInfo.name, "fullrss.dev", "serverInfo name");

  const notifRes = await postRpc({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  assertEqual(notifRes.status, 202, "notification accepted");

  const pingRes = await postRpc({ jsonrpc: "2.0", id: 2, method: "ping" });
  assertEqual(pingRes.status, 200, "ping status");

  const listRes = await postRpc({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/list",
  });
  const listJson = await listRes.json() as {
    result: { tools: { name: string }[] };
  };
  const names = listJson.result.tools.map((t) => t.name);
  assert(names.includes("discover_feeds"), "exposes discover_feeds");
  assert(names.includes("expand_feed"), "exposes expand_feed");
  assert(names.includes("extract_article"), "exposes extract_article");
});

test("POST /mcp tools/call enforces SSRF blocking on private and self URLs", async () => {
  for (const tool of ["discover_feeds", "expand_feed", "extract_article"]) {
    const res = await postRpc({
      jsonrpc: "2.0",
      id: 10,
      method: "tools/call",
      params: {
        name: tool,
        arguments: { url: "http://169.254.169.254/latest/meta-data/" },
      },
    });
    assertEqual(res.status, 200, `${tool} rpc status`);
    const json = await res.json() as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    assertEqual(json.result.isError, true, `${tool} returns tool error`);
    assertIncludes(json.result.content[0].text, "Blocked URL");
  }
});

test("POST /mcp tools/call extract_article returns clean Markdown", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (() =>
    Promise.resolve(
      new Response(
        '<!doctype html><html><head><title>MCP Test</title></head><body><article><h1>MCP Test</h1><p>Clean body text for agents with <a href="/docs">a link</a>.</p></article></body></html>',
        { status: 200, headers: { "content-type": "text/html" } },
      ),
    )) as typeof globalThis.fetch;
  try {
    const res = await postRpc({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "extract_article",
        arguments: { url: "https://example.com/post" },
      },
    });
    const json = await res.json() as {
      result: { isError?: boolean; content: { text: string }[] };
    };
    assertEqual(json.result.isError, undefined, "succeeds without error");
    assertIncludes(
      json.result.content[0].text,
      "[a link](https://example.com/docs)",
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("POST /mcp rejects malformed JSON with JSON-RPC parse error", async () => {
  const res = await postRpc("{not valid json");
  assertEqual(res.status, 400, "parse error HTTP status");
  const json = await res.json() as { error: { code: number } };
  assertEqual(json.error.code, -32700, "JSON-RPC parse error code");
});
