import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import { ThreadsProvider, threadsPostFromPage } from "../src/providers/threads.ts";
import { SocialResolver } from "../src/providers/index.ts";
import { parseSource } from "../src/url.ts";
import { composePlan } from "../src/compose.ts";
import { blockPlanSchema } from "../src/types.ts";
import { captureSource, publicationFields } from "../src/capture.ts";
import { permissionManifest } from "../extension/permission-policy.ts";
import { requiredOrigins, resolveCapture } from "../extension/src/core.ts";

const url = "https://www.threads.com/@alice/post/Fixture_123";
const source = parseSource(url);
if (source.provider !== "threads") throw new Error("Invalid Threads fixture");
const image = (id: string) => ({ pk: id, media_type: 1, original_width: 1200, original_height: 1600, accessibility_caption: `Source alt ${id}`,
  image_versions2: { candidates: [{ url: `https://scontent.cdninstagram.com/${id}-small.jpg`, width: 300, height: 400 },
    { url: `https://scontent.cdninstagram.com/${id}.jpg`, width: 1200, height: 1600 }] } });
const video = { ...image("video"), media_type: 2, original_width: 720, original_height: 1280,
  video_versions: [{ url: "https://video.cdninstagram.com/movie.mp4", type: 101 }], video_duration: 12.5 };
const post = () => ({ code: "Fixture_123", pk: "100", id: "100_alice", permalink: url, user: { username: "alice", full_name: "Alice", text_post_app_is_private: false },
  caption: { text: "Caption 👋\n\nSecond paragraph" }, taken_at: 1794166231, media_type: 8,
  carousel_media: [image("one"), video, image("two"), video], carousel_media_count: 4, text_post_app_info: { is_reply: false, share_info: { quoted_post: null } } });
const emptyView = () => ({ posts: { edges: [], page_info: { has_next_page: false, end_cursor: null } }, post_ids: { edges: [] } });
const page = (...records: any[]) => `<html><meta property="og:description" content="Not source text"><script>throw new Error("Never execute")</script><script type="application/json">${JSON.stringify({ require: records.flatMap(record => [
  { __bbox: { result: { data: { media: record } } } },
  { __bbox: { result: { data: { media: { pk: record.pk, id: record.id, text_post_app_info: {
    is_reply: false, reply_level: 0, containing_thread: emptyView(), self_thread: emptyView(),
  } } } } } },
]) })}</script></html>`;
const provider = (record: unknown) => new ThreadsProvider(async () => new Response(page(record)));

