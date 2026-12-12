import { z } from "zod";
import { excerptRecordSchema, excerptMarkdownHash, literalExcerptMarkdown } from "./excerpt-schema.ts";
import { substackCaptureSchema, substackCapturesSchema, substackSourceKey, type SubstackCapture, type SubstackNote } from "./substack-record.ts";
import { redditBrowserCaptureSchema, redditCapturesSchema, redditSourceKey, type RedditBrowserCapture } from "./reddit-record.ts";
import { parseSoundCloudPlaylistTrackUrl, parseSource } from "./url.ts";
import { substackNoteVideo, substackNotePodcastAudio, substackPodcastAttributionSchema } from "./substack-note-attachments.ts";
import { substackArticleRecordSchema, substackRelationSchema, substackThreadSchema, type SubstackArticleRecord } from "./substack-article-record.ts";
import { planMedia } from "./media-tree.ts";
import { parentContextSchema, type ParentContext } from "./parent-context.ts";

export const SCHEMA_VERSION = 1 as const;
export const DEFAULT_VIDEO_FRAME_THRESHOLD_SECONDS = 1500;
export const MAX_VIDEO_FRAME_THRESHOLD_SECONDS = 86400;

export const mediaKindSchema = z.enum(["image", "video", "audio"]);
export type MediaKind = z.infer<typeof mediaKindSchema>;

export const mediaAssetSchema = z.object({
  ref: z.string().regex(/^(?:\d+|quote\d*)\.\d+$/),
  kind: mediaKindSchema,
  url: z.url(),
  id: z.string().optional(),
  mimeType: z.string().optional(),
  sourceRole: z.enum(["original", "preview"]).optional(),
  sourcePlacement: z.literal("body").optional(),
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  durationSeconds: z.number().positive().optional(),
  posterUrl: z.url().refine(value => {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password;
  }).optional(),
  acquisition: z.enum(["soundcloud-original-download", "soundcloud-mp3", "soundcloud-playlist-mix", "substack-public-original"]).optional(),
  sourceAttribution: substackPodcastAttributionSchema.optional(),
  alt: z.string().default(""),
});
export type MediaAsset = z.infer<typeof mediaAssetSchema>;
export const mediaIssueSchema = z.object({
  sourcePlacement: z.literal("body"),
  status: z.enum(["missing_metadata", "unavailable", "unsupported", "unsafe_url"]),
  id: z.string().optional(), url: z.string().optional(),
});
export const MAX_QUOTE_DEPTH = 8;
export const DEFAULT_QUOTE_DEPTH = 2;
export const quoteDepthSchema = z.union([z.number().int().min(0).max(MAX_QUOTE_DEPTH), z.literal("full")]);
export type QuoteDepth = z.infer<typeof quoteDepthSchema>;
export const quoteStopSchema = z.enum(["end", "depth_limit", "unavailable", "deleted", "cycle", "invalid_reference"]);
export const quoteCoverageSchema = z.object({
  maxDepth: z.number().int().min(0).max(MAX_QUOTE_DEPTH), actualDepth: z.number().int().min(0).max(MAX_QUOTE_DEPTH),
  maxReached: z.boolean(), truncated: z.boolean(), stopped: quoteStopSchema, sourceIds: z.array(z.string()).max(MAX_QUOTE_DEPTH + 1),
  acquisitionDepth: z.number().int().min(0).max(MAX_QUOTE_DEPTH).optional(), mayExpand: z.boolean().optional(),
});
export type QuoteCoverage = z.infer<typeof quoteCoverageSchema>;
const quoteBoundarySchema = z.object({ status: quoteStopSchema.exclude(["end"]), id: z.string().optional(), canonicalUrl: z.url().optional() });

