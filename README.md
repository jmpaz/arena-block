<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/mark-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="assets/mark.svg" />
  <img src="assets/mark.svg" width="32" height="32" alt="Arena Block" />
</picture>

# arena-block

Arena Block captures posts, links, PDFs and text excerpts as editable Are.na blocks.

Available as a [CLI](docs/development.md), [iOS app](ios/README.md) and [browser extension](extension/README.md).

## CLI

```sh
bun install --frozen-lockfile
bun run src/cli.ts --help
bun run src/cli.ts plan 'https://x.com/example/status/123' --media none --json
bun run src/cli.ts publish --plan ./plan.json --to your-channel --dry-run
```

`plan` reads each source, composes the block and prints its title, text, selected media and plan hash. `publish` sends a plan to the daemon, which creates the block on Are.na; with `--dry-run`, it prints the save and its destinations and stops there.

Help text wraps to the terminal width, or to 80 columns when piped; `COLUMNS` sets another width, and `NO_COLOR=1` turns off color.

CLI and daemon video uploads have a final file budget of 30 MB per minute, with a 3 MB allowance for clips up to six seconds and a 90 MB total cap (1 MB = 1,000,000 bytes). Oversized renders try up to two bitrate-targeted encodes and stop before creating a block if the required bitrate falls below the quality floor (max of 400 kbps and 0.014 bpp/frame). A compatible single clip that already fits the composition and budget skips re-encoding.

```sh
arena-block render --plan ./plan.json --layout reading --output-dir ./previews
arena-block thread 'https://bsky.app/profile/example.com/post/first' --scope chain --output-dir ./drafts
```

`render` writes local image previews, either as reading pages at source scale or as a single wallpaper overview. `thread` writes a conversation draft with the source responses, Markdown, HTML and a coverage report. See [previews and drafts](docs/mosaic-thread-drafts.md).

## PDFs and web links

Save a PDF URL through `plan` or `publish`. The CLI checks the response type, including PDF URLs without a `.pdf` suffix. Are.na receives the PDF as content and the entered URL as its source.

```sh
arena-block plan 'https://example.com/paper.pdf' --source-url 'https://example.com/article' --json
arena-block publish 'https://example.com/paper.pdf' --title 'Paper title' --to your-channel
```

`--source-url` changes the source link while retaining the PDF or web link as content. The CLI tries the chosen source page for a title; `--title` keeps an explicit title. Update the receiver before publishing PDF plans or source overrides. After creation, the receiver checks the PDF attachment type and selected source URL.

## Text excerpts

A highlight URL (`#:~:text=...`) resolves to the complete selected passage and a native Text block with its source. Missing or ambiguous selections fail explicitly. Supply text manually when the page cannot be read:

```sh
arena-block plan 'https://example.com/article' --excerpt-file ./passage.md --title 'My excerpt' --json
arena-block publish 'https://example.com/article' --excerpt 'Exact supplied text.' --to your-channel --dry-run
```

Manual Markdown is preserved verbatim; `--excerpt-format plain` keeps punctuation literal. Source overrides, captured versions, resolution limits and the pending iOS integration are described in [text excerpts](docs/text-excerpts.md).

## Visibility ratio

```sh
arena-block ratio
arena-block ratio --json
```

`ratio` counts the account's channels as private, closed or public, and every block the account created as private, public or orphan, an orphan being a block in no channel. Block counts come from the visibility Are.na assigns each block, and the command only sends GET requests.

Are.na lists blocks through search, which can refuse pages deep into a large account; when a listing stops short, `ratio` reads it again newest first and reports any blocks it still couldn't reach. `--cached` takes the channel list from the daemon's saved channel index.

## Sources

