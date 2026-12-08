import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import metadata from "../package.json";

export const buildInfoSchema = z.object({
  version: z.string(),
  revision: z.string().nullable(),
  sourceId: z.string(),
  platform: z.string(),
  schemaVersion: z.literal(1),
  packagePath: z.string().nullable(),
  planCapabilities: z.array(z.string()).max(32).optional(),
});

export function buildInfo(): z.infer<typeof buildInfoSchema> {
  const packaged = new URL("../build-info.json", import.meta.url);
  if (existsSync(packaged)) return buildInfoSchema.parse({
    ...JSON.parse(readFileSync(packaged, "utf8")),
    planCapabilities: ["web-excerpts-v1", "web-pdf-source-v1", "atproto-post-records-v1", "delve-posts-v1", "bluesky-thread-coverage-v1", "forum-magnum-posts-v1", "expanded-source-count-32-v1", "reddit-browser-records-v1", "reddit-public-page-records-v1", "substack-browser-records-v1", "substack-public-sources-v2", "substack-native-media-v1", "substack-note-attachments-v1", "quoted-image-media-v1", "quoted-video-audio-v1", "substack-note-podcast-audio-v1", "quote-author-links-v1", "soundcloud-mp3-v1", "linkedin-posts-v1", "threads-posts-v1", "comment-parent-context-v1", "video-representation-v2", "mosaic-layout-v1"],
    packagePath: fileURLToPath(new URL("../../..", import.meta.url)).replace(/\/$/, ""),
  });
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const git = (args: string[]) => {
    if (!Bun.which("git")) return undefined;
    const result = Bun.spawnSync(["git", "-C", cwd, ...args], { stdout: "pipe", stderr: "ignore" });
    return result.exitCode === 0 ? result.stdout.toString().trim() : undefined;
  };
  const revision = git(["rev-parse", "HEAD"]) ?? null;
  const dirty = git(["status", "--porcelain"]) !== "";
  return {
    version: metadata.version,
    revision,
    sourceId: `checkout:${revision ?? "unknown"}${dirty ? ":dirty" : ""}`,
    platform: `${process.platform}-${process.arch}`,
    schemaVersion: 1,
    packagePath: null,
    planCapabilities: ["web-excerpts-v1", "web-pdf-source-v1", "atproto-post-records-v1", "delve-posts-v1", "bluesky-thread-coverage-v1", "forum-magnum-posts-v1", "expanded-source-count-32-v1", "reddit-browser-records-v1", "reddit-public-page-records-v1", "substack-browser-records-v1", "substack-public-sources-v2", "substack-native-media-v1", "substack-note-attachments-v1", "quoted-image-media-v1", "quoted-video-audio-v1", "substack-note-podcast-audio-v1", "quote-author-links-v1", "soundcloud-mp3-v1", "linkedin-posts-v1", "threads-posts-v1", "comment-parent-context-v1", "video-representation-v2", "mosaic-layout-v1"],
  };
}
