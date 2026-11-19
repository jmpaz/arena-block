import { z } from "zod";
import type { ResolvedPost } from "../types.ts";
import { isInstagramReel, parseSource, type ParsedSource } from "../url.ts";
import type { Fetcher } from "./comments.ts";
import type { SocialProvider } from "./provider.ts";

const webUrl = z.url().refine((value) => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password;
}, "Expected a public HTTPS media URL");
const mediaSchema = z.object({
  type: z.enum(["photo", "video", "gif"]),
  url: webUrl,
  width: z.number().int().positive().nullish(),
  height: z.number().int().positive().nullish(),
  duration: z.number().positive().nullish(),
  thumbnail_url: z.string().nullish(),
  alt: z.string().nullish(),
});
const responseSchema = z.object({
  code: z.literal(200).optional(),
  status: z.object({
    id: z.string().min(1),
    url: webUrl,
    text: z.string(),
    created_at: z.string(),
    author: z.object({ screen_name: z.string().min(1), name: z.string().optional() }),
    media: z.object({ all: z.array(mediaSchema).min(1) }),
  }),
});

function publicPoster(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

type TikTokSource = Extract<ParsedSource, { provider: "tiktok" }>;
const TIKTOK_HOSTS = new Set(["tiktok.com", "www.tiktok.com", "vm.tiktok.com", "vt.tiktok.com"]);
const SHARE_REDIRECTS = new Set([301, 302, 303, 307, 308]);

// Keep the redirect readable in native URLSession and never fetch a non-TikTok redirect.
async function resolveTikTokShort(source: TikTokSource, fetcher: Fetcher, signal: AbortSignal): Promise<TikTokSource | undefined> {
  let current = source.canonicalUrl;
  const seen = new Set<string>();
  for (let hop = 0; hop < 3; hop++) {
    if (seen.has(current)) return;
    seen.add(current);
    const response = await fetcher(current, { method: "HEAD", redirect: "manual", credentials: "omit", signal });
    if (response.redirected || (response.url && response.url !== current) || !SHARE_REDIRECTS.has(response.status)) return;
    const location = response.headers.get("location");
    if (!location || location.length > 8192) return;
    const next = new URL(location, current);
    if (!TIKTOK_HOSTS.has(next.hostname)) return;
    const parsed = parseSource(next.href);
    if (parsed.provider !== "tiktok") return;
    if (!parsed.short) return parsed;
    current = parsed.canonicalUrl;
  }
}

export class AtmosphereProvider implements SocialProvider {
  constructor(
    private readonly provider: "tiktok" | "instagram",
    private readonly fetcher: Fetcher = fetch,
    private readonly options: { nativeTikTokShortRedirects?: boolean } = {},
  ) {}

  async resolve(source: ParsedSource, signal?: AbortSignal): Promise<ResolvedPost> {
    if (source.provider !== this.provider) throw new Error(`Expected a ${this.provider} source`);
    const budget = AbortSignal.timeout(30_000);
    const requestSignal = signal ? AbortSignal.any([signal, budget]) : budget;
    const lookup = (id: string) => this.fetcher(`https://api.atmosphere.tools/2/${this.provider}/status/${encodeURIComponent(id)}`, {
      headers: { accept: "application/json", "user-agent": "arena-block/0.1" },
      redirect: "error", credentials: "omit", signal: requestSignal,
    });
    let resolvedSource = source;
    let response = await lookup(source.id);
    // A status 404 also means the relay couldn't read the upstream post. A
    // short code may still redirect to a public post even if the relay failed.
    if (response.status === 404 && source.provider === "tiktok" && source.short && this.options.nativeTikTokShortRedirects) {
      const redirectSignal = AbortSignal.any([requestSignal, AbortSignal.timeout(6_000)]);
      const canonical = await resolveTikTokShort(source, this.fetcher, redirectSignal).catch(error => {
        if (requestSignal.aborted) throw error;
        return undefined;
      });
      if (canonical && !requestSignal.aborted) {
        resolvedSource = canonical;
        response = await lookup(canonical.id);
      }
    }
    if (response.status === 404 && source.provider === "tiktok")
      throw new Error(`TikTok media is unavailable through Capture (Atmosphere HTTP 404): ${resolvedSource.canonicalUrl}`);
    if (!response.ok) throw new Error(`Atmosphere returned ${response.status} for ${source.canonicalUrl}`);
    const parsed = responseSchema.safeParse(await response.json());
    if (!parsed.success) throw new Error(`Atmosphere returned an unavailable or incomplete ${this.provider} post: ${source.canonicalUrl}`);
    const post = parsed.data.status;
    const canonical = parseSource(post.url);
    if (canonical.provider !== this.provider || canonical.id !== post.id
      || (canonical.provider === "tiktok" && canonical.short)
      || ((resolvedSource.provider === "instagram" || !resolvedSource.short || /^\d+$/.test(resolvedSource.id)) && post.id !== resolvedSource.id)) {
      throw new Error(`Atmosphere returned a different post for ${source.canonicalUrl}`);
    }
    const postedAt = new Date(post.created_at);
    if (!Number.isFinite(postedAt.getTime())) throw new Error(`Invalid ${this.provider} post timestamp`);
    const media = post.media.all.map((item) => ({
      ref: "0.0",
      kind: item.type === "photo" ? "image" as const : "video" as const,
      url: item.url,
      ...(item.width ? { width: item.width } : {}),
      ...(item.height ? { height: item.height } : {}),
      ...(item.duration ? { durationSeconds: item.duration } : {}),
      ...(item.type !== "photo" && publicPoster(item.thumbnail_url) ? { posterUrl: publicPoster(item.thumbnail_url) } : {}),
      alt: item.alt ?? "",
    }));
    return {
      provider: this.provider, id: post.id,
      canonicalUrl: this.provider === "tiktok" && media.every((item) => item.kind === "image")
        ? canonical.canonicalUrl.replace("/video/", "/photo/") : canonical.canonicalUrl,
      author: { handle: post.author.screen_name, ...(post.author.name ? { name: post.author.name } : {}) },
      ...(this.provider === "instagram" && (isInstagramReel(source.canonicalUrl) || isInstagramReel(canonical.canonicalUrl))
        ? { postTitle: `Reel by @${post.author.screen_name.replace(/^@/, "")}` } : {}),
      text: post.text, postedAt: postedAt.toISOString(), media,
    };
  }
}
