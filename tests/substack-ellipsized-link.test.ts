import { expect, test } from "bun:test";
import { createDocument } from "@mixmark-io/domino";
import { createHash } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import { resolveCapture } from "../extension/src/core.ts";
import { readSubstackPage } from "../packages/core/substack-page.ts";
import { normalizeSubstackCapture } from "../packages/core/substack-record.ts";
import type { BlockPlan } from "../packages/core/types.ts";

const url = "https://substack.com/@fixture/note/c-123";
const quoteURL = "https://substack.com/@quoted/note/c-456";
const archive = "https://web.archive.org/web/20220101000000/https://example.org/";
const original = "https://substack-post-media.s3.amazonaws.com/public/images/fixture.png";
const quoteText = "The original Note has a second paragraph.";

function page(address: string, handle: string, name: string, text: string, html: string, attachments = "") {
  const structured = { "@type": "SocialMediaPosting", identifier: address.split("/").at(-1), url: address, text };
  return `<script type="application/ld+json">${JSON.stringify(structured)}</script>
    <div class="feedPermalinkUnit-fixture">
      <header><a href="/@${handle}">${name}</a><a href="${address}" title="November 22">Nov 22</a></header>
      <div class="feedCommentBody-fixture"><div class="ProseMirror">${html}</div></div>
      ${attachments}
    </div>`;
}

const text = `First paragraph about example.org.\n\nSee ${archive} for the full archive.\n\nLast paragraph.`;
const link = `<a class="note-link" href="${archive}">web.archive.org/web/202…</a>`;
const body = `<p>First paragraph about <a href="https://example.org">example.org</a>.</p>
  <p>See ${link} for the full archive.</p><p>Last paragraph.</p>`;
const attachments = `<img data-original="${original}" src="${original}">
  <div class="elevatedTheme-fixture"><div class="commentContainer-fixture">
    <a href="${quoteURL}" title="November 21">Nov 21</a>
    <div class="ProseMirror">The original Note</div>
  </div></div>`;
const root = page(url, "fixture", "Fixture Author", text, body, attachments);
const quote = page(quoteURL, "quoted", "Quoted Author", `The original Note\n\n${quoteText}`,
  `<p>The original Note</p><p>${quoteText}</p>`);

const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
  expect(init?.credentials).toBe("omit");
  const address = String(input);
  if (address !== url && address !== quoteURL) throw new Error(`Unexpected Substack request ${address}`);
  return new Response(address === url ? root : quote, { headers: { "content-type": "text/html" } });
}) as typeof fetch;

function expectComplete(plan: BlockPlan) {
  const source = plan.sources[0]!;
  expect(source.author).toEqual({ handle: "fixture", name: "Fixture Author" });
  expect(source.text).toBe(`First paragraph about [example.org](<https://example.org/>).\n\nSee [web.archive.org/web/202…](<${archive}>) for the full archive.\n\nLast paragraph.`);
  expect(source.media[0]).toMatchObject({ kind: "image", url: original, sourceRole: "original" });
  expect(source.quote).toMatchObject({ author: { handle: "quoted", name: "Quoted Author" }, text: `The original Note\n\n${quoteText}` });
  expect(plan.block.markdown).toContain(quoteText);
}

test("accepts Substack's ellipsized URL label while retaining complete writing, original image and quoted Note", async () => {
  expectComplete(await resolveCapture({ primary: [url], extras: [], policy: { threadExpansion: "off" } }, undefined, fetcher));
});

test("ellipsized labels cannot conceal a changed destination or missing writing", async () => {
  const drifted = [
    root.replace(`href="${archive}"`, `href="${archive.replace("20220101", "20230101")}"`),
    root.replace("web.archive.org/web/202…", "unrelated label…"),
    root.replace('class="note-link"', 'class="custom-link"'),
    root.replace("<p>Last paragraph.</p>", ""),
  ];
  for (const html of drifted) {
    await expect(readSubstackPage(url, { url, document: createDocument(html), parseHTML: createDocument, fetcher }))
      .rejects.toMatchObject({ cause: { reason: "structured_text_mismatch" } });
  }
});

test("Safari share preprocessing returns the complete Note and quote with the archive href", async () => {
  const script = await Bun.file(new URL("../ios/ShareExtension/RedditPreprocessor.js", import.meta.url)).text();
  const context = createContext({
    document: createDocument(root), location: new URL(url), URL, AbortController, TextDecoder, Uint8Array,
    setTimeout, clearTimeout, fetch: fetcher,
    DOMParser: class { parseFromString(html: string) { return createDocument(html); } },
  });
  runInContext(script, context);
  const result = await new Promise<Record<string, string>>(done => {
    context.ExtensionPreprocessingJS.run({ completionFunction: done });
  });
  expect(result.substackError).toBeUndefined();
  const capture = normalizeSubstackCapture(JSON.parse(result.substackCapture!));
  expect(capture.note.body.html).toContain(`href="${archive}"`);
  expect(capture.note.quote?.expanded?.body.html).toContain(quoteText);
});

test("the bundled iOS URL-share resolver accepts an ellipsized link without a receiver", async () => {
  let finish!: (value: { result: string; error: string | null }) => void;
  const done = new Promise<{ result: string; error: string | null }>(resolve => finish = resolve);
  const context = createContext({
    nativeSHA256: (value: string) => createHash("sha256").update(value).digest("hex"),
    nativeCancelHTTP: () => {},
    setTimeout,
    clearTimeout,
    nativeHTTP: (id: number, raw: string) => {
      const request = JSON.parse(raw);
      const response = request.url === url ? root : request.url === quoteURL ? quote : null;
      queueMicrotask(() => context.captureHTTPComplete(id, JSON.stringify({
        status: response === null ? 404 : 200,
        url: request.url, headers: { "content-type": "text/html" }, body: response ?? "",
      })));
    },
    nativeResolveComplete: (_id: string, result: string, error: string | null) => finish({ result, error }),
  });
  const bundle = await Bun.file(new URL("../ios/Sources/CaptureRuntime/Resources/capture-core.js", import.meta.url)).text();
  runInContext(bundle, context);
  context.captureResolve("substack-share", JSON.stringify([url]), JSON.stringify({ threadExpansion: "off" }));
  const output = await done;
  expect(output.error).toBeNull();
  expectComplete(JSON.parse(output.result).plan);
});
