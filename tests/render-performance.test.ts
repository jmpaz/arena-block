import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { composePlan } from "../src/compose.ts";
import { renderPlan, run, probe, mosaicArguments, videoUploadLimit } from "../src/render.ts";
import { captureRenderRecipe } from "../packages/core/render-recipe.ts";
import type { MediaAsset, ResolvedPost } from "../src/types.ts";

const post: ResolvedPost = { provider: "x", id: "1", canonicalUrl: "https://x.com/fixture/status/1",
  author: { handle: "fixture" }, text: "Publish fixture", media: [] };

test("single video preserves encoded packets and multi-asset renders preserve their recipes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-render-perf-"));
  try {
    const file = join(directory, "video.mp4"), picture = join(directory, "still.jpg");
    await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30",
      "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "libx264", "-c:a", "aac", file]);
    await run(["ffmpeg", "-v", "error", "-i", file, "-frames:v", "1", picture]);
    const asset = (kind: "video" | "image", i: number): MediaAsset => ({ kind, ref: `1.${i + 1}`, width: 640, height: 360,
      url: Bun.pathToFileURL(kind === "video" ? file : picture).href, alt: "" });
    const streamHashes = (path: string) => run(["ffmpeg", "-v", "error", "-i", path, "-map", "0", "-c", "copy", "-f", "streamhash", "-"]);
    let singleTime = 0, hashes = "";
    const originalProbe = await probe(file);
    for (const [kind, count] of [["video", 1], ["image", 4], ["video", 2]] as const) {
      const plan = composePlan([{ ...post, media: Array.from({ length: count }, (_, i) => asset(kind, i)) }], { media: "all" });
      const start = performance.now();
      const media = (await renderPlan(plan, directory))!;
      const elapsed = performance.now() - start;
      console.log(kind, count, "render ms", elapsed);
      if (kind === "video") {
        const result = await probe(media.path);
        expect(result.audio).toBe(true);
        expect(result.duration).toBeCloseTo(2, 1);
        if (count === 1) { singleTime = elapsed; hashes = await streamHashes(media.path); }
        else {
          const recipe = captureRenderRecipe(plan, { "1.1": originalProbe, "1.2": originalProbe })!;
          expect([result.width, result.height, result.fps]).toEqual([recipe.width, recipe.height, recipe.fps!]);
          const reference = join(directory, "medium.mp4");
          const args = mosaicArguments({ width: recipe.width, height: recipe.height, fps: recipe.fps!,
            duration: recipe.duration!, bitrate: recipe.bitrate!, audio: [0],
            tiles: recipe.tiles.map(tile => ({ path: file, kind: "video", rect: tile.rect })) }, reference);
          args[args.indexOf("-preset") + 1] = "medium";
          await run(["ffmpeg", ...args]);
          const stats = join(directory, "ssim.txt");
          await run(["ffmpeg", "-v", "error", "-i", reference, "-i", media.path, "-lavfi", `ssim=stats_file='${stats}'`, "-an", "-f", "null", "-"]);
          const scores = [...(await Bun.file(stats).text()).matchAll(/All:([\d.]+)/g)].map(match => Number(match[1]));
          expect(scores.length).toBe(60);
          const mean = scores.reduce((sum, score) => sum + score, 0) / scores.length;
          console.log("two-video mean SSIM versus medium", mean);
          expect(mean).toBeGreaterThan(0.985);
        }
      } else {
        const dimensions = await run(["ffprobe", "-v", "error", "-show_entries", "stream=width,height", "-of", "json", media.path]);
        const { width, height } = JSON.parse(dimensions).streams[0];
        expect(Math.max(width, height)).toBe(4096);
      }
    }
    expect(hashes).toBe(await streamHashes(file));
    expect(singleTime).toBeLessThan(500);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);

