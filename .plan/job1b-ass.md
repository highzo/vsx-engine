# 任务单 1B：字幕改用 ASS 格式（force_style 的 Alignment 实测无效）

**唯一允许修改的文件**：`C:\Users\Administrator\Desktop\视频剪影解说\server.js`
不要改 `视频剪影解说-App`，不要动 `data/`，不要新建文件。

## 上一轮做对了什么，还差什么

你把 `force_style` 加了 `Alignment=8`，字幕确实从「两行大字」变成「一行」，但**位置仍在画面中部（约 49% 高度），不在顶部**。

验收方已实测确认原因：这个 ffmpeg 版本的 `subtitles` 滤镜里，`force_style` 的 `Alignment` 对 SRT 输入**不生效**（libass 按 SRT 默认底部位置排版，MarginV 也不按预期当顶部边距用）。

验收方也实测了正确做法：**不用 SRT，直接输出 ASS 文件**，样式写在 `[V4+ Styles]` 里，同一台机器、同一个 ffmpeg，字幕准确落在顶部一行小字。截图对比已确认。

## 要改成什么样

### 1. 新增 `writeAss()`（放在 `writeSrt()` 后面，`writeSrt` 保留别删）

签名：`function writeAss(cues, fname, shiftSec, baseSec, win, W, H)`

要注意：现在 `writeSrt` 是靠 `arguments[4]` 拿 `win` 的，这个取巧写法很脆。新函数**显式传 `win`**，5 个参数都写明。

生成内容（严格照这个格式，一个字段都别改）：

```
[Script Info]
ScriptType: v4.00+
PlayResX: <W>
PlayResY: <H>
WrapStyle: 2
ScaledBorderAndShadow: yes

[V4+ Styles]
Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding
Style: Top,Microsoft YaHei,<字号>,&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,1.6,0,8,40,40,<上边距>,1

[Events]
Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text
Dialogue: 0,0:00:00.00,0:00:03.50,Top,,0,0,0,,这句解说词
```

其中：
- `<字号>` = `Math.max(16, Math.round(H / 26))`（720p → 28，1080p → 42）
- `<上边距>` = `Math.max(12, Math.round(H / 28))`（720p → 26，1080p → 39）
- `Alignment` 固定 `8`（ASS 的顶部居中），`MarginV` 就是离顶部的距离
- `PlayResX/PlayResY` 必须是**成片实际的宽高**（就是 `composeJob` 里的 `W` / `H`）

### 2. 时间格式是 ASS 的，别沿用 SRT 的

这是最容易错的地方，单独说：

- SRT：`00:00:03,500` —— 毫秒 3 位，**逗号**分隔
- ASS：`0:00:03.50` —— 厘秒 2 位，**点号**分隔，小时**不补零**

所以要写一个 `assTime(sec)`：
```js
function assTime(sec) {
  const t = Math.max(0, Number(sec) || 0)
  const h = Math.floor(t / 3600)
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, '0')
  const s = String(Math.floor(t % 60)).padStart(2, '0')
  // 厘秒要防进位：59.996 秒不能变成 ...59.100
  let cs = Math.round((t - Math.floor(t)) * 100)
  if (cs >= 100) cs = 99
  return `${h}:${m}:${s}.${String(cs).padStart(2, '0')}`
}
```
时间码不合法 libass 会拒绝**整份文件**，报错却是「Unable to open xxx.ass」，看着像找不到文件。

### 3. 每行字数放宽到 32

字号从 `H/22` 降到 `H/26` 之后，一行能放更多字。实测 720p、字号 28 的微软雅黑，1280 宽能放 33 个汉字一行。

把切分阈值从 20 改成 **32**（常量名 `MAX_CUE_CHARS = 32`），这样一句话基本不用切，减少碎句。

切分逻辑保留你上一轮写的（按标点拆 + 合并 + 硬切），只改阈值。

### 4. 顺手修一个时长 bug

