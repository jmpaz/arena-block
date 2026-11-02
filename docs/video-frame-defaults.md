# Video and Frame choices

Duration sets the default video representation. New captures default to Video up to 1500 seconds (25 minutes), inclusive. Above 1500 seconds, captures with an available poster default to Frame, and Video remains selectable. Sources without a poster default to Video. Explicit Video and Frame selections override the duration default. Frame saves a still image without motion or sound.

In iOS, each video exposes a Video / Frame picker. Settings offers 1, 2, 5, 10, and 25 minute thresholds, defaulting to 25 minutes. Saved drafts, queued submissions, and reopened previews keep their chosen representation.

```sh
arena-block plan 'https://www.tiktok.com/@example/video/1234567890' --json
arena-block plan URL --video 1.1 --json
arena-block plan URL --frame 1.1 --json
arena-block plan URL --video-frame-threshold 1500 --video 1.1 --json
```

`--video` keeps moving video for the specified refs. `--frame` selects observed poster frames. A ref may appear in one flag or the other, not both. Media inclusion stays separate under the existing media flags. The serialized policy stores `videoMotion` alongside `videoFrames` and `videoFrameThresholdSeconds` (default 1500, range 1 to 86400).

The `video-representation-v2` capability guards planning and explicit choices across CLI and receiver helpers. Existing serialized plans remain readable. Download, inspection, and export errors fail the save rather than downgrading a selected video to a frame.

Processing resource limits:
- Native source files: 500 MiB max.
- CLI video inputs: 750 MiB max per source and aggregate, 1 GiB max total staging.
- Video output: 250 MiB attachment limit (CLI/daemon web playback budget caps final uploads at 30 MB/min up to 90 MB).
- Frame rate: 60 fps max.

CLI encoding reserves 192 kbps for audio and checks output bitrate against the size budget. Native export verifies final duration and audio tracks after encoding.
