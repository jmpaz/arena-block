import { expect, test } from "bun:test";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { createContext, runInContext } from "node:vm";
import { ThreadsProvider } from "../src/providers/threads.ts";
import { SocialResolver } from "../src/providers/index.ts";
import { composePlan } from "../src/compose.ts";
import { parseSource } from "../src/url.ts";
import { resolveCapture } from "../extension/src/core.ts";
import { chainPages, threadPage, threadPost, threadView, root, next, tail, branch } from "./fixtures/threads-chain.ts";

const url = (id: string) => `https://www.threads.com/@alice/post/${id}`;
function resolver(pages = chainPages) {
  const calls: string[] = [];
  const fetcher = (async (input: RequestInfo | URL) => {
    calls.push(String(input));
    const html = pages[String(input).split("/").at(-1)!];
    return html ? new Response(html) : new Response("Unavailable", { status: 404 });
  }) as typeof fetch;
  return { resolver: new SocialResolver({ threads: new ThreadsProvider(fetcher) }), calls, fetcher };
}

test("Threads on follows verified author ancestors and self-thread continuations", async () => {
  for (const seed of ["Root", "Next", "Tail"]) for (const threadExpansion of ["on"] as const) {
    const r = resolver();
    const resolved = await r.resolver.resolveComposition([url(seed)], [], { threadExpansion });
    const plan = composePlan(resolved.posts, resolved.policy);
    expect(plan.sources.map(p => p.id)).toEqual(["Root", "Next", "Tail"]);
    expect(plan.sources.find(p => p.selection?.origin === "explicit")!.id).toBe(seed);
    expect(plan.sources[1]!.selection?.parentUri).toBe(url("Root"));
    expect(plan.sources[2]!.replyTo?.id).toBe("Next");
    expect(plan.block.markdown).toBe("Post Root\n\n---\n\nPost Next\n\n---\n\nPost Tail");
    expect(r.calls).not.toContain(url("Branch")); expect(r.calls).not.toContain(url("Recommendation"));
  }
});

test("selecting a sibling reply preserves its selected parent path instead of importing a different branch", async () => {
  const r = resolver();
  const resolved = await r.resolver.resolveComposition([url("Branch")], [], { threadExpansion: "on" });
  expect(resolved.posts.map(p => p.id)).toEqual(["Root", "Branch"]);
  expect(r.calls).toEqual([url("Branch")]);
});

test("off and multiple explicit primaries preserve single-post and ordered selection semantics", async () => {
  const r = resolver();
  expect((await r.resolver.resolveComposition([url("Next")], [], { threadExpansion: "off" })).posts.map(p => p.id)).toEqual(["Next"]);
  expect((await r.resolver.resolveComposition([url("Branch"), url("Next")], [], { threadExpansion: "on" })).posts.map(p => p.id)).toEqual(["Branch", "Next"]);
  const selected = await r.resolver.resolveComposition([url("Root")], [url("Tail"), url("Branch")], { threadExpansion: "on" });
  expect(selected.posts.map(p => p.id)).toEqual(["Root", "Next", "Tail", "Branch"]);
  expect(selected.posts.at(-1)!.selection?.role).toBe("extra"); expect(selected.policy.mediaOnlyPosts).toEqual([4]);
});

test("a foreign author in the ancestor path forms a boundary rather than an invented same-author chain", async () => {
  const foreign = threadPost("Other", "Root", "bob");
  const r = resolver({ Branch: threadPage(branch, [root, foreign]) });
  expect((await r.resolver.resolveComposition([url("Branch")], [], { threadExpansion: "on" })).posts.map(p => p.id)).toEqual(["Branch"]);
});

test("incomplete, private, cyclic, changed and misbound author paths fail without a partial plan", async () => {
  const empty = threadView([]);
  const cases: Record<string, string>[] = [
    { Root: threadPage(root, [], [next], { self_thread: threadView([next], true) }) },
    { Root: threadPage(root, [], [next], { self_thread: { ...threadView([next]), post_ids: { edges: [] } } }) },
    { Branch: threadPage(branch, [], [], { reply_level: 1 }) },
    { Root: threadPage(root, [], [threadPost("Other", "Root", "bob")]) },
    { ...chainPages, Next: threadPage(next, [branch]) },
    { ...chainPages, Next: threadPage(next, [root], [root]) },
    { ...chainPages, Tail: threadPage(tail, [branch, next]) },
    { ...chainPages, Root: threadPage(root, [], [next, tail]), Next: threadPage(next, [root]) },
    { ...chainPages, Next: threadPage({ ...next, user: { ...next.user, pk: "different-user" } }, [root]) },
    { ...chainPages, Next: threadPage({ ...next, pk: "different-id" }, [root]) },
    { Root: `<script type="application/json">${JSON.stringify({ media: root, unrelated: { media: { pk: "wrong", text_post_app_info: { containing_thread: empty, self_thread: empty, reply_level: 0, is_reply: false } } } })}</script>` },
    { Root: `<script type="application/json">${JSON.stringify({ media: root, unrelated: { media: { pk: "wrong", id: root.id, text_post_app_info: { containing_thread: empty, self_thread: empty, reply_level: 0, is_reply: false } } } })}</script>` },
  ];
  for (const pages of cases) {
    const r = resolver(pages);
    await expect(r.resolver.resolveComposition([url("Root" in pages ? "Root" : "Branch")], [], { threadExpansion: "on" })).rejects.toThrow();
  }
  const r = resolver({ Root: chainPages.Root! });
  await expect(r.resolver.resolveComposition([url("Root")], [], { threadExpansion: "on" })).rejects.toThrow("404");
});