你上一轮的时间分配里：
```js
const dur = i === finalSegs.length - 1 ? b - t : Math.round((span * segChars[i]) / totalSegChars)
```
`Math.round` 在短句上会算出 `0`，产生「0 秒时长」的字幕条（有些播放器直接不显示，有些会闪）。
改成：
```js
const raw = i === finalSegs.length - 1 ? b - t : (span * segChars[i]) / totalSegChars
const dur = Math.max(0.5, raw)   // 每条至少显示 0.5 秒
```
最后一条仍然用 `b - t` 收尾，保证整段结束时间精确对齐 `b`。

### 5. `composeJob()` 里换成 ASS

```js
// 原来是 srtName，改成 assName
let assName = ''
if (cues.length) {
  assName = 's_' + Date.now() + '.ass'
  if (clip) writeAss(cues, assName, headShift, clipStart, clipDur, W, H)
  else writeAss(cues, assName, headShift, 0, 0, W, H)
}
```
滤镜那一段：
```js
if (assName) {
  const subTag = tag()
  filters.push(`[${cur}]subtitles=${assName}[${subTag}]`)
  cur = subTag
}
```
**不要**再传 `force_style`（样式已经写进 ASS 文件里了；再传 force_style 有覆盖风险，且实测 Alignment 无效）。

注意 `cwd: VOICE` 保持不变（ASS 文件和以前的 SRT 一样写在 `VOICE` 目录，用裸文件名），否则 Windows 路径转义会炸。

### 6. 文本转义

ASS 的 `Text` 字段里 `{` 和 `}` 是标签定界符，出现会被当成渐变/定位标签吞掉。写进 Dialogue 前要：
- `{` → `｛`（全角），`}` → `｝`（全角）
- 换行本来就被 `join('')` 拍平了，不用管
- 不要做其它 HTML 式转义

## 不要做的事

- 不要删 `writeSrt`（别的地方可能还在调）
- 不要动 `baseChain`（scale/pad/setsar/fps）、音频链、广告卡、`drawtext` 角标
- 不要在 ASS 里加淡入淡出、阴影、旋转、逐字动画 —— 只要「顶部一行小字」
- 不要把字号写成固定的 28（1080p 的片子会显得太小），必须按 `H` 算

## 改完必须自测（做不到就别交）

1. `node --check C:\Users\Administrator\Desktop\视频剪影解说\server.js` 无输出
2. 用真 ffmpeg **实烧一小段**，确认字幕在顶部。这一条是硬要求，上一轮就是因为没实烧才漏了位置问题。

   引擎的 `voice/` 目录下已经有一个能用的 ASS 参考样例，验收方实测通过的参数在这：
   ```
   Fontname=Microsoft YaHei, Fontsize=26, Alignment=8, MarginL/R=40, MarginV=26,
   PlayResX=1280, PlayResY=720, Outline=1.6, Shadow=0
   ```
   自测步骤（照抄能跑）：
   ```
   cd C:\Users\Administrator\Desktop\视频剪影解说
   ffmpeg -y -ss 0 -t 6 -i "uploads\t.mp4" -vf "subtitles=<你生成的ass文件名>" -c:v libx264 -preset ultrafast -crf 23 -an out\_subtest.mp4
   ffmpeg -y -ss 2 -i out\_subtest.mp4 -frames:v 1 out\_subtest.png
   ```
   （`subtitles=` 里只写裸文件名，并且 cwd 必须在 ASS 所在的 `voice\` 目录，否则 Windows 盘符冒号会被当成滤镜参数分隔符）
   然后确认 `out\_subtest.png` 的字幕在顶部。
3. 把你生成的 `.ass` 文件前 12 行贴出来。

## 交付格式

回四句话：`writeAss` 加在哪、`node --check` 结果、实烧截图里字幕在顶部还是中部、生成的 ASS 前 12 行。
不要贴整段代码。