export const soundCloudArtworkUrlSchema = z.url().refine(value => {
  const url = new URL(value);
  return url.protocol === "https:" && !url.username && !url.password && !url.port
    && (url.hostname === "sndcdn.com" || url.hostname.endsWith(".sndcdn.com"));
}, "Expected public SoundCloud artwork on sndcdn.com");
export const soundCloudTrackSchema = z.object({
  id: z.string().min(1), title: z.string().min(1), artists: z.array(z.string().min(1)),
  url: z.url().refine(value => {
    try { return parseSoundCloudPlaylistTrackUrl(value, true) === value; }
    catch { return false; }
  }, "Expected a canonical SoundCloud track URL"), durationSeconds: z.number().positive().optional(),
});
export const MAX_SOUNDCLOUD_PLAYLIST_TRACKS = 1000;
export const MAX_SOUNDCLOUD_MIX_TRACKS = 100;
export const soundCloudMetadataSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("track"), trackId: z.string().min(1), artists: z.array(z.string().min(1)), description: z.string(),
    artworkUrl: soundCloudArtworkUrlSchema.optional(), durationSeconds: z.number().positive().optional(), originalDownloadAvailable: z.boolean(),
    originalDownloadExtension: z.string().optional(), privateShare: z.literal(true).optional() }),
  z.object({ kind: z.literal("playlist"), description: z.string(), artworkUrl: soundCloudArtworkUrlSchema.optional(), tracks: z.array(soundCloudTrackSchema),
    declaredTrackCount: z.number().int().min(0).max(MAX_SOUNDCLOUD_PLAYLIST_TRACKS),
    privateShare: z.literal(true).optional() }),
]).superRefine((value, context) => {
  if (value.kind !== "playlist") return;
  if (value.tracks.length !== value.declaredTrackCount) {
    context.addIssue({ code: "custom", message: "SoundCloud playlist metadata must contain its full declared track count", path: ["tracks"] });
  }
  if (!value.privateShare) {
    for (const [index, track] of value.tracks.entries()) {
      try {
        const parsed = parseSource(track.url);
        if (parsed.provider !== "soundcloud" || parsed.kind !== "track" || parsed.canonicalUrl !== track.url) {
          context.addIssue({ code: "custom", message: "Expected a canonical public SoundCloud track URL", path: ["tracks", index, "url"] });
        }
      } catch {
        context.addIssue({ code: "custom", message: "Expected a canonical public SoundCloud track URL", path: ["tracks", index, "url"] });
      }
    }
  }
});
export type SoundCloudMetadata = z.infer<typeof soundCloudMetadataSchema>;

const strongRefSchema = z.object({ uri: z.string().startsWith("at://"), cid: z.string().min(1) });
const facetSchema = z.object({
  index: z.object({ byteStart: z.number().int().nonnegative(), byteEnd: z.number().int().nonnegative() }),
  features: z.array(z.object({ $type: z.string().min(1), uri: z.string().optional(), did: z.string().optional(), tag: z.string().optional() }).passthrough()),
});
const atprotoSchema = z.object({ uri: z.string().startsWith("at://"), cid: z.string().min(1), authorDid: z.string().startsWith("did:"),
  record: z.record(z.string(), z.unknown()), reply: z.object({ root: strongRefSchema, parent: strongRefSchema }).optional() });
const externalSchema = z.object({ url: z.url(), title: z.string(), description: z.string(), thumbnailUrl: z.url().optional() });
const embeddedRecordSchema = z.object({ uri: z.string().startsWith("at://"), status: z.enum(["not-found", "blocked", "detached", "unsupported"]), type: z.string().optional() });

export type ResolvedPost = {
  provider: "threads" | "linkedin" | "substack" | "reddit" | "x" | "bluesky" | "delve" | "mastodon" | "tiktok" | "instagram" | "hackernews" | "lobsters" | "arena" | "web" | "soundcloud" | "forum_magnum";
  id: string;
  canonicalUrl: string;
  /** How this source entered the ordered composition. Provider reads omit this. */
  selection?: { role: "primary" | "extra"; origin: "explicit" | "expanded"; declaredIndex?: number; parentUri?: string };
  author: {
    handle: string;
    name?: string;
  };
  text: string;
  /** Provider-observed reply parent, distinct from a quoted post. */
  replyTo?: { id: string; authorHandle?: string };
  /** Exact x.com display-hidden leading mention span, validated against raw facets. */
  replyAddressPrefix?: string;
  /** Bounded public author-chain evidence; unrelated conversation gaps are not missing author posts. */
  threadCoverage?: { scope: "author-chain"; replyGaps: { uri: string; reported?: number; returned: number; unavailable: number }[] };
  article?: string;
  postedAt?: string;
  storyTitle?: string;
  postTitle?: string;
  soundcloud?: SoundCloudMetadata;
  substackCapture?: SubstackCapture;
  substackArticle?: SubstackArticleRecord;
  substackRelation?: z.infer<typeof substackRelationSchema>;
  substackThread?: z.infer<typeof substackThreadSchema>;
  redditCapture?: RedditBrowserCapture;
  media: MediaAsset[];
  mediaIssues?: z.infer<typeof mediaIssueSchema>[];
  arenaBlock?: { type: "Image" | "Link" | "Attachment" | "Embed"; sourceURL?: string; updatedAt?: string; mediaUpdatedAt?: string };
  quote?: ResolvedPost;
  parentContext?: ParentContext;
  atproto?: z.infer<typeof atprotoSchema>;
  facets?: z.infer<typeof facetSchema>[];
  external?: z.infer<typeof externalSchema>;
  embeddedRecord?: z.infer<typeof embeddedRecordSchema>;
  quoteBoundary?: z.infer<typeof quoteBoundarySchema>;
  quoteCoverage?: QuoteCoverage;
  quoteSnapshot?: { basis: "embedded"; hydration: "unavailable" | "deleted" };
};

