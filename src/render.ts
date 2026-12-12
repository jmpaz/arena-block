import { createHash } from "node:crypto";
import { mkdir, readdir, rm, stat, copyFile, rename } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createCanvas, loadImage, type Image } from "@napi-rs/canvas";
import type { BlockPlan, MediaAsset, ResolvedPost } from "./types.ts";
import { parseSoundCloudPlaylistTrackUrl, parseSource } from "../packages/core/url.ts";
import { MAX_SOUNDCLOUD_MIX_TRACKS } from "../packages/core/types.ts";
import { mediaSources, planMedia } from "../packages/core/media-tree.ts";
import { blockPlanSchema } from "./types.ts";
import { inspectAudio } from "./audio-inspection.ts";
import { runYtDlp, type YtDlpRunner } from "./providers/soundcloud.ts";

const FFMPEG = "ffmpeg";
const FFPROBE = "ffprobe";
const USER_AGENT = "arena-block/0.1";
const IMAGE_LONG_EDGE = 4096;
const IMAGE_MIN_TILE = 256;
const IMAGE_LIMIT_BYTES = 20 * 1024 * 1024;
const VIDEO_MAX_FPS = 60;
const ATTACHMENT_LIMIT_BYTES = 250 * 1024 * 1024;
const VIDEO_BYTES_PER_MINUTE = 30_000_000;
const VIDEO_SHORT_CLIP_BYTES = 3_000_000;
const VIDEO_UPLOAD_MAX_BYTES = 90_000_000;
const VIDEO_ENCODING_HEADROOM = 0.96;
const VIDEO_BUFFER_SECONDS = 2;
const VIDEO_CRF = 20;
const VIDEO_PRESET = "veryfast";
const VIDEO_MAX_SOURCE_BYTES = 750 * 1024 * 1024;
export class MediaBudgetError extends Error { readonly code = "media_budget"; }
export class MediaInspectionError extends Error {
  readonly code = "media_inspection";
  constructor(message: string, readonly retryable = false) { super(message); }
}
const AUDIO_BITRATE = 192_000;

export type RenderedMedia = {
  hash: string;
  path: string;
  extension: "jpg" | "mp4" | "mp3" | "m4a" | "wav" | "flac" | "ogg" | "opus" | "aac";
  mimeType: "image/jpeg" | "video/mp4" | "audio/mpeg" | "audio/mp4" | "audio/wav" | "audio/flac" | "audio/ogg" | "audio/opus" | "audio/aac";
  size: number;
};

export type RenderOptions = { signal?: AbortSignal; downloadTimeoutMs?: number; ytDlp?: YtDlpRunner; fetcher?: typeof fetch; maximumAudioBytes?: number; localPreview?: boolean };

function abortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) { void operation.catch(() => {}); return Promise.reject(signal.reason); }
  return new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener("abort", abort);
    const abort = () => { cleanup(); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    operation.then(value => { cleanup(); resolve(value); }, error => { cleanup(); reject(error); });
  });
}

import { captureRenderRecipe, tileRects, type Rect, type Probe, type Mosaic } from "../packages/core/render-recipe.ts";
export type { Rect, Size, Probe, Mosaic, Tile } from "../packages/core/render-recipe.ts";
type UploadVideo = Awaited<ReturnType<typeof inspectUploadVideo>>;
type Staged = { item: MediaAsset; path: string; probe?: Probe; inspection?: UploadVideo };
export { tileRects, even, canvasSize } from "../packages/core/render-recipe.ts";

function assetMap(plan: BlockPlan): Map<string, MediaAsset> {
  const frames = new Map((plan.block.frameMedia ?? []).map(item => [item.ref, item.url]));
  return new Map(planMedia(plan).map((item) => [item.ref,
    frames.has(item.ref) ? { ...item, kind: "image" as const, url: frames.get(item.ref)! } : item]));
}

function selectedAssets(plan: BlockPlan): MediaAsset[] {
  const assets = assetMap(plan);
  return plan.block.selectedMedia.map(ref => {
    const item = assets.get(ref);
    if (!item) throw new Error(`Selected media is missing from the snapshot: ${ref}`);
    return item;
  });
}

function drawCover(context: ReturnType<ReturnType<typeof createCanvas>["getContext"]>, image: Image, rect: Rect): void {
  const scale = Math.max(rect.width / image.width, rect.height / image.height);
  const width = image.width * scale;
  const height = image.height * scale;
  context.drawImage(image, rect.x + (rect.width - width) / 2, rect.y + (rect.height - height) / 2, width, height);
}