describe("Threads sources", () => {
  test("canonicalizes both domains and discards share tracking", () => {
    for (const host of ["threads.net", "www.threads.net", "threads.com", "www.threads.com"]) {
      const input = `https://${host}/@alice/post/Fixture_123/?xmt=tracking&slof=1#reply`;
      expect(parseSource(input)).toEqual({ provider: "threads", handle: "alice", id: "Fixture_123", canonicalUrl: url });
      expect(captureSource(input)).toEqual({ kind: "social", url });
    }
    for (const input of ["http://threads.com/@alice/post/A", "https://user:pass@threads.com/@alice/post/A", "https://threads.com:9999/@alice/post/A",
      "https://threads.com/@alice", "https://threads.com/@alice/post/A/extra", "https://threads.net/t/A", "https://threads.com/@alice/post/%2Fbad"]) {
      expect(() => parseSource(input)).toThrow();
    }
  });

  test("uses the canonical public page without cookies, credentials, or redirects", async () => {
    const p = new ThreadsProvider(async (input, init) => {
      expect(input).toBe(url); expect(init?.credentials).toBe("omit"); expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("accept")).toBe("text/html"); expect(init?.signal).toBeDefined();
      return new Response(page(post()));
    });
    expect((await p.resolve(source)).id).toBe("Fixture_123");
  });

  test("retains mixed-carousel order, every video, full images, alt text, and UTC timestamps", async () => {
    const posts = await new SocialResolver({ threads: provider(post()) }).resolve([url]);
    const plan = blockPlanSchema.parse(composePlan(posts));
    expect(posts[0]!.media.map(m => m.kind)).toEqual(["image", "video", "image", "video"]);
    expect(posts[0]!.media[0]!.url).toBe("https://scontent.cdninstagram.com/one.jpg");
    expect(posts[0]!.media[0]!.alt).toBe("Source alt one");
    expect(posts[0]!.media[1]!.width).toBe(720);
    expect(posts[0]!.media[1]!.height).toBe(1280);
    expect(posts[0]!.media[1]!.durationSeconds).toBe(12.5);
    expect(posts[0]!.media[1]!.posterUrl).toBe("https://scontent.cdninstagram.com/video.jpg");
    expect(posts[0]!.postedAt).toBe(new Date(1794166231 * 1000).toISOString());
    expect(plan.block.kind).toBe("video");
    expect(plan.block.selectedMedia).toEqual(["1.1", "1.2", "1.3", "1.4"]);
    expect(plan.block.markdown).toBe(post().caption.text);
    expect(composePlan(posts, { media: "images" }).block.selectedMedia).toEqual(["1.1", "1.3"]);
    expect(composePlan(posts, { media: "none" }).block.kind).toBe("text");
    expect(composePlan(posts, { media: "none" }).block.markdown).toContain("*[image, video, image, video]*");
  });

  test("captures text-only posts, captionless video replies, and ordered explicit primaries", async () => {
    for (const record of [{ ...post(), media_type: 19, carousel_media: null }, { ...post(), ...video, caption: null, carousel_media: null }]) {
      const posts = await new SocialResolver({ threads: provider(record) }).resolve([url]);
      expect(composePlan(posts).block.kind).toBe(record.media_type === 19 ? "text" : "video");
      expect(posts[0]!.text).toBe(record.caption?.text ?? "");
    }
    const calls: string[] = [];
    const p = new ThreadsProvider(async input => {
      calls.push(input); const id = input.split("/").at(-1)!;
      return new Response(page({ ...post(), code: id, permalink: input, caption: { text: id } }));
    });
    const resolved = await new SocialResolver({ threads: p }).resolveComposition([url, url.replace("Fixture_123", "Second"), url.replace("www.threads.com", "threads.net")]);
    expect(calls).toHaveLength(2); expect(resolved.posts.map(p => p.id)).toEqual(["Fixture_123", "Second"]);
  });

  test("preserves embedded quotes and bounds their traversal", async () => {
    const quote = { ...post(), code: "Quote", permalink: "https://www.threads.com/@bob/post/Quote", user: { username: "bob" }, caption: { text: "Quoted text" }, media_type: 19, carousel_media: null };
    const record = { ...post(), text_post_app_info: { share_info: { quoted_post: quote } } };
    const result = await provider(record).resolve(source);
    expect(result.quote?.author.handle).toBe("bob"); expect(result.quote?.text).toBe("Quoted text");
    expect((await provider(record).resolve(source, undefined, { quoteDepth: 0 })).quoteBoundary?.status).toBe("depth_limit");
    expect((await provider(record).resolve(source, undefined, { quote: "omit" })).quote).toBeUndefined();
    const broken = { ...record, text_post_app_info: { share_info: { quoted_post: { ...quote, caption: undefined } } } };
    expect((await provider(broken).resolve(source)).quoteBoundary?.status).toBe("unavailable");
  });

  test("rejects unavailable, mismatched, incomplete, private, and unsafe source records", async () => {
    for (const change of [
      { code: "Other" }, { user: { username: "wrong" } }, { permalink: url.replace("Fixture_123", "Wrong") },
      { user: { username: "alice", text_post_app_is_private: true } }, { taken_at: "invalid" }, { caption: undefined },
      { caption: {} }, { carousel_media: [] }, { carousel_media_count: 5 }, { carousel_media: [image("one"), { media_type: 2 }] },
      { carousel_media: [{ ...image("one"), image_versions2: { candidates: [{ url: "file:///private/photo.jpg" }] } }] },
      { carousel_media: [{ ...image("one"), image_versions2: { candidates: [{ url: "https://cdninstagram.com.evil.test/image.jpg" }] } }] },
      { text_post_app_info: { is_post_unavailable: true } }, { text_post_app_info: { snippet_attachment_info: { text: "truncated" } } },
      { text_post_app_info: { profile_update_attachment_info: { username: "bob" } } },
      { caption_add_on: { text: "Additional text" } }, { carousel_media: [{ ...image("one"), media_type: "1" }] },
    ]) await expect(provider({ ...post(), ...change }).resolve(source)).rejects.toThrow();
    expect(() => threadsPostFromPage(source, "<html>Log in to Threads</html>")).toThrow("unavailable");
    expect(() => threadsPostFromPage(source, page(post(), { ...post(), caption: { text: "Conflicting revision" } }))).toThrow("conflicting");
    expect(() => threadsPostFromPage(source, " ".repeat(4_000_001))).toThrow("limit");
    expect(threadsPostFromPage(source, page(post(), post())).text).toBe(post().caption.text);
  });

  test("accepts independently signed duplicate media without changing acquisition URLs", () => {
    const a = structuredClone({ ...post(), ...video, carousel_media: null });
    const b = structuredClone(a);
    a.video_versions[0]!.url = "https://video.cdninstagram.com/movie.mp4?efg=encoding&oh=first&_nc_gid=one&_nc_ss=7c20f";
    b.video_versions[0]!.url = "https://video.cdninstagram.com/movie.mp4?_nc_ss=7a20f&oh=second&efg=encoding&_nc_gid=two";
    a.image_versions2.candidates[1]!.url += "?stp=thumbnail&oh=first&_nc_gid=one";
    b.image_versions2.candidates[1]!.url += "?oh=second&stp=thumbnail&_nc_gid=two&_nc_ad=z-m&_nc_cid=0";
    const result = threadsPostFromPage(source, page(a, b));
    expect([a.video_versions[0]!.url, b.video_versions[0]!.url]).toContain(result.media[0]!.url);
    for (const change of [
      (r: typeof b) => { r.caption.text = "Different caption"; },
      (r: typeof b) => { r.video_versions[0]!.url = r.video_versions[0]!.url.replace("movie.mp4", "other.mp4"); },
      (r: typeof b) => { r.video_versions[0]!.url = r.video_versions[0]!.url.replace("encoding", "other-encoding"); },
      (r: typeof b) => { r.image_versions2.candidates[1]!.url = r.image_versions2.candidates[1]!.url.replace("thumbnail", "cropped"); },
      (r: typeof b) => { r.video_duration = 7; },
    ]) {
      const changed = structuredClone(b); change(changed);
      expect(() => threadsPostFromPage(source, page(a, changed))).toThrow("conflicting");
    }
  });

  test("surfaces HTTP failures and cancellation without fallback", async () => {
    for (const status of [401, 403, 404, 429, 503]) {
      let calls = 0;
      const p = new ThreadsProvider(async () => { calls++; return new Response("Unavailable", { status }); });
      await expect(p.resolve(source)).rejects.toThrow(String(status)); expect(calls).toBe(1);
    }
    const p = new ThreadsProvider(async (_input, init) => { init?.signal?.throwIfAborted(); return new Response(page(post())); });
    await expect(p.resolve(source, AbortSignal.abort())).rejects.toThrow();
  });

  test("browser capture routes Threads through its provider and declares only its source origin", async () => {
    expect(requiredOrigins([url, url.replace("threads.com", "threads.net")])).toEqual(["https://www.threads.com/*"]);
    expect(permissionManifest("named-sources", false, []).optional_host_permissions).toContain("https://www.threads.com/*");
    const plan = await resolveCapture({ primary: [url], extras: [], policy: {} }, undefined, (async (input, init) => {
      expect(String(input)).toBe(url); expect(init?.credentials).toBe("omit"); return new Response(page(post()));
    }) as typeof fetch);
    expect(plan.sources[0]!.provider).toBe("threads"); expect(plan.block.selectedMedia).toHaveLength(4);
  });

  test("rebuilt native bundle captures Threads with the same plan as the portable resolver", async () => {
    const bundle = await Bun.file(new URL("../ios/Sources/CaptureRuntime/Resources/capture-core.js", import.meta.url)).text();
    const records = [post(), { ...post(), ...video, caption: null, carousel_media: null }, { ...post(), media_type: 19, carousel_media: null }];
    for (const record of records) {
      const resolved = await new SocialResolver({ threads: provider(record) }).resolveComposition([url]);
      const expected = composePlan(resolved.posts, resolved.policy);
      let complete!: (value: string, error: string | null) => void;
      const context = createContext({
        nativeSHA256: (value: string) => createHash("sha256").update(value).digest("hex"),
        setTimeout: (callback: () => void, delay: number) => setTimeout(callback, delay).unref(), clearTimeout, nativeCancelHTTP: () => {},
        nativeHTTP: (id: number, request: string) => {
          const input = JSON.parse(request);
          expect(input.url).toBe(url); expect(input.headers.accept).toBe("text/html"); expect(input.redirect).toBe("error");
          queueMicrotask(() => context.captureHTTPComplete(id, JSON.stringify({ status: 200, url, headers: { "content-type": "text/html" }, body: page(record) })));
        },
        nativeResolveComplete: (_id: string, value: string, error: string | null) => complete(value, error),
      });
      runInContext(bundle, context);
      expect(JSON.parse(context.captureSource(url)).kind).toBe("social");
      const response = await new Promise<string>((done, fail) => {
        complete = (value, error) => error ? fail(new Error(error)) : done(value);
        context.captureResolve("threads", JSON.stringify([url]), "{}");
      });
      const result = JSON.parse(response);
      expect(result.plan).toEqual(expected); expect(result.fields).toEqual(publicationFields(expected));
    }
  });
});
