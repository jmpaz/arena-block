/** Fictional content in the public Threads page's observed relationship shape. */
export function threadPost(code: string, parent?: string, author = "alice") {
  return { code, pk: `pk-${code}`, id: `pk-${code}_${author}`, permalink: `https://www.threads.com/@${author}/post/${code}`,
    user: { pk: `user-${author}`, username: author, full_name: author }, caption: { text: `Post ${code}` }, taken_at: 1794166231,
    media_type: 19, carousel_media: null, text_post_app_info: { is_reply: !!parent, share_info: { quoted_post: null } } };
}
export type ThreadFixturePost = ReturnType<typeof threadPost>;
export function threadView(posts: ThreadFixturePost[], hasNext = false) {
  return { posts: { edges: posts.map(node => ({ node })), page_info: { has_next_page: hasNext, end_cursor: hasNext ? "next" : null } },
    post_ids: { edges: posts.map(post => ({ node: { pk: post.pk, id: post.id } })) } };
}
export function threadPage(seed: ThreadFixturePost, ancestors: ThreadFixturePost[] = [], continuation: ThreadFixturePost[] = [], extras: Record<string, unknown> = {}) {
  return `<script type="application/json">${JSON.stringify({ require: [
    { __bbox: { result: { data: { media: seed } } } },
    { __bbox: { result: { data: { media: { pk: seed.pk, id: seed.id, text_post_app_info: {
      is_reply: seed.text_post_app_info.is_reply, reply_level: ancestors.length, containing_thread: threadView(ancestors),
      self_thread: threadView(continuation), ...extras,
    } } } } } },
    { __bbox: { result: { data: { relatedPosts: { threads: [{ thread_items: [{ post: threadPost("Recommendation") }] }] } } } } },
  ] })}</script>`;
}
export const root = threadPost("Root"), next = threadPost("Next", "Root"), tail = threadPost("Tail", "Next"), branch = threadPost("Branch", "Root");
export const chainPages: Record<string, string> = {
  Root: threadPage(root, [], [next], { direct_replies: { edges: [{ node: threadView([branch]) }] }, has_unavailable_replies: true }),
  Next: threadPage(next, [root], [tail]), Tail: threadPage(tail, [root, next]), Branch: threadPage(branch, [root]),
};
