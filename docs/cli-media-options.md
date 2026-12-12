# CLI media choices

`--media all` selects every attachment from the posts in the plan: each listed URL, posts added by thread expansion and `--extra` sources. `--media images`, `video` and `audio` filter that same set by type. A capture holds at most one original audio attachment.

Media inside a quoted post stays unselected, while the quote's text and attribution still appear. A post listed directly, or reached through thread expansion, contributes its media as its own, even when another post in the plan quotes it. Each item appears once.

`--media all+quotes` also includes attachments from acquired quotes within the chosen quote depth. It keeps each attachment with its original source and does not discover unrelated quoted threads.

`arena-block plan URL --json` prints the available media references, including `sources[].quote.media`. Exact references select media from quoted posts:

```sh
arena-block plan URL --media all --json
arena-block plan URL_A URL_B --media all --json
arena-block plan URL -t --media images --json
arena-block plan URL --media 1.1,1.2 --json
```

A reference given to `--media-order`, `--video`, `--frame` or `--audio` also selects that item, as long as it matches the chosen media type. A saved plan keeps its media choices. These commands only plan, without saving a block.

New mosaics default to **Balanced**. It keeps an existing compact arrangement when every tile has a reasonable share of the picture. For uneven arrangements, it compares rows and columns that retain every selected item, preserve aspect ratios and meet the existing tile-size limits. Moving video gets a modest area preference, so it can remain visible without always becoming the largest tile. Explicit media orders and selected quote media use rows to keep their reading order.

Choose an alternative with `--mosaic-layout balanced|source-order|compact`. **Source order** always arranges contiguous items in rows, read left to right and top to bottom. **Compact** uses the previous arrangement strategy, including its tile-size fallback. The app and browser editor offer the same three choices and a still preview; videos appear as posters. This preview uses reported source dimensions, so decoded media can differ. Check the rendered output for motion and small text.

A single progressive H.264 clip can retain its encoded video and AAC soundtrack when its dimensions, frame rate and audio match the recipe and its fast-start MP4 fits the upload budget. Multi-video captures play together in the planned tile layout. A single baseline JPEG without embedded metadata can retain its original bytes. Other stills are normalized to the JPEG cover format used by publication receipts.

An editor shows **Current layout** until you make an explicit choice. This lets you apply Balanced to an older retained plan as well as choose another arrangement.

```sh
arena-block plan URL --media all --mosaic-layout source-order --json
arena-block render --plan ./plan.json --mosaic-layout compact -o ./comparison.mp4
```

With `--plan`, an explicit mosaic choice derives a new plan in memory for rendering or publishing. It preserves the retained writing, source snapshots, selection, frame choices and soundtrack, and leaves the original file untouched. Omit the option to use the saved layout and hash unchanged. No automatic migration changes existing saved plans.

SoundCloud All/Audio requests must remain audio across helper and receiver boundaries; a source-link reply is refused before saving. Downloads abort on unavailable fragments. Both artist originals and MP3 output must pass bounded local-only container inspection and a complete decode with matching duration before upload. The inspection process has a 30-second deadline and bounded output; exceeding it reports an error.

SoundCloud source URLs strip tracking query parameters (`si`, `utm_*`, `in`, fragments) while preserving canonical `/s-<token>` private share tokens for playlists. Playlists support four capture modes via `--playlist-mode auto|mix|tracks|list`:

- `--playlist-mode mix` (shorthand `--mix`, or `--media audio` on a playlist) downloads all tracks in order, stitches them into a single chaptered MP3 mix within the attachment size budget (with optional `--mix-gap <0-10>` silence between tracks), and writes a cumulative-timestamped tracklist with source links into the block description.
- `--playlist-mode tracks` saves each playlist track (or a 1-based `--tracks 1-5,7` subset) as its own audio block.
- `--playlist-mode list` saves a text-only tracklist without cover artwork.
- `--playlist-mode auto` keeps the default cover artwork image or text tracklist.

Use `publish --detach` (or `--queue`) to submit captures immediately to the daemon's bounded worker queue and inspect progress with `arena-block jobs [--active] [--watch]`. Use `--each` to publish multiple supplied URLs as separate blocks.
