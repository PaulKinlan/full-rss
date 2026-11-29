// Escaping is done in one pass over the original string, so "&" is not re-escaped by the other
// replacements. Every caller passes a literal today, which is why the escaping lives in the template itself
// rather than in a convention: nothing stops a future caller from passing a URL or upstream error string
// through (full-rss-2n6).
//
// Streamed via standard Web Streams (`ReadableStream<Uint8Array>`) with zero template-engine dependencies so
// the template runs identically on Cloudflare Workers and Deno while preserving the ReadableStream contract.
const HTML_ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char] ?? char);

const encoder = new TextEncoder();

export const index = (
  message: string | undefined,
): Promise<ReadableStream<Uint8Array>> => {
  const warning = message
    ? `<p class="warning">${escapeHtml(message)}</p>`
    : "";
  const html = `<!DOCTYPE html>
<html lang="en">

<head>
  <meta charset="UTF-8">
  <meta http-equiv="X-UA-Compatible" content="IE=edge">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Full Feed RSS</title>
  <style>
    p.warning { color: red; }
  </style>
</head>

<body>
  <h1>Full Feed RSS</h1>
  <p>Full Feed RSS is a simple RSS feed reader that displays the full content of the articles.</p>

  ${warning}

  <form action="/" toolname="expand-rss-feed" tooldescription="Fetch a public RSS feed and return an RSS feed with the full article contents.">
    <label for="url">Enter the URL of the RSS feed:</label><br>
    <input type="url" id="url" name="url" toolparamdescription="Public HTTP or HTTPS URL of the RSS feed to expand" required><br><br>
    <input type="submit" value="Submit">
  </form>

  <footer>
    <p>Created by <a href="https://paul.kinlan.me/">Paul Kinlan</a></p>
  </footer>

</body>

</html>`;
  const bytes = encoder.encode(html);
  return Promise.resolve(
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    }),
  );
};
