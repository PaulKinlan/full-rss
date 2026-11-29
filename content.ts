/*
  content.ts - one article: fetch it, convert it to markdown, cache the compressed markdown in KV
  (Cloudflare KV in Workers, Deno KV in Deno Deploy).

  Nothing here knows about feeds or HTTP; the caller hands it a URL. Kept separate from feed.ts and
  server.ts so a change to the cache or the transform cannot collide with a change to the RSS output or the
  routing (full-rss-11b, the ADR full-rss-7d0).

  We never cache the source HTML: we cache the markdown we derived from it, gzipped.
*/

import crypto from "node:crypto";
import { load } from "cheerio";
import TurndownService from "turndown";
import { marked } from "marked";
import sanitizeHtml from "sanitize-html";
import {
  type FetchUrlOptions,
  guardedFetch,
  parseFetchableUrl,
  readCappedStream,
  readCappedText,
} from "./egress.ts";
import { sanitizeForLog } from "./log-sanitize.ts";

/** Article cache TTL in seconds (60s — matches Cloudflare KV's minimum expirationTtl). */
export const ARTICLE_CACHE_TTL_SECONDS = 60;

/** Structural subset of Deno.Kv used by Deno deployments and offline unit tests. */
export type LegacyKvStore = {
  get(key: readonly unknown[]): Promise<{ value: unknown }>;
  set(
    key: readonly unknown[],
    value: unknown,
    options?: { expireIn?: number },
  ): Promise<unknown>;
};

/** Platform-neutral binary article cache (backed by Cloudflare KV in Workers). */
export type ArticleCache = {
  getBytes(key: string): Promise<Uint8Array<ArrayBuffer> | null>;
  putBytes(
    key: string,
    value: Uint8Array<ArrayBuffer>,
    ttlSeconds: number,
  ): Promise<void>;
};

export type ContentStore = ArticleCache | LegacyKvStore;

export type FetchContentOptions = FetchUrlOptions & {
  /**
   * Optional request-scoped single-flight map. Cloudflare Workers passes a fresh Map per HTTP request so
   * duplicate article links within one feed coalesce without sharing I/O promises across Worker requests.
   */
  inFlight?: Map<string, Promise<string>>;
  /** Emit structured JSON logs (used in Cloudflare Workers Observability). */
  structuredLogs?: boolean;
};

type DenoKvRuntime = {
  openKv?: () => Promise<LegacyKvStore>;
};

// Deno KV is opened LAZILY, on first use. Importing this module (a test importing the transform, for
// instance) must not need KV permissions or a database handle; only serving and fetching do.
let db: LegacyKvStore | undefined;
const kv = async (): Promise<LegacyKvStore> => {
  if (db != null) return db;
  const open = (globalThis as { Deno?: DenoKvRuntime }).Deno?.openKv;
  if (typeof open !== "function") {
    throw new Error(
      "No article cache store configured and Deno.openKv is unavailable",
    );
  }
  db = await open();
  return db;
};

// The most article we will read, decompressed. An upstream that hands us a giant "article" is refused
// here rather than buffered into memory (full-rss-apm).
const MAX_ARTICLE_BYTES = 5 * 1024 * 1024;

// Exported so the Deno entrypoint can open the handle at boot and fail there, loudly, when KV is unavailable -
// rather than per article inside feed.ts's processFeed error handling, which would silently degrade every
// feed to summaries only.
export const openKv = (): Promise<LegacyKvStore> => kv();

export const sha256Hex = (value: string): string =>
  crypto.createHash("sha256").update(value).digest("hex");

const isArticleCache = (store: ContentStore): store is ArticleCache =>
  "getBytes" in store && typeof store.getBytes === "function";

const logInfo = (
  message: string,
  extra: Record<string, unknown>,
  structured: boolean | undefined,
): void => {
  if (structured) {
    console.log(JSON.stringify({ message: sanitizeForLog(message), ...extra }));
  } else {
    console.log(sanitizeForLog(message), ...Object.values(extra));
  }
};

const logError = (
  message: string,
  structured: boolean | undefined,
): void => {
  if (structured) {
    console.error(JSON.stringify({ message: sanitizeForLog(message) }));
  } else {
    console.error(sanitizeForLog(message));
  }
};

