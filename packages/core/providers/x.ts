import { compositionPolicySchema, MAX_EXPANDED_SOURCE_POSTS, MAX_QUOTE_DEPTH, type MediaAsset, type QuoteCoverage, type ResolvedPost } from "../types.ts";
import type { ParsedSource } from "../url.ts";
import type { SocialProvider, SourceResolutionPolicy } from "./provider.ts";
import { renderedQuoteDepth } from "../quote-policy.ts";
import { articleMarkdown } from "./x-article.ts";
import type { Fetcher } from "./comments.ts";

type Json = Record<string, unknown>;

function object(value: unknown): Json | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

function string(value: unknown): string | undefined {
  return typeof value === "string" && value.length ? value : undefined;
}

function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function publicPoster(value: unknown): string | undefined {
  const raw = string(value);
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : undefined;
  } catch { return undefined; }
}

function mediaFromTweet(tweet: Json): MediaAsset[] {
  const media = object(tweet.media);
  const all = Array.isArray(media?.all)
    ? media.all
    : [media?.photos, media?.videos, media?.animated_gifs].flatMap((value) =>
        Array.isArray(value) ? value : [],
      );
  return all.flatMap((value) => {
    const item = object(value);
    if (!item) return [];
    const type = string(item.type) ?? "photo";
    const variants: Json[] = Array.isArray(item.variants)
      ? item.variants.flatMap((variant): Json[] => {
          const parsed = object(variant);
          return parsed ? [parsed] : [];
        })
      : [];
    const bestVariant = variants
      .filter((variant) => string(variant.url)?.includes(".mp4"))
      .sort((a, b) => (number(b.bitrate) ?? 0) - (number(a.bitrate) ?? 0))[0];
    const url =
      (type === "video" || type === "gif"
        ? string(bestVariant?.url) ?? string(item.url)
        : string(item.url)) ?? string(item.thumbnail_url);
    if (!url) return [];
    const size = object(item.original_info) ?? object(item.size);
    const durationSeconds = number(item.duration) ?? (number(item.duration_ms) === undefined ? undefined : number(item.duration_ms)! / 1000);
    return [{
      ref: "0.0",
      kind: type === "photo" ? "image" as const : "video" as const,
      url,
      ...(string(item.id) || string(item.id_str) ? { id: string(item.id) ?? string(item.id_str) } : {}),
      ...(number(item.width) ?? number(size?.width) ? { width: number(item.width) ?? number(size?.width) } : {}),
      ...(number(item.height) ?? number(size?.height) ? { height: number(item.height) ?? number(size?.height) } : {}),
      ...(type !== "photo" && durationSeconds && durationSeconds > 0 ? { durationSeconds } : {}),
      ...(type !== "photo" && publicPoster(item.thumbnail_url) ? { posterUrl: publicPoster(item.thumbnail_url) } : {}),
      alt: string(item.alt) ?? string(item.altText) ?? string(item.ext_alt_text) ?? "",
    }];
  });
}

function withoutArticleLink(text: string, articleId: string | undefined): string {
  const link = articleId && /^\d+$/.test(articleId) ? `https://x.com/i/article/${articleId}` : undefined;
  const trimmed = text.trimEnd();
  return (link && trimmed.endsWith(link) ? trimmed.slice(0, -link.length) : trimmed).trim();
}

function replyAddressPrefix(tweet: Json, expandedText: string): string | undefined {
  const raw = object(tweet.raw_text), rawText = string(raw?.text), range = raw?.display_text_range;
  if (!rawText || !Array.isArray(range) || range.length !== 2 || !Number.isSafeInteger(range[0])
    || !Number.isSafeInteger(range[1]) || range[0] <= 0 || range[1] < range[0]
    || range[1] > rawText.length || !Array.isArray(raw?.facets)) return undefined;
  const end = range[0] as number, prefix = rawText.slice(0, end);
  if (!expandedText.startsWith(prefix)) return undefined;
  const facets = raw.facets.map(object);
  if (facets.some(facet => !facet || !Array.isArray(facet.indices) || facet.indices.length !== 2
    || !Number.isSafeInteger(facet.indices[0]) || !Number.isSafeInteger(facet.indices[1]))) return undefined;
  const leading = facets.filter(facet => (facet!.indices as number[])[0]! < end)
    .sort((a, b) => (a!.indices as number[])[0]! - (b!.indices as number[])[0]!);
  if (!leading.length) return undefined;
  let cursor = 0;
  for (const facet of leading) {
    const [start, stop] = facet!.indices as [number, number];
    if (facet!.type !== "mention" || start < cursor || stop > end || stop <= start
      || !/^\s*$/u.test(rawText.slice(cursor, start))
      || !/^@[A-Za-z0-9_]+$/u.test(rawText.slice(start, stop))) return undefined;
    cursor = stop;
  }
  return /^\s*$/u.test(rawText.slice(cursor, end)) ? prefix : undefined;
}