async function fetchBytes(url: string, options: RenderOptions): Promise<Uint8Array> {
  const deadline = AbortSignal.timeout(options.downloadTimeoutMs ?? 20_000);
  const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
  signal.throwIfAborted();
  const response = await abortable((options.fetcher ?? fetch)(url, { signal, headers: { "user-agent": USER_AGENT } }), signal);
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new Error(`Media download returned ${response.status}`);
  }
  if (!response.body) return new Uint8Array();
  const declaredLength = Number(response.headers.get("content-length"));
  if (declaredLength > IMAGE_LIMIT_BYTES) {
    void response.body.cancel().catch(() => {});
    throw new MediaBudgetError("Selected image exceeds the 20 MiB download limit");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const part = await abortable(reader.read(), signal);
      if (part.done) break;
      chunks.push(part.value); size += part.value.byteLength;
      if (size > IMAGE_LIMIT_BYTES) throw new MediaBudgetError("Selected image exceeds the 20 MiB download limit");
    }
  } finally {
    // Do not wait for a stalled source's cancellation acknowledgement.
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  signal.throwIfAborted();
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

const FORMAT_MIME: Record<RenderedMedia["extension"], RenderedMedia["mimeType"]> = {
  jpg: "image/jpeg", mp4: "video/mp4", mp3: "audio/mpeg", m4a: "audio/mp4", wav: "audio/wav",
  flac: "audio/flac", ogg: "audio/ogg", opus: "audio/ogg", aac: "audio/aac",
};

async function writeContentAddressed(directory: string, extension: RenderedMedia["extension"], bytes: Uint8Array): Promise<RenderedMedia> {
  const hash = createHash("sha256").update(bytes).digest("hex");
  const path = join(directory, hash.slice(0, 2), `${hash}.${extension}`);
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${crypto.randomUUID()}.tmp`;
  try {
    await Bun.write(temporary, bytes);
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
  return {
    hash,
    path,
    extension,
    mimeType: FORMAT_MIME[extension],
    size: bytes.byteLength,
  };
}

async function storeMediaFile(directory: string, source: string, extension: RenderedMedia["extension"], signal?: AbortSignal): Promise<RenderedMedia> {
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of Bun.file(source).stream()) {
    signal?.throwIfAborted();
    hash.update(chunk);
    size += chunk.byteLength;
  }
  const digest = hash.digest("hex"), path = join(directory, digest.slice(0, 2), `${digest}.${extension}`);
  await mkdir(dirname(path), { recursive: true });
  signal?.throwIfAborted();
  try { await rename(source, path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
    const temporary = `${path}.${crypto.randomUUID()}.tmp`;
    try {
      await copyFile(source, temporary);
      signal?.throwIfAborted();
      await rename(temporary, path);
    } finally { await rm(temporary, { force: true }); }
  }
  return { hash: digest, size, path, extension, mimeType: FORMAT_MIME[extension] };
}

type OutputLimit = { path: string; bytes: number; ref: string };

export async function run(argv: string[], signal?: AbortSignal, outputLimit?: OutputLimit, stdin?: Uint8Array): Promise<string> {
  signal?.throwIfAborted();
  const child = Bun.spawn(argv, { stdin: stdin ?? "ignore", stdout: "pipe", stderr: "pipe" });
  const abort = () => child.kill("SIGKILL");
  signal?.addEventListener("abort", abort, { once: true });
  if (signal?.aborted) abort();
  let exceeded = false;
  const monitor = outputLimit && setInterval(() => {
    void stat(outputLimit.path).then(info => {
      if (info.size > outputLimit.bytes) { exceeded = true; child.kill("SIGKILL"); }
    }).catch(() => {}); // The output file may not exist until ffmpeg opens it.
  }, 100);
  const pending = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  const [stdout, stderr, status] = await pending
    .finally(() => { signal?.removeEventListener("abort", abort); if (monitor) clearInterval(monitor); });
  signal?.throwIfAborted();
  const finalSize = outputLimit ? (await stat(outputLimit.path).catch(() => undefined))?.size : undefined;
  if (outputLimit && (exceeded || (finalSize !== undefined && finalSize > outputLimit.bytes)))
    throw new MediaBudgetError(`Selected video ${outputLimit.ref} exceeded the ${Math.round(outputLimit.bytes / (1024 * 1024))} MiB staging limit; no block creation was attempted`);
  if (status !== 0) throw new Error(`${argv[0]} failed: ${stderr.trim()}`);
  return stdout;
}

function rate(value: unknown): number {
  const [numerator, denominator] = String(value).split("/").map(Number);
  return numerator && denominator ? numerator / denominator : 0;
}

export async function probe(path: string, signal?: AbortSignal): Promise<Probe> {
  const report = JSON.parse(await run([
    FFPROBE, "-v", "error",
    "-show_entries", "stream=codec_type,width,height,avg_frame_rate,r_frame_rate,duration:format=duration",
    "-of", "json", path,
  ], signal));
  const streams: Array<Record<string, unknown>> = Array.isArray(report.streams) ? report.streams : [];
  const video = streams.find((stream) => stream.codec_type === "video");
  const duration = Number(video?.duration) || Number(report.format?.duration);
  if (!video || !(duration > 0)) throw new Error(`No playable video stream in ${path}`);
  return {
    width: Number(video.width),
    height: Number(video.height),
    duration,
    fps: Math.round((rate(video.avg_frame_rate) || rate(video.r_frame_rate) || 30) * 1000) / 1000,
    audio: streams.some((stream) => stream.codec_type === "audio"),
  };
}

export function videoUploadLimit(duration: number): number {
  return Math.min(VIDEO_UPLOAD_MAX_BYTES, Math.max(VIDEO_SHORT_CLIP_BYTES, Math.floor(duration * VIDEO_BYTES_PER_MINUTE / 60)));
}

function minimumVideoBitrate(width: number, height: number, fps: number): number {
  return Math.ceil(Math.max(400_000, width * height * fps * 0.014));
}

type UploadStream = {
  codec_type: string;
  codec_name: string;
  profile?: string;
  pix_fmt?: string;
  field_order?: string;
  width?: number;
  height?: number;
  sample_aspect_ratio?: string;
  start_time?: string;
  duration?: string;
  bit_rate?: string;
  avg_frame_rate?: string;
  r_frame_rate?: string;
  channels?: number;
  disposition?: { attached_pic?: number };
  side_data_list?: { rotation?: number }[];
};

async function inspectUploadVideo(path: string, signal?: AbortSignal) {
  const report = JSON.parse(await run([
    FFPROBE, "-v", "error", "-show_entries",
    "format=duration:stream=codec_type,codec_name,profile,pix_fmt,field_order,width,height,sample_aspect_ratio,start_time,duration,bit_rate,avg_frame_rate,r_frame_rate,channels:stream_disposition=attached_pic:stream_side_data=rotation",
    "-of", "json", path,
  ], signal)) as { format?: { duration?: string }; streams?: UploadStream[] };
  const streams = Array.isArray(report.streams) ? report.streams : [];
  const video = streams.find(stream => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1);
  const audio = streams.filter(stream => stream.codec_type === "audio");
  const duration = Number(report.format?.duration) || Number(video?.duration);
  if (!video?.width || !video.height || !Number.isFinite(duration) || duration <= 0) {
    throw new MediaInspectionError("Rendered video has no measurable dimensions or duration");
  }
  return { ...video, width: video.width, height: video.height, duration, pictureDuration: Number(video.duration),
    streamCount: streams.length, audio,
    fps: rate(video.avg_frame_rate) || rate(video.r_frame_rate) || 30 };
}

function canReuseUploadVideo(
  video: UploadVideo,
  width: number,
  height: number,
  fps: number,
  duration: number,
  audioCount: number,
): boolean {
  const rFps = rate(video.r_frame_rate);
  const avgFps = rate(video.avg_frame_rate);
  return video.audio.length === audioCount
    && video.streamCount === 1 + audioCount
    && video.codec_name === "h264"
    && video.pix_fmt === "yuv420p"
    && ["Baseline", "Constrained Baseline", "Main", "High"].includes(String(video.profile))
    && video.field_order === "progressive"
    && video.width === width
    && video.height === height
    && (!video.sample_aspect_ratio || video.sample_aspect_ratio === "1:1")
    && !video.side_data_list?.some(sideData => sideData.rotation)
    && rFps > 0 && rFps === avgFps && rFps <= VIDEO_MAX_FPS
    && Math.abs(video.fps - fps) < 0.001
    && Number(video.start_time) === 0
    && Math.abs(video.duration - duration) <= 1 / fps
    && video.audio.every(stream => Number(stream.start_time) === 0
      && stream.codec_name === "aac" && stream.profile === "LC"
      && Number(stream.channels) <= 2
      && Math.abs(Number(stream.duration) - video.duration) < 0.05);
}

/** Enforce the final file budget on a fast-start H.264/AAC MP4 in private staging. */
export async function prepareVideoUpload(path: string, staging: string, signal?: AbortSignal): Promise<string> {
  return fitVideoUpload(path, staging, await inspectUploadVideo(path, signal), signal);
}

async function fitVideoUpload(path: string, staging: string, video: Awaited<ReturnType<typeof inspectUploadVideo>>, signal?: AbortSignal): Promise<string> {
  const limit = videoUploadLimit(video.duration);
  if ((await stat(path)).size <= limit) return path;

  // Keep the finished soundtrack, reserving its measured bitrate and leaving
  // room for MP4 sample tables, keyframes and encoder rate-control error.
  const audioBitrate = video.audio.reduce((sum, stream) => sum + (Number(stream.bit_rate) || AUDIO_BITRATE), 0);
  const floor = minimumVideoBitrate(video.width, video.height, video.fps);
  let bitrate = Math.floor(limit * VIDEO_ENCODING_HEADROOM * 8 / video.duration - audioBitrate);
  const output = join(staging, "upload.mp4");
  const passlog = join(staging, "upload-pass");
  for (let attempt = 0; attempt < 2 && bitrate >= floor; attempt++) {
    const encode = [
      FFMPEG, "-nostdin", "-v", "error", "-i", path, "-map", "0:v:0",
      "-c:v", "libx264", "-preset", "fast", "-pix_fmt", "yuv420p", "-fps_mode", "passthrough",
      "-force_key_frames", "expr:gte(t,n_forced*2)", "-b:v", String(bitrate), "-passlogfile", passlog, "-y",
    ];
    await run([...encode, "-pass", "1", "-an", "-f", "null", "-"], signal);
    await run([...encode, "-pass", "2", "-map", "0:a?", "-c:a", "copy", "-movflags", "+faststart", output], signal);
    const encoded = await inspectUploadVideo(output, signal);
    const timingTolerance = Math.max(0.05, 1 / video.fps);
    if (encoded.width !== video.width || encoded.height !== video.height || encoded.audio.length !== video.audio.length
      || Math.abs(encoded.duration - video.duration) > timingTolerance
      || encoded.audio.some((stream, index) => Math.abs(Number(stream.start_time) - Number(video.audio[index]!.start_time)) > timingTolerance
        || Math.abs(Number(stream.duration) - Number(video.audio[index]!.duration)) > timingTolerance)) {
      throw new MediaInspectionError("Compressed video changed dimensions, duration, or soundtrack timing. No block creation was attempted.");
    }
    const encodedLimit = Math.min(limit, videoUploadLimit(encoded.duration));
    const bytes = (await stat(output)).size;
    if (bytes <= encodedLimit) return output;
    bitrate = Math.floor(bitrate * encodedLimit / bytes * 0.95);
  }
  throw new MediaBudgetError(`Rendered video cannot fit the ${limit}-byte upload limit at ${video.width}×${video.height} and ${video.fps.toFixed(2)} fps within the encoding quality floor. Trim the video or select fewer clips. No block creation was attempted.`);
}

/** Reject oversized video compositions before copying gigabytes or starting a long encode. */
export function checkVideoInputBudget(ref: string, duration: number, bytes: number | undefined): void {
  checkKnownVideoBudget(ref, duration, bytes);
  if (!Number.isFinite(duration) || duration <= 0) throw new MediaBudgetError(`Selected video ${ref} has no measurable duration`);
  if (bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) throw new MediaBudgetError(`Selected video ${ref} has no measurable size; no block creation was attempted`);
}

function checkKnownVideoBudget(ref: string, duration?: number, bytes?: number): void {
  if (bytes !== undefined && Number.isFinite(bytes) && bytes > VIDEO_MAX_SOURCE_BYTES) {
    const details = [duration && Number.isFinite(duration) ? `${Math.round(duration / 60)} minutes` : undefined,
      bytes && Number.isFinite(bytes) ? `${(bytes / (1024 ** 3)).toFixed(2)} GiB` : undefined].filter(Boolean).join(" / ");
    throw new MediaBudgetError(`Selected video ${ref} is ${details}; video inputs are bounded to 750 MiB per video. Select a smaller file or use a frame; no block creation was attempted.`);
  }
}

/** Read only headers before asking ffprobe to seek through a remote video. */
export async function videoHeaderSize(url: string, signal?: AbortSignal, fetcher: typeof fetch = fetch): Promise<number | undefined> {
  let parsed: URL;
  try { parsed = new URL(url); } catch { return undefined; }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return undefined;
  const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(5_000)]) : AbortSignal.timeout(5_000);
  const size = (value: string | null): number | undefined => value && /^\d+$/.test(value) && Number.isSafeInteger(Number(value)) && Number(value) > 0 ? Number(value) : undefined;
  try {
    const response = await abortable(fetcher(parsed, { method: "HEAD", signal: bounded, redirect: "error", credentials: "omit" }), bounded);
    void response.body?.cancel().catch(() => {});
    if (response.ok) return size(response.headers.get("content-length"));
  } catch { signal?.throwIfAborted(); }
  return undefined;
}

async function preflightVideo(item: MediaAsset, knownBytes: number | undefined, bounded: AbortSignal, callerSignal?: AbortSignal): Promise<{ duration: number; bytes: number }> {
  if (item.durationSeconds && knownBytes) {
    checkVideoInputBudget(item.ref, item.durationSeconds, knownBytes);
    return { duration: item.durationSeconds, bytes: knownBytes };
  }
  let raw: string;
  try { raw = await run([FFPROBE, "-v", "error", "-show_entries", "format=duration,size", "-of", "json", item.url], bounded); }
  catch (error) {
    callerSignal?.throwIfAborted();
    const timedOut = bounded.aborted;
    throw new MediaInspectionError(timedOut
      ? `Selected video ${item.ref} did not answer a bounded 15-second media probe; the same save UUID may be retried after the source responds. No block creation was attempted.`
      : `Selected video ${item.ref} rejected media inspection; check the source before retrying. No block creation was attempted.`, timedOut);
  }
  let format: Record<string, unknown>;
  try { format = JSON.parse(raw).format ?? {}; }
  catch { throw new MediaInspectionError(`Selected video ${item.ref} returned invalid media metadata; no block creation was attempted`); }
  const duration = Number(format.duration) || item.durationSeconds || Number.NaN;
  const size = knownBytes ?? (format.size === undefined ? undefined : Number(format.size));
  checkVideoInputBudget(item.ref, duration, size);
  return { duration, bytes: size! };
}

async function stage(item: MediaAsset, directory: string, options: RenderOptions): Promise<Staged> {
  if (item.kind === "image") {
    const path = join(directory, item.ref);
    await Bun.write(path, await fetchBytes(item.url, options));
    return { item, path };
  }
  const path = join(directory, `${item.ref}.mp4`);
  await run([
    FFMPEG, "-nostdin", "-loglevel", "error",
    "-i", item.url, "-map_metadata", "-1", "-map_chapters", "-1", "-c", "copy", "-sn", "-dn", "-movflags", "+faststart", "-y", path,
  ], options.signal, { path, bytes: VIDEO_MAX_SOURCE_BYTES, ref: item.ref });
  const inspection = await inspectUploadVideo(path, options.signal);
  const result: Probe = {
    width: inspection.width,
    height: inspection.height,
    duration: inspection.pictureDuration > 0 ? inspection.pictureDuration : inspection.duration,
    fps: Math.round(inspection.fps * 1000) / 1000,
    audio: inspection.audio.length > 0,
  };
  if (item.acquisition === "substack-public-original") verifyOriginalDuration(item.durationSeconds, result.duration);
  return { item, path, probe: result, inspection };
}

function verifyOriginalDuration(expected: number | undefined, actual: number): void {
  if (!(expected && expected > 0) || Math.abs(actual - expected) > Math.max(1, expected * 0.02)) throw new Error("Substack original media duration disagrees with its complete public source; no preview was saved");
}

export { videoBitrate } from "../packages/core/render-recipe.ts";

export function mosaicArguments(mosaic: Mosaic, output: string): string[] {
  const inputs = mosaic.tiles.flatMap((tile) => tile.kind === "video"
    ? ["-stream_loop", "-1", "-i", tile.path]
    : ["-i", tile.path]);
  const images = mosaic.tiles.flatMap((tile, index) => tile.kind === "image" ? [{ tile, index }] : []);
  const videos = mosaic.tiles.flatMap((tile, index) => tile.kind === "video" ? [{ tile, index }] : []);
  const audio = mosaic.audio ?? [];
  const mixed = audio.length > 1
    ? [`${audio.map((index) => `[${index}:a]`).join("")}amix=inputs=${audio.length}:duration=longest[aout]`]
    : [];
  const filters: string[] = [];
  if (images.length) {
    // Composite static image tiles once into a single background frame and loop it
    // in memory instead of re-decoding and rescaling every image at video framerate.
    filters.push(`color=c=black:s=${mosaic.width}x${mosaic.height}:r=${mosaic.fps}:d=1,trim=end_frame=1[s0]`);
    for (const { tile: { rect }, index } of images) {
      filters.push(`[${index}:v]trim=end_frame=1,scale=${rect.width}:${rect.height}:force_original_aspect_ratio=increase,crop=${rect.width}:${rect.height},setsar=1[t${index}]`);
    }
    images.forEach(({ tile: { rect }, index }, step) => {
      filters.push(`[s${step}][t${index}]overlay=${rect.x}:${rect.y}[s${step + 1}]`);
    });
    filters.push(`[s${images.length}]loop=loop=-1:size=1:start=0,setpts=N/(${mosaic.fps}*TB)[b0]`);
  } else {
    filters.push(`color=c=black:s=${mosaic.width}x${mosaic.height}:r=${mosaic.fps}[b0]`);
  }
  for (const { tile: { rect }, index } of videos) {
    filters.push(`[${index}:v]scale=${rect.width}:${rect.height}:force_original_aspect_ratio=increase,crop=${rect.width}:${rect.height},setsar=1[t${index}]`);
  }
  videos.forEach(({ tile: { rect }, index }, step) => {
    filters.push(`[b${step}][t${index}]overlay=${rect.x}:${rect.y}[b${step + 1}]`);
  });
  filters.push(`[b${videos.length}]format=yuv420p[out]`, ...mixed);
  const graph = filters.join(";");
  return [
    "-nostdin", "-loglevel", "error",
    ...inputs,
    "-filter_complex", graph,
    "-map", "[out]",
    ...(audio.length
      ? ["-map", audio.length > 1 ? "[aout]" : `${audio[0]}:a:0`, "-c:a", "aac", "-b:a", String(AUDIO_BITRATE)]
      : ["-an"]),
    "-t", mosaic.duration.toFixed(3),
    "-r", String(mosaic.fps),
    "-c:v", "libx264", "-preset", VIDEO_PRESET, "-crf", String(VIDEO_CRF),
    "-maxrate", String(mosaic.bitrate), "-bufsize", String(mosaic.bitrate * VIDEO_BUFFER_SECONDS),
    "-movflags", "+faststart",
    "-y", output,
  ];
}

function baselineJpegWithoutMetadata(bytes: Uint8Array): boolean {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.length < 4 || data.readUInt16BE(0) !== 0xffd8 || data.readUInt16BE(data.length - 2) !== 0xffd9) return false;
  let dimensions = false;
  for (let offset = 2; offset + 4 <= data.length;) {
    const marker = data.readUInt16BE(offset), length = data.readUInt16BE(offset + 2);
    if (length < 2 || offset + 2 + length > data.length) return false;
    if (marker === 0xffda) {
      const end = data.indexOf(0xff, offset + 2 + length);
      if (!dimensions || end === -1) return false;
      for (let i = end; i < data.length - 2; i = data.indexOf(0xff, i + 2)) {
        if (i < 0 || data[i + 1] !== 0 && !(data[i + 1]! >= 0xd0 && data[i + 1]! <= 0xd7)) return false;
      }
      return true;
    }
    if (marker === 0xffc0 && length === 17) {
      const height = data.readUInt16BE(offset + 5), width = data.readUInt16BE(offset + 7);
      dimensions = data[offset + 4] === 8 && width > 0 && height > 0 && Math.max(width, height) <= IMAGE_LONG_EDGE;
    } else if (marker === 0xffe0) {
      if (length !== 16 || data.toString("ascii", offset + 4, offset + 9) !== "JFIF\0") return false;
    } else if (![0xffdb, 0xffc4, 0xffdd].includes(marker)) return false;
    offset += 2 + length;
  }
  return false;
}

async function singleImage(url: string, directory: string, options: RenderOptions): Promise<RenderedMedia> {
  const bytes = await fetchBytes(url, options);
  if (baselineJpegWithoutMetadata(bytes) && Bun.which(FFMPEG)) {
    try {
      await run([FFMPEG, "-v", "error", "-xerror", "-err_detect", "explode", "-f", "mjpeg", "-i", "pipe:0", "-f", "null", "-"],
        options.signal, undefined, bytes);
      return writeContentAddressed(directory, "jpg", bytes);
    } catch { options.signal?.throwIfAborted(); }
  }
  const image = await loadImage(bytes);
  options.signal?.throwIfAborted();
  const canvas = createCanvas(image.width, image.height);
  canvas.getContext("2d").drawImage(image, 0, 0);
  return writeContentAddressed(directory, "jpg", await canvas.encode("jpeg", 92));
}

async function renderImages(plan: BlockPlan, directory: string, options: RenderOptions): Promise<RenderedMedia> {
  const assets = assetMap(plan);
  const selected = selectedAssets(plan);
  if (selected.length === 1) return singleImage(selected[0]!.url, directory, options);
  if (!plan.block.layout) throw new Error("Image plan has no layout");
  const images = new Map(await mapMedia(selected, options, async (item, bounded) =>
    [item.ref, await loadImage(await fetchBytes(item.url, bounded))] as const));
  options.signal?.throwIfAborted();
  // Match native preparation: source metadata can omit image dimensions, so
  // compute tile geometry from the decoded originals before drawing covers.
  for (const [ref, image] of images) assets.set(ref, { ...assets.get(ref)!, width: image.width, height: image.height });
  const { size, rects } = tileRects(plan.block.layout, assets, IMAGE_LONG_EDGE, IMAGE_MIN_TILE);
  const canvas = createCanvas(size.width, size.height);
  const context = canvas.getContext("2d");
  for (const [ref, rect] of rects) {
    const image = images.get(ref);
    if (!image) throw new Error(`Missing decoded media ${ref}`);
    drawCover(context, image, rect);
  }
  const bytes = await canvas.encode("jpeg", 92);
  if (bytes.byteLength > IMAGE_LIMIT_BYTES) throw new Error("Rendered mosaic exceeds 20 MB");
  return writeContentAddressed(directory, "jpg", bytes);
}

/** Local preview only; publication gives Are.na the original artwork URL directly. */
async function renderPlaylistArtwork(plan: BlockPlan, directory: string, options: RenderOptions): Promise<RenderedMedia> {
  if (!plan.block.artworkUrl) throw new Error("SoundCloud playlist Image has no source artwork");
  return singleImage(plan.block.artworkUrl, directory, options);
}

async function mapMedia<T>(items: MediaAsset[], options: RenderOptions, prepare: (item: MediaAsset, options: RenderOptions) => Promise<T>): Promise<T[]> {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const results: T[] = [];
  let index = 0;
  const worker = async () => {
    try {
      while (index < items.length) {
        signal.throwIfAborted();
        const i = index++;
        results[i] = await prepare(items[i]!, { ...options, signal });
      }
    } catch (error) { controller.abort(error); }
  };
  await Promise.all(Array.from({ length: Math.min(items.length, 4) }, worker));
  signal.throwIfAborted();
  return results;
}

async function renderVideo(plan: BlockPlan, directory: string, options: RenderOptions): Promise<RenderedMedia> {
  const selected = selectedAssets(plan);
  if (!selected.length) throw new Error("Video plan selects no media");
  const videos = selected.filter(item => item.kind === "video");
  videos.forEach(item => checkKnownVideoBudget(item.ref, item.durationSeconds));
  const videoInputs = await Promise.all(videos.map(async item => {
    // HEAD and any remote probe share one deadline. A slow HEAD cannot add
    // another full probe window to the user's wait.
    const bounded = options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000);
    const bytes = await videoHeaderSize(item.url, bounded, options.fetcher);
    checkKnownVideoBudget(item.ref, item.durationSeconds, bytes);
    return preflightVideo(item, bytes, bounded, options.signal);
  }));
  if (videoInputs.reduce((sum, item) => sum + item.bytes, 0) > VIDEO_MAX_SOURCE_BYTES)
    throw new MediaBudgetError("Selected video inputs together exceed 750 MiB; choose fewer clips or use a frame");
  const staging = join(directory, ".staging", crypto.randomUUID());
  await mkdir(staging, { recursive: true });
  try {
    let stagedBytes = 0;
    const staged = await mapMedia(selected, options, async (item, bounded) => {
      const entry = await stage(item, staging, bounded);
      const { size } = await stat(entry.path);
      stagedBytes += size;
      if (stagedBytes > 1024 ** 3) throw new MediaBudgetError("Selected media staging exceeds 1 GiB; choose fewer items");
      if (entry.probe) checkVideoInputBudget(item.ref, entry.probe.duration, size);
      return entry;
    });
    const probes = Object.fromEntries(staged.flatMap(({ item, probe }) => probe ? [[item.ref, probe]] : []));
    const recipe = captureRenderRecipe(plan, probes)!;
    const duration = recipe.duration!;
    const fps = recipe.fps!;
    const audio = recipe.audio ?? [];
    const mosaic: Mosaic = {
      width: recipe.width,
      height: recipe.height,
      fps,
      duration,
      bitrate: options.localPreview ? recipe.bitrate! : Math.max(minimumVideoBitrate(recipe.width, recipe.height, fps),
        Math.floor((videoUploadLimit(duration) * VIDEO_ENCODING_HEADROOM * 8 - (audio.length ? AUDIO_BITRATE * duration : 0)) / (duration + VIDEO_BUFFER_SECONDS))),
      audio: audio.map(ref => staged.findIndex(entry => entry.item.ref === ref)),
      tiles: staged.map(({ item, path }) => ({ path, kind: item.kind, rect: recipe.tiles.find(tile => tile.ref === item.ref)!.rect })),
    };
    let output: string | undefined;
    let inspection: UploadVideo | undefined;
    const single = staged.length === 1 ? staged[0] : undefined;
    if (!options.localPreview && single?.inspection
      && canReuseUploadVideo(single.inspection, mosaic.width, mosaic.height, fps, duration, audio.length)) {
      output = single.path;
      inspection = single.inspection;
    }
    if (!output) {
      output = join(staging, "mosaic.mp4");
      await run([FFMPEG, ...mosaicArguments(mosaic, output)], options.signal);
    }
    if (options.localPreview) {
      if ((await stat(output)).size > ATTACHMENT_LIMIT_BYTES) throw new MediaBudgetError("Rendered video preview exceeds 250 MiB");
      return await storeMediaFile(directory, output, "mp4", options.signal);
    }
    inspection ??= await inspectUploadVideo(output, options.signal);
    if (!Number.isFinite(inspection.pictureDuration) || Math.abs(inspection.pictureDuration - duration) > Math.max(0.25, 2 / fps)
      || inspection.audio.length !== Number(audio.length > 0)) {
      throw new MediaInspectionError("Video export did not preserve the full picture duration and selected soundtrack. No block creation was attempted.");
    }
    const upload = await fitVideoUpload(output, staging, inspection, options.signal);
    return await storeMediaFile(directory, upload, "mp4", options.signal);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

const MIX_BITRATES = [320_000, 256_000, 192_000, 160_000, 128_000, 96_000] as const;

function escapeFfmetadata(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/([=;#\n])/g, "\\$1").replace(/\r/g, "");
}

export function selectMixBitrate(totalDurationSeconds: number, maximumBytes: number): number {
  if (!(totalDurationSeconds > 0)) throw new MediaBudgetError("SoundCloud playlist mix has no measurable duration");
  const budget = maximumBytes * 0.92;
  const chosen = MIX_BITRATES.find(bps => (bps / 8) * totalDurationSeconds <= budget);
  if (!chosen) {
    const minutes = Math.round(totalDurationSeconds / 60);
    throw new MediaBudgetError(`SoundCloud playlist mix (${minutes} minutes) exceeds the ${Math.round(maximumBytes / (1024 * 1024))} MiB attachment limit; use --playlist-mode tracks instead`);
  }
  return chosen;
}

export function buildMixChaptersMetadata(
  title: string,
  artist: string,
  canonicalUrl: string,
  tracks: Array<{ title: string; artists: string[]; durationSeconds: number }>,
  gapSeconds = 0,
): string {
  const lines = [
    ";FFMETADATA1",
    `title=${escapeFfmetadata(title)}`,
    `artist=${escapeFfmetadata(artist)}`,
    `comment=${escapeFfmetadata(canonicalUrl)}`,
  ];
  let cursorMs = 0;
  const gapMs = Math.round(gapSeconds * 1000);
  tracks.forEach((track, index) => {
    const durationMs = Math.max(1, Math.round(track.durationSeconds * 1000));
    const endMs = cursorMs + durationMs;
    const label = track.artists.length ? `${track.title} — ${track.artists.join(", ")}` : track.title;
    lines.push("", "[CHAPTER]", "TIMEBASE=1/1000", `START=${cursorMs}`, `END=${endMs}`, `title=${escapeFfmetadata(label)}`);
    cursorMs = endMs + (index + 1 < tracks.length ? gapMs : 0);
  });
  return `${lines.join("\n")}\n`;
}

async function renderSoundCloudPlaylistMix(plan: BlockPlan, directory: string, options: RenderOptions): Promise<RenderedMedia> {
  const owner = selectedAudioSource(plan);
  if (plan.sources.length !== 1 || owner?.provider !== "soundcloud" || owner.soundcloud?.kind !== "playlist") {
    throw new Error("Audio mix plan does not identify a SoundCloud playlist");
  }
  const metadata = owner.soundcloud;
  if (!metadata.tracks.length || metadata.tracks.length > MAX_SOUNDCLOUD_MIX_TRACKS) {
    throw new Error(`SoundCloud playlist mix requires 1 to ${MAX_SOUNDCLOUD_MIX_TRACKS} tracks`);
  }
  const source = parseSource(owner.canonicalUrl);
  if (source.provider !== "soundcloud" || source.kind !== "playlist" || source.canonicalUrl !== owner.canonicalUrl
    || Boolean(source.privateShare) !== Boolean(metadata.privateShare)) {
    throw new Error("Audio mix source is not a canonical SoundCloud playlist URL");
  }
  const assets = selectedAssets(plan);
  if (assets.length !== 1 || assets[0]!.kind !== "audio" || assets[0]!.acquisition !== "soundcloud-playlist-mix" || assets[0]!.url !== source.canonicalUrl) {
    throw new Error("Audio mix plan must select the SoundCloud playlist mix asset");
  }
  const gapSeconds = plan.policy.soundcloudMixGapSeconds ?? 0;
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.downloadTimeoutMs ?? 900_000)]);
  const maximumBytes = Math.min(ATTACHMENT_LIMIT_BYTES, Math.max(1, options.maximumAudioBytes ?? ATTACHMENT_LIMIT_BYTES));
  const staging = join(directory, ".staging", crypto.randomUUID());
  await mkdir(staging, { recursive: true });
  const runDownload = options.ytDlp ?? runYtDlp;
  const allowedInputExtensions = new Set(["mp3", "m4a", "wav", "flac", "ogg", "opus", "aac", "webm", "mp4"]);
  const localProbeInput = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,mp3,wav,flac,ogg,aac,matroska"];
  const localMp3Input = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "mp3"];
  try {
    const controller = new AbortController();
    const bounded = AbortSignal.any([signal, controller.signal]);
    const downloaded: Array<{ path: string; duration: number; title: string; artists: string[] }> = new Array(metadata.tracks.length);
    let nextIndex = 0;
    const worker = async () => {
      try {
        while (nextIndex < metadata.tracks.length) {
          bounded.throwIfAborted();
          const index = nextIndex++;
          const track = metadata.tracks[index]!;
          const trackUrl = parseSoundCloudPlaylistTrackUrl(track.url, metadata.privateShare === true);
          if (trackUrl !== track.url) throw new Error(`SoundCloud playlist track ${index + 1} URL is not canonical`);
          const prefix = `track-${String(index).padStart(4, "0")}.`;
          const template = join(staging, `${prefix}%(ext)s`);
          await runDownload([
            "--no-playlist", "--abort-on-unavailable-fragments", "--no-keep-fragments",
            "--format", "bestaudio[abr>128]/bestaudio[ext=mp3]/bestaudio",
            "--max-filesize", "250M",
            "--output", template, "--", trackUrl,
          ], bounded);
          bounded.throwIfAborted();
          const files = (await readdir(staging)).filter(name => name.startsWith(prefix) && allowedInputExtensions.has(name.slice(prefix.length).toLowerCase()));
          if (files.length !== 1) throw new Error(`yt-dlp did not produce an audio file for playlist track ${index + 1} (${track.title})`);
          const path = join(staging, files[0]!);
          const info = await stat(path);
          if (!info.isFile() || info.size === 0) throw new Error(`Playlist track ${index + 1} (${track.title}) downloaded empty audio`);
          const probed = JSON.parse(await inspectAudio([FFPROBE, "-v", "error", ...localProbeInput, "-show_streams", "-show_format", "-of", "json", path], bounded)) as {
            format?: { duration?: string }; streams?: Array<{ codec_type?: string; disposition?: { attached_pic?: number } }>;
          };
          const streams = probed.streams ?? [];
          if (!streams.some(stream => stream.codec_type === "audio") || streams.some(stream => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1)) {
            throw new Error(`Playlist track ${index + 1} (${track.title}) is not an audio-only file`);
          }
          const duration = Number(probed.format?.duration);
          if (!(duration > 0)) throw new Error(`Playlist track ${index + 1} (${track.title}) has no measurable duration`);
          if (track.durationSeconds !== undefined && Math.abs(duration - track.durationSeconds) > Math.max(1.5, track.durationSeconds * 0.03)) {
            throw new Error(`Playlist track ${index + 1} (${track.title}) duration does not match SoundCloud metadata`);
          }
          const decoded = await inspectAudio([FFMPEG, "-v", "error", "-nostdin", "-xerror", "-err_detect", "explode", ...localProbeInput, "-i", path,
            "-map", "0:a:0", "-vn", "-sn", "-dn", "-nostats", "-progress", "pipe:1", "-f", "null", "-"], bounded);
          if (!/^progress=end\r?$/m.test(decoded)) {
            throw new Error(`Playlist track ${index + 1} (${track.title}) failed full decode verification`);
          }
          downloaded[index] = { path, duration, title: track.title, artists: track.artists };
        }
      } catch (error) {
        controller.abort(error);
      }
    };
    await Promise.all(Array.from({ length: Math.min(metadata.tracks.length, 3) }, worker));
    bounded.throwIfAborted();

    const totalDuration = downloaded.reduce((sum, item) => sum + item.duration, 0) + gapSeconds * Math.max(0, downloaded.length - 1);
    const bitrate = selectMixBitrate(totalDuration, maximumBytes);
    const chaptersPath = join(staging, "chapters.txt");
    await Bun.write(chaptersPath, buildMixChaptersMetadata(
      plan.block.title,
      owner.author.name ?? owner.author.handle,
      source.canonicalUrl,
      downloaded.map(item => ({ title: item.title, artists: item.artists, durationSeconds: item.duration })),
      gapSeconds,
    ));

    const inputs = downloaded.flatMap(item => ["-i", item.path]);
    const metadataInputIndex = downloaded.length;
    const filters: string[] = [];
    const concatInputs: string[] = [];
    downloaded.forEach((_item, index) => {
      filters.push(`[${index}:a:0]aresample=44100:async=1,aformat=sample_fmts=fltp:channel_layouts=stereo[a${index}]`);
      concatInputs.push(`[a${index}]`);
      if (gapSeconds > 0 && index + 1 < downloaded.length) {
        filters.push(`anullsrc=r=44100:cl=stereo:d=${gapSeconds.toFixed(3)}[g${index}]`);
        concatInputs.push(`[g${index}]`);
      }
    });
    filters.push(`${concatInputs.join("")}concat=n=${concatInputs.length}:v=0:a=1[mix]`);

    const output = join(staging, "mix.mp3");
    await run([
      FFMPEG, "-nostdin", "-loglevel", "error",
      ...inputs,
      "-i", chaptersPath,
      "-filter_complex", filters.join(";"),
      "-map", "[mix]",
      "-map_metadata", String(metadataInputIndex),
      "-map_chapters", String(metadataInputIndex),
      "-c:a", "libmp3lame", "-b:a", String(bitrate), "-id3v2_version", "3",
      "-y", output,
    ], signal);

    const details = await stat(output);
    if (!details.isFile() || details.size === 0) throw new Error("Rendered SoundCloud playlist mix is empty");
    if (details.size > maximumBytes) throw new MediaBudgetError("Rendered SoundCloud playlist mix exceeds the attachment size limit");
    const outputProbe = JSON.parse(await inspectAudio([FFPROBE, "-v", "error", ...localMp3Input, "-show_streams", "-show_format", "-of", "json", output], signal)) as {
      format?: { format_name?: string; duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string }>;
    };
    const outStreams = outputProbe.streams ?? [];
    if (!(outputProbe.format?.format_name?.split(",") ?? []).includes("mp3") || !outStreams.some(s => s.codec_type === "audio" && s.codec_name === "mp3")) {
      throw new Error("Rendered SoundCloud playlist mix is not a valid MP3");
    }
    const outDuration = Number(outputProbe.format?.duration);
    if (!(outDuration > 0) || Math.abs(outDuration - totalDuration) > Math.max(1.5, totalDuration * 0.02)) {
      throw new Error("Rendered SoundCloud playlist mix duration disagrees with its tracks");
    }
    const verifyDecoded = await inspectAudio([FFMPEG, "-v", "error", "-nostdin", "-xerror", "-err_detect", "explode", ...localMp3Input, "-i", output,
      "-map", "0:a:0", "-vn", "-sn", "-dn", "-nostats", "-progress", "pipe:1", "-f", "null", "-"], signal);
    const outTimes = [...verifyDecoded.matchAll(/^out_time_us=(\d+)\r?$/gm)].map(match => Number(match[1]) / 1_000_000);
    const actual = Math.max(0, ...outTimes);
    if (!/^progress=end\r?$/m.test(verifyDecoded) || !(actual > 0) || Math.abs(actual - totalDuration) > Math.max(1.5, totalDuration * 0.02)) {
      throw new Error("Rendered SoundCloud playlist mix failed decode verification; no damaged audio was saved");
    }
    return await storeMediaFile(directory, output, "mp3", signal);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function renderSoundCloudAudio(plan: BlockPlan, directory: string, options: RenderOptions): Promise<RenderedMedia> {
  const owner = selectedAudioSource(plan);
  if (owner?.provider === "soundcloud" && owner.soundcloud?.kind === "playlist") {
    return renderSoundCloudPlaylistMix(plan, directory, options);
  }
  if (plan.sources.length !== 1 || owner?.provider !== "soundcloud" || owner.soundcloud?.kind !== "track") {
    throw new Error("Audio plan does not identify a public SoundCloud track");
  }
  const canonicalUrl = parseSoundCloudPlaylistTrackUrl(owner.canonicalUrl, owner.soundcloud.privateShare === true);
  if (canonicalUrl !== owner.canonicalUrl) throw new Error("Audio source is not a canonical SoundCloud track URL");
  const assets = selectedAssets(plan);
  if (assets.length !== 1 || assets[0]!.kind !== "audio"
    || !["soundcloud-original-download", "soundcloud-mp3"].includes(assets[0]!.acquisition ?? "") || assets[0]!.url !== canonicalUrl) {
    throw new Error("Audio plan must select a SoundCloud track download");
  }
  const mp3 = assets[0]!.acquisition === "soundcloud-mp3";
  if (!mp3 && !owner.soundcloud.originalDownloadAvailable) {
    throw new Error("SoundCloud original download is unavailable for this retained plan");
  }
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.downloadTimeoutMs ?? 600_000)]);
  const maximumBytes = Math.min(ATTACHMENT_LIMIT_BYTES, Math.max(1, options.maximumAudioBytes ?? ATTACHMENT_LIMIT_BYTES));
  const staging = join(directory, ".staging", crypto.randomUUID());
  await mkdir(staging, { recursive: true });
  try {
    const output = join(staging, "original.%(ext)s");
    const runDownload = options.ytDlp ?? runYtDlp;
    const formatArgs = mp3
      ? ["--format", "bestaudio[abr>128]/bestaudio[ext=mp3]/bestaudio", "--extract-audio", "--audio-format", "mp3", "--audio-quality", "0", "--print", "after_move:%(id)s"]
      : ["--format", "download"];
    const downloaded = await runDownload(["--no-playlist", "--abort-on-unavailable-fragments", "--no-keep-fragments", ...formatArgs, "--max-filesize", "250M", "--output", output, "--", canonicalUrl], signal);
    signal.throwIfAborted();
    if (mp3 && downloaded.stdout.trim() !== owner.soundcloud.trackId) throw new Error("SoundCloud downloaded a different track than the prepared source");
    const allowed = new Set(mp3 ? ["mp3"] : ["mp3", "m4a", "wav", "flac", "ogg", "opus", "aac"]);
    const candidates = (await readdir(staging)).filter(name => name.startsWith("original.") && allowed.has(name.slice("original.".length)));
    if (candidates.length !== 1) throw new Error("yt-dlp did not produce the requested SoundCloud audio file");
    const path = join(staging, candidates[0]!);
    const details = await stat(path);
    if (!details.isFile() || details.size === 0) throw new Error("yt-dlp produced an empty SoundCloud audio file");
    if (details.size > maximumBytes) throw new MediaBudgetError("SoundCloud audio exceeds the attachment size limit");
    const extension = candidates[0]!.slice("original.".length) as RenderedMedia["extension"];
    if (!mp3 && extension !== owner.soundcloud.originalDownloadExtension) {
      throw new Error("SoundCloud original download format changed since the plan was prepared");
    }
    const localInput = ["-protocol_whitelist", "file,pipe", "-format_whitelist", "mov,mp3,wav,flac,ogg,aac"];
    const probe = JSON.parse(await inspectAudio([FFPROBE, "-v", "error", ...localInput, "-show_streams", "-show_format", "-of", "json", path], signal)) as {
      format?: { format_name?: string; duration?: string }; streams?: Array<{ codec_type?: string; codec_name?: string; disposition?: { attached_pic?: number } }>;
    };
    const streams = probe.streams ?? [];
    if (!streams.some(stream => stream.codec_type === "audio") || streams.some(stream => stream.codec_type === "video" && stream.disposition?.attached_pic !== 1)) {
      throw new Error("SoundCloud download is not an audio-only media file");
    }
    const formats = new Set(probe.format?.format_name?.split(",") ?? []);
    const expected: Record<string, string> = { mp3: "mp3", m4a: "m4a", wav: "wav", flac: "flac", ogg: "ogg", opus: "ogg", aac: "aac" };
    if (!formats.has(expected[extension]!) || (extension === "opus" && !streams.some(stream => stream.codec_type === "audio" && stream.codec_name === "opus"))) {
      throw new Error(`SoundCloud audio content does not match its .${extension} file extension`);
    }
    if (mp3 && !streams.some(stream => stream.codec_type === "audio" && stream.codec_name === "mp3")) {
      throw new Error("SoundCloud download is not a valid MP3 audio file");
    }
    const duration = Number(probe.format?.duration), expectedDuration = assets[0]!.durationSeconds ?? duration;
    if (!(duration > 0) || !(expectedDuration > 0)
      || Math.abs(duration - expectedDuration) > Math.max(1, expectedDuration * 0.02)) throw new Error("SoundCloud audio duration does not match the selected track");
    const decoded = await inspectAudio([FFMPEG, "-v", "error", "-nostdin", "-xerror", "-err_detect", "explode", ...localInput, "-i", path,
      "-map", "0:a:0", "-vn", "-sn", "-dn", "-nostats", "-progress", "pipe:1", "-f", "null", "-"], signal);
    const times = [...decoded.matchAll(/^out_time_us=(\d+)\r?$/gm)].map(match => Number(match[1]) / 1_000_000);
    const actual = Math.max(0, ...times);
    if (!/^progress=end\r?$/m.test(decoded) || !(actual > 0)
      || Math.abs(actual - expectedDuration) > Math.max(1, expectedDuration * 0.02)) throw new Error("SoundCloud decoded audio duration disagrees with its complete source; no damaged audio was saved");
    return await storeMediaFile(directory, path, extension, signal);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

async function renderSubstackAudio(plan: BlockPlan, directory: string, options: RenderOptions): Promise<RenderedMedia> {
  const assets = selectedAssets(plan), source = selectedAudioSource(plan), asset = assets[0];
  let original=source?.substackArticle?.nativeMedia?.find(item=>item.kind==="audio"&&item.url===asset?.url);
  if(asset?.sourceAttribution){
    const node=mediaSources(plan.sources).find(node=>node.media.some(item=>item.ref===asset.ref));
    let note=source?.substackCapture?.note;
    if(!note){
      note=node&&plan.sources[node.rootIndex]?.substackCapture?.note;
      for(let depth=0;note&&depth<(node?.quoteDepth??0);depth++)note=note.quote?.expanded;
    }
    const attachment=note?.attachmentEvidence?.attachments.find(item=>item.id===asset.sourceAttribution!.attachmentId);
    original=attachment?.kind==="article"?attachment.podcast?.article?.audio:undefined;
  }
  if (plan.sources.length !== 1 || assets.length !== 1 || asset?.kind !== "audio" || asset.acquisition !== "substack-public-original"
    || !original || original.kind!=="audio" || original.url!==asset.url
      || original.durationSeconds!==asset.durationSeconds) throw new Error("Original Substack audio is missing consistent complete public source evidence");
  try { blockPlanSchema.parse(plan); }
  catch { throw new Error("Original Substack audio is missing consistent complete public source evidence"); }
  const signal = AbortSignal.any([...(options.signal ? [options.signal] : []), AbortSignal.timeout(options.downloadTimeoutMs ?? 60_000)]);
  const staging = join(directory, ".staging", crypto.randomUUID()); await mkdir(staging, { recursive: true });
  const path = join(staging, "original-audio");
  const limit = Math.min(ATTACHMENT_LIMIT_BYTES, Math.max(1, options.maximumAudioBytes ?? ATTACHMENT_LIMIT_BYTES));
  try {
    const response = await abortable((options.fetcher ?? fetch)(asset.url, { credentials: "omit", signal, headers: { accept: "audio/*" } }), signal);
    if (!response.ok || !response.body) throw new Error(`Public Substack audio download returned HTTP ${response.status}`);
    if (Number(response.headers.get("content-length")) > limit) { void response.body.cancel(); throw new MediaBudgetError("Original audio exceeds the attachment limit"); }
    const writer = Bun.file(path).writer(), reader = response.body.getReader(); let size = 0;
    try {
      while (true) {
        const { done, value } = await abortable(reader.read(), signal); if (done) break;
        if ((size += value.byteLength) > limit) throw new MediaBudgetError("Original audio exceeds the attachment limit");
        writer.write(value);
      }
    } finally { await writer.end(); void reader.cancel().catch(() => {}); }
    signal.throwIfAborted();
    if (!size) throw new Error("Public Substack audio was empty");
    const report = JSON.parse(await run([FFPROBE, "-v", "error", "-show_entries", "format=format_name,duration:stream=codec_type,codec_name:stream_disposition=attached_pic", "-of", "json", path], signal));
    const streams: Array<{ codec_type: string; codec_name?: string; disposition?: { attached_pic?: number } }> = report.streams ?? [];
    if (!streams.some(item => item.codec_type === "audio") || streams.some(item => item.codec_type === "video" && item.disposition?.attached_pic !== 1) || !(Number(report.format?.duration) > 0)) throw new Error("The public Substack original is not a valid audio-only attachment");
    verifyOriginalDuration(asset.durationSeconds, Number(report.format.duration));
    const formats = String(report.format?.format_name ?? "").split(",");
    const extension = formats.includes("mp3") ? "mp3" : formats.includes("wav") ? "wav" : formats.includes("flac") ? "flac"
      : formats.includes("ogg") ? "ogg" : formats.includes("aac") ? "aac" : formats.includes("m4a") || formats.includes("mp4") ? "m4a" : undefined;
    if (!extension) throw new Error("This public audio format is not supported without conversion");
    return await storeMediaFile(directory, path, extension, signal);
  } finally { await rm(staging, { recursive: true, force: true }); }
}

function selectedAudioSource(plan: BlockPlan): ResolvedPost | undefined {
  const ref = plan.block.selectedMedia[0];
  return mediaSources(plan.sources).find(node => node.media.some(asset => asset.ref === ref && asset.kind === "audio"))?.source;
}

export async function renderPlan(plan: BlockPlan, directory: string, options: RenderOptions = {}): Promise<RenderedMedia | undefined> {
  options.signal?.throwIfAborted();
  if (plan.block.kind === "text" || plan.block.kind === "url") return undefined;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  try {
    return await (plan.block.kind === "image" ? renderPlaylistArtwork(plan, directory, { ...options, signal })
      : plan.block.kind === "video" ? renderVideo(plan, directory, { ...options, signal })
      : plan.block.kind === "audio" ? (selectedAudioSource(plan)?.provider === "substack" ? renderSubstackAudio(plan, directory, { ...options, signal }) : renderSoundCloudAudio(plan, directory, { ...options, signal }))
        : renderImages(plan, directory, { ...options, signal }));
  } catch (error) {
    controller.abort(error); // Stop other selected downloads after a partial failure.
    throw error;
  }
}
