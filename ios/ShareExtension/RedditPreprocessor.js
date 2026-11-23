(() => {
  // packages/core/substack-page.ts
  async function readSubstackPage(expectedUrl, environment) {
    const maxBytes = 2 * 1024 * 1024, maxDepth = environment?.maxDepth ?? 8;
    const start = environment?.url ?? location.href;
    function identity(value) {
      const url = new URL(value, start);
      const match = /^\/(?:(@[a-zA-Z0-9_]+|profile\/[1-9]\d*(?:-[a-zA-Z0-9_-]+)?)\/)?note\/c-([1-9]\d*)\/?$/.exec(url.pathname);
      if (url.protocol !== "https:" || url.hostname !== "substack.com" || url.username || url.password || url.port || !match)
        throw new Error("Expected a public Substack Note permalink");
      return { id: match[2], url: `https://substack.com/${match[1] ? `${match[1]}/` : ""}note/c-${match[2]}` };
    }
    const selected = identity(start);
    if (expectedUrl && identity(expectedUrl).id !== selected.id)
      throw new Error("The Substack tab changed; choose its current Note again");
    const controller = new AbortController;
    const abort = () => controller.abort();
    environment?.signal?.addEventListener("abort", abort, { once: true });
    if (environment?.signal?.aborted)
      controller.abort();
    const timer = setTimeout(abort, 20000);
    const fetcher = environment?.fetcher ?? fetch;
    const parseHTML = environment?.parseHTML ?? ((html) => new DOMParser().parseFromString(html, "text/html"));
    const all = (items) => Array.from(items);
    function bytes(text) {
      let count = 0;
      for (const c of text) {
        const p = c.codePointAt(0);
        count += p < 128 ? 1 : p < 2048 ? 2 : p < 65536 ? 3 : 4;
      }
      return count;
    }
    function noteId(value) {
      try {
        return identity(value ?? "").id;
      } catch {
        return;
      }
    }
    function safeURL(value, base) {
      if (!value)
        return;
      try {
        const u = new URL(value ?? "", base);
        return u.protocol === "https:" && !u.username && !u.password && !u.port ? u.href : undefined;
      } catch {
        return;
      }
    }
    function ancestor(node, part) {
      for (let e = node;e; e = e.parentElement)
        if (e.className?.includes(part))
          return e;
      return;
    }
    let received = 0;
    async function load(url) {
      const canonical = identity(url).url;
      let address = canonical, response;
      for (let redirects = 0;redirects <= 3; redirects++) {
        response = await fetcher(address, { credentials: "omit", redirect: "manual", signal: controller.signal, headers: { accept: "text/html" } });
        if (![301, 302, 303, 307, 308].includes(response.status))
          break;
        const location2 = response.headers.get("location");
        response.body?.cancel().catch(() => {});
        if (!location2 || redirects === 3)
          throw new Error("Substack Note redirect could not be verified within its bound");
        const destination = identity(new URL(location2, address).href);
        if (destination.id !== identity(canonical).id)
          throw new Error("Substack redirect changed the requested Note identity");
        address = destination.url;
      }
      if (!response)
        throw new Error("Substack public page returned no response");
      if (!response.ok)
        throw new Error(`Substack public page returned HTTP ${response.status}; no authenticated fallback was attempted`);
      if (!response.headers.get("content-type")?.includes("text/html"))
        throw new Error("Substack public page did not return HTML");
      if (response.url && identity(response.url).id !== identity(canonical).id)
        throw new Error("Substack returned a different source");
      if (Number(response.headers.get("content-length")) > maxBytes)
        throw new Error("Substack page exceeds 2 MiB");
      let text;
      if (response.body?.getReader) {
        const reader = response.body.getReader(), chunks = [];
        let length = 0;
        try {
          while (true) {
            const { value, done } = await reader.read();
            if (done)
              break;
            length += value.byteLength;
            received += value.byteLength;
            if (length > maxBytes || received > 4 * maxBytes) {
              controller.abort();
              throw new Error("Substack page acquisition exceeds its byte bound");
            }
            chunks.push(value);
          }
        } finally {
          reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        const raw = new Uint8Array(length);
        let offset = 0;
        for (const chunk of chunks) {
          raw.set(chunk, offset);
          offset += chunk.length;
        }
        text = new TextDecoder().decode(raw);
      } else {
        text = await response.text();
        received += bytes(text);
        if (bytes(text) > maxBytes || received > 4 * maxBytes)
          throw new Error("Substack page acquisition exceeds its byte bound");
      }
      return parseHTML(text);
    }
    const seen = new Set;
    async function publicNote(id, handle) {
      const endpoint = `https://substack.com/api/v1/reader/comment/${id}`;
      const response = await fetcher(endpoint, { credentials: "omit", redirect: "error", signal: controller.signal, headers: { accept: "application/json" } });
      if (!response.ok || !response.headers.get("content-type")?.includes("application/json") || response.url && response.url !== endpoint)
        throw new Error("Substack attachment evidence is not available from its public Note endpoint");
      if (Number(response.headers.get("content-length")) > maxBytes)
        throw new Error("Substack attachments exceed 2 MiB");
      let text = "";
      if (response.body?.getReader) {
        const reader = response.body.getReader(), decoder = new TextDecoder;
        let length = 0;
        try {
          while (true) {
            const part = await reader.read();
            if (part.done)
              break;
            length += part.value.byteLength;
            received += part.value.byteLength;
            if (length > maxBytes || received > 4 * maxBytes)
              throw new Error("Substack attachment acquisition exceeds its byte bound");
            text += decoder.decode(part.value, { stream: true });
          }
          text += decoder.decode();
        } finally {
          reader.cancel().catch(() => {});
        }
      } else {
        text = await response.text();
        received += bytes(text);
        if (bytes(text) > maxBytes || received > 4 * maxBytes)
          throw new Error("Substack attachment acquisition exceeds its byte bound");
      }
      const comment = JSON.parse(text)?.item?.comment;
      if (!comment || String(comment.id) !== id || comment.handle?.toLowerCase() !== handle.toLowerCase() || comment.type !== "feed" || comment.post_id !== null || typeof comment.body !== "string" || !Array.isArray(comment.attachments) || comment.attachments.length > 100)
        throw new Error("Substack attachment metadata disagrees with the selected Note");
      return comment;
    }
    function checkAttachmentIds(items) {
      const attachmentIds = new Set;
      for (const a of items) {
        if (!a || typeof a.id !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(a.id) || attachmentIds.has(a.id))
          throw new Error("Substack attachment identity is missing or duplicated");
        attachmentIds.add(a.id);
      }
    }
    function projectAttachments(comment, quoteURLs) {
      checkAttachmentIds(comment.attachments);
      let quotedComment;
      const projected = comment.attachments.flatMap((a) => {
        if (a.type === "comment") {
          const quoted = a.comment, user = quoted?.user;
          const actor = quoteURLs.length === 1 ? new URL(quoteURLs[0]).pathname.replace(/\/note\/c-\d+$/, "") : "";
          const profileId = /^\/profile\/([1-9]\d*)(?:-[a-zA-Z0-9_-]+)?$/.exec(actor)?.[1];
          if (quotedComment || quoteURLs.length !== 1 || !Number.isSafeInteger(quoted?.id) || quoted.id <= 0 || noteId(quoteURLs[0]) !== String(quoted.id) || quoted.type !== "feed" || quoted.post_id !== null || a.post != null || a.publication != null || !Number.isSafeInteger(quoted.user_id) || quoted.user_id <= 0 || user?.id !== quoted.user_id || typeof user.handle !== "string" || !/^[a-zA-Z0-9_]+$/.test(user.handle) || typeof user.name !== "string" || !user.name.trim() || user.name.length > 512 || typeof quoted.body !== "string" || quoted.body.length > 500000 || !Array.isArray(quoted.attachments) || quoted.attachments.length > 100 || actor.toLowerCase() !== `/@${user.handle.toLowerCase()}` && profileId !== String(quoted.user_id)) {
            throw new Error("Substack comment attachment disagrees with its quoted Note");
          }
          quotedComment = { id: String(quoted.id), userId: quoted.user_id, handle: user.handle, name: user.name, bodyText: quoted.body, attachments: quoted.attachments };
          return [];
        }
        if (a.type === "video") {
          const u = a.mediaUpload;
          if (!u || a.media_upload_id !== u.id || u.media_type !== "video" || u.is_free_preview)
            throw new Error("Substack native Note video is not a verified full original");
          return { kind: "video", id: a.id, userId: a.user_id, commentId: a.comment_id, upload: { id: u.id, userId: u.user_id, state: u.state, postId: u.post_id, publicationId: u.publication_id, durationSeconds: u.duration, width: u.width, height: u.height, thumbnailId: u.thumbnail_id ?? 1 } };
        }
        if (a.type === "post") {
          const { post: p, postSelection: s } = a;
          if (!p || a.mediaClip || a.clipInfo || a.postImageSelection || p.publication_id !== a.publication?.id || !Array.isArray(p.publishedBylines))
            throw new Error("Substack article card has unsupported or inconsistent source evidence");
          const u = p.podcastUpload;
          let podcast;
          if (u && !p.videoUpload && !a.postSelection) {
            if (u.media_type !== "audio" || u.state !== "transcoded" || u.is_free_preview || u.post_id !== p.id || u.publication_id !== p.publication_id || p.podcast_url !== `https://api.substack.com/api/v1/audio/upload/${u.id}/src`)
              throw new Error("Substack podcast card has no verified full original audio");
            podcast = { uploadId: u.id, userId: u.user_id, postId: u.post_id, publicationId: u.publication_id, durationSeconds: u.duration };
          }
          return {
            kind: "article",
            id: a.id,
            postId: p.id,
            publicationId: p.publication_id,
            url: p.canonical_url,
            title: p.title,
            previewText: p.subtitle ?? "",
            authors: p.publishedBylines.map((b) => ({ id: b.id, name: b.name, handle: b.handle ?? null })),
            ...podcast ? { podcast } : {},
            ...s ? { selection: { id: s.id, postId: s.post_id, startParagraph: s.start_paragraph, endParagraph: s.end_paragraph, startOffset: s.start_offset, endOffset: s.end_offset, text: s.text, isAutoSelection: s.is_auto_selection } } : {}
          };
        }
        throw new Error(`Substack Note attachment ${a.type} has no complete supported projection`);
      });
      return { evidence: { method: "public-api", observedAt: new Date().toISOString(), commentId: comment.id, userId: comment.user_id, handle: comment.handle, bodyText: comment.body, attachments: projected }, quotedComment };
    }
    async function attachments(id, handle, quoteURLs) {
      return projectAttachments(await publicNote(id, handle), quoteURLs);
    }
    function prepareQuotedAttachments(expected, quoteURLs) {
      checkAttachmentIds(expected.attachments);
      if (expected.attachments.some((a) => !["image", "link", "video", "post", "comment"].includes(a.type))) {
        throw new Error("Substack quoted Note has an unsupported attachment projection");
      }
      const projected = projectAttachments({
        id: Number(expected.id),
        user_id: expected.userId,
        handle: expected.handle,
        body: expected.bodyText,
        attachments: expected.attachments.filter((a) => !["image", "link"].includes(a.type))
      }, quoteURLs);
      return {
        images: expected.attachments.filter((a) => a.type === "image"),
        links: expected.attachments.filter((a) => a.type === "link"),
        ...projected
      };
    }
    function reconcileQuotedAttachments(expected, note) {
      const native = note.attachmentEvidence?.attachments ?? [];
      if (JSON.stringify(expected.evidence.attachments) !== JSON.stringify(native)) {
        throw new Error("Substack quoted Note native attachments changed or are missing");
      }
      const images = note.media ?? [];
      if (images.length !== expected.images.length)
        throw new Error("Substack quoted Note image attachments changed or are missing");
      const used = new Set;
      for (const source of expected.images) {
        const url = safeURL(source.imageUrl, note.url);
        const index = images.findIndex((image, index2) => !used.has(index2) && image.kind === "image" && image.url === url);
        if (!url || index < 0)
          throw new Error("Substack quoted Note image attachment has no complete original projection");
        used.add(index);
        if (source.imageWidth !== undefined || source.imageHeight !== undefined) {
          if (!Number.isSafeInteger(source.imageWidth) || source.imageWidth <= 0 || !Number.isSafeInteger(source.imageHeight) || source.imageHeight <= 0 || images[index].width !== undefined && images[index].width !== source.imageWidth || images[index].height !== undefined && images[index].height !== source.imageHeight) {
            throw new Error("Substack quoted Note image dimensions disagree");
          }
          Object.assign(images[index], { width: source.imageWidth, height: source.imageHeight });
        }
      }
      const links = note.links.filter((link) => link.kind === "link" && link.role === "preview");
      if (links.length !== expected.links.length)
        throw new Error("Substack quoted Note link attachments changed or are missing");
      const matched = new Set;
      for (const source of expected.links) {
        const metadata = source.linkMetadata;
        let address;
        try {
          address = new URL(metadata?.url);
        } catch {
          throw new Error("Substack quoted Note link attachment has no supported URL");
        }
        if (!["http:", "https:"].includes(address.protocol) || address.username || address.password || address.port || typeof metadata.title !== "string" || !metadata.title || typeof metadata.description !== "string")
          throw new Error("Substack quoted Note link metadata is incomplete");
        const index = links.findIndex((link, index2) => !matched.has(index2) && link.url === address.href && link.title === metadata.title && link.previewText === metadata.description);
        if (index < 0)
          throw new Error("Substack quoted Note link attachment has no complete projection");
        matched.add(index);
      }
    }
    async function extract(doc, url, depth, expectedQuotes = []) {
      if (controller.signal.aborted)
        throw new Error("Substack acquisition cancelled");
      const target = identity(url);
      seen.add(target.id);
      function unavailable(reason, bodyCount) {
        const error = new Error("Couldn’t read the full Note. Open it in Substack and try sharing it again.");
        error.cause = { code: "substack_note_body_unavailable", noteId: target.id, reason, ...bodyCount === undefined ? {} : { bodyCount } };
        throw error;
      }
      const roots = all(doc.querySelectorAll('[class*="feedPermalinkUnit-"]')).filter((root2) => all(root2.querySelectorAll("a[title]")).some((a) => noteId(a.getAttribute("href")) === target.id && !ancestor(a, "commentContainer-")));
      if (roots.length !== 1)
        unavailable("selected_root_count", roots.length);
      const root = roots[0];
      const bodies = all(root.querySelectorAll('[class*="feedCommentBody-"] .ProseMirror')).filter((body2) => !ancestor(body2, "commentContainer-"));
      if (bodies.length > 1)
        unavailable("selected_body_count", bodies.length);
      if (all(root.querySelectorAll("button")).some((b) => /^(?:show|read|see) more$/i.test(b.textContent?.trim() ?? "")))
        throw new Error("Substack Note is a collapsed preview; expand it before capture");
      const time = all(root.querySelectorAll("a[title]")).find((a) => noteId(a.getAttribute("href")) === target.id);
      const canonical = identity(time.getAttribute("href")).url;
      const actor = new URL(canonical).pathname.replace(/\/note\/c-\d+$/, "");
      const authorLinks = all(root.querySelectorAll("a")).filter((a) => {
        const u = safeURL(a.getAttribute("href"), canonical);
        return u && new URL(u).pathname === actor && !!a.textContent?.trim();
      });
      const name = authorLinks.find((a) => !a.textContent?.startsWith("@"))?.textContent?.trim();
      const handle = actor.startsWith("/@") ? actor.slice(2) : authorLinks.find((a) => a.textContent?.startsWith("@"))?.textContent?.trim().slice(1);
      if (!name || !handle)
        throw new Error("Substack Note author is unavailable");
      const structured = all(doc.querySelectorAll('script[type="application/ld+json"]')).flatMap((script) => {
        try {
          const value = JSON.parse(script.textContent ?? "");
          return Array.isArray(value) ? value : [value];
        } catch {
          return [];
        }
      }).find((value) => value?.["@type"] === "SocialMediaPosting" && value.identifier === `c-${target.id}` && noteId(value.url) === target.id);
      let imageOnly;
      let body = bodies[0];
      if (!body) {
        if (root.querySelector('[class*="feedCommentBody-"]') || !structured || !["", "\uD83D\uDCF8"].includes(structured.text))
          unavailable("missing_text_container", 0);
        let source;
        try {
          source = await publicNote(target.id, handle);
        } catch (error) {
          if (controller.signal.aborted)
            throw error;
          unavailable("image_note_public_evidence_unavailable", 0);
        }
        if (source.body !== "" || source.body_json !== null || !Number.isSafeInteger(source.user_id) || source.user_id <= 0 || String(source.user_id) !== String(structured.author?.identifier) || !source.attachments.length || source.attachments.some((item) => item.type !== "image" || !Number.isInteger(item.imageWidth) || item.imageWidth <= 0 || !Number.isInteger(item.imageHeight) || item.imageHeight <= 0))
          unavailable("image_note_text_or_identity_mismatch", 0);
        imageOnly = source.attachments.map((item) => {
          const address = safeURL(item.imageUrl, canonical);
          if (!address || new URL(address).hostname !== "substack-post-media.s3.amazonaws.com" || !/\.(?:png|jpe?g|webp)(?:[?#]|$)/i.test(address))
            unavailable("image_note_original_unavailable", 0);
          return { url: address, width: item.imageWidth, height: item.imageHeight };
        });
        body = doc.createElement("div");
      }
      const normalize = (value) => value.replace(/\s+/g, "");
      const quoted = (element) => !!ancestor(element, "elevatedTheme-") || !!ancestor(element, "commentContainer-");
      const quoteURLs = [...new Set(all(root.querySelectorAll("a[title]")).flatMap((a) => {
        const href = a.getAttribute("href");
        return noteId(href) && noteId(href) !== target.id ? [identity(href).url] : [];
      }))];
      const expectedAttachments = expectedQuotes.map((expected) => prepareQuotedAttachments(expected, quoteURLs));
      const playerNodes = all(root.querySelectorAll('video,[aria-label="Video player"],[class*="videoPlayerContainer-"]')).filter((item) => !quoted(item) && !body.contains(item));
      const cardNodes = Array.from(root.children).filter((e) => e !== root.children[0] && !e.contains(body) && !all(e.querySelectorAll("a[title]")).some((a) => {
        const id = noteId(a.getAttribute("href"));
        return id && id !== target.id;
      }) && [e, ...all(e.querySelectorAll("a"))].some((a) => {
        const address = safeURL(a.getAttribute("href"), canonical);
        return address && /^\/p\/[^/]+\/?$/.test(new URL(address).pathname);
      }));
      const articleCards = cardNodes.filter((item) => !cardNodes.some((other) => other !== item && other.contains(item)));
      const linkedCards = Array.from(root.children).filter((item) => item.className.includes("elevatedTheme-") && !all(item.querySelectorAll("a[title]")).some((a) => noteId(a.getAttribute("href"))) && !articleCards.some((card) => card === item || card.contains(item)));
      const linkedPreviews = [];
      if (linkedCards.length) {
        const source = await publicNote(target.id, handle);
        if (!structured || !Number.isSafeInteger(source.user_id) || source.user_id <= 0 || String(source.user_id) !== String(structured.author?.identifier) || normalize(source.body) !== normalize(structured.text ?? ""))
          unavailable("link_note_source_mismatch");
        const evidence = source.attachments.filter((item) => item.type === "link");
        if (evidence.length !== linkedCards.length)
          unavailable("link_note_card_count_mismatch");
        for (const [index, card] of linkedCards.entries()) {
          const metadata = evidence[index]?.linkMetadata;
          const anchor = all(card.querySelectorAll("a[href]")).find((a) => a.getAttribute("href") === metadata?.url);
          let address;
          try {
            address = new URL(metadata?.url);
          } catch {
            unavailable("link_note_card_url_missing");
          }
          if (!anchor || !["https:", "http:"].includes(address.protocol) || address.username || address.password || address.port || /[\u0000-\u0020<>]/.test(metadata.url) || typeof metadata.title !== "string" || !metadata.title || metadata.title.length > 1000 || typeof metadata.description !== "string" || metadata.description.length > 20000 || !normalize(card.textContent ?? "").includes(normalize(metadata.title)) || !normalize(card.textContent ?? "").includes(normalize(metadata.description)))
            unavailable("link_note_card_evidence_mismatch");
          linkedPreviews.push({ kind: "link", role: "preview", url: address.href, title: metadata.title, previewText: metadata.description });
        }
      }
      const ownPlayers = playerNodes.filter((item) => !playerNodes.some((other) => other !== item && other.contains(item)) && !articleCards.some((card) => card.contains(item)));
      const hasArticleCard = articleCards.length > 0;
      const attachmentRead = ownPlayers.length || hasArticleCard ? await attachments(target.id, handle, quoteURLs) : undefined;
      const attachmentEvidence = attachmentRead?.evidence;
      if (attachmentEvidence && (!attachmentEvidence.attachments.length || ownPlayers.length && !attachmentEvidence.attachments.some((a) => a.kind === "video") || hasArticleCard && !attachmentEvidence.attachments.some((a) => a.kind === "article")))
        throw new Error("Substack attachment metadata does not cover its visible player or article card");
      if (attachmentEvidence) {
        const videos = attachmentEvidence.attachments.filter((a) => a.kind === "video"), articles = attachmentEvidence.attachments.filter((a) => a.kind === "article");
        if (videos.length !== ownPlayers.length || articles.length !== articleCards.length || ownPlayers.some((player) => !videos.some((a) => player.outerHTML.includes(a.upload.id))))
          throw new Error("Substack attachment snapshots disagree with the selected public containers");
        for (const card of articleCards) {
          const links2 = [card, ...all(card.querySelectorAll("a"))].flatMap((e) => {
            const u = safeURL(e.getAttribute("href"), canonical);
            return u ? [new URL(u)] : [];
          });
          const article = articles.find((a) => links2.some((u) => {
            const expected = new URL(a.url);
            return u.hostname.replace(/^www\./, "") === expected.hostname.replace(/^www\./, "") && u.pathname === expected.pathname;
          }));
          if (!article || !normalize(card.textContent ?? "").includes(normalize(article.title)) && !normalize(card.textContent ?? "").includes(normalize(article.selection?.text ?? "\x00")))
            throw new Error("Substack article card identity or displayed preview disagrees with its source metadata");
        }
      }
      const embeddedURLs = all(root.querySelectorAll("iframe")).filter((frame) => !quoted(frame)).flatMap((iframe) => {
        const raw = safeURL(iframe.getAttribute("src"), canonical);
        if (!raw)
          return [];
        const u = new URL(raw);
        return /^(?:www\.)?youtube(?:-nocookie)?\.com$/.test(u.hostname) && /^\/embed\/[A-Za-z0-9_-]+$/.test(u.pathname) ? [`https://www.youtube.com/watch?v=${u.pathname.split("/").pop()}`] : [];
      });
      const ownText = normalize(body.textContent ?? "");
      const mentions = all(body.querySelectorAll('[class*="node-substack_mention"]')).map((e) => e.textContent ?? "").filter(Boolean);
      const cardURLs = attachmentEvidence?.attachments.filter((a) => a.kind === "article").map((a) => a.url) ?? [];
      const comparable = (value) => {
        for (const mention of mentions)
          value = value.split(`@${mention}`).join(mention);
        for (const address of cardURLs)
          value = value.split(address).join("");
        return normalize(value);
      };
      function authoredURL(anchor) {
        const raw = anchor.getAttribute("href");
        if (!raw || /[\u0000-\u0020<>]/.test(raw))
          return;
        try {
          const address = new URL(raw, canonical);
          if (!["https:", "http:"].includes(address.protocol) || address.username || address.password || address.port)
            return;
          return { address, observed: /^https?:\/\//i.test(raw) ? raw : address.href };
        } catch {
          return;
        }
      }
      function textWithExpandedLinks(sourceBody, form) {
        const copy = sourceBody.cloneNode(true);
        const schemeOmitted = [];
        for (const anchor of all(copy.querySelectorAll("a[href]"))) {
          const checked = authoredURL(anchor);
          if (!checked || anchor.querySelector("img,video,audio"))
            continue;
          const destination = form === "canonical" ? checked.address.href : checked.observed;
          const label = (anchor.textContent ?? "").trim();
          const withoutScheme = destination.replace(/^https?:\/\//i, "");
          const withoutTrailingSlash = withoutScheme.replace(/\/$/, "");
          const short = withoutTrailingSlash.replace(/^www\./, "");
          const prefix = label.endsWith("…") ? label.slice(0, -1) : "";
          const ellipsized = anchor.classList.contains("note-link") && prefix !== "" && [withoutScheme, short].some((candidate) => prefix.length < candidate.length && candidate.startsWith(prefix));
          if (ellipsized)
            anchor.textContent = destination;
          else if ([withoutScheme, withoutTrailingSlash, short].includes(label))
            schemeOmitted.push({ anchor, destination });
        }
        const ellipsesExpanded = copy.textContent ?? "";
        for (const { anchor, destination } of schemeOmitted)
          anchor.textContent = destination;
        return [ellipsesExpanded, copy.textContent ?? ""];
      }
      const bodyTexts = [...new Set([body.textContent ?? "", ...textWithExpandedLinks(body, "canonical"), ...textWithExpandedLinks(body, "observed")])];
      for (const expected of expectedQuotes) {
        if (target.id !== expected.id || handle.toLowerCase() !== expected.handle.toLowerCase() || name !== expected.name || String(structured?.author?.identifier) !== String(expected.userId) || !bodyTexts.some((text) => comparable(text) === comparable(expected.bodyText))) {
          throw new Error("Substack quoted Note changed from its comment attachment");
        }
      }
      if (attachmentEvidence && !bodyTexts.some((text) => comparable(attachmentEvidence.bodyText) === comparable(text)))
        throw new Error("Substack attachment snapshot changed the authored Note body");
      if (!imageOnly && structured && (typeof structured.text !== "string" || !bodyTexts.flatMap((text) => [
        comparable(text),
        comparable(text + embeddedURLs.join("")),
        ...linkedPreviews.length ? [comparable(text + linkedPreviews.map((item) => item.url).join(""))] : []
      ]).includes(comparable(structured.text))))
        unavailable("structured_text_mismatch");
      if (bytes(body.innerHTML) > 500000)
        throw new Error("Substack Note body exceeds its bound");
      const links = [...linkedPreviews], media = [];
      const bodyCopy = body.cloneNode(true);
      function projectImage(image, remove) {
        let enclosing;
        for (let parent = image.parentElement;parent && parent !== root; parent = parent.parentElement) {
          if (parent.tagName === "A") {
            enclosing = parent;
            break;
          }
        }
        const direct = safeURL(enclosing?.getAttribute("href") ?? image.getAttribute("data-original"), canonical);
        const preview = safeURL(image.getAttribute("src"), canonical);
        let original = direct;
        if (!original && preview) {
          const fetched = new URL(preview);
          if (fetched.hostname === "substackcdn.com" && fetched.pathname.startsWith("/image/fetch/")) {
            try {
              const observed = safeURL(decodeURIComponent(fetched.pathname.split("/").pop()), canonical);
              if (observed && new URL(observed).hostname === "substack-post-media.s3.amazonaws.com")
                original = observed;
            } catch {}
          }
        }
        const href = original ?? preview;
        if (!href)
          throw new Error("Substack image has no usable public source");
        if (original && /\.(?:png|jpe?g|webp)(?:[?#]|$)/i.test(original))
          media.push({ kind: "image", url: original, alt: image.getAttribute("alt") ?? "" });
        else
          links.push({ kind: "image", role: "preview", url: preview ?? href });
        if (remove) {
          const node = image.parentElement?.tagName === "PICTURE" ? image.parentElement : image;
          if (node !== image && node.textContent?.trim())
            node.parentNode?.replaceChild(doc.createTextNode(node.textContent), node);
          else
            node.parentNode?.removeChild(node);
        }
      }
      for (const image of all(bodyCopy.querySelectorAll("img")))
        projectImage(image, true);
      if (bodyCopy.querySelector("video,audio,iframe,object,embed,picture"))
        throw new Error("Substack body includes media whose complete source has not been established");
      const header = root.children[0];
      for (const image of all(root.querySelectorAll("img")).filter((image2) => !quoted(image2) && !body.contains(image2) && !header?.contains(image2) && !ancestor(image2, "videoPlayerContainer-") && !articleCards.some((card) => card.contains(image2))))
        projectImage(image, false);
      if (imageOnly) {
        if (links.length || quoteURLs.length || ownPlayers.length || articleCards.length || media.length !== imageOnly.length || media.some((item, index) => item.url !== imageOnly[index].url))
          unavailable("image_note_visible_media_mismatch", 0);
        media.forEach((item, index) => Object.assign(item, { width: imageOnly[index].width, height: imageOnly[index].height }));
      }
      if (all(root.querySelectorAll("audio,object,embed")).some((item) => !quoted(item) && !body.contains(item)) || !attachmentEvidence && all(root.querySelectorAll("video")).some((item) => !quoted(item) && !body.contains(item)))
        throw new Error("Substack attachment type has no verified complete source");
      if (quoteURLs.length > 1)
        throw new Error("Substack returned multiple ambiguous quoted Notes");
      const quotePreview = all(root.querySelectorAll(".ProseMirror")).filter((item) => item !== body);
      if (quoteURLs.length && quotePreview.length > 1)
        throw new Error("Substack quoted preview is ambiguous");
      if (!quoteURLs.length && !attachmentEvidence && (quotePreview.length || all(root.querySelectorAll('[class*="elevatedTheme-"]')).some((item) => !linkedCards.some((card) => card === item || card.contains(item)))))
        throw new Error("Substack quoted article or attachment card needs a separately supported source projection");
      const note = {
        acquisition: { method: environment?.method ?? "browser-dom", observedAt: new Date().toISOString() },
        url: canonical,
        author: { handle, name, profileUrl: `https://substack.com${actor}` },
        body: { status: "complete", html: bodyCopy.innerHTML },
        publishedLabel: time.getAttribute("title"),
        links,
        ...attachmentEvidence ? { attachmentEvidence } : {},
        ...typeof structured?.datePublished === "string" && /(?:Z|[+-]\d{2}:\d{2})$/.test(structured.datePublished) && Number.isFinite(Date.parse(structured.datePublished)) ? { postedAt: new Date(structured.datePublished).toISOString() } : {},
        ...media.length ? { media } : {}
      };
      if (quoteURLs[0]) {
        const quotedURL = quoteURLs[0];
        const knownQuotes = [attachmentRead?.quotedComment, ...expectedAttachments.map((item) => item.quotedComment)].filter(Boolean);
        note.quote = { url: quotedURL, previewHtml: quotePreview[0]?.innerHTML ?? "" };
        if (seen.has(identity(quotedURL).id))
          note.quote.status = "cycle";
        else if (depth >= maxDepth)
          note.quote.status = "depth_limit";
        else {
          try {
            note.quote.expanded = await extract(await load(quotedURL), quotedURL, depth + 1, knownQuotes);
          } catch (error) {
            if (controller.signal.aborted || knownQuotes.length)
              throw error;
            note.quote.status = "unavailable";
          }
        }
      }
      for (const iframe of all(root.querySelectorAll("iframe")).filter((frame) => !quoted(frame))) {
        const src = safeURL(iframe.getAttribute("src"), canonical);
        if (!src)
          throw new Error("Substack embedded player has no public source");
        const u = new URL(src);
        const youtube = /^(?:www\.)?youtube(?:-nocookie)?\.com$/.test(u.hostname) && /^\/embed\/[A-Za-z0-9_-]+$/.test(u.pathname);
        if (!youtube)
          throw new Error("Substack embedded media type is not supported");
        links.push({ kind: "video", role: "linked", url: `https://www.youtube.com/watch?v=${u.pathname.split("/").pop()}` });
      }
      if (links.length > 100 || media.length > 100)
        throw new Error("Too many Substack media references");
      for (const expected of expectedAttachments)
        reconcileQuotedAttachments(expected, note);
      return note;
    }
    try {
      const initial = environment ? environment.document ?? await load(start) : document;
      const note = await extract(initial, start, 0);
      if (!environment && identity(location.href).id !== selected.id)
        throw new Error("The Substack tab changed during capture");
      const capture = { schema: "arena-block/substack-browser-capture", version: 1, sourceUrl: note.url, observedAt: new Date().toISOString(), method: environment?.method ?? "browser-dom", note };
      if (bytes(JSON.stringify(capture)) > maxBytes)
        throw new Error("Substack capture exceeds 2 MiB");
      return capture;
    } finally {
      clearTimeout(timer);
      environment?.signal?.removeEventListener("abort", abort);
    }
  }

  // ios/scripts/reddit-preprocessor.ts
  globalThis.ExtensionPreprocessingJS = {
    run(arguments_) {
      if (location.hostname === "substack.com" && /\/note\/c-\d+/.test(location.pathname)) {
        readSubstackPage().then((value) => arguments_.completionFunction({ substackCapture: JSON.stringify(value) }), (error) => arguments_.completionFunction({ substackError: error instanceof Error ? error.message : String(error) }));
        return;
      }
      arguments_.completionFunction({ sourceUrl: location.href });
    }
  };
})();
