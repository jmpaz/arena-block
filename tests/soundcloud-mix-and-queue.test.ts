import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createContext, runInContext } from "node:vm";
import { composePlan, planHash } from "../packages/core/compose.ts";
import { publicationFields, publicationPayload } from "../packages/core/capture.ts";
import { verifyPublication } from "../packages/core/verification.ts";
import { blockPlanSchema } from "../packages/core/types.ts";
import { parseSource } from "../packages/core/url.ts";
import { resolveSoundCloudShareURL } from "../packages/core/source-redirects.ts";
import { soundCloudPostFromPage } from "../packages/core/providers/soundcloud-native.ts";
import { SocialResolver } from "../src/providers/index.ts";
import { SoundCloudProvider, type YtDlpRunner } from "../src/providers/soundcloud.ts";
import { buildMixChaptersMetadata, renderPlan, run, selectMixBitrate } from "../src/render.ts";
import { createService } from "../src/service.ts";
import { ArenaClient, ArenaPublisher } from "../src/arena.ts";
import { ArenaBlockStore } from "../src/store.ts";
import { SaveGateway } from "../src/save-gateway.ts";
import { prepareSaveIntent } from "../src/save-intent.ts";
import { userConfigSchema } from "../src/config.ts";
import { ArenaBlockClient } from "../src/client.ts";
import { requiredPlanCapabilities } from "../src/plan-capabilities.ts";
import { MockApi } from "./fixtures/remote-api.ts";

const dirs: string[] = [];
afterAll(async () => { await Promise.all(dirs.map(dir => rm(dir, { recursive: true, force: true }))); });

const art = "https://i1.sndcdn.com/artworks-mix-original.jpg";
const publicPlaylistURL = "https://soundcloud.com/example-artist/sets/night-drives";
const privatePlaylistURL = "https://soundcloud.com/example-artist/sets/unreleased-demos/s-TnENBOiJRmM";