| Provider | Supported input |
|---|---|
| x.com | Post permalinks, public articles and author threads, read through FxTwitter |
| Bluesky, [Delvetown](https://delve.town) | Post links or `at://` post URIs, read through public AppViews |
| Mastodon | Public HTTPS post permalinks, read through the instance's status API; a boost resolves to the original post |
| Reddit\* | Public posts and comments, read as JSON |
| LessWrong, Alignment Forum, EA Forum | Post and comment permalinks, read through each site's GraphQL API |
| Substack | Public Notes, free public articles, original media and article cards |
| TikTok, Instagram | Post, video and share permalinks, read through FxEmbed Atmosphere |
| SoundCloud | Public tracks and playlists, with track audio saved as an attachment |
| Threads | Public threads.com / threads.net post permalinks, captions, photos, videos, mixed carousels and author chains |
| LinkedIn | Public post permalinks with video; unsupported or incomplete post content returns an error |
| Hacker News, Lobsters | Story and comment permalinks, read through public APIs |

A Substack Note gets the title **Note by @handle**, and each quoted Note keeps its own author. Article previews and excerpts carry labels separating them from the Note's text. See [Substack captures](docs/substack-notes.md), [support and limits](docs/substack-parity.md) and [source checks](docs/substack-contract-checks.md).

\* Reddit capture is unreliable: Reddit refuses many unauthenticated reads, and the CLI stops on HTTP 401, 403, 429 or 503. Reddit records saved by earlier versions still open. See [Reddit source access](docs/reddit-source-access.md).

An Instagram Reel gets the title **Reel by @handle**, and other Instagram posts get **Post by @handle**. TikTok and Instagram carousels keep their source order; their media URLs expire after a while, and planning again fetches fresh ones.

Forum Magnum Quick Takes and Shortform entries resolve from their comment permalinks, since a Shortform container page holds no text of its own; GreaterWrong links resolve through LessWrong. Hacker News and Lobsters links resolve to the selected story or comment. A story keeps its submission text, submitted link and submitter attribution, without the discussion. Comment parent depth remains separate from thread expansion.

## Text and media

The CLI composes posts in the order given, taking the block's text and author labels from them. `--extra` adds media from another post without its text. A plan holds up to 20 listed links, or up to 32 posts from an expanded thread.

By default the CLI reads only the listed posts. `-t` adds the surrounding thread or author chain, as far as the site's returned replies reach; the iOS editor turns thread import on for new single-post captures and keeps the choice. See [CLI thread options](docs/cli-thread-options.md).

`--media auto` selects media from the listed posts, leaving media inside quoted posts unselected. `--media all` selects every attachment from listed posts, thread posts and `--extra` sources, and `images`, `video` and `audio` filter that set; a reference such as `--media 1.2` selects a single item, including one from a quoted post. See [CLI media choices](docs/cli-media-options.md).

Several images become a JPEG mosaic, and several videos an MP4 mosaic, with `--frame` and `--audio` picking poster frames and the soundtrack. New mosaics balance uneven tile areas with a modest preference for moving video. Choose Balanced, Source order or Compact in the editors, or use `--mosaic-layout`; see [media choices](docs/cli-media-options.md).

The CLI and native capture resolve public SoundCloud share links through at most three manual HTTPS HEAD requests within ten seconds, validating each destination. Browser capture requires the expanded public track or playlist URL.

The CLI saves a SoundCloud track as an audio attachment, using the artist's original file when offered. For other tracks, yt-dlp and FFmpeg convert the public stream to MP3, and `--media none` saves the track URL alone. A playlist block lists its tracks in order, with the playlist artwork.

Threads capture reads the public page without login or session cookies. Share tracking is removed. With `-t`, a single selected Threads post expands its verified same-author ancestor path and explicit author continuation, preserving a selected reply’s branch rather than gathering siblings or other people’s replies. Missing, paginated, changed or over-20-post author paths stop with an error. Private or unavailable posts and unsupported attachment types are not captured. Media links may expire; plan again before saving.

LinkedIn video capture requires matching public post and video identities, author, caption, video and poster. It stops on denied or incomplete pages. Other LinkedIn post types are not yet supported; the iOS original-link choice saves only the URL. Media links can expire, so resolve again before saving.

The iOS app gets SoundCloud audio as MP3 from an arena-block media service, configured in Settings with its HTTPS address and access token; it checks the file before uploading it to Are.na, and the Share extension uses the same settings. Without the service, text-only capture saves the track URL. Substack article audio uploads as the original file, in a block of its own.

`--quote-author-link source` links each quoted author to the quoted post, and `plain` shows the name alone. See [quote options](docs/cli-quote-options.md) and [quoted author links](docs/quoted-author-links.md).

Each plan keeps the source URLs, authors, dates and original records, with fetch notes kept apart from the block text. Bluesky and Delvetown links and mentions come from the post's facets, checked against its text; for an x.com article, the article goes in the block text and the post text in the description. When a source lacks data the block needs, the CLI stops with an error.

## Saving and recovery

Before creating a block, the client checks channel access and records the save's UUID and plan; afterward, it reads back the block and its channel placements. When a create response gets lost, the client marks the attempt as uncertain and holds off on creating another block.

Commands for existing saves:

- `save-status` reads a save by UUID
- `status` and `inspect` read a receipt
- `attempt` reads an uncertain attempt
- `retry-save` and `resume` continue a save from its stored plan
- `cancel-save` stops further work, leaving finished blocks and placements in Are.na

A [default channel](config.default-channel.example.json) receives saves that name no channel, or joins every save. See [routing and saved input](docs/default-channel-provenance.md).

The daemon keeps its state in `$XDG_DATA_HOME/arena-block` or `~/.local/share/arena-block`, and reads credentials from a private configuration file or environment variables.

```sh
ARENA_BLOCK_HOST=127.0.0.1 ARENA_BLOCK_PORT=8790 bun run src/cli.ts serve
```

The local channel picker, MCP server and browser helper all go through the daemon, checking its capabilities before accepting a plan.

## Development

```sh
bun run typecheck
bun run extension:typecheck
bun test
```

[Development](docs/development.md) covers dependencies, Nix packaging and native checks; [UI development](docs/design.md) covers editors and fixtures, and [Capture storage](docs/capture-storage.md) covers how the iOS app stores data.