function postFromTweet(tweet: Json, fallback: Extract<ParsedSource, { provider: "x" }>): ResolvedPost {
  const author = object(tweet.author);
  const handle = string(author?.screen_name) ?? string(author?.screenName) ?? fallback.handle;
  const id = string(tweet.id) ?? string(tweet.id_str) ?? fallback.id;
  const canonicalUrl = `https://x.com/${handle}/status/${id}`;
  const article = object(tweet.article);
  const text = string(tweet.text) ?? string(object(tweet.raw_text)?.text) ?? "";
  const reply = object(tweet.replying_to);
  const replyId = string(tweet.replying_to_status) ?? string(reply?.status) ?? string(tweet.in_reply_to_status_id_str)
    ?? string(tweet.in_reply_to_status_id);
  const replyAuthor = string(tweet.replying_to) ?? string(reply?.screen_name) ?? string(tweet.in_reply_to_screen_name);
  const displayReplyPrefix = replyId && /^\d+$/.test(replyId) ? replyAddressPrefix(tweet, text) : undefined;
  return {
    provider: "x",
    id,
    canonicalUrl,
    author: {
      handle,
      ...(string(author?.name) ? { name: string(author?.name) } : {}),
    },
    text: article ? withoutArticleLink(text, string(article.id)) : text,
    ...(replyId && /^\d+$/.test(replyId) ? { replyTo: { id: replyId, ...(replyAuthor ? { authorHandle: replyAuthor } : {}) } } : {}),
    ...(displayReplyPrefix ? { replyAddressPrefix: displayReplyPrefix } : {}),
    ...(article ? { article: articleMarkdown(article) } : {}),
    ...(string(tweet.created_at) ?? string(tweet.date) ? { postedAt: string(tweet.created_at) ?? string(tweet.date) } : {}),
    media: mediaFromTweet(tweet),
  };
}

function abort(signal?: AbortSignal): void { if (signal?.aborted) throw signal.reason ?? new Error("The operation was aborted"); }
function quoteReference(tweet: Json): { hasQuote: boolean; authorKnown?: boolean; embedded?: Json; source?: Extract<ParsedSource, { provider: "x" }> } {
  const embedded = object(tweet.quote);
  const id = string(embedded?.id) ?? string(embedded?.id_str) ?? string(tweet.quote_id) ?? string(tweet.quoted_status_id_str);
  const hasQuote = Boolean(embedded || id || tweet.is_quote_status === true);
  if (!id || !/^\d+$/.test(id)) return { hasQuote, ...(embedded ? { embedded } : {}) };
  const author = object(embedded?.author), supplied = string(author?.screen_name) ?? string(author?.screenName);
  const authorKnown = Boolean(supplied && /^[A-Za-z0-9_]+$/.test(supplied));
  const handle = authorKnown ? supplied! : "i";
  return { hasQuote, authorKnown, ...(embedded ? { embedded } : {}), source: { provider: "x", id, handle, canonicalUrl: `https://x.com/${handle}/status/${id}` } };
}

class SourceReadError extends Error { constructor(message: string, readonly status?: number) { super(message); } }
function tombstoneReason(value: Json): string {
  const reason = string(value.reason);
  return reason && ["deleted", "private", "suspended", "blocked", "unavailable"].includes(reason) ? reason : "unavailable";
}

function tweetId(tweet: Json): string | undefined {
  return string(tweet.id) ?? string(tweet.id_str);
}