const resolvedPostNodeSchema: z.ZodType<ResolvedPost> = z.lazy(() =>
  z.object({
    provider: z.enum(["threads", "linkedin", "substack", "reddit", "x", "bluesky", "delve", "mastodon", "tiktok", "instagram", "hackernews", "lobsters", "arena", "web", "soundcloud", "forum_magnum"]),
    id: z.string().min(1),
    canonicalUrl: z.url(),
    selection: z.object({ role: z.enum(["primary", "extra"]), origin: z.enum(["explicit", "expanded"]),
      declaredIndex: z.number().int().min(1).optional(), parentUri: z.string().min(1).optional() }).optional(),
    author: z.object({
      handle: z.string().min(1),
      name: z.string().optional(),
    }),
    text: z.string(),
    replyTo: z.object({ id: z.string().min(1), authorHandle: z.string().min(1).optional() }).optional(),
    replyAddressPrefix: z.string().min(1).optional(),
    threadCoverage: z.object({ scope: z.literal("author-chain"), replyGaps: z.array(z.object({
      uri: z.string().min(1), reported: z.number().nonnegative().optional(), returned: z.number().nonnegative(), unavailable: z.number().nonnegative(),
    })) }).optional(),
    article: z.string().min(1).optional(),
    substackArticle: substackArticleRecordSchema.optional(),
    substackRelation: substackRelationSchema.optional(),
    substackThread: substackThreadSchema.optional(),
    postedAt: z.string().optional(),
    storyTitle: z.string().min(1).optional(),
    postTitle: z.string().min(1).optional(),
    soundcloud: soundCloudMetadataSchema.optional(),
    substackCapture: substackCaptureSchema.optional(),
    redditCapture: redditBrowserCaptureSchema.optional(),
    media: z.array(mediaAssetSchema),
    mediaIssues: z.array(mediaIssueSchema).optional(),
    arenaBlock: z.object({ type: z.enum(["Image", "Link", "Attachment", "Embed"]), sourceURL: z.url().optional(), updatedAt: z.string().optional(), mediaUpdatedAt: z.string().optional() }).optional(),
    quote: resolvedPostNodeSchema.optional(),
    parentContext: parentContextSchema.optional(),
    atproto: atprotoSchema.optional(),
    facets: z.array(facetSchema).optional(),
    external: externalSchema.optional(),
    embeddedRecord: embeddedRecordSchema.optional(),
    quoteBoundary: quoteBoundarySchema.optional(), quoteCoverage: quoteCoverageSchema.optional(),
    quoteSnapshot: z.object({ basis: z.literal("embedded"), hydration: z.enum(["unavailable", "deleted"]) }).optional(),
  }).superRefine((post, context) => {
    if (post.parentContext) {
      const seen = new Set([post.id]);
      for (const entry of post.parentContext.parents) {
        try {
          const source = parseSource(entry.canonicalUrl);
          if (!["hackernews", "lobsters"].includes(post.provider) || source.provider !== post.provider || source.id !== entry.id || seen.has(entry.id)) throw new Error("Invalid ancestor");
          seen.add(entry.id);
        } catch { context.addIssue({ code: "custom", message: "Mismatched or repeated parent comment", path: ["parentContext"] }); }
      }
      if (!["hackernews", "lobsters"].includes(post.provider)) context.addIssue({ code: "custom", message: "Parent context requires a supported comment source", path: ["parentContext"] });
    }
    if (post.provider === "substack" && post.id.startsWith("article:") && !post.substackArticle) {
      context.addIssue({ code: "custom", message: "Substack article is missing its complete source record", path: ["substackArticle"] });
    }
    if (post.substackArticle && (post.provider !== "substack" || post.id !== `article:${post.substackArticle.id}`
      || post.canonicalUrl !== post.substackArticle.url || post.author.handle !== post.substackArticle.authors[0]?.handle || !post.article)) {
      context.addIssue({ code: "custom", message: "Mismatched Substack article provenance", path: ["substackArticle"] });
    }
    if (post.substackRelation) {
      try {
        if (post.provider !== "substack" || post.id !== substackSourceKey(post.canonicalUrl)
          || post.replyTo?.id !== post.substackRelation.ancestorIds.at(-1)) throw new Error("Mismatched reply");
      } catch { context.addIssue({ code: "custom", message: "Mismatched Substack reply provenance", path: ["substackRelation"] }); }
    }
    if (post.substackCapture) {
      try {
        const note = post.substackCapture.note;
        if (post.provider !== "substack" || post.id !== substackSourceKey(note.url)
          || substackSourceKey(post.canonicalUrl) !== substackSourceKey(post.substackCapture.sourceUrl)
          || post.author.handle !== note.author.handle) throw new Error("Mismatched Substack capture provenance");
      } catch { context.addIssue({ code: "custom", message: "Mismatched Substack capture provenance", path: ["substackCapture"] }); }
    }
    if (!post.redditCapture) return;
    try {
      if (post.provider !== "reddit" || post.id !== (post.redditCapture.comment?.id ?? post.redditCapture.post.id) ||
          redditSourceKey(post.canonicalUrl) !== redditSourceKey(post.redditCapture.sourceUrl)) throw new Error("Mismatched Reddit capture provenance");
    } catch { context.addIssue({ code: "custom", message: "Mismatched Reddit capture provenance", path: ["redditCapture"] }); }
  }),
);