test("a single ordinary JPEG retains its bytes and optional metadata takes the normalization path", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-jpeg-"));
  try {
    const path = join(directory, "image.jpg");
    await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360", "-frames:v", "1",
      "-fflags", "+bitexact", "-flags:v", "+bitexact", path]);
    const original = Buffer.from(await Bun.file(path).arrayBuffer());
    const plan = composePlan([{ ...post, media: [{ ref: "1.1", kind: "image", url: Bun.pathToFileURL(path).href, alt: "" }] }]);
    const saved = (await renderPlan(plan, directory))!;
    expect(Buffer.from(await Bun.file(saved.path).arrayBuffer()).equals(original)).toBe(true);
    const comment = Buffer.from("private fixture caption");
    await Bun.write(path, Buffer.concat([original.subarray(0, 2), Buffer.from([255, 254, 0, comment.length + 2]), comment, original.subarray(2)]));
    const normalized = (await renderPlan(plan, directory))!;
    expect(normalized.mimeType).toBe("image/jpeg");
    expect(Buffer.from(await Bun.file(normalized.path).arrayBuffer()).includes(comment)).toBe(false);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("image staging is bounded and inverted completion order preserves tile order", async () => {
  const { createCanvas, loadImage } = await import("@napi-rs/canvas");
  const directory = await mkdtemp(join(tmpdir(), "arena-stage-"));
  try {
    const canvas = createCanvas(128, 128), ctx = canvas.getContext("2d");
    const pictures: Buffer[] = [];
    for (const color of ["red", "green", "blue", "yellow", "white"]) {
      ctx.fillStyle = color;
      ctx.fillRect(0, 0, 128, 128);
      pictures.push(canvas.toBuffer("image/png"));
    }
    const plan = composePlan([{ ...post, media: pictures.map((_, i) => ({ ref: `1.${i + 1}`, kind: "image" as const,
      width: 128, height: 128, url: `https://fixture.invalid/${i}`, alt: "" })) }], { media: "all" });
    let inFlight = 0, peak = 0;
    let release!: () => void;
    const first = new Promise<void>(resolve => { release = resolve; });
    const fetcher = (async input => {
      const i = Number(new URL(String(input)).pathname.slice(1));
      peak = Math.max(peak, ++inFlight);
      if (i === 0) await first;
      if (i === 4) release();
      await Promise.resolve();
      inFlight--;
      return new Response(Uint8Array.from(pictures[i]!));
    }) as typeof fetch;
    const media = (await renderPlan(plan, directory, { fetcher }))!;
    expect(peak).toBe(4);
    const image = await loadImage(media.path);
    const output = createCanvas(image.width, image.height).getContext("2d");
    output.drawImage(image, 0, 0);
    const recipe = captureRenderRecipe(plan)!;
    const rgb = recipe.tiles.map(({ rect }) => Array.from(output.getImageData(rect.x + rect.width / 2, rect.y + rect.height / 2, 1, 1).data).slice(0, 3));
    const expected = [[255, 0, 0], [0, 128, 0], [0, 0, 255], [255, 255, 0], [255, 255, 255]];
    rgb.forEach((values, i) => values.forEach((value, j) => expect(Math.abs(value - expected[i]![j]!)).toBeLessThan(5)));
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("a single high-chroma video still normalizes to the publication pixel format", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-transcode-"));
  try {
    const path = join(directory, "input.mp4");
    await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=24", "-t", "0.5",
      "-c:v", "libx264", "-pix_fmt", "yuv444p", path]);
    const plan = composePlan([{ ...post, media: [{ kind: "video", ref: "1.1", width: 320, height: 240,
      url: Bun.pathToFileURL(path).href, alt: "" }] }], { media: "all" });
    const media = (await renderPlan(plan, directory))!;
    const format = await run(["ffprobe", "-v", "error", "-show_entries", "stream=codec_name,pix_fmt,width,height", "-of", "json", media.path]);
    expect(JSON.parse(format).streams).toEqual([{ codec_name: "h264", pix_fmt: "yuv420p", width: 320, height: 240 }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test("over-budget compliant single video transcodes to budget while in-budget H.264/AAC reuses packets", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-budget-reuse-"));
  try {
    const oversized = join(directory, "oversized.mp4");
    await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=s=640x360:r=30:d=1.5",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=1.5", "-vf", "noise=alls=70:allf=t+u",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "5", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-movflags", "+faststart", oversized]);
    const limit = videoUploadLimit(1.5);
    expect(Bun.file(oversized).size).toBeGreaterThan(limit);
    const streamHash = (path: string, selector: string) =>
      run(["ffmpeg", "-v", "error", "-i", path, "-map", selector, "-c", "copy", "-f", "streamhash", "-"]);
    const overBudgetPlan = composePlan([{ ...post, media: [{ kind: "video", ref: "1.1", width: 640, height: 360,
      url: Bun.pathToFileURL(oversized).href, alt: "" }] }], { media: "all" });
    const budgeted = (await renderPlan(overBudgetPlan, join(directory, "first")))!;
    expect(budgeted.size).toBeLessThanOrEqual(limit);
    expect(await probe(budgeted.path)).toEqual(await probe(oversized));
    expect(await streamHash(budgeted.path, "0:v:0")).not.toBe(await streamHash(oversized, "0:v:0"));
    expect(await streamHash(budgeted.path, "0:a:0")).toBe(await streamHash(oversized, "0:a:0"));
    const compliantPlan = composePlan([{ ...post, media: [{ kind: "video", ref: "1.1", width: 640, height: 360,
      url: Bun.pathToFileURL(budgeted.path).href, alt: "" }] }], { media: "all" });
    const reused = (await renderPlan(compliantPlan, join(directory, "second")))!;
    expect(reused.size).toBeLessThanOrEqual(limit);
    expect(await streamHash(reused.path, "0")).toBe(await streamHash(budgeted.path, "0"));
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 60_000);

test("mixed video-and-image mosaics composite static stills once without losing visual fidelity or audio sync", async () => {
  const directory = await mkdtemp(join(tmpdir(), "arena-mixed-mosaic-"));
  try {
    const clip = join(directory, "clip.mp4"), stillA = join(directory, "still-a.jpg"), stillB = join(directory, "still-b.jpg");
    await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=30000/1001",
      "-f", "lavfi", "-i", "sine=frequency=440", "-t", "2", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", clip]);
    await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=red:s=640x360", "-frames:v", "1", stillA]);
    await run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=c=blue:s=640x360", "-frames:v", "1", stillB]);
    const plan = composePlan([{
      ...post,
      media: [
        { kind: "video", ref: "1.1", width: 640, height: 360, url: Bun.pathToFileURL(clip).href, alt: "" },
        { kind: "image", ref: "1.2", width: 640, height: 360, url: Bun.pathToFileURL(stillA).href, alt: "" },
        { kind: "image", ref: "1.3", width: 640, height: 360, url: Bun.pathToFileURL(stillB).href, alt: "" },
      ],
    }], { media: "all" });
    const rendered = (await renderPlan(plan, directory))!;
    const result = await probe(rendered.path);
    const clipProbe = await probe(clip);
    const recipe = captureRenderRecipe(plan, { "1.1": clipProbe })!;
    expect([result.width, result.height]).toEqual([recipe.width, recipe.height]);
    expect(result.duration).toBeCloseTo(clipProbe.duration, 1);
    expect(result.audio).toBe(true);
    // Compare against the reference per-frame -loop 1 graph to confirm pixel equivalence.
    const reference = join(directory, "ref.mp4");
    const rects = recipe.tiles.map(tile => tile.rect);
    await run([
      "ffmpeg", "-nostdin", "-loglevel", "error",
      "-stream_loop", "-1", "-i", clip,
      "-loop", "1", "-framerate", String(recipe.fps!), "-i", stillA,
      "-loop", "1", "-framerate", String(recipe.fps!), "-i", stillB,
      "-filter_complex", [
        `color=c=black:s=${recipe.width}x${recipe.height}:r=${recipe.fps!}[b0]`,
        ...rects.map((r, i) => `[${i}:v]scale=${r.width}:${r.height}:force_original_aspect_ratio=increase,crop=${r.width}:${r.height},setsar=1[t${i}]`),
        ...rects.map((r, i) => `[b${i}][t${i}]overlay=${r.x}:${r.y}[b${i + 1}]`),
        "[b3]format=yuv420p[out]",
      ].join(";"),
      "-map", "[out]", "-an", "-t", recipe.duration!.toFixed(3), "-r", String(recipe.fps!),
      "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-y", reference,
    ]);
    const stats = join(directory, "ssim.txt");
    await run(["ffmpeg", "-v", "error", "-i", reference, "-i", rendered.path, "-lavfi", `ssim=stats_file='${stats}'`, "-an", "-f", "null", "-"]);
    const scores = [...(await Bun.file(stats).text()).matchAll(/All:([\d.]+)/g)].map(match => Number(match[1]));
    expect(scores.length).toBeGreaterThanOrEqual(58);
    expect(scores.reduce((sum, score) => sum + score, 0) / scores.length).toBeGreaterThan(0.99);
  } finally { await rm(directory, { recursive: true, force: true }); }
}, 30_000);
