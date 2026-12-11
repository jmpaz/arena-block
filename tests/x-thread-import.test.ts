import { expect, test } from "bun:test";
import { composePlan, planHash } from "../src/compose.ts";
import { SocialResolver } from "../src/providers/index.ts";
import { XProvider } from "../src/providers/x.ts";
import { blockPlanSchema, MAX_EXPANDED_SOURCE_POSTS } from "../src/types.ts";
import { requiredPlanCapabilities } from "../src/plan-capabilities.ts";
import { parseSource } from "../src/url.ts";
import { captureRenderRecipe } from "../packages/core/render-recipe.ts";

const ids = ["99999999999999999002", "99999999999999999003", "99999999999999999004", "99999999999999999005"];
const tweets = ids.map((id, index) => ({
  id, author: { id: "author-1", screen_name: "mathmaker" }, text: `Part ${index + 1}`,
  ...(index ? { replying_to: { status: ids[index - 1], screen_name: "mathmaker" } } : {}),
  ...(index === 0 ? { media: { all: [{ type: "photo", url: "https://cdn.example/diagram.jpg" }] } } : {}),
}));
const extra = { id: "999", author: { id: "other", screen_name: "other" }, text: "Supplementary prose",
  media: { all: [{ type: "photo", url: "https://cdn.example/extra.jpg" }] } };

function resolverWith(thread: unknown = tweets) {
  const calls: string[] = [];
  const provider = new XProvider("https://source.test", async input => {
    const url = String(input); calls.push(url);
    if (url.includes("/2/thread/")) return Response.json({ code: 200, status: tweets[1], thread });
    const id = url.split("/").at(-1);
    const tweet = [...tweets, extra].find(item => item.id === id);
    return tweet ? Response.json({ code: 200, tweet }) : new Response("missing", { status: 404 });
  });
  return { resolver: new SocialResolver({ x: provider }), calls };
}

test("one x.com seed imports a verified linear same-author chain in source order", async () => {
  const { resolver, calls } = resolverWith();
  const selected = await resolver.resolveComposition([`https://x.com/mathmaker/status/${ids[1]}`], [], { threadExpansion: "on" });
  const plan = composePlan(selected.posts, selected.policy);
  expect(plan.sources.map(post => post.id)).toEqual(ids);
  expect(plan.sources.map(post => post.selection?.origin)).toEqual(["expanded", "explicit", "expanded", "expanded"]);
  expect(plan.sources[1]?.selection?.declaredIndex).toBe(1);
  expect(plan.sources[2]?.selection?.parentUri).toBe(`https://x.com/mathmaker/status/${ids[1]}`);
  expect(plan.block.markdown).toBe("Part 1\n\n*[image]*\n\n---\n\nPart 2\n\n---\n\nPart 3\n\n---\n\nPart 4");
  expect(plan.block.selectedMedia).toEqual(["1.1"]);
  expect(calls).toEqual([`https://source.test/2/thread/${ids[1]}`]);
});

test("x.com thread import is opt-in and does not change a single-post save", async () => {
  const { resolver, calls } = resolverWith();
  const selected = await resolver.resolveComposition([`https://x.com/mathmaker/status/${ids[1]}`]);
  expect(selected.posts).toHaveLength(1);
  expect(calls).toEqual([`https://source.test/mathmaker/status/${ids[1]}`]);
});

test("branch, missing seed, and incomplete author chain fail before composition", async () => {
  const branch = tweets.map((item, index) => index === 2 ? { ...item, replying_to: { status: ids[0], screen_name: "mathmaker" } } : item);
  const incomplete = tweets.slice(1);
  const foreign = tweets.map((item, index) => index === 2 ? { ...item, author: { id: "other", screen_name: "other" } } : item);
  for (const chain of [branch, incomplete, foreign, tweets.concat(tweets[3]!)]) {
    const { resolver } = resolverWith(chain);
    await expect(resolver.resolveComposition([`https://x.com/mathmaker/status/${ids[1]}`], [], { threadExpansion: "on" })).rejects.toThrow();
  }
});