/** Nested quotes carry their original evidence in the containing capture tree. */
export const resolvedPostSchema: z.ZodType<ResolvedPost> = resolvedPostNodeSchema.superRefine((root, context) => {
  const matches = (asset: MediaAsset, original: { kind: string; url: string; durationSeconds?: number; width?: number; height?: number; posterUrl?: string }) =>
    asset.kind === original.kind && asset.url === original.url && asset.durationSeconds === original.durationSeconds
    && asset.width === original.width && asset.height === original.height && asset.posterUrl === original.posterUrl;
  const matchesNote = (note: SubstackNote | undefined, post: ResolvedPost): note is SubstackNote => {
    if (!note || post.provider !== "substack") return false;
    try {
      return substackSourceKey(note.url) === post.id && substackSourceKey(post.canonicalUrl) === post.id
        && note.author.handle === post.author.handle && note.body.status === "complete";
    } catch { return false; }
  };
  const visit = (post: ResolvedPost, inherited: (SubstackNote | undefined)[], path: (string | number)[]) => {
    const notes = post.substackCapture ? [...inherited, post.substackCapture.note] : inherited;
    const bound = notes.filter((note): note is SubstackNote => matchesNote(note, post));
    const completeEvidence = notes.length > 0 && bound.length === notes.length;
    for (const [index, asset] of post.media.entries()) {
      if(asset.sourceAttribution&&asset.acquisition!=="substack-public-original")context.addIssue({code:"custom",message:"Podcast attribution requires its original source evidence",path:[...path,"media",index]});
      if (asset.acquisition !== "substack-public-original") continue;
      let consistent = false;
      if (post.provider === "substack") {
        if (post.substackArticle && notes.length === 0) {
          consistent = !asset.sourceAttribution && post.substackArticle.nativeMedia?.some(item => matches(asset, item)) === true;
        } else {
          consistent = completeEvidence && bound.every(note => note.attachmentEvidence?.attachments.some(item => {
            const original=item.kind==="video"?substackNoteVideo(item):substackNotePodcastAudio(item);
            return original&&matches(asset,original)&&JSON.stringify(asset.sourceAttribution)===JSON.stringify("sourceAttribution"in original?original.sourceAttribution:undefined);
          }) === true);
        }
      }
      if (!consistent) context.addIssue({ code: "custom", message: "Substack original media disagrees with its complete source record", path: [...path, "media", index] });
    }
    for(const note of bound)for(const attachment of note.attachmentEvidence?.attachments??[]){
      if(attachment.kind!=="article"||!attachment.podcast)continue;
      const original=substackNotePodcastAudio(attachment);
      if(!original||post.media.filter(asset=>matches(asset,original)&&JSON.stringify(asset.sourceAttribution)===JSON.stringify(original.sourceAttribution)).length!==1)
        context.addIssue({code:"custom",message:"Substack podcast card lost its complete audio projection",path:[...path,"media"]});
    }
    // A child cannot replace a missing/incomplete ancestor observation, or
    // reparent a deeper quote while borrowing media evidence from the same tree.
    if (post.quote) visit(post.quote, notes.length ? completeEvidence ? bound.map(note => note.quote?.expanded) : [undefined] : [], [...path, "quote"]);
  };
  visit(root, [], []);
});