export const convertToMarkdown = (html: string): string => {
  const turndown = new TurndownService();
  const $ = load(html);

  const title = $("title").first().text();
  const bodyText = $("body").first().html();

  turndown.addRule("no-style", {
    filter: [
      "style",
      "script",
      "footer",
      "iframe",
      "head",
      "img",
      "input",
      "footer",
      "nav",
      "header",
    ],
    // These three rules are typed for what they receive: the two "drop this" rules ignore the node's
    // content entirely, and only the role filter needs the node. `node` is an Element here (a
    // role attribute lives on elements) and the link rule keeps the text, so its content is a string.
    replacement: () => "",
  });

  turndown.addRule("no-header", {
    // `node` is what the DOM implementation hands the rule, and this type-check has no DOM lib (turndown
    // ships no types either), so the one method the rule uses is typed directly instead of `any`.
    filter: (node: { getAttribute(name: string): string | null }) => {
      const role = node.getAttribute("role");

      return role == "banner" || role == "navigation";
    },
    replacement: () => "",
  });

  turndown.addRule("no-link", {
    filter: ["a"],
    replacement: (content: string) => content,
  });

  const markdown = turndown.turndown(bodyText ?? "");
  return `# ${title}\n\n${markdown}`;
};

/*
  Decompress a cached article and render it, under the SAME budget the fetch was given (full-rss-sc4): the cache
  holds gzip, and a cache entry is not trusted input - a few kilobytes of gzip can expand to gigabytes (a
  decompression bomb), so an unbounded `.text()` here would undo the fetch-side cap. `Response` is just the
  adapter that turns the cached bytes into a byte stream; nothing here touches the network.
*/
const renderArticle = async (
  content: Uint8Array<ArrayBuffer>,
): Promise<string> => {
  const newContent = await readCappedStream(
    new Response(content).body!.pipeThrough(new DecompressionStream("gzip")),
    MAX_ARTICLE_BYTES,
  );

  return sanitizeHtml(await marked.parse(newContent));
};

/*
  Concurrent expansions of the SAME article are one piece of work, not several. A feed that names one article
  twice, or two requests for the same cold feed arriving together, otherwise run the whole pipeline - the
  capped read, the cheerio+turndown conversion, the gzip, the KV write - once per caller, with every copy
  holding its own multi-megabyte buffers at the same instant (full-rss-ca7, the factory finding
  tm-no-singleflight-article-conversion).

  The key is what makes the work identical, not merely the URL: the article hash AND the egress policy the
  fetch runs under. `selfOrigins`/`selfAddresses` decide which redirect hops are allowed, and a deployment that
  has not set FULL_RSS_SELF_HOSTS derives its origin from the request's Host header (full-rss-647), so two
  callers with different policies must not share one fetch whose hops were checked against the other's.

  Entries are removed when the shared run settles (in `finally`), so the map holds exactly the expansions that
  are in flight: a failure is handed to the callers already waiting on it and is never remembered for the next
  one, and a completed article is found in the cache instead.
*/
const inFlightArticles = new Map<string, Promise<string>>();

/*
  A stable identity for a policy object, so it can take part in the key below. The egress policy is partly made
  of functions (`resolveDns`) and of per-caller objects (`store`), which have no useful spelling; a WeakMap gives
  each INSTANCE a number instead, so the same injected resolver or cache shared by two callers means "same
  policy" and two different ones do not. Weak, because a policy object is not something this module should keep
  alive.
*/
const policyIdentities = new WeakMap<object, number>();
let nextPolicyIdentity = 0;

const policyIdentity = (value: object | undefined): string => {
  if (value == null) return "default";
  let identity = policyIdentities.get(value);
  if (identity == null) {
    identity = ++nextPolicyIdentity;
    policyIdentities.set(value, identity);
  }
  return `${identity}`;
};