test("media-only extras append after imported text and retain their role", async () => {
  const { resolver } = resolverWith();
  const selected = await resolver.resolveComposition([`https://x.com/mathmaker/status/${ids[1]}`],
    ["https://x.com/other/status/999"], { threadExpansion: "on" });
  expect(selected.posts).toHaveLength(5);
  expect(selected.posts[4]?.selection?.role).toBe("extra");
  expect(selected.policy.mediaOnlyPosts).toEqual([5]);
  const plan = composePlan(selected.posts, selected.policy);
  expect(plan.block.markdown).not.toContain("Supplementary prose");
  expect(plan.block.selectedMedia).toEqual(["1.1", "5.1"]);
});

test("the observed 21-post Argon thread keeps every ordered image and its root quote", async () => {
  const observed = await Bun.file(new URL("./fixtures/x-argon-thread-public.json", import.meta.url)).json();
  const quote = observed.thread[0].quote;
  const provider = new XProvider("https://source.test", async input => {
    const url = String(input);
    if (url.includes("/2/thread/")) return Response.json(observed);
    if (url.endsWith(`/status/${quote.id}`)) return Response.json({ code: 200, tweet: quote });
    return new Response("unexpected source read", { status: 404 });
  });
  const selected = await new SocialResolver({ x: provider }).resolveComposition([observed.source], [],
    { media: "all", threadExpansion: "on" });
  const plan = composePlan(selected.posts, selected.policy);
  expect(plan.sources.map(post => post.id)).toEqual(observed.thread.map((tweet: { id: string }) => tweet.id));
  expect(plan.sources).toHaveLength(21);
  expect(plan.sources.every(post => post.media.length === 1)).toBe(true);
  expect(plan.sources[0]?.quote?.id).toBe("2110039322229649783");
  expect(plan.sources[0]?.quote?.author.handle).toBe("GeminiApp");
  expect(plan.sources[20]?.replyTo?.id).toBe(plan.sources[19]?.id);
  expect(plan.sources[20]?.selection?.parentUri).toBe(plan.sources[19]?.canonicalUrl);
  const photoRefs = Array.from({ length: 21 }, (_, index) => `${index + 1}.1`);
  expect(plan.block.selectedMedia).toEqual(["1.1", "1.2", ...photoRefs.slice(1)]);
  const recipe = captureRenderRecipe(plan, { "1.2": { width: 1920, height: 1080, duration: 50.508, fps: 30, audio: true } })!;
  expect(recipe.tiles.map(tile => tile.ref)).toEqual(plan.block.selectedMedia);
  expect(recipe.tiles.filter(tile => tile.kind === "image").map(tile => tile.ref)).toEqual(photoRefs);
  expect(recipe.audio).toEqual(["1.2"]);
  expect(Math.min(...recipe.tiles.map(tile => Math.min(tile.rect.width, tile.rect.height)))).toBeGreaterThanOrEqual(120);
  expect(plan.block.markdown).toContain("Argon is also 34% faster at high effort");
  expect(blockPlanSchema.parse(plan)).toEqual(plan);
  expect(requiredPlanCapabilities(plan)).toEqual(["quoted-video-audio-v1", "expanded-source-count-32-v1"]);
  const images = composePlan(selected.posts, { ...selected.policy, media: "images" });
  expect(images.block.selectedMedia).toEqual(photoRefs);
  const queued = await Bun.file(new URL("./fixtures/x-argon-thread-image-queued-plan.json", import.meta.url)).json();
  expect(queued.hash).toBe("99d148a18238be969afd19676488860cf5d17d81d74ece4ebfdc1d4f1cc920a9");
  const { hash, ...content } = blockPlanSchema.parse(queued);
  expect(planHash(content)).toBe(hash);
  expect(captureRenderRecipe(queued)!.tiles.map(tile => tile.ref)).toEqual(photoRefs);
  const compact = composePlan(queued.sources, { ...queued.policy, mosaicLayout: "compact" });
  const { mosaicLayout: _choice, ...policy } = compact.policy;
  const { hash: _hash, ...body } = compact;
  expect(compact.block.title).toBe("Thread by @skalskip92");
  const legacyTitle = { ...body, policy, block: { ...body.block, title: queued.block.title } };
  expect({ ...legacyTitle, hash: planHash(legacyTitle) }).toEqual(queued);
});

