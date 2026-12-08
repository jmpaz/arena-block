import { compositionPolicySchema, type MediaAsset, type ResolvedPost } from "../types.ts";
import { renderedQuoteDepth } from "../quote-policy.ts";
import { parseSource, type ParsedSource } from "../url.ts";
import type { Fetcher } from "./comments.ts";
import type { SocialProvider, SourceResolutionPolicy } from "./provider.ts";

type Json = Record<string, unknown>;
type ThreadsSource = Extract<ParsedSource, { provider: "threads" }>;
const MAX_PAGE_CHARS = 4_000_000;
const MAX_MEDIA = 20;

function object(value: unknown): Json | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : undefined;
}
function text(value: unknown): string | undefined { return typeof value === "string" ? value : undefined; }
function positive(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
function dimension(value: unknown): number | undefined {
  return Number.isSafeInteger(value) ? positive(value) : undefined;
}
function mediaUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "https:" && !url.username && !url.password && !url.port
      && ["cdninstagram.com", "fbcdn.net"].some(host => url.hostname === host || url.hostname.endsWith(`.${host}`))) return url.href;
  } catch { /* An invalid rendition cannot become an acquisition URL. */ }
  return undefined;
}

/** Read JSON data only. Never execute scripts, use session cookies, or infer a post from preview metadata. */
function* pageObjects(html: string): Generator<Json> {
  if (html.length > MAX_PAGE_CHARS) throw new Error("Threads page exceeded the metadata limit");
  let visited = 0;
  for (const script of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)) {
    if (!/\btype\s*=\s*["']application\/json["']/i.test(script[1]!)) continue;
    let value: unknown;
    try { value = JSON.parse(script[2]!); } catch { continue; }
    const pending: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
    while (pending.length) {
      const { value, depth } = pending.pop()!;
      if (++visited > 100_000 || depth > 100) throw new Error("Threads page exceeded the metadata traversal limit");
      const record = object(value);
      if (record) yield record;
      const children = Array.isArray(value) ? value : record ? Object.values(record) : [];
      for (const child of children) if (child !== null && typeof child === "object") pending.push({ value: child, depth: depth + 1 });
    }
  }
}

export function threadsPageRecords(html: string, id: string): Json[] {
  const found = [...pageObjects(html)].filter(record => record.code === id && object(record.user) && "media_type" in record);
  if (!found.length) throw new Error("Threads post is unavailable or its public page has no complete source data");
  return found;
}

function rendition(value: unknown): Json | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map(object).filter((item): item is Json => !!item && !!mediaUrl(item.url))
    .sort((a, b) => (dimension(b.width) ?? 0) * (dimension(b.height) ?? 0) - (dimension(a.width) ?? 0) * (dimension(a.height) ?? 0))[0];
}
function attachment(value: unknown): MediaAsset {
  const item = object(value);
  if (!item || item.media_type !== 1 && item.media_type !== 2) throw new Error("Threads post has an unsupported or incomplete attachment");
  const image = rendition(object(item.image_versions2)?.candidates);
  const video = item.media_type === 2;
  const selected = video ? rendition(item.video_versions) : image;
  if (!selected) throw new Error(`Threads ${video ? "video" : "image"} attachment has no public media URL`);
  const width = dimension(selected.width) ?? dimension(item.original_width);
  const height = dimension(selected.height) ?? dimension(item.original_height);
  return {
    ref: "0.0", kind: video ? "video" : "image", url: mediaUrl(selected.url)!,
    ...(text(item.pk) ? { id: text(item.pk) } : {}),
    ...(width ? { width } : {}), ...(height ? { height } : {}),
    ...(video && positive(item.video_duration) ? { durationSeconds: positive(item.video_duration) } : {}),
    ...(video && image ? { posterUrl: mediaUrl(image.url) } : {}),
    alt: text(item.accessibility_caption) ?? "",
  };
}
function attachments(post: Json): MediaAsset[] {
  if (post.media_type === 8) {
    if (!Array.isArray(post.carousel_media) || !post.carousel_media.length || post.carousel_media.length > MAX_MEDIA
      || post.carousel_media_count != null && post.carousel_media_count !== post.carousel_media.length) {
      throw new Error("Threads carousel is incomplete or exceeds the capture limit");
    }
    return post.carousel_media.map(attachment);
  }
  if (Array.isArray(post.carousel_media) && post.carousel_media.length) throw new Error("Threads post has inconsistent carousel metadata");
  if (post.media_type === 19) {
    if (Array.isArray(post.video_versions) && post.video_versions.length
      || Array.isArray(object(post.image_versions2)?.candidates) && (object(post.image_versions2)!.candidates as unknown[]).length) {
      throw new Error("Threads text post has inconsistent media metadata");
    }
    return [];
  }
  return [attachment(post)];
}