export const compositionPolicySchema = z.object({
  media: z.enum(["auto", "none", "all", "video", "audio", "images", "selected"]).default("auto"),
  audio: z.union([z.enum(["auto", "mix"]), z.string().regex(/^\d+\.\d+$/)]).optional(),
  selectedMedia: z.array(z.string().regex(/^\d+\.\d+$/)).default([]),
  videoFrames: z.array(z.string().regex(/^\d+\.\d+$/)).max(100).optional(),
  videoMotion: z.array(z.string().regex(/^\d+\.\d+$/)).max(100).optional(),
  videoFrameThresholdSeconds: z.number().int().min(1).max(MAX_VIDEO_FRAME_THRESHOLD_SECONDS).optional(),
  // Stable source refs in the complete desired tile order; inclusion stays independent.
  mediaOrder: z.array(z.string().regex(/^\d+\.\d+$/)).max(100).optional(),
  mosaicLayout: z.enum(["balanced", "source-order", "compact"]).optional(),
  mediaOnlyPosts: z.array(z.number().int().min(2)).optional(),
  threadExpansion: z.enum(["auto", "off", "on"]).optional(),
  quote: z.enum(["block", "sequence", "omit"]).default("block"),
  quoteDepth: quoteDepthSchema.optional(),
  parentDepth: quoteDepthSchema.optional(),
  parentStyle: z.enum(["flat", "quote"]).optional(),
  quoteDates: z.enum(["auto", "source", "none"]).optional(),
  // Undefined preserves each existing plan’s legacy quote credit presentation.
  quoteAuthorLink: z.enum(["source", "plain"]).optional(),
  separator: z.enum(["auto", "always", "never"]).default("auto"),
  soundcloudPlaylist: z.enum(["auto", "mix", "list"]).optional(),
  soundcloudMixGapSeconds: z.number().min(0).max(10).optional(),
});
export type CompositionPolicy = z.infer<typeof compositionPolicySchema>;

export const layoutNodeSchema: z.ZodType<LayoutNode> = z.lazy(() =>
  z.union([
    z.object({ kind: z.literal("media"), ref: z.string() }),
    z.object({
      kind: z.literal("split"),
      axis: z.enum(["horizontal", "vertical"]),
      children: z.array(layoutNodeSchema).min(2),
    }),
  ]),
);
export type LayoutNode =
  | { kind: "media"; ref: string }
  | {
      kind: "split";
      axis: "horizontal" | "vertical";
      children: LayoutNode[];
    };

// Explicit requests remain limited to 20 refs; a provider-observed thread can
// contain more posts while still producing one bounded immutable plan.
export const MAX_EXPANDED_SOURCE_POSTS = 32;

