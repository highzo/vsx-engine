# 任务单 3A：识别「画面不动的素材」+ 给静态画面加缓慢推镜（引擎侧）

**唯一允许修改的文件**：`C:\Users\Administrator\Desktop\视频剪影解说\server.js`
不要改 `视频剪影解说-App`，不要动 `data/`，不要新建文件。

## 为什么要做这个（真实案例，验收方已实测）

用户下了一个 B 站视频《笑傲江湖》影视剧原声 O.S.T（49 分 01 秒，1280×720）。
他以为里面有影视剧画面，出片后抱怨：「生成的视频就是一张图片在讲解，没有原来视频画面」。

验收方抽帧比对，结论是：**原片本身就是一张固定封面图，只有右上角的曲目名文字在变**
（第 300 秒显示「2. 天地作合」，第 900 秒显示「4. 不在其中不流泪」）。
`composeJob` 的 `[0:v]` 链路没问题，画面确实是原片 —— 只是原片没有画面可给。

这类素材在 B 站非常多（专辑、原声带、歌曲合集、播客、讲座录音）。用户分辨不出来，
出了片才发现「怎么是张图在响」。应用必须自己认出来并且告诉用户，最好还能补救。

## 要做的两件事

### 一、`GET /api/motion?name=<uploadName>` —— 量一下这个片子画面动多少

**不要自己解码 PNG**（裸 Node 没有解码器）。直接用 ffmpeg 内置的 `freezedetect`，它能报出画面冻结的区间：

```js
const r = await run(FF.ffmpeg, [
  '-hide_banner', '-nostats',
  '-i', src,
  '-vf', 'freezedetect=n=0.003:d=2',
  '-map', '0:v', '-f', 'null', '-'
], { timeout: 180000 })
```

stderr 里会出现成对的区间（验收方已在这台机器上实测，输出长这样）：

```
[Parsed_freezedetect_0 @ ...] lavfi.freezedetect.freeze_start: 0
[Parsed_freezedetect_0 @ ...] lavfi.freezedetect.freeze_duration: 5
[Parsed_freezedetect_0 @ ...] lavfi.freezedetect.freeze_end: 5
[Parsed_freezedetect_0 @ ...] lavfi.freezedetect.freeze_start: 5
[Parsed_freezedetect_0 @ ...] lavfi.freezedetect.freeze_duration: 5
[Parsed_freezedetect_0 @ ...] lavfi.freezedetect.freeze_end: 10
```

**注意：不能把所有 `freeze_duration` 直接相加**。连续的冻结会被 ffmpeg 切成一段一段
（上面 0→5、5→10 其实是同一段连续冻结），累加遇到重叠区间就会算重。

正确做法：把 `freeze_start` / `freeze_end` 配成区间，**合并后求并集总长**：

```js
function freezeUnionSec(errText) {
  const segs = []
  let cur = null
  for (const line of String(errText).split(/\r?\n/)) {
    const m = line.match(/freezedetect\.(freeze_start|freeze_end|freeze_duration):\s*([\d.]+)/)
    if (!m) continue
    const v = Number(m[2]) || 0
    if (m[1] === 'freeze_start') cur = { a: v, b: v }
    else if (m[1] === 'freeze_end' && cur) { cur.b = v; segs.push(cur); cur = null }
  }
  if (cur) segs.push(cur)   // 片子结尾还在冻结，没有 end
  // 合并重叠/相邻区间
  segs.sort((x, y) => x.a - y.a)
  let total = 0, cs = null
  for (const s of segs) {
    if (!cs) { cs = { a: s.a, b: s.b }; continue }
    if (s.a <= cs.b + 0.5) cs.b = Math.max(cs.b, s.b)   // 容忍 0.5 秒缝隙
    else { total += cs.b - cs.a; cs = { a: s.a, b: s.b } }
  }
  if (cs) total += cs.b - cs.a
  return { total, segs: segs.length }
}
```

然后：
- `freezeTotal` = `freezeUnionSec().total`
- `ratio` = `freezeTotal / 时长`（时长用现成的 `probe()` 拿 `dur`）
- `static` = `ratio >= 0.6`（六成以上时间画面是冻的，就是「一张图在响」）

实测参考：那个 49 分钟的静态封面片，前 90 秒是**连续**冻结（区间首尾相接），合并后应约等于 90 秒。

返回：
```json
{ "ok": true, "name": "...", "dur": 2941.6, "freezeTotal": 2700.3,
  "ratio": 0.918, "static": true, "segments": 3,
  "advice": "这个片子画面基本不动（封面/文字型素材），出片会像「一张图在讲解」。建议换一个有实际画面的片子，或者打开「缓慢推镜」让它有点动感。" }
```