function postFromRecord(source: ThreadsSource, record: Json, quoteDepth: number, visited: Set<string>): ResolvedPost {
  const user = object(record.user), handle = text(user?.username);
  const info = object(record.text_post_app_info);
  if (record.code !== source.id || !handle || handle.toLowerCase() !== source.handle.toLowerCase()) {
    throw new Error("Threads returned a different post or author");
  }
  if (info?.is_post_unavailable || info?.post_tombstone_info || user?.text_post_app_is_private === true) {
    throw new Error("Threads post is private or unavailable");
  }
  const permalink = text(record.permalink) ?? text(record.canonical_url);
  if (permalink) {
    const canonical = parseSource(permalink);
    if (canonical.provider !== "threads" || canonical.id !== source.id || canonical.handle.toLowerCase() !== handle.toLowerCase()) throw new Error("Threads post permalink does not match its source");
  }
  const timestamp = positive(record.taken_at);
  const date = timestamp && new Date(timestamp * 1000);
  if (!date || !Number.isFinite(date.getTime())) throw new Error("Threads post has no valid timestamp");
  if (!("caption" in record) || record.caption !== null && typeof object(record.caption)?.text !== "string") throw new Error("Threads post caption is incomplete");
  // These attachments need their own complete representation, not a silently shortened capture.
  for (const key of ["snippet_attachment_info", "linked_inline_media", "attachment_tombstone_info", "poll_attachment_info",
    "best_of_threads_attachment_info", "profile_update_attachment_info", "custom_feed_preview_info", "platform_podcast_episode_info",
    "platform_podcast_info", "game_score_share_info", "public_view_count_card_attachment_info", "community_emoji_update_attachment_info",
    "community_champion_card_attachment_info"]) {
    if (info?.[key]) throw new Error(`Threads post has an unsupported or unavailable ${key}`);
  }
  if (record.caption_add_on || record.audio || record.text_app_music_info) throw new Error("Threads post has an unsupported text or audio attachment");
  const post: ResolvedPost = {
    provider: "threads", id: source.id, canonicalUrl: `https://www.threads.com/@${handle}/post/${source.id}`,
    author: { handle, ...(text(user?.full_name) ? { name: text(user?.full_name) } : {}) },
    text: text(object(record.caption)?.text) ?? "", postedAt: date.toISOString(), media: attachments(record),
  };
  const share = object(info?.share_info);
  if (share?.quoted_post && share?.quoted_attachment_post && object(share.quoted_post)?.code !== object(share.quoted_attachment_post)?.code) {
    throw new Error("Threads post has multiple different quoted attachments");
  }
  const quoted = object(share?.quoted_post) ?? object(share?.quoted_attachment_post);
  if (quoted) {
    const id = text(quoted.code), author = text(object(quoted.user)?.username);
    if (!id || !author || !/^[a-zA-Z0-9_-]+$/.test(id) || !/^[a-zA-Z0-9_.]+$/.test(author)) {
      post.quoteBoundary = { status: "invalid_reference" };
    } else {
      const canonicalUrl = `https://www.threads.com/@${author}/post/${id}`;
      if (visited.has(id)) post.quoteBoundary = { status: "cycle", id, canonicalUrl };
      else if (!quoteDepth) post.quoteBoundary = { status: "depth_limit", id, canonicalUrl };
      else {
        try { post.quote = postFromRecord({ provider: "threads", id, handle: author, canonicalUrl }, quoted, quoteDepth - 1, new Set([...visited, id])); }
        catch { post.quoteBoundary = { status: "unavailable", id, canonicalUrl }; }
      }
    }
  } else if (share?.quoted_post_unavailable || share?.quoted_attachment_post_unavailable) {
    post.quoteBoundary = { status: "unavailable" };
  }
  const external = object(info?.link_preview_attachment) ?? object(info?.link_preview_response);
  if (external) {
    const url = text(external.url) ?? text(external.link_url);
    if (!url) throw new Error("Threads link preview has no destination URL");
    const parsed = new URL(url);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error("Threads link preview has an unsafe destination");
    post.external = { url: parsed.href, title: text(external.title) ?? "", description: text(external.summary) ?? text(external.description) ?? "" };
  }
  if (!post.text.trim() && !post.media.length && !post.quote && !post.quoteBoundary && !post.external) throw new Error("Threads post has no capturable content");
  return post;
}