test("x.com thread failures identify access, discovery, pagination, source mismatch, and genuine cap", async () => {
  const source = parseSource(`https://x.com/mathmaker/status/${ids[1]}`);
  const cases: Array<{ response: Response; error: RegExp }> = [
    { response: new Response("limited", { status: 429 }), error: /rate limited.*429/ },
    { response: new Response("denied", { status: 403 }), error: /denied.*403/ },
    { response: Response.json({ code: 403, status: null }), error: /denied.*403/ },
    { response: Response.json({ code: 200, status: { type: "tombstone", reason: "private", id: ids[1] }, thread: [] }), error: /requested post is private/ },
    { response: Response.json({ code: 404, status: { type: "tombstone", reason: "deleted", id: ids[1] }, thread: [] }), error: /requested post is deleted/ },
    { response: Response.json({ code: 200, status: tweets[1] }), error: /no thread array/ },
    { response: Response.json({ code: 200, status: tweets[1], thread: tweets, cursor: { bottom: "more" } }), error: /paginated or truncated/ },
    { response: Response.json({ code: 200, status: tweets[0], thread: tweets }), error: /different source post/ },
    { response: Response.json({ code: 200, status: tweets[1], thread: Array.from({ length: MAX_EXPANDED_SOURCE_POSTS + 1 }, (_, index) => ({ ...tweets[0], id: String(index + 1) })) }), error: /33 posts, above the 32-post import limit/ },
    { response: Response.json({ code: 200, status: tweets[1], thread: [tweets[0], { type: "tombstone", reason: "deleted", id: ids[1] }] }), error: /contains a deleted post/ },
  ];
  for (const { response, error } of cases) {
    const provider = new XProvider("https://source.test", async () => response.clone());
    await expect(provider.discoverLinear(source)).rejects.toThrow(error);
  }
  await expect(new XProvider("https://source.test", async () => { throw new TypeError("offline"); })
    .discoverLinear(source)).rejects.toThrow(/could not reach the public source/);
  const foreign = tweets.map((tweet, index) => index === 2 ? { ...tweet, author: { id: "foreign", screen_name: "foreign" } } : tweet);
  await expect(new XProvider("https://source.test", async () => Response.json({ code: 200, status: tweets[1], thread: foreign }))
    .discoverLinear(source)).rejects.toThrow(/another author/);
  await expect(new XProvider("https://source.test", async () => Response.json({ code: 200,
    status: { ...tweets[1], author: { id: "foreign", screen_name: "foreign" } }, thread: tweets }))
    .discoverLinear(source)).rejects.toThrow(/source author mismatch/);
});

