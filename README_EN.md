# VSX Engine (Video Silhouette Narrator)

**A local engine for automatic video cutting, AI narration, voice-over and subtitle compositing.**

[中文](README.md) · UI repo: [vsx-app](https://github.com/highzo/vsx-app) · version v0.2.x

> This is the engine that does the work (backend). The phone / Windows UI lives in
> [vsx-app](https://github.com/highzo/vsx-app). This engine only exposes HTTP APIs; the UI uses it
> to upload videos, write scripts, synthesize voice, compose the final video and produce publishing assets.

A local editing engine: upload a video -> AI writes a timed narration script -> system voice-over ->
ffmpeg burns subtitles and composes the final video -> produces per-platform publishing material.
The engine only does the work; the UI is a separate project (uni-app: Windows desktop + Android).

---

## Running it

```
node server.js          # local machine only
```

Or double-click `run-lan.bat`: enables LAN mode (so your phone can connect), opens port 8787 in
the firewall, and launches the browser.

The console prints:

```
Local:    http://127.0.0.1:8787
Phone:    http://192.168.x.x:8787   token 123456
ffmpeg:   C:\...\ffmpeg.exe
```

`http://127.0.0.1:8787` in a console is a status panel (address, token, asset/output dirs). It is not the full UI.

Requirements: Node 20+ (needs `fetch`), ffmpeg/ffprobe on PATH or an absolute path, Windows system voices (Chinese pack).

---

## What this version fixed

All found by testing, not guessing:

| Problem | Symptom | Now |
|---|---|---|
| `/app.js` had no route | Page HTML opened but every button was dead | Static routes completed |
| `/out/` had no route | Final video download 404 | Added directory listing + Range requests |
| Compose command missing `-i` | ffmpeg always failed, no video ever | Rewrote compose with full input/filter/mapping |
| Subtitle timecode `00:03` | libass rejected the whole SRT ("Unable to open xxx.srt", looks like a missing file) | Changed to `00:00:03,000` |
| Voice "succeeded" but saved an HTML page | A 15,127-byte webpage stored as mp3, exploded at compose | ffprobe validates duration; failure raises an error |
| Model URL `api.agnes.ai` | Domain doesn't exist, script writing always failed | Changed to `apihub.agnes-ai.com/v1` |
| Upload returned before probe | Duration never available, timeline treated as 0s | Upload probes synchronously before returning |

There was also a subtle subtitle offset: a 3-second intro ad shifted subtitles by 3s, but applying
the subtitle filter *before* concatenation made the filter see the original timeline (0-6s), so the
text appeared 3s late. The order had to become "normalize size -> join ad card -> burn subtitles ->
overlay corner mark". This bug never errors — it just silently renders wrong.

---

## Subtitles: one small line at the top (v0.2.3)

The old subtitles were **centered, two lines, huge**, covering half the picture. Changed to a
documentary-style single small line pinned to the top.

Two implementation choices worth knowing:

1. **No SRT — output ASS directly.** Passing `force_style='...Alignment=8...'` to the `subtitles`
   filter does **not** work with this ffmpeg build for SRT input — subtitles still land around 49%
   height (measured). Writing an `.ass` file with the style in `[V4+ Styles]` puts them exactly at
   the top on the same machine and ffmpeg.
2. **Max 32 characters per line.** Font size is `max(16, H/26)` (720p->28, 1080p->42); 1280px fits
   about 33 Chinese characters. Longer lines split at punctuation into multiple cues with time
   divided by character count; no punctuation means a hard cut. Each cue lasts at least 0.5s.

ASS timecodes are `0:00:03.50` (centiseconds, dot separator, no zero-padded hour) — different from
SRT's `00:00:03,500`. Get it wrong and libass rejects the **entire** file, reporting "Unable to
open xxx.ass" as if the file were missing.

`writeSrt()` is kept (other callers may still use it); the compose path uses `writeAss()`.

---

## API

All on `127.0.0.1:8787`. Except `/api/health`, `/out/`, `/uploads/`, `/frames/`, `/voice/`,
non-local requests need `X-VSX: <6-digit token>`.

| Method | Path | Description |
|---|---|---|
| GET | `/api/health` | Health check `{app:"VSX", platform, ffmpeg}` |
| GET | `/api/app/info` | Version, port, LAN address, token, engine dir |
| GET/POST | `/api/settings` | Model base/model/key, ad slot, voice engine |
| GET | `/api/keys` | Model key pool (masked + status), auto rotation |
| POST | `/api/keys` | Add/update a key `{id?, name, base, model, key}` |
| POST | `/api/keys/remove` | Remove a key `{id}` |
| POST | `/api/keys/test` | Test a key `{id}` or `{base, model, key}` |
| GET | `/api/motion?name=` | Detect whether a clip is basically static (cover/text material) |
| POST | `/api/probe_key` | Try a key, returns latency and model reply |
| GET | `/api/videos` | Asset library (with duration/resolution cache) |
| POST | `/upload` | Upload video (multipart or raw binary), returns duration |
| GET | `/api/cover?file=&t=` | Extract a frame as cover |
| POST | `/api/script` | Write narration, **server parses JSON into scenes** |
| GET | `/api/voices` | System voices + 3 pitch variants of the Chinese female voice |
| POST | `/api/tts` | Voice-over, returns mp3 + real duration |
| POST | `/api/compose` | Submit compose, immediately returns a job id (async) |
| GET | `/api/job/<id>` | Progress `{state, pct, msg, out, size, seconds}` |
| POST | `/api/publish/plan` | Build titles/copy/tags per platform |

Pass `scenes` as `[{start, end, lines:[...]}]`, seconds.

`/api/compose` has an optional `motion` field: `'none'` (default) or `'kenburns'` (slow push-in).
For static material — a cover image with a slow zoom simulates camera movement, otherwise the
video is "one picture with voice-over".

---

## Multi-key rotation (v0.2.1)

Previously one primary key did everything, falling back to `fallback` only on failure, with no
status tracking: the next request just hit the same dead key and wasted tens of seconds.

Now `data/settings.json` has a `keys` array, each entry:

```json
{ "id": "k_1a2b3c4d5e", "name": "Agnes primary",
  "base": "https://apihub.agnes-ai.com/v1", "model": "agnes-3.0-flash",
  "key": "sk-...", "enabled": true,
  "failCount": 0, "lastError": "", "lastUsedAt": 0, "cooldownUntil": 0 }
```

Rules:
1. **Pick by ascending `lastUsedAt`** (least recently used first) — real rotation, evens out usage
2. On failure: `failCount+1`, cooldown `min(10 min, 30s x failures)`, switch to next
3. On success: reset failure count, clear cooldown
4. All candidates cooling down -> **retry ignoring cooldown**, don't make the user wait
5. All dead -> throw with a per-key failure summary

Old `base` / `model` / `key` / `fallback` are still recognized; first read merges them into the pool.

Status (`lastUsedAt` / `cooldownUntil` / `failCount`) is persisted, merging only those four fields —
not overwriting the key list itself. Earlier a whole-snapshot write-back wiped keys the user had just added in settings.

**Reasoning-model gotcha**: `glm-4.5-air`, `deepseek-reasoner` etc. put the body in `reasoning_content`
with empty `content`. Treating empty content as failure used to kick good keys. Now it falls back to `reasoning_content`.

---

## Basically-static material (v0.2.2)

Lots of Bilibili videos (albums / soundtracks / song collections / podcasts) show a fixed cover with
only the track name changing. Narrating them yields "one picture being explained" — users think the
software broke.

`GET /api/motion?name=` uses ffmpeg's built-in `freezedetect` to measure frozen time across the clip:

- Configure `freeze_start` / `freeze_end` as ranges, **merge then union** (don't sum `freeze_duration` —
  continuous freezes get split into pieces and double-counted)
- `ratio = total frozen / duration`, `static = ratio >= 0.6`
- Cached 10 minutes by `filename + size + mtime` (a 49-minute clip takes a minute to scan)

A real test on a "Xiao Ao Jiang Hu" O.S.T: `dur=2941.7`, `freezeTotal=2939.7`, `ratio=0.999`,
`static=true` — the picture was frozen 99.9% of the time. Not a compose bug; the material has no motion.

The UI calls this after selecting a video and, when `static` is true, warns "one picture being
narrated" and auto-enables slow push-in.

---

## Layout

```
server.js      engine itself (single file, no third-party deps)
public/        status panel
uploads/       uploaded originals (runtime)
voice/         voice mp3, srt subtitles (runtime)
out/           composed videos (runtime)
frames/        extracted cover frames (runtime)
data/          settings.json, app_token.txt (runtime, 6-digit token)
run-lan.bat    LAN-mode launcher
```

---

## Known limitations (no sugar-coating)

- **System voices only**: Edge online voices are protected by Microsoft's `Sec-MS-GEC` check; all
  three local handshakes got 403. This machine has one Chinese female voice ("Huihui"); the three
  variants are pitch shifts — essentially one person's voice three ways.
- **Text-only ads**: intro/outro are full-screen text cards (3s / 5s), mid-roll is an 8s top-right
  overlay. Image/video ad material is not implemented.
- **One-click publishing is impossible**: Douyin / Xiaohongshu / Kuaishou / WeChat Channels / TikTok
  don't offer open-platform credentials to individuals. The tool only produces "title + copy + video".
- **Composing is single-threaded**: clicking compose again during a job queues it; no concurrency scheduler.
- Subtitle style is fixed (Microsoft YaHei, white with black outline, bottom-center); no per-segment adjustment.

---

## Self-check

```
curl http://127.0.0.1:8787/api/health
curl http://127.0.0.1:8787/api/videos
```

Compose a test clip:

```
ffmpeg -y -f lavfi -i "testsrc=size=640x360:rate=25:duration=6" -f lavfi -i "sine=frequency=440:duration=6" \
  -c:v libx264 -preset ultrafast -c:a aac -shortest t.mp4
curl -X POST http://127.0.0.1:8787/upload -F "file=@t.mp4"
curl -X POST http://127.0.0.1:8787/api/compose -H "Content-Type: application/json" \
  -d '{"uploadName":"t.mp4","mp3Name":"","scenes":[{"start":0,"end":3,"lines":["First line"]}],"ad":{"pos":"head","text":"Sponsored by X"}}'
```

---

## License

MIT — see [LICENSE](LICENSE). Requires ffmpeg/ffprobe installed separately; no models or API keys are included.
