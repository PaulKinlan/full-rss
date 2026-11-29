import { describe, expect, it } from "vitest";
import {
  BlockedUrlError,
  guardedFetch,
  parseFetchableUrl,
  parseSelfHosts,
  readCappedStream,
  readCappedText,
  resolveSelfAddresses,
} from "../../egress.ts";

const PUBLIC_A = ["93.184.216.34"];
const stubDns = (answers: string[]) => () => Promise.resolve(answers);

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

describe("egress.ts in Cloudflare Workers runtime", () => {
  it("allows public http(s) URLs with public DNS answers", async () => {
    const url = await parseFetchableUrl("https://example.com/feed.xml", {
      resolveDns: stubDns(PUBLIC_A),
    });
    expect(url.hostname).toBe("example.com");
  });

  it("rejects unparseable URLs with Invalid URL error (not BlockedUrlError)", async () => {
    await expect(parseFetchableUrl("not a url")).rejects.toThrow(
      "Invalid URL not a url",
    );
    try {
      await parseFetchableUrl("not a url");
    } catch (e) {
      expect(e).not.toBeInstanceOf(BlockedUrlError);
    }
  });

  it("blocks non-http(s) schemes and credentialed URLs", async () => {
    for (
      const target of [
        "file:///etc/passwd",
        "ftp://example.com/feed.xml",
        "javascript:alert(1)",
        "https://user:secret@example.com/feed.xml",
      ]
    ) {
      await expect(
        parseFetchableUrl(target, { resolveDns: stubDns(PUBLIC_A) }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
    }
  });

  it("blocks private, loopback, link-local, metadata, and reserved IPv4 literals", async () => {
    const blocked = [
      "http://0.0.0.0/",
      "http://10.0.0.5/",
      "http://100.64.0.1/",
      "http://100.127.255.254/",
      "http://127.0.0.1/",
      "http://169.254.169.254/latest/meta-data/",
      "http://172.16.0.1/",
      "http://172.31.255.254/",
      "http://192.0.0.1/",
      "http://192.0.2.1/",
      "http://192.88.99.1/",
      "http://192.168.1.1/",
      "http://198.18.0.1/",
      "http://198.51.100.1/",
      "http://203.0.113.1/",
      "http://224.0.0.1/",
      "http://240.0.0.1/",
      "http://255.255.255.255/",
      "http://2130706433/",
      "http://0x7f000001/",
      "http://127.1/",
    ];
    for (const url of blocked) {
      await expect(
        parseFetchableUrl(url, { resolveDns: stubDns(PUBLIC_A) }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
    }
    expect(
      (await parseFetchableUrl("http://172.32.0.1/", {
        resolveDns: stubDns(PUBLIC_A),
      })).hostname,
    ).toBe("172.32.0.1");
  });

  it("blocks private, mapped, translated, NAT64, 6to4, and Teredo IPv6 literals", async () => {
    const blocked = [
      "http://[::]/",
      "http://[::1]/",
      "http://[::ffff:127.0.0.1]/",
      "http://[::ffff:0:127.0.0.1]/",
      "http://[::ffff:0:169.254.169.254]/",
      "http://[fe80::1]/",
      "http://[fec0::1]/",
      "http://[fc00::1]/",
      "http://[fd12:3456:789a::1]/",
      "http://[2001:db8::1]/",
      "http://[2001:2::1]/",
      "http://[ff02::1]/",
      "http://[64:ff9b::127.0.0.1]/",
      "http://[64:ff9b:1::7f00:1]/",
      "http://[2002:0a00:0001::1]/",
      // Teredo carrying inverted 10.0.0.5 (f5ff:fffa)
      "http://[2001:0:4136:e378:8000:63bf:f5ff:fffa]/",
    ];
    for (const url of blocked) {
      await expect(
        parseFetchableUrl(url, { resolveDns: stubDns(PUBLIC_A) }),
      ).rejects.toBeInstanceOf(BlockedUrlError);
    }
    // Public global unicast and Teredo to 8.8.8.8 (f7f7:f7f7) remain allowed
    expect(
      (await parseFetchableUrl("http://[2606:4700:10::ac42:93f3]/")).hostname,
    ).toBe("[2606:4700:10::ac42:93f3]");
    expect(
      (await parseFetchableUrl(
        "http://[2001:0:4136:e378:8000:63bf:f7f7:f7f7]/",
      )).hostname,
    ).toBe("[2001:0:4136:e378:8000:63bf:f7f7:f7f7]");
  });

  it("blocks local names before consulting DNS", async () => {
    let called = false;
    const spy = () => {
      called = true;
      return Promise.resolve(PUBLIC_A);
    };
    for (
      const host of [
        "localhost",
        "sub.localhost",
        "printer.local",
        "metadata.internal",
        "localhost.",
      ]
    ) {
      await expect(
        parseFetchableUrl(`https://${host}/`, { resolveDns: spy }),
      ).rejects.toThrow("local name");
    }
    expect(called).toBe(false);
  });

  it("fails closed on private, mixed, empty, or erroring DNS answers", async () => {
    await expect(
      parseFetchableUrl("https://evil.example/", {
        resolveDns: stubDns(["10.0.0.5"]),
      }),
    ).rejects.toThrow("private address");
    await expect(
      parseFetchableUrl("https://evil.example/", {
        resolveDns: stubDns([...PUBLIC_A, "192.168.1.1"]),
      }),
    ).rejects.toThrow("private address");
    await expect(
      parseFetchableUrl("https://empty.example/", { resolveDns: stubDns([]) }),
    ).rejects.toThrow("resolves nowhere");
    await expect(
      parseFetchableUrl("https://fail.example/", {
        resolveDns: () => Promise.reject(new Error("SERVFAIL")),
      }),
    ).rejects.toThrow("could not be resolved");
  });

  it("enforces self-origin and self-address amplification guards (including v6-mapped & unknown-self fail-closed)", async () => {
    const selfOrigins = parseSelfHosts(
      "fullrss.dev,full-rss.kinlan-test.workers.dev",
    );
    expect(selfOrigins).toEqual([
      "https://fullrss.dev",
      "https://full-rss.kinlan-test.workers.dev",
    ]);

    for (
      const url of [
        "https://fullrss.dev/?url=https://example.com/rss",
        "http://fullrss.dev/feed",
        "https://fullrss.dev./feed",
        "https://full-rss.kinlan-test.workers.dev/?url=https://example.com/rss",
        "http://full-rss.kinlan-test.workers.dev/feed",
        "https://full-rss.kinlan-test.workers.dev./feed",
      ]
    ) {
      await expect(
        parseFetchableUrl(url, {
          selfOrigins,
          selfAddresses: ["104.21.1.2"],
          resolveDns: stubDns(PUBLIC_A),
        }),
      ).rejects.toThrow("this service's own address");
    }

    // Own IP literal and v6-mapped spelling
    for (
      const url of [
        "http://104.21.1.2/feed",
        "http://[::ffff:104.21.1.2]/feed",
        "http://[64:ff9b::6815:0102]/feed",
      ]
    ) {
      await expect(
        parseFetchableUrl(url, {
          selfOrigins,
          selfAddresses: ["104.21.1.2"],
        }),
      ).rejects.toThrow("this service's own address");
    }

    // Fail-closed on IP literals when selfAddresses is null (unknown)
    await expect(
      parseFetchableUrl("http://93.184.216.34/feed", {
        selfOrigins,
        selfAddresses: null,
      }),
    ).rejects.toThrow("cannot be ruled out as this service itself");

    // Shared CDN address does not block an unrelated hostname
    const unrelated = await parseFetchableUrl("https://paul.kinlan.me/index.xml", {
      selfOrigins,
      selfAddresses: ["104.21.1.2"],
      resolveDns: stubDns(["104.21.1.2"]),
    });
    expect(unrelated.hostname).toBe("paul.kinlan.me");

    // Partial self-address lookup failure returns null (fail closed)
    const partial = await resolveSelfAddresses(
      ["https://good.example", "https://bad.example"],
      (host) =>
        host === "good.example"
          ? Promise.resolve(["104.21.1.2"])
          : Promise.reject(new Error("SERVFAIL")),
    );
    expect(partial).toBeNull();
  });

  it("re-validates every redirect hop and enforces redirect hop cap", async () => {
    await withStubbedFetch(
      () =>
        new Response("", {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        }),
      async () => {
        await expect(
          guardedFetch("https://example.com/start", {
            resolveDns: stubDns(PUBLIC_A),
          }),
        ).rejects.toBeInstanceOf(BlockedUrlError);
      },
    );

    await withStubbedFetch(
      () =>
        new Response("", {
          status: 302,
          headers: { location: "https://loop.example/next" },
        }),
      async () => {
        await expect(
          guardedFetch("https://loop.example/start", {
            resolveDns: stubDns(PUBLIC_A),
          }),
        ).rejects.toThrow("Too many redirects");
      },
    );
  });

  it("enforces streaming byte caps including decompressed gzip streams", async () => {
    expect(await readCappedText(new Response("hello"), 1024)).toBe("hello");
    await expect(
      readCappedText(new Response("x".repeat(2048)), 1024),
    ).rejects.toThrow("exceeds the 1024-byte budget");

    const gzipped = await new Response(
      new Blob([new Uint8Array(8192)])
        .stream()
        .pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer();
    const decompressed = new Response(gzipped)
      .body!.pipeThrough(new DecompressionStream("gzip"));
    await expect(readCappedStream(decompressed, 1024)).rejects.toThrow(
      "exceeds the 1024-byte budget",
    );
  });

  it("validates DoH A/AAAA responses including CNAMEs, NODATA, partial SERVFAIL, CNAME-to-localhost, and NXDOMAIN", async () => {
    const dohJson = (payload: unknown) =>
      new Response(JSON.stringify(payload), {
        status: 200,
        headers: { "content-type": "application/dns-json" },
      });

    // 1. CNAME + A on v4-only host (like paul.kinlan.me -> alias.zeit.co. -> 76.76.21.142)
    await withStubbedFetch(
      (url) => {
        const u = new URL(url);
        expect(u.origin + u.pathname).toBe(
          "https://cloudflare-dns.com/dns-query",
        );
        if (u.searchParams.get("type") === "A") {
          return dohJson({
            Status: 0,
            Answer: [
              { type: 5, data: "alias.zeit.co." },
              { type: 1, data: "76.76.21.142" },
            ],
          });
        }
        return dohJson({
          Status: 0,
          Answer: [{ type: 5, data: "alias.zeit.co." }],
        });
      },
      async () => {
        const parsed = await parseFetchableUrl("https://paul.kinlan.me/index.xml");
        expect(parsed.hostname).toBe("paul.kinlan.me");
      },
    );

    // 2. Partial SERVFAIL on A while AAAA is public MUST fail closed (full-rss-2h8)
    await withStubbedFetch(
      (url) => {
        const type = new URL(url).searchParams.get("type");
        if (type === "A") {
          return dohJson({ Status: 2 }); // SERVFAIL
        }
        return dohJson({
          Status: 0,
          Answer: [{ type: 28, data: "2606:4700:10::ac42:93f3" }],
        });
      },
      async () => {
        await expect(
          parseFetchableUrl("https://half-fail.example/feed"),
        ).rejects.toThrow("A lookup failed");
      },
    );

    // 3. CNAME pointing to localhost / .internal is refused
    await withStubbedFetch(
      (url) => {
        const type = new URL(url).searchParams.get("type");
        if (type === "A") {
          return dohJson({
            Status: 0,
            Answer: [
              { type: 5, data: "secret.internal." },
              { type: 1, data: "93.184.216.34" },
            ],
          });
        }
        return dohJson({ Status: 0 });
      },
      async () => {
        await expect(
          parseFetchableUrl("https://cname-trick.example/feed"),
        ).rejects.toThrow("CNAMEs to local name secret.internal");
      },
    );

    // 4. NXDOMAIN (Status 3) fails closed
    await withStubbedFetch(
      () => dohJson({ Status: 3 }),
      async () => {
        await expect(
          parseFetchableUrl("https://missing.invalid/feed"),
        ).rejects.toThrow("DNS status 3");
      },
    );

    // 5. Private IP returned by DoH is refused
    await withStubbedFetch(
      (url) => {
        const type = new URL(url).searchParams.get("type");
        if (type === "A") {
          return dohJson({
            Status: 0,
            Answer: [{ type: 1, data: "169.254.169.254" }],
          });
        }
        return dohJson({ Status: 0 });
      },
      async () => {
        await expect(
          parseFetchableUrl("https://metadata.attacker.example/feed"),
        ).rejects.toThrow("resolves to the private address 169.254.169.254");
      },
    );

    // 6. DoH HTTP 500 fails closed
    await withStubbedFetch(
      () => new Response("error", { status: 500 }),
      async () => {
        await expect(
          parseFetchableUrl("https://doh-down.example/feed"),
        ).rejects.toThrow("DoH returned HTTP 500");
      },
    );

    // 7. Per-request dnsCache deduplicates repeated DoH queries for the same hostname
    let dohCalls = 0;
    await withStubbedFetch(
      (url) => {
        dohCalls++;
        const type = new URL(url).searchParams.get("type");
        return dohJson({
          Status: 0,
          Answer: type === "A" ? [{ type: 1, data: "93.184.216.34" }] : [],
        });
      },
      async () => {
        const dnsCache = new Map<string, string[]>();
        await parseFetchableUrl("https://blog.example/a", { dnsCache });
        await parseFetchableUrl("https://blog.example/b", { dnsCache });
        await parseFetchableUrl("https://blog.example/c", { dnsCache });
        expect(dohCalls).toBe(2); // 1 A + 1 AAAA for all three URLs
      },
    );
  });
});
