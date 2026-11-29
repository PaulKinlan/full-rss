import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: "unit",
          environment: "node",
          include: [
            "tests/unit/**/*.test.ts",
            "tests/integration/**/*.test.ts",
          ],
        },
      },
      {
        plugins: [
          cloudflareTest({
            wrangler: { configPath: "./wrangler.jsonc", environment: "test" },
            // Match @cloudflare/vitest-pool-workers' bundled workerd binary (max 2026-08-22)
            // while wrangler.jsonc targets 2026-11-29 on Cloudflare's edge.
            miniflare: {
              compatibilityDate: "2026-08-22",
            },
          }),
        ],
        resolve: {
          alias: {
            turndown: path.resolve(__dirname, "lib/turndown-worker.ts"),
          },
        },
        test: {
          name: "worker",
          include: ["tests/worker/**/*.test.ts"],
          deps: {
            optimizer: {
              ssr: {
                enabled: true,
                include: [
                  "sanitize-html",
                  "@mixmark-io/domino",
                  "@mozilla/readability",
                ],
              },
            },
          },
        },
      },
    ],
  },
});