function tweetParent(tweet: Json): { id?: string; handle?: string } {
  const reply = object(tweet.replying_to);
  const id = string(reply?.status) ?? string(tweet.replying_to_status)
    ?? string(tweet.in_reply_to_status_id_str) ?? string(tweet.in_reply_to_status_id);
  const handle = string(reply?.screen_name) ?? string(tweet.replying_to) ?? string(tweet.in_reply_to_screen_name);
  return { ...(id ? { id } : {}), ...(handle ? { handle } : {}) };
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(signal.reason ?? new Error("The operation was aborted"));
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(signal?.reason ?? new Error("The operation was aborted")); };
    const timer = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

const DEFAULT_THREAD_RETRY_DELAYS_MS = [200, 400, 800, 1500, 2500, 4000, 5000, 6000, 8000];
// FxEmbed caches single-tweet fallbacks (thread: null) under the thread status cache key
// for 60s keyed by `lang`. Stepping through 3-letter non-translatable ISO codes bypasses
// a poisoned cache bucket without triggering FxEmbed's 2/5-char translation path.
const THREAD_FRESH_LANG_BUCKETS = ["und", "zxx", "unk", "qme", "qst", "qam", "qct", "qht", "mul"];

export class XProvider implements SocialProvider {
  private readonly cache = new Map<string, { tweet: Json; expiresAt: number }>();
  private readonly threadRetryDelaysMs: number[];
  constructor(
    private readonly apiBase = "https://api.fxtwitter.com",
    private readonly fetcher: Fetcher = fetch,
    options: { threadRetryDelaysMs?: number[] } = {},
  ) {
    this.threadRetryDelaysMs = options.threadRetryDelaysMs ?? DEFAULT_THREAD_RETRY_DELAYS_MS;
  }

  clearCache(): void { this.cache.clear(); }

  private async fetchThreadPayload(
    source: Extract<ParsedSource, { provider: "x" }>,
    bounded: AbortSignal,
  ): Promise<{ payload: Json; status: Json; chain: unknown[] }> {
    let cacheBucket = 0;
    for (let attempt = 0; ; attempt++) {
      const canRetry = attempt < this.threadRetryDelaysMs.length;
      const lang = cacheBucket > 0 ? THREAD_FRESH_LANG_BUCKETS[(cacheBucket - 1) % THREAD_FRESH_LANG_BUCKETS.length] : undefined;
      const url = `${this.apiBase}/2/thread/${source.id}${lang ? `?lang=${lang}` : ""}`;
      let response: Response;
      try {
        response = await this.fetcher(url, {
          headers: { accept: "application/json", "user-agent": "arena-block/0.1" },
          signal: bounded, redirect: "error", credentials: "omit",
        });
      } catch {
        abort(bounded);
        throw new SourceReadError("x.com thread discovery could not reach the public source");
      }
      abort(bounded);
      if (response.redirected) throw new SourceReadError("x.com thread read unexpectedly redirected");
      if (response.status === 429) throw new SourceReadError("x.com thread discovery is rate limited (HTTP 429); retry later", 429);
      if (response.status === 401 || response.status === 403) throw new SourceReadError(`x.com thread discovery was denied by the public source (HTTP ${response.status}); the thread may require access`, response.status);
      if (response.status === 404 || response.status === 410) throw new SourceReadError(`x.com thread source is unavailable (HTTP ${response.status}); it may have been removed`, response.status);
      if (response.status >= 500 && response.status <= 599 && canRetry) {
        await wait(this.threadRetryDelaysMs[attempt]!, bounded);
        continue;
      }
      if (!response.ok) throw new SourceReadError(`x.com thread discovery failed (HTTP ${response.status})`, response.status);
      const text = await response.text(); abort(bounded);
      if (text.length > 8 * 1024 * 1024) throw new SourceReadError("x.com thread response exceeds the bounded read limit");
      let payload: Json | undefined;
      try { payload = object(JSON.parse(text)); }
      catch { throw new SourceReadError("x.com thread discovery returned invalid JSON"); }
      const code = number(payload?.code);
      if (code === 429) throw new SourceReadError("x.com thread discovery is rate limited (source status 429); retry later", code);
      const status = object(payload?.status);
      if (status?.type === "tombstone") throw new SourceReadError(`x.com requested post is ${tombstoneReason(status)}`);
      if (code === 401 || code === 403) throw new SourceReadError(`x.com thread discovery was denied by the public source (source status ${code}); the thread may require access`, code);
      if (code === 404 || code === 410) throw new SourceReadError(`x.com thread source is unavailable (source status ${code}); it may have been removed`, code);
      if (code !== undefined && code >= 500 && code <= 599 && canRetry) {
        await wait(this.threadRetryDelaysMs[attempt]!, bounded);
        continue;
      }
      if (code !== 200) throw new SourceReadError(`x.com thread discovery returned source status ${code ?? "missing"}`, code);
      if (!status) throw new SourceReadError("x.com thread discovery returned no requested post");
      const statusId = tweetId(status);
      if (statusId !== source.id) throw new SourceReadError(`x.com thread discovery returned a different source post (requested ${source.id}, received ${statusId ?? "none"})`);
      const chain = payload?.thread;
      // FxTwitter's /2/thread endpoint intermittently falls back to a single-tweet lookup
      // (thread: null) and caches that response for 60s under the active `lang` key.
      if ((chain === null || (Array.isArray(chain) && !chain.length)) && canRetry) {
        cacheBucket++;
        await wait(this.threadRetryDelaysMs[attempt]!, bounded);
        continue;
      }
      if (!Array.isArray(chain)) throw new SourceReadError(
        chain === null
          ? "x.com thread discovery returned no thread array (public thread upstream temporarily unavailable); retry shortly or omit -t"
          : "x.com thread discovery returned no thread array",
      );
      if (!chain.length) throw new SourceReadError("x.com thread discovery returned an empty thread");
      return { payload: payload!, status, chain };
    }
  }