// Repeated Relay records can carry independently signed URLs for the same rendition.
// Compare content, not request signatures; retain every original URL for acquisition.
// Do not discard transformation/encoding parameters (stp, efg, etc.), host or path.
function sourceRecordIdentity(post: ResolvedPost): unknown {
  const deliveryURL = (value: string | undefined) => {
    if (!value) return value;
    const url = new URL(value);
    for (const key of ["oh", "_nc_gid", "_nc_ss", "_nc_ad", "_nc_cid"]) url.searchParams.delete(key);
    url.searchParams.sort();
    return url.href;
  };
  return {
    ...post,
    media: post.media.map(media => ({ ...media, url: deliveryURL(media.url),
      ...(media.posterUrl ? { posterUrl: deliveryURL(media.posterUrl) } : {}) })),
    ...(post.quote ? { quote: sourceRecordIdentity(post.quote) } : {}),
  };
}

export function threadsPostFromPage(source: ThreadsSource, html: string, policy: Partial<SourceResolutionPolicy> = {}): ResolvedPost {
  const depth = renderedQuoteDepth(compositionPolicySchema.parse(policy));
  const records = threadsPageRecords(html, source.id);
  const posts = records.map(record => postFromRecord(source, record, depth, new Set([source.id])));
  const identity = JSON.stringify(sourceRecordIdentity(posts[0]!));
  if (posts.some(post => JSON.stringify(sourceRecordIdentity(post)) !== identity)) throw new Error("Threads page has conflicting source records");
  return posts[0]!;
}

function sourceOf(record: Json): ThreadsSource {
  const id = text(record.code), handle = text(object(record.user)?.username);
  if (!id || !handle) throw new Error("Threads chain contains an unavailable post");
  const source = parseSource(`https://www.threads.com/@${handle}/post/${id}`);
  if (source.provider !== "threads") throw new Error("Threads chain has an invalid post identity");
  return source;
}

function sameAuthor(a: Json, b: Json): boolean {
  const left = object(a.user), right = object(b.user);
  const leftId = text(left?.pk) ?? text(left?.id), rightId = text(right?.pk) ?? text(right?.id);
  return leftId && rightId ? leftId === rightId : text(left?.username)?.toLowerCase() === text(right?.username)?.toLowerCase();
}

/** Only explicit ordered thread views count as relationships. Recommendations and reply ranking do not. */
function threadView(value: unknown, label: string): Json[] {
  const view = object(value), posts = object(view?.posts), page = object(posts?.page_info);
  const identities = object(view?.post_ids)?.edges;
  if (!Array.isArray(posts?.edges) || !Array.isArray(identities) || page?.has_next_page !== false) {
    throw new Error(`Threads ${label} is incomplete or paginated; select exact posts or turn thread expansion off`);
  }
  if (posts.edges.length > 20) throw new Error("Threads author chain exceeds 20 posts; select exact posts");
  const records = posts.edges.map(edge => object(object(edge)?.node));
  if (records.some(record => !record || !text(record.code) || !text(record.pk))
    || records.length !== identities.length || records.some((record, index) => record!.pk !== object(object(identities[index])?.node)?.pk)) {
    throw new Error(`Threads ${label} has missing or inconsistent post identities`);
  }
  return records as Json[];
}

function threadContext(html: string, source: ThreadsSource) {
  const seed = threadsPageRecords(html, source.id)[0]!;
  const pk = text(seed.pk), id = text(seed.id);
  if (!pk && !id) throw new Error("Threads post has no stable thread identity");
  const metadata: Json = {};
  for (const record of pageObjects(html)) {
    const media = object(record.media);
    if (!media || !(pk && media.pk === pk || id && media.id === id)) continue;
    if (pk && media.pk !== undefined && media.pk !== pk || id && media.id !== undefined && media.id !== id) {
      throw new Error("Threads relationship metadata conflicts with the selected post identity");
    }
    const info = object(media.text_post_app_info);
    for (const key of ["containing_thread", "self_thread", "is_reply", "reply_level"]) {
      if (!info || !(key in info)) continue;
      if (key in metadata && JSON.stringify(metadata[key]) !== JSON.stringify(info[key])) throw new Error("Threads relationship metadata conflicts within its public page");
      metadata[key] = info[key];
    }
  }
  const ancestors = threadView(metadata.containing_thread, "parent path");
  const continuation = threadView(metadata.self_thread, "author continuation");
  if (typeof metadata.is_reply !== "boolean" || !Number.isSafeInteger(metadata.reply_level)
    || metadata.reply_level !== ancestors.length || metadata.is_reply !== (ancestors.length > 0)
    || object(seed.text_post_app_info)?.is_reply !== metadata.is_reply) {
    throw new Error("Threads parent path is unavailable or incomplete; select exact posts or turn thread expansion off");
  }
  const seen = new Set<string>([source.id]);
  for (const record of [...ancestors, ...continuation]) {
    const item = sourceOf(record);
    if (seen.has(item.id)) throw new Error("Threads author chain repeats a post or forms a cycle");
    seen.add(item.id);
  }
  if (continuation.some(record => !sameAuthor(record, seed) || object(record.text_post_app_info)?.is_reply !== true)) {
    throw new Error("Threads author continuation changed author or contains a non-reply");
  }
  return { seed, ancestors, continuation };
}

