import { compositionPolicySchema, DEFAULT_VIDEO_FRAME_THRESHOLD_SECONDS, MAX_EXPANDED_SOURCE_POSTS, type CompositionPolicy, type ResolvedPost } from "../types.ts";
import { mediaSources } from "../media-tree.ts";
import { parseSource } from "../url.ts";
import { assertSoundCloudAudioIntent } from "../soundcloud.ts";
import { resolveSourceRefs } from "../source-redirects.ts";
import { explicitSelections, selectionIdentity } from "../source-selection.ts";
import { DelveProvider } from "./delve.ts";
import { BlueskyProvider } from "./bluesky.ts";
import { assignMediaRefs, type SocialProvider, type SourceResolutionPolicy } from "./provider.ts";
import { XProvider } from "./x.ts";
import { ThreadsProvider } from "./threads.ts";
import { HackerNewsProvider } from "./hackernews.ts";
import { LobstersProvider } from "./lobsters.ts";
import { MastodonProvider } from "./mastodon.ts";

import { LinkedInProvider } from "./linkedin.ts";
import { SubstackProvider } from "./substack.ts";
import { RedditProvider } from "./reddit.ts";
import { ForumMagnumProvider } from "./forum-magnum.ts";
import { AtmosphereProvider } from "./atmosphere.ts";
import { ArenaMediaProvider } from "./arena-media.ts";

export class SocialResolver {
  private readonly providers: Partial<Record<ReturnType<typeof parseSource>["provider"], SocialProvider>>;

  constructor(providers?: Partial<Record<ReturnType<typeof parseSource>["provider"], SocialProvider>>,
    private readonly sourceFetcher: (input: string, init?: RequestInit) => Promise<Response> = fetch) {
    this.providers = {
      threads: providers?.threads ?? new ThreadsProvider(),
      linkedin: providers?.linkedin ?? new LinkedInProvider(),
      substack: providers?.substack ?? new SubstackProvider(),
      arena: providers?.arena ?? new ArenaMediaProvider(),
      reddit: providers?.reddit ?? new RedditProvider(),
      forum_magnum: providers?.forum_magnum ?? new ForumMagnumProvider(),
      tiktok: providers?.tiktok ?? new AtmosphereProvider("tiktok"),
      instagram: providers?.instagram ?? new AtmosphereProvider("instagram"),
      x: providers?.x ?? new XProvider(),
      bluesky: providers?.bluesky ?? new BlueskyProvider(),
      delve: providers?.delve ?? new DelveProvider(),
      mastodon: providers?.mastodon ?? new MastodonProvider(),
      hackernews: providers?.hackernews ?? new HackerNewsProvider(),
      lobsters: providers?.lobsters ?? new LobstersProvider(),
      soundcloud: providers?.soundcloud,
    };
  }

  clearSourceCache(): void { (this.providers.x as XProvider).clearCache?.(); }

  async resolve(refs: string[], signal?: AbortSignal, policy?: Partial<SourceResolutionPolicy>): Promise<ResolvedPost[]> {
    if (!refs.length || refs.length > 20) throw new Error("Resolve 1–20 source references");
    const sources = (await resolveSourceRefs(refs, this.sourceFetcher, signal)).map(parseSource);
    const posts = await Promise.all(sources.map((source) => {
      const provider = this.providers[source.provider];
      if (!provider) throw new Error(`No resolver is configured for ${source.provider}`);
      return provider.resolve(source, signal, policy);
    }));
    return posts.map(assignMediaRefs);
  }

