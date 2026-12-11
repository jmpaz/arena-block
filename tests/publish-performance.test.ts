import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createService } from "../src/service.ts";
import { run } from "../src/render.ts";
import { composePlan } from "../src/compose.ts";
import { MockApi } from "./fixtures/remote-api.ts";
import type { ResolvedPost } from "../src/types.ts";

const post: ResolvedPost = { provider: "x", id: "1", canonicalUrl: "https://x.com/fixture/status/1",
  author: { handle: "fixture" }, text: "Publish fixture", media: [] };

test.each([
  { remote: false, extras: ["active", "later"] }, { remote: true, extras: ["active", "later"] }, { remote: true, extras: [] },
  { remote: true, extras: ["active", "later"], video: true },
])("CLI publish against 1,500-block channels %j", async ({ remote, extras, video = false }) => {
  const directory = await mkdtemp(join(tmpdir(), "arena-publish-perf-"));
  const api = new MockApi(), requests: URL[] = [], routes: string[] = [];
  const config = { defaultChannel: { channel: "901", mode: "always" },
    provenance: { local: false, remoteSnapshot: remote ? "full" : "none" } };
  const recent = Array.from({ length: 1499 }, (_, i) => ({ id: i + 1, type: "Text", connection: { id: i + 2000 } }));
  const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const url = new URL(req.url);
    requests.push(url);
    const raw = await req.text();
    const response = await api.fetch(req.url, { method: req.method, redirect: "error", body: raw || undefined });
    if (video && req.method === "POST" && url.pathname.endsWith("/blocks")) {
      const path = new URL(JSON.parse(raw).value).pathname;
      const asset = await fetch(new URL(path, owner.url));
      expect(asset.headers.get("content-type")).toBe("video/mp4");
      const hash = new Bun.CryptoHasher("sha256").update(await asset.arrayBuffer()).digest("hex");
      expect(path).toBe(`/media/${hash}.mp4`);
      api.blocks.get(10000)!.type = "Attachment";
    }
    if (req.method === "GET" && (/^\/v3\/channels\/[^/]+$/.test(url.pathname) || url.pathname.endsWith("/connections"))) {
      const body = await response.json();
      for (const channel of Array.isArray(body.data) ? body.data : [body.data]) {
        channel.title = label(channel.id);
        channel.slug = channel.id === 902 ? "active" : channel.id === 903 ? "later" : "inbox";
      }
      return Response.json(body);
    }
    if (!url.pathname.endsWith("/contents")) return response;
    const channel = api.channelId(url.pathname.split("/").at(-2)!);
    const added = api.rows.filter(row => row.channel === channel).map(row => ({ id: row.block, type: "Text", connection: row.connection }));
    const entries = url.searchParams.get("sort") === "position_desc" ? [...added, ...recent] : [...recent, ...added];
    const page = Number(url.searchParams.get("page"));
    return Response.json({ data: entries.slice((page - 1) * 100, page * 100), meta: { current_page: page, total_pages: 15 } });
  } });
  const service = createService({ host: "127.0.0.1", port: 0, stateDirectory: directory, mediaDirectory: directory,
    publicBaseUrl: "https://fixture.invalid", accessToken: "owner", arenaToken: "fixture", arenaApiBase: provider.url + "v3",
    ...(remote ? { remoteProvenance: { defaultChannel: "901", mode: "full" as const, credentialProfile: "shared", expectedAccountId: 47 } } : {}) },
    video ? {} : { render: async () => { await Bun.sleep(15); return undefined; } });
  let started = 0, completed = 0, saveId = "", streams = 0;
  const label = (id: number) => `Destination ${id}`;
  const owner = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const path = new URL(req.url).pathname;
    routes.push(path);
    if (path === "/v1/saves") started = performance.now();
    const response = await service.handler(req);
    if (path === "/v1/saves") saveId = (await response.clone().json()).saveId;
    if (response.headers.get("content-type") === "text/event-stream") streams++;
    return response;
  } });
  try {
    const source = structuredClone(post);
    if (video) {
      const clip = join(directory, "input.mp4");
      await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30", "-f", "lavfi", "-i", "sine",
        "-t", "2", "-c:v", "libx264", "-c:a", "aac", clip]);
      source.media = [{ ref: "1.1", kind: "video", url: Bun.pathToFileURL(clip).href, alt: "" }];
    }
    const plan = composePlan([source], video ? { media: "all", videoMotion: ["1.1"] } : { media: "none" });
    await Bun.write(join(directory, "plan.json"), JSON.stringify(plan));
    await Bun.write(join(directory, "config.json"), JSON.stringify(config));
    const launched = performance.now();
    const child = Bun.spawn([process.execPath, "src/cli.ts", "publish", "--plan", join(directory, "plan.json"), "--config", join(directory, "config.json"),
      ...extras.flatMap(ref => ["--to", ref]), "--human"], { stdout: "pipe", stderr: "pipe",
      env: { ...process.env, HOME: directory, ARENA_BLOCK_ENDPOINT: owner.url.origin, ARENA_BLOCK_ACCESS_TOKEN: "owner", ARENA_BLOCK_DEFAULT_CHANNELS: "" } });
    let observing = false;
    const observe = setInterval(async () => {
      if (!saveId || completed || observing) return;
      observing = true;
      try {
        const status = await service.handler(new Request(`http://fixture.invalid/v1/saves/${saveId}`, { headers: { authorization: "Bearer owner" } }));
        if ((await status.json()).phase === "saved") completed = performance.now();
      } finally { observing = false; }
    }, 1);
    let code: number;
    try { code = await child.exited; } finally { clearInterval(observe); }
    const exited = performance.now();
    const stderr = await new Response(child.stderr).text();
    expect(stderr, "CLI diagnostics").not.toContain("error:");
    expect(code, stderr).toBe(0);
    const output = await new Response(child.stdout).text();
    for (const id of [901, ...extras.map(ref => api.channelId(ref))]) expect(output).toContain(label(id));
    const count = (path: string) => api.calls.filter(call => call.method === "GET" && call.path === path).length;
    const contents = requests.filter(url => url.pathname.endsWith("/contents"));
    const channels = api.calls.filter(call => /^\/channels\/[^/]+$/.test(call.path));
    console.log("CLI ms", exited - launched, "publish ms", completed - started, "saved to exit ms", exited - completed, "requests", requests.length,
      "contents", contents.length, "me", count("/me"), "channels", channels.length, "inbox GET", count("/connections/700"), "POST connections", api.connects());
    expect(completed).toBeGreaterThan(started);
    expect(completed - started).toBeLessThan(video ? 4000 : 250);
    expect(exited - launched).toBeLessThan(4000);
    if (video) {
      expect(routes.some(path => path.startsWith("/media/"))).toBe(true);
      expect(routes).not.toContain("/v1/version");
    }
    expect(exited - completed).toBeLessThan(150);
    expect(contents.every(url => url.searchParams.get("sort") === "position_desc" && url.searchParams.get("page") === "1")).toBe(true);
    expect(count("/me")).toBe(1);
    expect(new Set(channels.map(call => api.channelId(call.path.slice(10)))).size).toBe(channels.length);
    expect(count("/connections/700")).toBeLessThanOrEqual(remote ? extras.length ? 3 : 1 : 0);
    expect(api.connects()).toBe(extras.length);
    expect(streams).toBe(1);
    expect(routes.filter(path => path === `/v1/saves/${saveId}`)).toHaveLength(1);
    expect(routes).not.toContain("/v1/channel-labels");
  } finally { await owner.stop(true); await service.close(); await provider.stop(true); await rm(directory, { recursive: true, force: true }); }
});
