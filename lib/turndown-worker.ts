/*
  lib/turndown-worker.ts - Cloudflare Workers adapter for `turndown`.

  turndown's package.json maps its `browser` field to `turndown.browser.es.js` and stubs
  `@mixmark-io/domino` to `false`. Both Wrangler (esbuild) and Vite honor the `browser` field when
  bundling for Workers, which causes `turndown(htmlString)` to throw `ReferenceError: document is not
  defined` in workerd.

  Aliasing `turndown` to this module in `wrangler.jsonc` and `vitest.config.ts` parses string inputs
  through `@mixmark-io/domino` using the exact same `<x-turndown id="turndown-root">` wrapper as
  `turndown.es.js`, giving byte-for-byte parity with Node without touching `content.ts` or
  polluting globals.
*/

// @ts-expect-error -- @mixmark-io/domino ships a non-module .d.ts
import domino from "@mixmark-io/domino";
// @ts-expect-error -- internal ESM build imported directly to avoid recursing through the alias
import BaseTurndownService from "../node_modules/turndown/lib/turndown.browser.es.js";

type BaseInstance = {
  addRule(key: string, rule: unknown): BaseInstance;
  turndown(input: unknown): string;
};

type BaseConstructor = new (options?: unknown) => BaseInstance;

const TurndownBase = BaseTurndownService as unknown as BaseConstructor;

export default class WorkerTurndownService extends TurndownBase {
  override turndown(input: unknown): string {
    if (typeof input === "string") {
      const doc = domino.createDocument(
        `<x-turndown id="turndown-root">${input}</x-turndown>`,
      );
      const root = doc.getElementById("turndown-root");
      return super.turndown(root);
    }
    return super.turndown(input);
  }
}