async function sineMp3(frequency: number, duration: number): Promise<Uint8Array<ArrayBuffer>> {
  const child = Bun.spawn([
    "ffmpeg", "-nostdin", "-loglevel", "error",
    "-f", "lavfi", "-i", `sine=frequency=${frequency}:duration=${duration}`,
    "-c:a", "libmp3lame", "-b:a", "128k", "-f", "mp3", "pipe:1",
  ], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const [bytes, stderr, status] = await Promise.all([
    new Response(child.stdout).arrayBuffer(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (status !== 0) throw new Error(stderr);
  return new Uint8Array(bytes);
}

const privatePlaylistInfo = () => ({
  id: "set-priv-99",
  title: "Unreleased Demos",
  description: "Late-night sessions.",
  uploader: "Example Artist",
  availability: "private",
  webpage_url: "https://soundcloud.com/example-artist/sets/unreleased-demos",
  secret_token: "s-TnENBOiJRmM",
  playlist_count: 2,
  thumbnail: art,
  entries: [
    {
      id: "pt1", title: "Warmup Sketch", artists: ["Example Artist"], duration: 1.0,
      webpage_url: "https://soundcloud.com/example-artist/warmup-sketch",
      secret_token: "s-TrackOneTok1", availability: "private",
    },
    {
      id: "pt2", title: "Public Encore", artists: ["Guest Artist"], duration: 1.5,
      webpage_url: "https://soundcloud.com/guest-artist/public-encore?si=messy",
      availability: "public",
    },
  ],
});

describe("SoundCloud private playlist share links", () => {
  test("canonicalizes path and query private playlist tokens while stripping tracking params", () => {
    expect(parseSource(`${privatePlaylistURL}?si=51a511cde7d94c&utm_source=clipboard&utm_medium=text#comments`)).toEqual({
      provider: "soundcloud", kind: "playlist", id: "unreleased-demos",
      canonicalUrl: privatePlaylistURL, privateShare: true,
    });
    expect(parseSource("https://m.soundcloud.com/example-artist/sets/unreleased-demos?secret_token=s-TnENBOiJRmM&si=tracking")).toEqual({
      provider: "soundcloud", kind: "playlist", id: "unreleased-demos",
      canonicalUrl: privatePlaylistURL, privateShare: true,
    });
    for (const bad of [
      "https://soundcloud.com/example-artist/sets/unreleased-demos/s-ab",
      "https://soundcloud.com/example-artist/sets/unreleased-demos/not-a-token",
      "https://soundcloud.com/example-artist/sets/unreleased-demos/s-TnENBOiJRmM?secret_token=s-DifferentToken",
      "https://soundcloud.com/example-artist/solo-track/s-TnENBOiJRmM",
      "https://soundcloud.com/example-artist/solo-track?secret_token=s-TnENBOiJRmM",
    ]) expect(() => parseSource(bad)).toThrow();
  });

  test("resolves on.soundcloud.com short link redirecting to a private playlist share URL", async () => {
    const share = "https://on.soundcloud.com/PrivPlaylistShare";
    const resolved = await resolveSoundCloudShareURL(share, async () =>
      new Response(null, { status: 302, headers: { location: `${privatePlaylistURL}?si=abc123&utm_source=ios` } }));
    expect(resolved).toBe(privatePlaylistURL);
  });

  test("resolves private playlist metadata via yt-dlp and native HTML hydration while keeping public URLs strict", async () => {
    const source = parseSource(privatePlaylistURL);
    const provider = new SoundCloudProvider(async () => ({ stdout: JSON.stringify(privatePlaylistInfo()), stderr: "" }));
    const post = await provider.resolve(source);
    expect(post.canonicalUrl).toBe(privatePlaylistURL);
    expect(post.soundcloud).toMatchObject({
      kind: "playlist",
      privateShare: true,
      declaredTrackCount: 2,
      tracks: [
        { id: "pt1", title: "Warmup Sketch", url: "https://soundcloud.com/example-artist/warmup-sketch/s-TrackOneTok1", durationSeconds: 1.0 },
        { id: "pt2", title: "Public Encore", url: "https://soundcloud.com/guest-artist/public-encore", durationSeconds: 1.5 },
      ],
    });
    const html = `<script>window.__sc_hydration = ${JSON.stringify([{ hydratable: "playlist", data: {
      kind: "playlist", id: 9001, title: "Unreleased Demos", permalink_url: "https://soundcloud.com/example-artist/sets/unreleased-demos",
      secret_token: "s-TnENBOiJRmM", sharing: "private", user: { username: "Example Artist" },
      description: "Late-night sessions.", artwork_url: art, track_count: 2,
      tracks: [
        { kind: "track", id: 11, title: "Warmup Sketch", sharing: "private", permalink_url: "https://soundcloud.com/example-artist/warmup-sketch", secret_token: "s-TrackOneTok1", duration: 1000, user: { username: "Example Artist" } },
        { kind: "track", id: 12, title: "Public Encore", sharing: "public", permalink_url: "https://soundcloud.com/guest-artist/public-encore", duration: 1500, user: { username: "Guest Artist" } },
      ],
    } }])};</script>`;
    if (source.provider !== "soundcloud") throw new Error("expected soundcloud");
    const nativePost = soundCloudPostFromPage(source, html);
    expect(nativePost.soundcloud).toMatchObject({ kind: "playlist", privateShare: true, declaredTrackCount: 2 });
    const plan = composePlan([nativePost], { soundcloudPlaylist: "mix" });
    expect(requiredPlanCapabilities(plan)).toContain("soundcloud-playlist-mix-v1");
    expect(requiredPlanCapabilities(plan)).toContain("soundcloud-private-share-v1");
  });
});

describe("SoundCloud playlist audio mix / collage mode", () => {
  test("composes a deterministic chaptered audio mix plan with cumulative timestamps and source links", async () => {
    const provider = new SoundCloudProvider(async () => ({ stdout: JSON.stringify(privatePlaylistInfo()), stderr: "" }));
    const posts = await new SocialResolver({ soundcloud: provider }).resolve([privatePlaylistURL]);
    const mixPlan = blockPlanSchema.parse(composePlan(posts, { soundcloudPlaylist: "mix" }));
    expect(mixPlan.block.kind).toBe("audio");
    expect(mixPlan.block.title).toBe("Unreleased Demos");
    expect(mixPlan.block.canonicalSource).toBe(privatePlaylistURL);
    expect(mixPlan.block.selectedMedia).toEqual(["1.1"]);
    expect(mixPlan.block.artworkUrl).toBe(art);
    expect(mixPlan.sources[0]!.media[0]).toMatchObject({
      ref: "1.1", kind: "audio", mimeType: "audio/mpeg", acquisition: "soundcloud-playlist-mix", durationSeconds: 2.5,
    });
    expect(mixPlan.block.markdown).toContain("Mix · 2 tracks · 0:02");
    expect(mixPlan.block.markdown).toContain("1. `0:00` [Warmup Sketch — Example Artist](https://soundcloud.com/example-artist/warmup-sketch/s-TrackOneTok1) (0:01)");
    expect(mixPlan.block.markdown).toContain("2. `0:01` [Public Encore — Guest Artist](https://soundcloud.com/guest-artist/public-encore) (0:01)");
    expect(mixPlan.block.markdown).toContain(`Source: [SoundCloud playlist](${privatePlaylistURL})`);
    const { hash, ...body } = mixPlan;
    expect(planHash(body)).toBe(hash);
    const viaAudioMedia = blockPlanSchema.parse(composePlan(posts, { media: "audio" }));
    expect(viaAudioMedia.block.kind).toBe("audio");
    expect(viaAudioMedia.sources[0]!.media[0]!.acquisition).toBe("soundcloud-playlist-mix");
    const backToCover = blockPlanSchema.parse(composePlan(mixPlan.sources, { soundcloudPlaylist: "auto", media: "auto" }));
    expect(backToCover.block.kind).toBe("image");
    expect(backToCover.sources[0]!.media).toEqual([]);
    expect(requiredPlanCapabilities(backToCover)).not.toContain("soundcloud-playlist-mix-v1");
  });

  test("renders a chaptered MP3 mix from multiple tracks with gap option and verifies end-to-end publication", async () => {
    const [track1Bytes, track2Bytes] = await Promise.all([sineMp3(440, 1.0), sineMp3(660, 1.5)]);
    const provider = new SoundCloudProvider(async () => ({ stdout: JSON.stringify(privatePlaylistInfo()), stderr: "" }));
    const posts = await new SocialResolver({ soundcloud: provider }).resolve([privatePlaylistURL]);
    const mixPlan = blockPlanSchema.parse(composePlan(posts, { soundcloudPlaylist: "mix", soundcloudMixGapSeconds: 0.5 }));
    const directory = await mkdtemp(join(tmpdir(), "arena-sc-mix-")); dirs.push(directory);
    const urlsSeen: string[] = [];
    const ytDlp: YtDlpRunner = async args => {
      const url = args.at(-1)!;
      urlsSeen.push(url);
      const output = args[args.indexOf("--output") + 1]!.replace("%(ext)s", "mp3");
      await Bun.write(output, url.includes("warmup-sketch") ? track1Bytes : track2Bytes);
      return { stdout: "", stderr: "" };
    };
    const rendered = await renderPlan(mixPlan, directory, { ytDlp });
    expect(rendered).toBeDefined();
    expect(rendered!.extension).toBe("mp3");
    expect(rendered!.mimeType).toBe("audio/mpeg");
    expect(urlsSeen.sort()).toEqual([
      "https://soundcloud.com/example-artist/warmup-sketch/s-TrackOneTok1",
      "https://soundcloud.com/guest-artist/public-encore",
    ]);
    const probed = JSON.parse(await run(["ffprobe", "-v", "error", "-show_chapters", "-show_format", "-of", "json", rendered!.path])) as {
      format?: { duration?: string }; chapters?: Array<{ start_time?: string; end_time?: string; tags?: { title?: string } }>;
    };
    expect(Number(probed.format?.duration)).toBeGreaterThan(2.8);
    expect(Number(probed.format?.duration)).toBeLessThan(3.3);
    expect(probed.chapters).toHaveLength(2);
    expect(probed.chapters![0]!.tags?.title).toBe("Warmup Sketch — Example Artist");
    expect(probed.chapters![1]!.tags?.title).toBe("Public Encore — Guest Artist");
    expect(await readdir(join(directory, ".staging"))).toEqual([]);

    const api = new MockApi(), originalFetch = api.fetch;
    api.fetch = async (input, init) => {
      const response = await originalFetch(input, init);
      if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/blocks")) {
        const block = [...api.blocks.values()].at(-1)!;
        block.type = "Attachment";
        block.image = { src: "https://arena-copied.invalid/mix-cover.jpg" };
        block.attachment = { content_type: "audio/mpeg", url: JSON.parse(String(init.body)).value };
      }
      return response;
    };
    const store = new ArenaBlockStore(join(directory, "state.sqlite"));
    try {
      const client = new ArenaClient("fixture", "https://arena.invalid/v3", (...args) => api.fetch(...args), 100);
      const publisher = new ArenaPublisher(client, store, {
        publicBaseUrl: "https://media.invalid", mediaDirectory: directory,
        render: (plan, path, opts) => renderPlan(plan, path, { ...opts, ytDlp }),
        verifyTimeoutMs: 100, pollIntervalMs: 1,
      });
      const receipt = await publisher.publish({ plan: mixPlan, destinations: ["901"], force: false });
      expect(receipt.status).toBe("verified");
      expect(api.calls.find(c => c.method === "POST" && c.path === "/blocks")?.body).toMatchObject({
        original_source_url: privatePlaylistURL,
        cover_url: art,
      });
      const payload = publicationPayload(mixPlan, "https://media.invalid", { hash: rendered!.hash, extension: "mp3" }, [901]);
      expect(() => verifyPublication(mixPlan, {
        state: "available", type: "Attachment", title: "Unreleased Demos",
        description: { markdown: publicationFields(mixPlan).description },
        source: { url: privatePlaylistURL },
        attachment: { content_type: "audio/mpeg", url: payload.value },
      }, { state: "available" })).not.toThrow();
    } finally { store.close(); }
  });

  test("selectMixBitrate adapts bitrate to attachment budget and rejects oversized mixes", () => {
    expect(selectMixBitrate(600, 250 * 1024 * 1024)).toBe(320_000);
    expect(selectMixBitrate(7200, 250 * 1024 * 1024)).toBe(256_000);
    expect(selectMixBitrate(12000, 250 * 1024 * 1024)).toBe(160_000);
    expect(selectMixBitrate(15000, 250 * 1024 * 1024)).toBe(128_000);
    expect(() => selectMixBitrate(30000, 250 * 1024 * 1024)).toThrow("attachment limit");
    const chapters = buildMixChaptersMetadata("Demo", "Artist", publicPlaylistURL, [
      { title: "One", artists: ["A"], durationSeconds: 10 },
      { title: "Two", artists: ["B"], durationSeconds: 20 },
    ], 1);
    expect(chapters).toContain("START=0\nEND=10000");
    expect(chapters).toContain("START=11000\nEND=31000");
  });

  test("aborts cleanly and leaves no staged files when any track download fails", async () => {
    const provider = new SoundCloudProvider(async () => ({ stdout: JSON.stringify(privatePlaylistInfo()), stderr: "" }));
    const posts = await new SocialResolver({ soundcloud: provider }).resolve([privatePlaylistURL]);
    const mixPlan = blockPlanSchema.parse(composePlan(posts, { soundcloudPlaylist: "mix" }));
    const directory = await mkdtemp(join(tmpdir(), "arena-sc-mix-fail-")); dirs.push(directory);
    await expect(renderPlan(mixPlan, directory, {
      ytDlp: async () => { throw new Error("fragment 404"); },
    })).rejects.toThrow("fragment 404");
    expect(await readdir(join(directory, ".staging"))).toEqual([]);
  });

  test("rebuilt JavaScriptCore iOS bundle composes private playlist mixes", async () => {
    const bundle = await Bun.file(new URL("../ios/Sources/CaptureRuntime/Resources/capture-core.js", import.meta.url)).text();
    const html = `<html><script>window.__sc_hydration = ${JSON.stringify([{ hydratable: "playlist", data: {
      kind: "playlist", id: 9001, title: "Unreleased Demos", permalink_url: "https://soundcloud.com/example-artist/sets/unreleased-demos",
      secret_token: "s-TnENBOiJRmM", sharing: "private", user: { username: "Example Artist" },
      description: "Late-night sessions.", artwork_url: art, track_count: 1,
      tracks: [{ kind: "track", id: 11, title: "Warmup Sketch", sharing: "private", permalink_url: "https://soundcloud.com/example-artist/warmup-sketch", secret_token: "s-TrackOneTok1", duration: 1000, user: { username: "Example Artist" } }],
    } }])};</script></html>`;
    let done!: (v: { value: string | null; error: string | null }) => void;
    const promise = new Promise<{ value: string | null; error: string | null }>(resolve => { done = resolve; });
    const context = createContext({
      nativeSHA256: (value: string) => createHash("sha256").update(value).digest("hex"),
      setTimeout, clearTimeout, nativeCancelHTTP: () => {},
      nativeHTTP: (id: number, raw: string) => {
        const req = JSON.parse(raw);
        queueMicrotask(() => context.captureHTTPComplete(id, JSON.stringify({
          status: 200, headers: { "content-type": "text/html" }, body: html, url: req.url,
        })));
      },
      nativeResolveComplete: (_id: string, value: string | null, error: string | null) => done({ value, error }),
    });
    runInContext(bundle, context);
    context.captureResolve("sc-mix", JSON.stringify([privatePlaylistURL]), JSON.stringify({ soundcloudPlaylist: "mix" }));
    const res = await promise;
    expect(res.error).toBeNull();
    const plan = JSON.parse(res.value!).plan;
    expect(plan.block.kind).toBe("audio");
    expect(plan.block.canonicalSource).toBe(privatePlaylistURL);
    expect(plan.sources[0].media[0].acquisition).toBe("soundcloud-playlist-mix");
  });
});

describe("Daemon bounded worker queue and detached saves", () => {
  test("queues async saves above concurrency limit, lists jobs via GET /v1/saves, and cancels queued jobs cleanly", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arena-queue-")); dirs.push(directory);
    const api = new MockApi();
    const store = new ArenaBlockStore(join(directory, "state.sqlite"));
    let activeNow = 0, peakActive = 0;
    const releases: Array<() => void> = [];
    const client = new ArenaClient("fixture", "https://arena.invalid/v3", async (input, init) => {
      if (init?.method === "POST" && new URL(String(input)).pathname.endsWith("/blocks")) {
        activeNow++;
        peakActive = Math.max(peakActive, activeNow);
        await new Promise<void>(resolve => releases.push(() => { activeNow--; resolve(); }));
      }
      return api.fetch(input, init);
    }, 5000);
    const publisher = new ArenaPublisher(client, store, {
      publicBaseUrl: "https://media.invalid", mediaDirectory: join(directory, "media"),
      verifyTimeoutMs: 500, pollIntervalMs: 1,
    });
    const gateway = new SaveGateway(client, publisher, store, { profile: "shared" }, undefined, 30_000, 2, 10);
    const config = userConfigSchema.parse({});
    const makeSubmission = (n: number) => {
      const plan = composePlan([{
        provider: "x", id: String(1000 + n), canonicalUrl: `https://x.com/user/status/${1000 + n}`,
        author: { handle: "user" }, text: `Queued item ${n}`, media: [],
      }], { media: "none" });
      const intent = prepareSaveIntent(plan, config, { origin: "cli", initiator: { kind: "human" }, destinations: ["901"], operation: "publish" });
      return { plan, snapshot: intent.snapshot, snapshotSha256: intent.snapshotSha256 };
    };
    const subs = [1, 2, 3, 4].map(makeSubmission);
    const pendingPromises = subs.map(sub => gateway.save(sub, "cli").catch(err => err));
    await new Promise(resolve => setTimeout(resolve, 40));
    expect(peakActive).toBeLessThanOrEqual(2);
    const listedActive = gateway.list({ activeOnly: true });
    expect(listedActive).toHaveLength(4);
    expect(listedActive.filter(item => item.queued).length).toBeGreaterThanOrEqual(2);

    const cancelledId = subs[3]!.snapshot.saveId;
    const cancelRes = gateway.cancel(cancelledId);
    expect(cancelRes.cancelRequested).toBe(true);

    while (releases.length > 0 || gateway.list({ activeOnly: true }).length > 0) {
      while (releases.length > 0) releases.shift()!();
      await new Promise(resolve => setTimeout(resolve, 15));
    }
    await Promise.all(pendingPromises);
    expect(peakActive).toBe(2);
    expect(api.creates()).toBe(3);
    const summary = gateway.list({ limit: 10 });
    expect(summary.filter(item => item.phase === "saved")).toHaveLength(3);
    expect(summary.find(item => item.saveId === cancelledId)?.phase).toBe("cancelled");
    await gateway.close();
    store.close();
  });

  test("GET /v1/saves returns queued and completed saves through ArenaBlockClient", async () => {
    const directory = await mkdtemp(join(tmpdir(), "arena-jobs-http-")); dirs.push(directory);
    const api = new MockApi();
    const service = createService({
      host: "127.0.0.1", port: 0, publicBaseUrl: "https://media.invalid",
      stateDirectory: directory, mediaDirectory: join(directory, "media"),
      accessToken: "test-token", arenaToken: "arena-token",
    }, {
      client: new ArenaClient("arena-token", "https://arena.invalid/v3", (...args) => api.fetch(...args), 500),
    });
    const cliClient = new ArenaBlockClient("https://daemon.invalid", "test-token",
      async (input, init) => service.handler(new Request(String(input), init)));
    try {
      const plan = composePlan([{
        provider: "x", id: "5555", canonicalUrl: "https://x.com/user/status/5555",
        author: { handle: "user" }, text: "Detached post", media: [],
      }], { media: "none" });
      const intent = prepareSaveIntent(plan, userConfigSchema.parse({}), { origin: "cli", initiator: { kind: "human" }, destinations: ["901"], operation: "publish" });
      const queued = await cliClient.queueIntent(plan, intent);
      expect(queued.saveId).toBe(intent.snapshot.saveId);
      for (let i = 0; i < 40; i++) {
        const list = await cliClient.listSaves({ limit: 10 });
        const found = list.find(item => item.saveId === queued.saveId);
        if (found && !found.active) {
          expect(found.phase).toBe("saved");
          expect(found.blockUrl).toContain("are.na/block/");
          expect(found.title).toBe("Post by @user");
          break;
        }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      const finalList = await cliClient.listSaves({ limit: 5 });
      expect(finalList[0]!.saveId).toBe(queued.saveId);
      expect(finalList[0]!.phase).toBe("saved");
    } finally { await service.close(); }
  });
});