  /** Resolve the effective ordered source set and freeze each source's contribution role. */
  async resolveComposition(refs: string[], extraRefs: string[] = [], policyInput: Partial<CompositionPolicy> = {}, signal?: AbortSignal): Promise<{ posts: ResolvedPost[]; policy: CompositionPolicy }> {
    if (!refs.length || refs.length + extraRefs.length > 20) throw new Error("Choose 1–20 sources");
    const normalized = await resolveSourceRefs([...refs, ...extraRefs], this.sourceFetcher, signal);
    const selected = explicitSelections(normalized.slice(0, refs.length), normalized.slice(refs.length));
    // Older plan clients may declare media-only indexes directly in policy.
    if (!extraRefs.length && policyInput.mediaOnlyPosts?.length) {
      const legacy = new Set(policyInput.mediaOnlyPosts);
      for (const item of selected) if (legacy.has(item.declaredIndex!)) item.role = "extra";
    }
    const primaries = selected.filter(item => item.role === "primary");
    const extras = selected.filter(item => item.role === "extra");
    const policy = compositionPolicySchema.parse(policyInput);
    const singleSource = primaries.length === 1 ? parseSource(primaries[0]!.ref) : undefined;
    let primaryPosts: ResolvedPost[];
    if (singleSource?.provider === "substack" && !("kind" in singleSource) && policy.threadExpansion === "on") {
      const provider = this.providers.substack;
      if (!(provider instanceof SubstackProvider)) throw new Error("Substack author-chain discovery is unavailable; add exact Note permalinks");
      const discovered = await provider.discoverLinear(singleSource, signal, policy);
      primaryPosts = discovered.posts.map(post => ({ ...post, selection: {
        role: "primary" as const, origin: post.id === discovered.seedId ? "explicit" as const : "expanded" as const,
        ...(post.id === discovered.seedId ? { declaredIndex: primaries[0]!.declaredIndex } : {}),
        ...(post.replyTo ? { parentUri: `https://substack.com/note/c-${post.replyTo.id}` } : {}),
      } }));
    } else if (primaries.length === 1 && parseSource(primaries[0]!.ref).provider === "x" && policy.threadExpansion === "on") {
      const source = parseSource(primaries[0]!.ref);
      const provider = this.providers.x;
      if (source.provider !== "x" || !(provider instanceof XProvider)) throw new Error("x.com thread import is unavailable; add posts explicitly");
      const discovered = await provider.discoverLinear(source, signal, policy);
      primaryPosts = discovered.posts.map((post, index) => ({ ...post, selection: {
        role: "primary" as const, origin: post.id === discovered.seedId ? "explicit" as const : "expanded" as const,
        ...(post.id === discovered.seedId ? { declaredIndex: primaries[0]!.declaredIndex } : {}),
        ...(index > 0 ? { parentUri: discovered.posts[index - 1]!.canonicalUrl } : {}),
      } }));
    } else if (primaries.length === 1 && parseSource(primaries[0]!.ref).provider === "threads" && policy.threadExpansion === "on") {
      const source = parseSource(primaries[0]!.ref);
      const provider = this.providers.threads;
      if (source.provider !== "threads" || !(provider instanceof ThreadsProvider)) throw new Error("Threads discovery is unavailable; turn thread expansion off or choose posts explicitly");
      const discovered = await provider.discoverLinear(source, signal, policy);
      primaryPosts = discovered.posts.map((post, index) => ({ ...post, selection: {
        role: "primary" as const, origin: post.id === discovered.seedId ? "explicit" as const : "expanded" as const,
        ...(post.id === discovered.seedId ? { declaredIndex: primaries[0]!.declaredIndex } : {}),
        ...(index > 0 ? { parentUri: discovered.posts[index - 1]!.canonicalUrl } : {}),
      } }));
    } else if (primaries.length === 1 && parseSource(primaries[0]!.ref).provider === "bluesky" && policy.threadExpansion !== "off") {
      const source = parseSource(primaries[0]!.ref);
      const provider = this.providers.bluesky;
      if (source.provider !== "bluesky" || !(provider instanceof BlueskyProvider)) throw new Error("Bluesky thread discovery is unavailable; turn thread expansion off or choose posts explicitly");
      const discovered = await provider.discoverLinear(source, signal);
      primaryPosts = discovered.posts.map(post => {
        const uri = `at://${discovered.seedUri.split("/")[2]}/app.bsky.feed.post/${post.id}`;
        const explicit = uri === discovered.seedUri;
        return { ...post, selection: { role: "primary" as const, origin: explicit ? "explicit" as const : "expanded" as const,
          ...(explicit ? { declaredIndex: primaries[0]!.declaredIndex } : {}),
          ...(discovered.parentUris.get(uri) ? { parentUri: discovered.parentUris.get(uri) } : {}) } };
      });
    } else if (primaries.length === 1 && parseSource(primaries[0]!.ref).provider === "delve" && policy.threadExpansion !== "off") {
      const source = parseSource(primaries[0]!.ref);
      const provider = this.providers.delve;
      if (source.provider !== "delve" || !(provider instanceof DelveProvider)) throw new Error("Delvetown thread discovery is unavailable; turn thread expansion off or choose posts explicitly");
      const discovered = await provider.discoverLinear(source, signal);
      primaryPosts = discovered.posts.map(post => {
        const uri = post.atproto?.uri;
        if (!uri) throw new Error("Delvetown thread post is missing its record identity");
        const explicit = uri === discovered.seedUri;
        return { ...post, selection: { role: "primary" as const, origin: explicit ? "explicit" as const : "expanded" as const,
          ...(explicit ? { declaredIndex: primaries[0]!.declaredIndex } : {}),
          ...(discovered.parentUris.get(uri) ? { parentUri: discovered.parentUris.get(uri) } : {}) } };
      });
    } else if (singleSource?.provider === "forum_magnum" && singleSource.commentId && policy.threadExpansion !== "off") {
      const source = singleSource;
      const provider = this.providers.forum_magnum;
      if (source.provider !== "forum_magnum" || !(provider instanceof ForumMagnumProvider)) {
        throw new Error("Forum Magnum comment expansion is unavailable; add comments explicitly");
      }
      const discovered = await provider.discoverRelated(source, policy.threadExpansion === "on" ? "on" : "auto", signal);
      primaryPosts = discovered.posts.map(post => ({ ...post, selection: {
        role: "primary" as const, origin: post.id === discovered.seedId ? "explicit" as const : "expanded" as const,
        ...(post.id === discovered.seedId ? { declaredIndex: primaries[0]!.declaredIndex } : {}),
        ...(post.replyTo ? { parentUri: `forum-magnum:${source.site}:comment:${post.replyTo.id}` } : {}),
      } }));
    } else {
      primaryPosts = await Promise.all(primaries.map(async item => {
        const source = parseSource(item.ref);
        const provider = this.providers[source.provider];
        if (!provider) throw new Error(`No resolver is configured for ${source.provider}`);
        return { ...await provider.resolve(source, signal, policy), selection: { role: "primary" as const, origin: "explicit" as const, declaredIndex: item.declaredIndex } };
      }));
    }
    const extraPosts = await Promise.all(extras.map(async item => {
      const source = parseSource(item.ref);
      const provider = this.providers[source.provider];
      if (!provider) throw new Error(`No resolver is configured for ${source.provider}`);
      return { ...await provider.resolve(source, signal, policy), selection: { role: "extra" as const, origin: "explicit" as const, declaredIndex: item.declaredIndex } };
    }));
    // A provider can reveal an identity that was not apparent from an alias or
    // an automatically discovered thread member. Keep the first primary copy.
    const seen = new Set<string>();
    const posts = [...primaryPosts, ...extraPosts].filter(post => {
      const key = selectionIdentity(post.canonicalUrl);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    if (posts.length > MAX_EXPANDED_SOURCE_POSTS) throw new Error(`Expanded source selection exceeds ${MAX_EXPANDED_SOURCE_POSTS} posts; choose a smaller source set`);
    for (const post of posts) assertSoundCloudAudioIntent(post, policy);
    const effective = compositionPolicySchema.parse({ ...policy,
      ...(policy.videoFrameThresholdSeconds === undefined && mediaSources(posts).some(node => node.media.some(asset => asset.kind === "video")) ? { videoFrameThresholdSeconds: DEFAULT_VIDEO_FRAME_THRESHOLD_SECONDS } : {}), ...(posts.length === 1 && posts[0]!.provider === "web" ? { media: "none" } : {}),
      ...(extraRefs.length || policyInput.mediaOnlyPosts?.length
        ? { mediaOnlyPosts: posts.flatMap((post, index) => post.selection?.role === "extra" ? [index + 1] : []) } : {}) });
    return { posts: posts.map(assignMediaRefs), policy: effective };
  }
}
export { ArenaMediaProvider, arenaMediaPost } from "./arena-media.ts";

export { ThreadsProvider, threadsPostFromPage } from "./threads.ts";