  /** Import a provider-observed same-author linear chain from any member. */
  async discoverLinear(source: ParsedSource, signal?: AbortSignal,
                       policy: Partial<SourceResolutionPolicy> = {}): Promise<{ posts: ResolvedPost[]; seedId: string }> {
    if (source.provider !== "x") throw new Error("x.com thread import needs an x.com post");
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000);
    const { payload, status, chain } = await this.fetchThreadPayload(source, bounded);
    const cursor = object(payload.cursor);
    if (payload.truncated === true || payload.has_more === true || string(cursor?.bottom) || string(cursor?.next))
      throw new SourceReadError("x.com thread discovery returned a paginated or truncated thread; a complete import is unavailable");
    const tweets = chain.map(object);
    if (tweets.some(tweet => !tweet)) throw new SourceReadError("x.com thread contains an unreadable post; add posts explicitly");
    const seedMatches = tweets.flatMap((tweet, index) => tweetId(tweet!) === source.id ? [index] : []);
    if (seedMatches.length > 1) throw new SourceReadError("x.com thread identity or order is inconsistent; select posts explicitly");
    if (!seedMatches.length) {
      if (chain.length > MAX_EXPANDED_SOURCE_POSTS)
        throw new SourceReadError(`x.com thread has ${chain.length} posts, above the ${MAX_EXPANDED_SOURCE_POSTS}-post import limit`);
      const tombstone = tweets.find(tweet => tweet?.type === "tombstone");
      if (tombstone) throw new SourceReadError(`x.com thread contains a ${tombstoneReason(tombstone)} post (${tweetId(tombstone) ?? "unknown id"}); complete import is unavailable`);
      throw new SourceReadError("The requested x.com post is missing from its thread");
    }
    const seedIndex = seedMatches[0]!;
    const seed = tweets[seedIndex]!;
    if (seed.type === "tombstone") {
      throw new SourceReadError(`x.com thread contains a ${tombstoneReason(seed)} post (${source.id}); complete import is unavailable`);
    }
    const seedAuthor = object(seed.author);
    const authorID = string(seedAuthor?.id);
    const authorHandle = string(seedAuthor?.screen_name)?.toLowerCase();
    if (!authorID && !authorHandle) throw new SourceReadError("x.com thread author identity is missing");
    const statusAuthor = object(status.author);
    const statusAuthorId = string(statusAuthor?.id);
    if (statusAuthorId && authorID && statusAuthorId !== authorID)
      throw new SourceReadError("x.com thread discovery returned a source author mismatch");
    const isSameAuthor = (tweet: Json): boolean => {
      const author = object(tweet.author);
      return authorID && string(author?.id)
        ? string(author?.id) === authorID
        : string(author?.screen_name)?.toLowerCase() === authorHandle;
    };
    // Other speakers in the ancestor chain form a boundary, matching Bluesky/Threads/Substack/Forum Magnum.
    let start = seedIndex;
    while (start > 0) {
      const current = tweets[start]!;
      const previous = tweets[start - 1]!;
      const parent = tweetParent(current);
      const parentHandle = parent.handle?.toLowerCase();
      if (previous.type === "tombstone") {
        if (parentHandle && authorHandle && parentHandle !== authorHandle) break;
        throw new SourceReadError(`x.com thread contains a ${tombstoneReason(previous)} post (${tweetId(previous) ?? "unknown id"}); complete import is unavailable`);
      }
      if (!isSameAuthor(previous)) {
        const prevID = tweetId(previous);
        if (parent.id && ((prevID && parent.id === prevID) || (parentHandle && authorHandle && parentHandle !== authorHandle))) break;
        if (!parent.id) throw new SourceReadError("x.com thread branches or skips a reply; select the desired posts explicitly");
        throw new SourceReadError("x.com thread begins after an unobserved same-author parent; add posts explicitly");
      }
      const prevID = tweetId(previous);
      if (!prevID || !/^\d+$/.test(prevID)) {
        throw new SourceReadError("x.com thread identity or order is inconsistent; select posts explicitly");
      }
      if (parent.id !== prevID) {
        throw new SourceReadError("x.com thread branches or skips a reply; select the desired posts explicitly");
      }
      start--;
    }
    const segment = tweets.slice(start).map(tweet => tweet!);
    if (segment.length > MAX_EXPANDED_SOURCE_POSTS)
      throw new SourceReadError(`x.com thread has ${segment.length} posts, above the ${MAX_EXPANDED_SOURCE_POSTS}-post import limit`);
    const seen = new Set<string>();
    for (const [index, tweet] of segment.entries()) {
      if (tweet.type === "tombstone") {
        throw new SourceReadError(`x.com thread contains a ${tombstoneReason(tweet)} post (${tweetId(tweet) ?? "unknown id"}); complete import is unavailable`);
      }
      const id = tweetId(tweet);
      const author = object(tweet.author);
      const parent = tweetParent(tweet);
      if (!id || !/^\d+$/.test(id) || seen.has(id) || !string(author?.screen_name)) {
        throw new SourceReadError("x.com thread identity or order is inconsistent; select posts explicitly");
      }
      if (!isSameAuthor(tweet)) throw new SourceReadError(`x.com thread contains a post by another author (${id}); select the desired branch explicitly`);
      seen.add(id);
      if (index > 0 && parent.id !== tweetId(segment[index - 1]!)) {
        throw new SourceReadError("x.com thread branches or skips a reply; select the desired posts explicitly");
      }
      if (index === 0 && start === 0 && parent.id && (parent.handle?.toLowerCase() === authorHandle || !parent.handle)) {
        throw new SourceReadError("x.com thread begins after an unobserved same-author parent; add posts explicitly");
      }
    }
    for (const tweet of segment) {
      const id = tweetId(tweet)!;
      if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(id, { tweet, expiresAt: Date.now() + 5 * 60_000 });
    }
    const posts = await Promise.all(segment.map(tweet => this.resolve({ provider: "x", id: tweetId(tweet)!,
      handle: string(object(tweet.author)?.screen_name)!, canonicalUrl: `https://x.com/${string(object(tweet.author)?.screen_name)!}/status/${tweetId(tweet)!}` }, bounded, policy)));
    return { posts, seedId: source.id };
  }

  private async read(source: Extract<ParsedSource, { provider: "x" }>, signal: AbortSignal): Promise<Json> {
    abort(signal);
    const old = this.cache.get(source.id);
    if (old && old.expiresAt > Date.now()) return old.tweet;
    const response = await this.fetcher(`${this.apiBase}/${encodeURIComponent(source.handle)}/status/${source.id}`, {
      headers: { accept: "application/json", "user-agent": "arena-block/0.1" }, signal, redirect: "error", credentials: "omit",
    });
    abort(signal);
    if (!response.ok) throw new SourceReadError(`FxTwitter returned ${response.status} for ${source.canonicalUrl}`, response.status);
    if (response.redirected) throw new SourceReadError("FxTwitter source read unexpectedly redirected");
    const text = await response.text();
    abort(signal);
    if (text.length > 2 * 1024 * 1024) throw new SourceReadError("FxTwitter source response exceeds 2 MiB characters");
    const payload = object(JSON.parse(text)), tweet = object(payload?.tweet);
    const code = number(payload?.code);
    if (code !== undefined && code !== 200) throw new SourceReadError(`FxTwitter returned source status ${code} for ${source.canonicalUrl}`, code);
    if (!tweet) throw new SourceReadError(`FxTwitter returned no tweet for ${source.canonicalUrl}`);
    if ((string(tweet.id) ?? string(tweet.id_str)) !== source.id) throw new SourceReadError("FxTwitter returned a different source post");
    if (this.cache.size >= 128) this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(source.id, { tweet, expiresAt: Date.now() + 5 * 60_000 });
    return tweet;
  }

  async resolve(source: ParsedSource, signal?: AbortSignal, policy: Partial<SourceResolutionPolicy> = {}): Promise<ResolvedPost> {
    if (source.provider !== "x") throw new Error("x.com provider received a non-x.com source");
    const acquisitionDepth = renderedQuoteDepth(compositionPolicySchema.parse(policy));
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000);
    let tweet = await this.read(source, bounded);
    const root = postFromTweet(tweet, source), sourceIds = [root.id], visited = new Set(sourceIds);
    let parent = root, actualDepth = 0, hasQuotes = false;
    let stopped: QuoteCoverage["stopped"] = "end", incomplete: "unavailable" | "deleted" | undefined;
    while (true) {
      abort(bounded);
      const reference = quoteReference(tweet);
      if (!reference.hasQuote) break;
      hasQuotes = true;
      const next = reference.source;
      const boundary = next ? { id: next.id, canonicalUrl: next.canonicalUrl } : {};
      if (!next) { parent.quoteBoundary = { ...boundary, status: "invalid_reference" }; stopped = "invalid_reference"; break; }
      if (visited.has(next.id)) { parent.quoteBoundary = { ...boundary, status: "cycle" }; stopped = "cycle"; break; }
      if (actualDepth >= acquisitionDepth) { parent.quoteBoundary = { ...boundary, status: "depth_limit" }; stopped = "depth_limit"; break; }
      let snapshot: ResolvedPost["quoteSnapshot"];
      try {
        tweet = await this.read(next, bounded);
        const author = object(tweet.author), supplied = string(author?.screen_name) ?? string(author?.screenName);
        if (!reference.authorKnown && (!supplied || !/^[A-Za-z0-9_]+$/.test(supplied))) throw new SourceReadError("Quoted source has no observed author identity");
      }
      catch (error) {
        abort(bounded);
        const status = error instanceof SourceReadError && [404, 410].includes(error.status ?? 0) ? "deleted" : "unavailable";
        const embedded = reference.embedded;
        if (!embedded || !reference.authorKnown || (typeof embedded.text !== "string" && !object(embedded.article) && !object(embedded.media))) {
          parent.quoteBoundary = { ...boundary, status }; stopped = status; break;
        }
        // Keep the embedded quote and record the failed read of its own URL.
        tweet = embedded; snapshot = { basis: "embedded", hydration: status }; incomplete = status;
      }
      const quoted = postFromTweet(tweet, next);
      if (snapshot) quoted.quoteSnapshot = snapshot;
      parent.quote = quoted; parent = quoted; actualDepth += 1;
      visited.add(quoted.id); sourceIds.push(quoted.id);
    }
    abort(bounded);
    if (hasQuotes) root.quoteCoverage = { maxDepth: MAX_QUOTE_DEPTH, actualDepth,
      acquisitionDepth, mayExpand: stopped === "depth_limit" && acquisitionDepth < MAX_QUOTE_DEPTH,
      maxReached: stopped === "depth_limit" && acquisitionDepth === MAX_QUOTE_DEPTH,
      truncated: stopped !== "end" || Boolean(incomplete), stopped: stopped === "end" && incomplete ? incomplete : stopped, sourceIds };
    return root;
  }
}