/*
  The egress policy an article was fetched under, as one comparable string: the self-origin/self-address
  configuration that decides which targets are this service, and the resolver instance that validates each
  redirect hop.

  It is part of BOTH identities this module keys on - the in-flight expansion (full-rss-515) and the cached
  article (full-rss-54i) - for one reason: what is shared here is not just bytes, it is the RESULT of a fetch
  whose redirect hops were validated against this policy. A caller with a stricter resolver must neither join a
  laxer caller's expansion nor be served the article that expansion cached, or its policy is bypassed by
  whichever request happened to arrive first.
*/
/*
  A restart makes the resolver's identity mean something else: the ordinal above lives in one process, and the
  cache it is part of does not (`Deno.Kv` persists), so the next process can hand the number 1 to a DIFFERENT
  resolver and read an article whose hops that other resolver allowed (full-rss-dtc, found reviewing
  full-rss-54i). A per-process nonce keeps custom-resolver entries readable only by the process that wrote them -
  the only claim a per-process policy can honestly make - while the default resolver, which is the same thing in
  every process, keeps its entries shareable across restarts (which is the only configuration a deployment runs).
*/
/*
  Lazily initialized so Cloudflare Workers never invokes random UUID generation at module global scope
  during startup. Only custom injected resolvers read this nonce; the default production resolver uses the
  constant key `"default"` so cached entries stay shareable across restarts and Workers isolates.
*/
let processNonce: string | undefined;
const getProcessNonce = (): string => (processNonce ??= crypto.randomUUID());

const resolverKey = (resolveDns: FetchUrlOptions["resolveDns"]): string =>
  resolveDns == null
    ? "default"
    : `custom:${getProcessNonce()}:${policyIdentity(resolveDns)}`;

export const computePolicyKey = (options: FetchUrlOptions): string => {
  // `null` is a real state - "this deployment has addresses we could not learn" (full-rss-pxq) - so it is
  // spelled distinctly from "no addresses were supplied at all" rather than collapsed into an empty list.
  // Sort & deduplicate both sets so DNS round-robin ordering across isolates produces identical cache keys.
  const origins = [...new Set(options.selfOrigins ?? [])].sort().join(",");
  const addresses = options.selfAddresses === null
    ? String.fromCharCode(0) + "unknown"
    : [...new Set(options.selfAddresses ?? [])].sort().join(",");
  return `${origins}|${addresses}|` +
    resolverKey(options.resolveDns);
};

/*
  The in-flight key adds the cache to the policy: the shared run writes to the FIRST caller's store, so a caller
  with a different cache must run its own expansion or its cache could never be filled.
*/
const singleFlightKey = (
  urlHash: string,
  options: FetchUrlOptions,
  store: ContentStore | undefined,
): string => `${urlHash}|${computePolicyKey(options)}|${policyIdentity(store)}`;

