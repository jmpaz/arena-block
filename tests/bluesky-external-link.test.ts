import { expect, test } from "bun:test";
import { composePlan } from "../packages/core/compose.ts";
import { publicationFields } from "../packages/core/capture.ts";
import { BlueskyProvider } from "../packages/core/providers/bluesky.ts";
import { parseSource } from "../packages/core/url.ts";

const source = parseSource("https://bsky.app/profile/author.test/post/root");
const url = "https://example.com/the-article/";
const ns = "app.bsky.";
const quote = {
  $type: ns + "embed.record#viewRecord", uri: "at://did:plc:quote/app.bsky.feed.post/quoted",
  author: { handle: "quoted.test" }, value: { $type: ns + "feed.post", text: "Quoted text" },
};
const card = (uri: string) => ({ $type: ns + "embed.external#view", external: {
  uri, title: "Card title", description: "Not part of the post",
} });
async function capture(text: string, embed?: object, facets?: object[]) {
  const provider = new BlueskyProvider("https://fixture.test", (async () => Response.json({ thread: { post: {
    uri: "at://did:plc:root/app.bsky.feed.post/root", cid: "test-cid",
    author: { handle: "author.test", did: "did:plc:root" },
    record: { $type: ns + "feed.post", text, ...(facets ? { facets } : {}) }, embed,
  } } })) as unknown as typeof fetch);
  return composePlan([await provider.resolve(source)]);
}

test("renders the link card below a Bluesky quote-post without appending its own permalink", async () => {
  const plan = await capture("About the article", { $type: ns + "embed.recordWithMedia#view",
    media: card(url), record: { $type: ns + "embed.record#view", record: quote } });
  const expected = `> \`@quoted.test\`\n> Quoted text\n\nAbout the article\n\n<${url}>`;
  expect(plan.block.markdown).toBe(expected);
  expect(publicationFields(plan).content).toBe(expected);
  expect(plan.block.canonicalSource).toBe(source.canonicalUrl);
});

test("renders a standalone link card but no footer for an ordinary post or unsafe destination", async () => {
  expect((await capture("Some text", card(url))).block.markdown).toBe(`Some text\n\n<${url}>`);
  expect((await capture("Some text")).block.markdown).toBe("Some text");
  expect((await capture("Some text", card("javascript:alert(1)"))).block.markdown).toBe("Some text");
});

test("does not repeat a URL already in the authored text or a link facet", async () => {
  expect((await capture(`Here's the article: ${url}`, card(url))).block.markdown).toBe(`Here's the article: ${url}`);
  const plan = await capture("A link.", card(url), [
    { index: { byteStart: 2, byteEnd: 6 }, features: [{ $type: ns + "richtext.facet#link", uri: url }] },
  ]);
  expect(plan.block.markdown).toBe(`A [link](<${url}>).`);
});