export const blockPlanSchema = z.object({
  schemaVersion: z.literal(SCHEMA_VERSION),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  sources: z.array(resolvedPostSchema).min(1).max(MAX_EXPANDED_SOURCE_POSTS),
  policy: compositionPolicySchema,
  block: z.object({
    kind: z.enum(["text", "image", "link", "video", "audio", "url"]),
    title: z.string(),
    markdown: z.string(),
    description: z.string().optional(),
    canonicalSource: z.url(),
    contentUrl: z.url().refine(value => {
      const url = new URL(value);
      return ["https:", "http:"].includes(url.protocol) && !url.username && !url.password;
    }).optional(),
    contentType: z.literal("application/pdf").optional(),
    pdfFile: z.object({ sha256: z.string().regex(/^[a-f0-9]{64}$/), byteCount: z.number().int().positive().max(50 * 1024 * 1024) }).optional(),
    excerpt: excerptRecordSchema.optional(),
    artworkUrl: soundCloudArtworkUrlSchema.optional(),
    selectedMedia: z.array(z.string()),
    frameMedia: z.array(z.object({ ref: z.string().regex(/^\d+\.\d+$/), url: z.url().refine(value => {
      const url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    }) })).optional(),
    layout: layoutNodeSchema.optional(),
    quoteCoverage: z.array(z.object({ sourceId: z.string(), availableDepth: z.number().int().min(0).max(MAX_QUOTE_DEPTH),
      renderedDepth: z.number().int().min(0).max(MAX_QUOTE_DEPTH), requestedDepth: quoteDepthSchema, maxDepth: z.number().int().min(0).max(MAX_QUOTE_DEPTH),
      maxReached: z.boolean(), truncated: z.boolean(), stopped: quoteStopSchema,
      mayExpand: z.boolean().optional(),
      dateUncertainty: z.array(z.enum(["same_day", "missing_or_incomparable_source_days"])).optional() })).optional(),
  }),
}).superRefine((plan, context) => {
  if (plan.block.excerpt) {
    if (plan.block.kind !== "text" || plan.sources.length !== 1 || plan.sources[0]?.provider !== "web" || plan.block.selectedMedia.length)
      context.addIssue({ code: "custom", message: "An excerpt requires one web source and a Text block", path: ["block", "excerpt"] });
    if (plan.sources[0]?.text !== plan.block.excerpt.text)
      context.addIssue({ code: "custom", message: "The source must retain exact excerpt text", path: ["block", "excerpt"] });
    if (plan.block.excerpt.kind === "text-fragment" && plan.sources[0]?.canonicalUrl !== plan.block.excerpt.selectionURL)
      context.addIssue({ code: "custom", message: "Keep the original highlight URL with its selection", path: ["block", "excerpt"] });
    if (plan.block.excerpt.kind === "text-fragment" && excerptMarkdownHash(plan.block.markdown) !== plan.block.excerpt.markdownSHA256)
      context.addIssue({ code: "custom", message: "Edited excerpt text must not retain an unchanged resolved-selection record", path: ["block", "excerpt"] });
    if (plan.block.excerpt.kind === "manual" && plan.block.markdown !== (plan.block.excerpt.format === "markdown" ? plan.block.excerpt.text : literalExcerptMarkdown(plan.block.excerpt.text)))
      context.addIssue({ code: "custom", message: "Keep manual Markdown excerpt text verbatim", path: ["block", "markdown"] });
  }
  if ((plan.block.contentUrl || plan.block.contentType || plan.block.pdfFile) && (plan.block.kind !== "url" || plan.sources.length !== 1 || plan.sources[0]?.provider !== "web"))
    context.addIssue({ code: "custom", message: "Link content requires one web source", path: ["block", "contentUrl"] });
  if (plan.sources[0]?.provider === "web") {
    const url = new URL(plan.block.canonicalSource);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password)
      context.addIssue({ code: "custom", message: "Use a web source URL without credentials", path: ["block", "canonicalSource"] });
    if (plan.block.contentUrl && plan.block.contentUrl !== plan.sources[0].canonicalUrl)
      context.addIssue({ code: "custom", message: "Link content must match the captured URL", path: ["block", "contentUrl"] });
  }
  if (plan.block.pdfFile && plan.block.contentType !== "application/pdf")
    context.addIssue({ code: "custom", message: "Retained PDF files require PDF content", path: ["block", "pdfFile"] });
  for (const ref of plan.policy.videoMotion ?? []) {
    if (plan.block.selectedMedia.includes(ref) && !planMedia(plan).some(asset => asset.ref === ref && asset.kind === "video"))
      context.addIssue({ code: "custom", message: "Video choice requires an observed video source", path: ["policy", "videoMotion"] });
    if (plan.block.selectedMedia.includes(ref) && (plan.block.kind !== "video" || plan.block.frameMedia?.some(frame => frame.ref === ref)))
      context.addIssue({ code: "custom", message: "A selected Video choice cannot be represented as a frame", path: ["block", "frameMedia"] });
  }
  const refs = new Set<string>();
  for (const frame of plan.block.frameMedia ?? []) {
    const original = planMedia(plan).find(asset => asset.ref === frame.ref);
    if (refs.has(frame.ref) || !plan.block.selectedMedia.includes(frame.ref) || original?.kind !== "video"
      || original.posterUrl !== frame.url) {
      context.addIssue({ code: "custom", message: "A frame must use the selected video's observed poster", path: ["block", "frameMedia"] });
    }
    refs.add(frame.ref);
  }
});
export type BlockPlan = z.infer<typeof blockPlanSchema>;