export const fetchContent = async (
  url: string,
  signal?: AbortSignal,
  store?: ContentStore,
  options?: FetchContentOptions,
): Promise<string> => {
  // The caller's egress policy travels with the request: `selfOrigins` (this service's own host, so an
  // article link cannot point back at us - full-rss-qxz) and any resolver a suite injects.
  const egressOptions: FetchUrlOptions = {
    resolveDns: options?.resolveDns,
    selfOrigins: options?.selfOrigins,
    selfAddresses: options?.selfAddresses,
    dnsCache: options?.dnsCache,
    signal: signal ?? options?.signal,
  };

  // What we may fetch is egress.ts's decision, not ours: this both keeps the historical "Invalid URL"
  // contract (the unit suite pins it) and refuses private/local targets before any network or cache work
  // (full-rss-apm - the second-order SSRF lived in this fetch).
  const target = await parseFetchableUrl(url, egressOptions);

  const urlHash = sha256Hex(url);
  const cache = store ?? await kv();
  const flightMap = options?.inFlight ?? inFlightArticles;

  // Join an expansion that is already running for this article before touching the cache: the caller waits for
  // the work instead of repeating it, and gets exactly the document the first caller gets.
  const flightKey = singleFlightKey(urlHash, egressOptions, store);
  const inFlight = flightMap.get(flightKey);
  if (inFlight != null) {
    return await inFlight;
  }

  // The cached article is keyed by the policy as well as the URL: the bytes are the product of a fetch whose
  // redirect hops were validated under THAT policy, so serving them to a caller with a stricter resolver would
  // hand it content its own policy refuses (full-rss-54i). In a deployment the policy is constant (one
  // configuration, the default resolver), so this costs nothing there; it is the per-caller resolver of a test
  // or an embedder that gets its own entries.
  const policy = computePolicyKey(egressOptions);
  const legacyKey = [urlHash, policy];
  // Fixed 132-byte ASCII key for Cloudflare KV (512-byte key limit, always safe characters).
  const kvKey = `v1:${urlHash}:${sha256Hex(policy)}`;

  // Typed with an explicit ArrayBuffer: the value is fed back to `new Response(...)` below, and a
  // Uint8Array over a (possibly shared) ArrayBufferLike is not a valid BodyInit.
  let content: Uint8Array<ArrayBuffer> | null | undefined;
  if (isArticleCache(cache)) {
    try {
      content = await cache.getBytes(kvKey);
    } catch (e) {
      logError(
        `Failed to read cached article: ${e}; ${url}`,
        options?.structuredLogs,
      );
    }
  } else {
    const contentKV = await cache.get(legacyKey);
    content = contentKV?.value as Uint8Array<ArrayBuffer> | undefined;
  }

  if (content != null) {
    return await renderArticle(content);
  }

  // Re-check with NO `await` between the lookup and the registration below: the cache read above is a
  // suspension point, so callers that arrive together can all miss the map on the first check and then all
  // start an expansion (measured: three concurrent requests for one cold feed fetched the second article
  // three times). Reading the map and inserting into it in one uninterrupted block is what makes the
  // registration atomic, and JS's single thread is the only lock this needs.
  const raced = flightMap.get(flightKey);
  if (raced != null) {
    return await raced;
  }

  // The expansion runs under the FIRST caller's signal: an abandoned request bounds the work it started, and a
  // caller that joins a run whose owner then aborts sees the same failure any expansion error produces - the
  // item keeps the feed's own summary (feed.ts). The alternative, dropping the signal, would let an abandoned
  // expansion keep fetching and converting with nobody waiting for it.
  const expansion = (async (): Promise<string> => {
    // Think about queing this later.
    const response = await guardedFetch(target, egressOptions);

    // Only a 2xx is the article. A 4xx/5xx body is an error page, and converting it would put that page
    // in the cache as the article's full content for the whole TTL - an error indistinguishable from
    // real content to every later requester (full-rss-qxz). Failing here instead leaves the item with the
    // feed's own summary, which is what processFeed already does for any expansion error.
    if (response.ok === false) {
      await response.body?.cancel();
      throw new Error(`article fetch returned HTTP ${response.status}`);
    }

    // We are not going to save the HTML, we are going to convert it to markdown. We will take the encoding, decoding hit.

    const markDown = convertToMarkdown(
      await readCappedText(response, MAX_ARTICLE_BYTES),
    );

    const stringStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(markDown));
        controller.close();
      },
    });

    // Cache the content in KV, and compress it

    const compressedReadableStream = stringStream.pipeThrough(
      new CompressionStream("gzip"),
    );

    const compressedContent: Uint8Array[] = [];
    let totalSize = 0;
    const reader = compressedReadableStream?.getReader();

    if (reader == undefined) {
      throw new Error("Failed to read compressed content");
    }

    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        // Do something with last chunk of data then exit reader
        break;
      }
      // Otherwise do something here to process current chunk
      compressedContent.push(value);
      totalSize += value.byteLength;
    }

    logInfo(url, { compressedBytes: totalSize }, options?.structuredLogs);

    const concatenated = new Uint8Array(totalSize);
    let offset = 0;
    //finally build the compressed array and return it
    for (const array of compressedContent) {
      concatenated.set(array, offset);
      offset += array.byteLength;
    }

    // Cache failures must not lose an otherwise successfully converted article or become unhandled rejections.
    try {
      if (isArticleCache(cache)) {
        await cache.putBytes(kvKey, concatenated, ARTICLE_CACHE_TTL_SECONDS);
      } else {
        await cache.set(legacyKey, concatenated, {
          expireIn: ARTICLE_CACHE_TTL_SECONDS * 1000, // 60 seconds
        });
      }
    } catch (e) {
      logError(
        `Failed to cache article: ${e}; ${url}`,
        options?.structuredLogs,
      );
    }

    return await renderArticle(concatenated);
  })();

  // Register before awaiting, so a caller arriving in the same turn joins this run rather than starting one.
  flightMap.set(flightKey, expansion);
  try {
    return await expansion;
  } finally {
    // Only the run that registered an entry removes it, and only once it has settled: what stays in the map is
    // exactly what is in flight.
    flightMap.delete(flightKey);
  }
};