要求：
- `name` 是 `uploads` 里的文件名，要做**目录穿越校验**（复用项目里现成的处理方式，看别的 `path0` 接口怎么校验的，`path.basename` 至少要有）
- 找不到文件返回 404 `{ok:false,error:'找不到这个片子'}`
- ffmpeg 不可用返回 500（照现有 `FF.ok` 的写法）
- 结果按 `name + 文件大小 + 修改时间` 缓存 10 分钟，别每次点开都跑一遍 49 分钟的视频
  （实测这种长片 `freezedetect` 要跑十几秒到一分钟，不缓存体验很差）
- 解析 stderr 时注意：不同 ffmpeg 版本的字段名可能带 `lavfi.freezedetect.` 前缀，两种都要能匹配上

### 二、`composeJob` 支持 `body.motion === 'kenburns'` —— 静态图也能缓慢推近

用户抱怨「就是一张图片」，最直接的补救是给它加运镜：画面缓慢推近，看起来有呼吸感。

改 `baseChain` 那段（约 755~760 行）：

```js
const motion = body.motion === 'kenburns' ? 'kenburns' : 'none'
const baseParts = [
  `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease`,
  `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`,
  'setsar=1',
  `fps=${fps}`,
]
if (motion === 'kenburns') {
  // zoompan：从 1.0 缓慢推到 1.10，中心对齐。d=1 表示一帧进一帧出（不重复帧），
  // s 必须写死成成片尺寸，否则 zoompan 会吐原始尺寸，后面拼广告卡会尺寸不匹配。
  baseParts.push(
    `zoompan=z='min(zoom+0.00035,1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${fps}`
  )
}
const baseChain = baseParts.join(',')
```

注意事项（这几条错了会静默出问题）：
- `zoompan` 必须放在 `scale/pad/setsar/fps` **之后**，因为它按输入帧尺寸算 `iw/ih`
- `s=${W}x${H}` 不能省。省了 zoompan 会输出放大后的尺寸，后面 `concat` 拼片头广告会因尺寸不一致失败
- `fps=${fps}` 也要给，否则 zoompan 默认 25，和成片帧率不一致会变速
- 增量 `0.00035` 是「每秒推 0.00875 倍」的意思（25fps）。90 秒的片推到头 1.10，
  长片（3 分钟一节）推到 1.10 就停住不动了 —— 这是可接受的，总比不推强。
  **不要**为了「一直推」把上限设得很大，放大超过 1.15 画面会明显糊
- 只在 `motion === 'kenburns'` 时加，默认不加（`motion` 不传就是 `none`），
  否则所有片子的画质都会因为缩放掉一点
- **竖屏素材也要能用**：`W/H` 是从 `probe()` 来的实际值，不要写死 16:9

## 不要做的事

- 不要改音频链（`atempo` / `amix` / `apad`）
- 不要改字幕相关（有人同时在改 ASS，你不要碰 `writeSrt` / `writeAss` / `subtitles` 那段）
- 不要给 `drawtext` 中段广告加运镜
- 不要在 `/api/motion` 里用 `-t` 截片段（要全片量才准；但要缓存）

## 改完必须自测（做不到就别交）

1. `node --check C:\Users\Administrator\Desktop\视频剪影解说\server.js` 无输出
2. 起临时实例测检测接口（别抢 8787，验收方在用）：
   ```
   cd C:\Users\Administrator\Desktop\视频剪影解说
   PORT=8898 node server.js
   curl "http://127.0.0.1:8898/api/motion?name=t.mp4"
   ```
   `uploads\t.mp4` 是 6 秒的普通视频，`static` 应该是 `false`
3. 用真实静态素材验一次：
   ```
   curl "http://127.0.0.1:8898/api/motion?name=find-1794210722611-【影视剧原声】《笑傲江湖》影视原声O.S.T（央视版）.mp4"
   ```
   这个 49 分钟的片子，`static` 必须是 **true**，`ratio` 应该接近 1。
   （URL 里有中文和括号，记得 urlencode；直接 curl 用 `--data-urlencode` 不行，GET 用 `curl -G --data-urlencode "name=..."`）
4. 实测运镜确实产出了不同的画面：
   ```
   ffmpeg -y -ss 0 -t 6 -i uploads\t.mp4 -vf "scale=640:360,pad=640:360:(ow-iw)/2:(oh-ih)/2,setsar=1,fps=25,zoompan=z='min(zoom+0.00035,1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=640x360:fps=25" -c:v libx264 -preset ultrafast -crf 23 -an out\_kb.mp4
   ```
   命令能跑完不报错即可，并贴出 `out\_kb.mp4` 的大小。

## 交付格式

回四句话：`/api/motion` 对 `t.mp4` 的返回、对那个 49 分钟静态片的返回（`static` 和 `ratio` 的值）、`node --check` 结果、运镜测试片是否生成成功。
不要贴整段代码。