test("x.com thread discovery retries transient thread:null, empty thread, and 5xx responses", async () => {
  const source = parseSource(`https://x.com/mathmaker/status/${ids[1]}`);
  const seenUrls: string[] = [];
  const nullThenOk = new XProvider("https://source.test", async input => {
    seenUrls.push(String(input));
    if (seenUrls.length <= 2) return Response.json({ code: 200, status: tweets[1], thread: null });
    return Response.json({ code: 200, status: tweets[1], thread: tweets });
  }, { threadRetryDelaysMs: [0, 0, 0] });
  const recovered = await nullThenOk.discoverLinear(source);
  expect(seenUrls).toEqual([
    `https://source.test/2/thread/${ids[1]}`,
    `https://source.test/2/thread/${ids[1]}?lang=und`,
    `https://source.test/2/thread/${ids[1]}?lang=zxx`,
  ]);
  expect(recovered.posts.map(post => post.id)).toEqual(ids);

  let calls = 0;
  const emptyUrls: string[] = [];
  const emptyThenOk = new XProvider("https://source.test", async input => {
    emptyUrls.push(String(input));
    calls++;
    if (calls === 1) return Response.json({ code: 200, status: tweets[1], thread: [] });
    return Response.json({ code: 200, status: tweets[1], thread: tweets });
  }, { threadRetryDelaysMs: [0, 0] });
  expect((await emptyThenOk.discoverLinear(source)).posts.map(post => post.id)).toEqual(ids);
  expect(emptyUrls).toEqual([
    `https://source.test/2/thread/${ids[1]}`,
    `https://source.test/2/thread/${ids[1]}?lang=und`,
  ]);

  calls = 0;
  const errUrls: string[] = [];
  const serverErrThenOk = new XProvider("https://source.test", async input => {
    errUrls.push(String(input));
    calls++;
    if (calls === 1) return new Response("bad gateway", { status: 502 });
    if (calls === 2) return Response.json({ code: 503, status: null, thread: null });
    return Response.json({ code: 200, status: tweets[1], thread: tweets });
  }, { threadRetryDelaysMs: [0, 0, 0] });
  expect((await serverErrThenOk.discoverLinear(source)).posts.map(post => post.id)).toEqual(ids);
  expect(errUrls).toEqual([
    `https://source.test/2/thread/${ids[1]}`,
    `https://source.test/2/thread/${ids[1]}`,
    `https://source.test/2/thread/${ids[1]}`,
  ]);

  calls = 0;
  const alwaysNull = new XProvider("https://source.test", async () => {
    calls++;
    return Response.json({ code: 200, status: tweets[1], thread: null });
  }, { threadRetryDelaysMs: [0, 0] });
  await expect(alwaysNull.discoverLinear(source)).rejects.toThrow(/no thread array/);
  expect(calls).toBe(3);

  calls = 0;
  const alwaysEmpty = new XProvider("https://source.test", async () => {
    calls++;
    return Response.json({ code: 200, status: tweets[1], thread: [] });
  }, { threadRetryDelaysMs: [0, 0] });
  await expect(alwaysEmpty.discoverLinear(source)).rejects.toThrow(/empty thread/);
  expect(calls).toBe(3);

  calls = 0;
  const always503 = new XProvider("https://source.test", async () => {
    calls++;
    return new Response("unavailable", { status: 503 });
  }, { threadRetryDelaysMs: [0, 0] });
  await expect(always503.discoverLinear(source)).rejects.toThrow(/HTTP 503/);
  expect(calls).toBe(3);

  const controller = new AbortController();
  let abortedCalls = 0;
  const aborting = new XProvider("https://source.test", async () => {
    abortedCalls++;
    setTimeout(() => controller.abort(new Error("user cancelled")), 10);
    return Response.json({ code: 200, status: tweets[1], thread: null });
  }, { threadRetryDelaysMs: [5_000] });
  await expect(aborting.discoverLinear(source, controller.signal)).rejects.toThrow(/user cancelled/);
  expect(abortedCalls).toBe(1);
});