export const planInputSchema = z.object({
  refs: z.array(z.union([
    z.url(),
    z.string().refine((value) => {
      if (!value.startsWith("at://")) return false;
      try {
        return ["bluesky", "delve"].includes(parseSource(value).provider);
      } catch {
        return false;
      }
    }, "Expected a supported AT Protocol post URI"),
  ])).min(1).max(20),
  extraRefs: z.array(z.string().min(1).max(8192)).max(19).default([]),
  policy: compositionPolicySchema.optional(),
  refresh: z.boolean().default(false),
  redditCaptures: redditCapturesSchema,
  substackCaptures: substackCapturesSchema,
}).refine(input => input.refs.length + input.extraRefs.length <= 20, "At most 20 source posts are supported");
export type PlanInput = z.infer<typeof planInputSchema>;

export const publishRequestSchema = z.object({
  plan: blockPlanSchema,
  destinations: z.array(z.string().min(1)).min(1).max(20),
  force: z.boolean().default(false),
  operationId: z.uuid().optional(),
  // The daemon validates the complete capsule against its own policy and the plan.
  remoteSave: z.object({
    snapshot: z.record(z.string(), z.unknown()),
    snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.enum(["summary", "full"]),
  }).strict().optional(),
});
export type PublishRequest = z.infer<typeof publishRequestSchema>;

const mediaArtifactSchema = z.object({
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  url: z.url(),
  mimeType: z.enum(["image/jpeg", "video/mp4", "audio/mpeg", "audio/mp4", "audio/wav", "audio/flac", "audio/ogg", "audio/opus", "audio/aac"]),
  size: z.number().int().nonnegative(),
});

const initialFieldsSchema = z.object({
  status: z.enum(["pending", "attempted", "applied"]),
  content: z.string().optional(),
  description: z.string(),
}).strict();
export type InitialFields = z.infer<typeof initialFieldsSchema>;

export const publicationReceiptSchema = z.object({
  id: z.string(),
  planHash: z.string(),
  blockId: z.number().int().positive(),
  blockUrl: z.url(),
  destinations: z.array(z.string()),
  connectionIds: z.array(z.number().int().positive()),
  channelLabels: z.array(z.object({ ref: z.string(), id: z.number().int().positive(), title: z.string(), slug: z.string() })).optional(),
  status: z.enum(["publishing", "verified", "rolled_back", "rollback_failed", "needs_attention"]),
  stage: z.enum(["processing", "updating", "verifying", "connecting"]).optional(),
  pendingDestinations: z.array(z.string()).optional(),
  attemptedChannelIds: z.array(z.number().int().positive().safe()).optional(),
  mediaArtifact: mediaArtifactSchema.optional(),
  initialFields: initialFieldsSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  error: z.string().optional(),
  remoteProvenance: z.object({
    saveId: z.uuid(), snapshotSha256: z.string().regex(/^[a-f0-9]{64}$/),
    accountId: z.number().int().positive().safe(), credentialProfile: z.string(),
    inboxChannelId: z.number().int().positive().safe(), connectionId: z.number().int().positive().safe().optional(),
    state: z.enum(["pending", "verified", "unknown"]),
  }).strict().optional(),
});
export type PublicationReceipt = z.infer<typeof publicationReceiptSchema>;

export const creationAttemptSchema = z.object({
  id: z.string(),
  planHash: z.string(),
  destinations: z.array(z.string()),
  attemptedChannelIds: z.array(z.number().int().positive().safe()).optional(),
  status: z.enum(["creating", "creation_unknown", "created", "rejected"]),
  createdAt: z.string(),
  mediaArtifact: mediaArtifactSchema.optional(),
  initialFields: initialFieldsSchema.optional(),
  error: z.string().optional(),
});
export type CreationAttempt = z.infer<typeof creationAttemptSchema>;

export const publicationStateSchema = z.object({
  operationId: z.uuid().optional(),
  receipt: publicationReceiptSchema.optional(),
  attempt: creationAttemptSchema.optional(),
});
export type PublicationState = z.infer<typeof publicationStateSchema>;

export const resumePublicationSchema = z.object({
  destinations: z.array(z.string().min(1)).min(1).max(20),
});