test("a 21-post chain is rejected and cancelled requests cannot finish a chain", async () => {
  const posts = Array.from({ length: 21 }, (_, i) => threadPost(`P${i}`, i ? `P${i-1}` : undefined));
  const pages = Object.fromEntries(posts.map((post, i) => [post.code, threadPage(post, posts.slice(0, i), posts.slice(i + 1, i + 2))]));
  await expect(resolver(pages).resolver.resolveComposition([url("P0")], [], { threadExpansion: "on" })).rejects.toThrow("20 posts");
  const controller = new AbortController();
  const p = new ThreadsProvider(async () => { controller.abort(); return new Response(chainPages.Root); });
  const source = parseSource(url("Root")); if (source.provider !== "threads") throw Error("fixture");
  await expect(p.discoverLinear(source, controller.signal)).rejects.toThrow("cancelled");
});

test("browser and rebuilt native capture expand the same selected Threads reply", async () => {
  const r = resolver(), policy = { threadExpansion: "on" as const };
  const resolved = await r.resolver.resolveComposition([url("Branch")], [], policy);
  const expected = composePlan(resolved.posts, resolved.policy);
  expect(await resolveCapture({ primary: [url("Branch")], extras: [], policy }, undefined, r.fetcher)).toEqual(expected);
  const bundle = await Bun.file(new URL("../ios/Sources/CaptureRuntime/Resources/capture-core.js", import.meta.url)).text();
  let complete!: (value: string, error: string | null) => void;
  const context = createContext({
    nativeSHA256: (value: string) => createHash("sha256").update(value).digest("hex"),
    setTimeout: (cb: () => void, delay: number) => setTimeout(cb, delay).unref(), clearTimeout, nativeCancelHTTP: () => {},
    nativeHTTP: (id: number, request: string) => {
      const input = JSON.parse(request), body = chainPages[input.url.split("/").at(-1)!];
      if (!body) throw Error("Unexpected native source request");
      queueMicrotask(() => context.captureHTTPComplete(id, JSON.stringify({ status: 200, url: input.url, headers: {}, body })));
    }, nativeResolveComplete: (_id: string, value: string, error: string | null) => complete(value, error),
  });
  runInContext(bundle, context);
  const response = await new Promise<string>((done, fail) => {
    complete = (value, error) => error ? fail(new Error(error)) : done(value);
    context.captureResolve("chain", JSON.stringify([url("Branch")]), JSON.stringify(policy));
  });
  expect(JSON.parse(response).plan).toEqual(expected);
});

function cli(...args: string[]) {
  const child = Bun.spawnSync([Bun.which("bun")!, "--preload", join(import.meta.dir, "fixtures/threads-chain-cli.ts"), "src/cli.ts", ...args], {
    cwd: join(import.meta.dir, ".."), env: { ...process.env, ARENA_BLOCK_ACCESS_TOKEN: "" }, stdout: "pipe", stderr: "pipe",
  });
  return { code: child.exitCode, output: new TextDecoder().decode(child.stdout), error: new TextDecoder().decode(child.stderr) };
}
test("CLI -t and --thread-expansion enable author-chain planning without changing normalized resolve", () => {
  for (const args of [["plan", "-t"], ["plan", "--thread-expansion"], ["-t"], ["plan", "--thread-expansion", "on"]]) {
    const result = cli(...args, url("Branch"), "--json");
    expect(result.code).toBe(0); const plan = JSON.parse(result.output);
    expect(plan.policy.threadExpansion).toBe("on"); expect(plan.sources.map((p: any) => p.id)).toEqual(["Root", "Branch"]);
  }
  const resolved = cli("resolve", "-t", url("Branch"), "--json");
  expect(resolved.code).toBe(0); expect(JSON.parse(resolved.output).map((p: any) => p.id)).toEqual(["Branch"]);
  const off = cli("plan", url("Branch"), "--thread-expansion", "off", "--json");
  expect(off.code).toBe(0); expect(JSON.parse(off.output).sources.map((p: any) => p.id)).toEqual(["Branch"]);
  const defaultPlan = cli("plan", url("Branch"), "--json");
  expect(defaultPlan.code).toBe(0); expect(JSON.parse(defaultPlan.output).sources.map((p: any) => p.id)).toEqual(["Branch"]);
  const invalid = cli("plan", "--thread-expansion", "auto", url("Root"));
  expect(invalid.code).toBe(1); expect(invalid.error).toContain("no auto mode");
});