test("x.com thread discovery stops at other-author ancestors and preserves the seed's contiguous author chain", async () => {
  const otherRoot = { id: "99999999999999999001", author: { id: "other-1", screen_name: "other" }, text: "Prompt from another author" };
  const singleReply = {
    id: ids[0]!, author: { id: "author-1", screen_name: "mathmaker" }, text: "Single reply",
    replying_to: { status: otherRoot.id, screen_name: "other" },
  };
  const replyChain = [
    otherRoot,
    { ...tweets[0]!, replying_to: { status: otherRoot.id, screen_name: "other" } },
    tweets[1]!,
    tweets[2]!,
  ];

  // Single reply to another author resolves to [seed].
  const singleResolver = new SocialResolver({
    x: new XProvider("https://source.test", async () => Response.json({ code: 200, status: singleReply, thread: [otherRoot, singleReply] })),
  });
  const singleSelected = await singleResolver.resolveComposition([`https://x.com/mathmaker/status/${ids[0]}`], [], { threadExpansion: "on" });
  expect(singleSelected.posts.map(post => post.id)).toEqual([ids[0]!]);
  expect(composePlan(singleSelected.posts, singleSelected.policy).block.title).toBe("Post by @mathmaker");

  // Multi-post same-author thread replying to another author extracts the author's 3-post chain.
  const threadResolver = new SocialResolver({
    x: new XProvider("https://source.test", async () => Response.json({ code: 200, status: replyChain[2], thread: replyChain })),
  });
  const threadSelected = await threadResolver.resolveComposition([`https://x.com/mathmaker/status/${ids[1]}`], [], { threadExpansion: "on" });
  expect(threadSelected.posts.map(post => post.id)).toEqual([ids[0]!, ids[1]!, ids[2]!]);
  expect(threadSelected.posts.map(post => post.selection?.origin)).toEqual(["expanded", "explicit", "expanded"]);
  expect(composePlan(threadSelected.posts, threadSelected.policy).block.title).toBe("Thread by @mathmaker");

  // Re-entering a conversation after another speaker stops at that speaker.
  const intervening = [
    tweets[0]!,
    { id: "99999999999999999010", author: { id: "other-1", screen_name: "other" }, text: "Question", replying_to: { status: ids[0], screen_name: "mathmaker" } },
    { ...tweets[1]!, replying_to: { status: "99999999999999999010", screen_name: "other" } },
    tweets[2]!,
  ];
  const reenter = new XProvider("https://source.test", async () => Response.json({ code: 200, status: intervening[2], thread: intervening }));
  expect((await reenter.discoverLinear(parseSource(`https://x.com/mathmaker/status/${ids[1]}`))).posts.map(post => post.id)).toEqual([ids[1]!, ids[2]!]);

  // Reply to a deleted tweet by another author (or a tombstone earlier before another author) succeeds.
  const otherTombstone = { type: "tombstone", reason: "deleted", id: otherRoot.id };
  const replyToOtherDeleted = new XProvider("https://source.test", async () => Response.json({ code: 200, status: singleReply, thread: [otherTombstone, singleReply] }));
  expect((await replyToOtherDeleted.discoverLinear(parseSource(`https://x.com/mathmaker/status/${ids[0]}`))).posts.map(post => post.id)).toEqual([ids[0]!]);

  const earlierTombstone = new XProvider("https://source.test", async () => Response.json({ code: 200, status: singleReply, thread: [otherTombstone, otherRoot, singleReply] }));
  expect((await earlierTombstone.discoverLinear(parseSource(`https://x.com/mathmaker/status/${ids[0]}`))).posts.map(post => post.id)).toEqual([ids[0]!]);

  // A short author reply at depth > 32 of another speaker's conversation still succeeds.
  const deepOther = Array.from({ length: MAX_EXPANDED_SOURCE_POSTS + 2 }, (_, index) => ({
    id: String(7000000000000000000n + BigInt(index)),
    author: { id: "other-1", screen_name: "other" },
    text: `Other ${index}`,
    ...(index ? { replying_to: { status: String(7000000000000000000n + BigInt(index - 1)), screen_name: "other" } } : {}),
  }));
  const deepSeed = {
    id: ids[0]!, author: { id: "author-1", screen_name: "mathmaker" }, text: "Deep reply",
    replying_to: { status: deepOther.at(-1)!.id, screen_name: "other" },
  };
  const deepProvider = new XProvider("https://source.test", async () => Response.json({ code: 200, status: deepSeed, thread: [...deepOther, deepSeed] }));
  expect((await deepProvider.discoverLinear(parseSource(`https://x.com/mathmaker/status/${ids[0]}`))).posts.map(post => post.id)).toEqual([ids[0]!]);
});

test("x.com thread discovery still rejects same-author tombstones, unknown tombstones, skipped same-author parents, and downward tombstones", async () => {
  const source = parseSource(`https://x.com/mathmaker/status/${ids[1]}`);
  const sameAuthorTombstone = { type: "tombstone", reason: "deleted", id: ids[0] };
  await expect(new XProvider("https://source.test", async () => Response.json({
    code: 200, status: tweets[1], thread: [sameAuthorTombstone, tweets[1]],
  })).discoverLinear(source)).rejects.toThrow(/contains a deleted post/);

  const unknownParentReply = { ...tweets[1]!, replying_to: { status: ids[0] } };
  await expect(new XProvider("https://source.test", async () => Response.json({
    code: 200, status: unknownParentReply, thread: [sameAuthorTombstone, unknownParentReply],
  })).discoverLinear(source)).rejects.toThrow(/contains a deleted post/);

  const otherRoot = { id: "99999999999999999001", author: { id: "other-1", screen_name: "other" }, text: "Other" };
  await expect(new XProvider("https://source.test", async () => Response.json({
    code: 200, status: tweets[1], thread: [otherRoot, tweets[1]],
  })).discoverLinear(source)).rejects.toThrow(/unobserved same-author parent/);

  await expect(new XProvider("https://source.test", async () => Response.json({
    code: 200, status: tweets[1], thread: [tweets[0], tweets[1], { type: "tombstone", reason: "deleted", id: ids[2] }],
  })).discoverLinear(source)).rejects.toThrow(/contains a deleted post/);
});
