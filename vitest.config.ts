import path from "node:path";
import { cloudflareTest } from "@cloudflare/vitest-pool-workers";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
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
    include: ["tests/worker/**/*.test.ts"],
    deps: {
      optimizer: {
        ssr: {
          enabled: true,
          include: ["sanitize-html", "@mixmark-io/domino"],
        },
      },
    },
  },
});
