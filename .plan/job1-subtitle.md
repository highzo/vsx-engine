# 任务单 1：把烧进成片的讲解字幕改成「顶部一行小字」

**唯一允许修改的文件**：`C:\Users\Administrator\Desktop\视频剪影解说\server.js`
不要改 `视频剪影解说-App` 里的任何文件，不要动 `server.js.bak-*`，不要新建文件（本说明书除外）。

## 现象（已由验收方实测确认）

成片里讲解字幕是**画面正中、两行、字号很大**，把影视画面挡住一大半。
用户要求：字幕改成**画面上方一小行小字**，像纪录片旁白那样贴在顶部，不要遮挡主体画面。

实测截图情况：1280×720 的原片，烧出来的字幕字高约 50px，横跨画面宽度的 80%，
每句被自动折成两行，垂直位置在画面偏下（画面中线以下）。

## 根因（已定位，不用再查）

两处：

1. `writeSrt()`（约 575~598 行）把 `c.lines` 数组用 `join('')` 拼成**一整句长文本**写进一条 cue。
   一条 cue 动辄 30~45 个汉字，libass 在画面宽度内放不下就自动折成两行。

2. `composeJob()` 里的 subtitles 样式（约 782~793 行）：
   ```js
   const style =
     "force_style='FontName=Microsoft YaHei,FontSize=" +
     Math.max(16, Math.round(H / 22)) +
     ",PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=2,Shadow=0,MarginV=" +
     Math.max(16, Math.round(H / 16)) +
     "'"
   ```
   - `FontSize = H/22`：720p 就是 33px，实际渲染出来更大
   - 没有 `Alignment`，默认是 **2 = 底部居中**
   - `MarginV = H/16` 是底部边距，不是顶部

## 要改成什么样

### 改 1：`writeSrt()` 里把长句切成小段，保证每条 cue 只占一行

- 新增常量 `const MAX_CUE_CHARS = 20`（一行最多 20 个汉字，720p 下约 320px 宽，只占画面 1/4，绝对一行放得下）
- 对每条 cue 的文本，如果长度 > `MAX_CUE_CHARS`：
  - 优先按标点切：`。！？；，、,.!?;:` 之后断开
  - 切出来的碎片再拼，拼到不超过 `MAX_CUE_CHARS` 就成一条新 cue
  - 如果单个碎片本身就超长（没有标点的长句），就**硬切**成每段 20 字
- 时间分配：一条原始 cue 的 `[a, b]` 区间，按每段字符数占比平分给切出来的若干条
  - 例：一条 6 秒的 cue 有 40 个字，切成 20+20，两条各占 3 秒
  - 保证时间连续、不重叠、不留空
- 原 cue 没超长就保持原样，不动时间

### 改 2：`composeJob()` 的 force_style 改成顶部小字

```js
const subSize = Math.max(14, Math.round(H / 44))   // 720p → 16px，1080p → 25px
const subMargin = Math.max(10, Math.round(H / 32)) // 720p → 22px，离画面顶部的距离
const style =
  "force_style='FontName=Microsoft YaHei,FontSize=" + subSize +
  ",PrimaryColour=&H00FFFFFF,OutlineColour=&H00000000,BorderStyle=1,Outline=1.6,Shadow=0" +
  ",Alignment=8,MarginV=" + subMargin + "'"
```

关键点，逐条对照，别漏：
- `Alignment=8` —— ASS 的顶部居中（numpad 布局：7/8/9 是上排，8 是正上方）
- `FontSize` 用 `H / 44`，比现在的 `H / 22` 小一半
- `MarginV` 是「离顶部多远」，配合 `Alignment=8` 生效
- `Outline=1.6`（描边细一点，小字不需要粗描边）
- 不要加 `MarginL` / `MarginR`，让它自然居中

### 不要做的事

- 不要改字幕的对齐方式以外的任何画面逻辑（scale/pad/fps 那条 `baseChain` 一个字都别动）
- 不要改音频链（`atempo` / `amix` / `apad`）
- 不要在字幕上加底色块、不要加阴影、不要加渐入渐出
- 不要动广告卡（`makeAdCard`）和 `drawtext` 那段

## 改完必须自测（做不到就别交）

1. 语法：`node --check C:\Users\Administrator\Desktop\视频剪影解说\server.js`，必须无输出
2. 用现有真实素材出一小段，确认字幕在顶部、一行、字号小：
   ```
   cd C:\Users\Administrator\Desktop\视频剪影解说
   node -e "const w=require('fs');console.log('ok')"
   ```
   实际验收由验收方跑 ffmpeg 抽帧，你不用自己出片（出片很慢）。
3. 至少自查 `writeSrt` 的切分逻辑：拿一句 42 字的句子跑一遍，打印切出来几条、每条的起止时间和字数。
   贴出这个打印结果。

## 交付格式

改完后回一句话说明：改了哪两处、`writeSrt` 切分自测的打印结果、`node --check` 是否通过。
不要贴整段代码，不要写总结报告。