function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new Error("Threads capture was cancelled");
}

export class ThreadsProvider implements SocialProvider {
  constructor(private readonly fetcher: Fetcher = fetch) {}

  private async page(source: ThreadsSource, signal?: AbortSignal): Promise<string> {
    checkAbort(signal);
    const response = await this.fetcher(source.canonicalUrl, {
      headers: { accept: "text/html", "user-agent": "arena-block/0.1" }, credentials: "omit", redirect: "error",
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Threads returned ${response.status} for ${source.canonicalUrl}`);
    if (response.url && parseSource(response.url).canonicalUrl !== source.canonicalUrl) throw new Error("Threads returned a different page");
    if (Number(response.headers.get("content-length")) > MAX_PAGE_CHARS) throw new Error("Threads page exceeded the metadata limit");
    const html = await response.text();
    checkAbort(signal);
    if (html.length > MAX_PAGE_CHARS) throw new Error("Threads page exceeded the metadata limit");
    return html;
  }

  async resolve(source: ParsedSource, signal?: AbortSignal, policy?: Partial<SourceResolutionPolicy>): Promise<ResolvedPost> {
    if (source.provider !== "threads") throw new Error("Expected a Threads post");
    return threadsPostFromPage(source, await this.page(source, signal), policy);
  }

  /** Follow the selected ancestor path and explicit self-thread continuation, never ranked sibling replies. */
  async discoverLinear(source: ThreadsSource, signal?: AbortSignal, policy: Partial<SourceResolutionPolicy> = {}): Promise<{ posts: ResolvedPost[]; seedId: string }> {
    const bounded = signal ? AbortSignal.any([signal, AbortSignal.timeout(90_000)]) : AbortSignal.timeout(90_000);
    const html = await this.page(source, bounded);
    const context = threadContext(html, source);
    const depth = renderedQuoteDepth(compositionPolicySchema.parse(policy));
    const ancestors: Json[] = [];
    // Other speakers form a boundary, as with the existing X/AT Protocol author-chain import.
    for (const record of [...context.ancestors].reverse()) {
      if (!sameAuthor(record, context.seed)) break;
      ancestors.unshift(record);
    }
    const posts = ancestors.map(record => postFromRecord(sourceOf(record), record, depth, new Set([sourceOf(record).id])));
    posts.push(threadsPostFromPage(source, html, policy));
    if (posts.length > 20) throw new Error("Threads author chain exceeds 20 posts; select exact posts");
    const seen = new Set(posts.map(post => post.id));
    let parentPath = [...context.ancestors, context.seed];
    let pending = context.continuation;
    while (pending.length) {
      if (posts.length >= 20) throw new Error("Threads author chain exceeds 20 posts; select exact posts");
      const next = pending[0]!, nextSource = sourceOf(next);
      if (seen.has(nextSource.id)) throw new Error("Threads author chain repeats a post or forms a cycle");
      const nextHtml = await this.page(nextSource, bounded);
      const nextContext = threadContext(nextHtml, nextSource);
      if (!sameAuthor(nextContext.seed, context.seed) || nextContext.seed.pk !== next.pk
        || nextContext.ancestors.length !== parentPath.length
        || nextContext.ancestors.some((record, index) => record.pk !== parentPath[index]!.pk
          || record.code !== parentPath[index]!.code || !sameAuthor(record, parentPath[index]!))) {
        throw new Error("Threads author continuation branches, skips a parent, or changed between reads");
      }
      const remaining = pending.slice(1);
      if (remaining.length > nextContext.continuation.length) throw new Error("Threads author continuation changed between reads");
      for (let index = 0; index < remaining.length; index++) {
        if (remaining[index]!.code !== nextContext.continuation[index]!.code || remaining[index]!.pk !== nextContext.continuation[index]!.pk) {
          throw new Error("Threads author continuation changed between reads");
        }
      }
      pending = nextContext.continuation;
      posts.push(threadsPostFromPage(nextSource, nextHtml, policy));
      parentPath = [...nextContext.ancestors, nextContext.seed];
      seen.add(nextSource.id);
    }
    for (let index = 1; index < posts.length; index++) posts[index]!.replyTo = { id: posts[index - 1]!.id, authorHandle: posts[index - 1]!.author.handle };
    return { posts, seedId: source.id };
  }
}
