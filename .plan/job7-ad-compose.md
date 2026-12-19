# Job 7 — 广告真正合成进成片（中段广告）

## 用户原话

> 我看广告没有合成进去

## 我实测的证据（这是根因，先看懂再改）

用你现在的设置（`ad_pos=mid`、文案「找个AI学外语扮演角色就去找个AI朋友APP」）出了一版片，
在 45% 位置抽帧看到：**广告文字确实画上去了，但它是右上角一行小字，直接压在你的解说字幕上，
而且右端超出画面被切掉（「APP」只剩一半）**，所以看起来就像「没有广告」。

现成代码的三个毛病（`server.js`）：

1. `composeJob` 里 `if (useAd && adPos !== 'mid')` —— **中段广告根本不生成广告卡**，
   `mid` 走的是 `drawtext` 在右上角叠字（第 1187–1199 行），不是广告。
2. 那个 `drawtext` 位置是 `x=w-text_w-24:y=24`，**和顶部字幕同一区域**，必然压字。
3. 文案不换行、字号固定 `H/26`，长文案直接y溢出画面右边（`text_w` 超出 `w`）。

## 要改成什么样

- `head` / `tail`：保持现在的「真插一段广告卡」不动。
- `mid`：改成**真正的整屏广告卡覆盖**——在第 45% 处开始，整屏显示广告卡 8 秒，
  文案自动换行、居中、不出界、不压字幕（广告卡是不透明的，盖在字幕上面）。
  **不改视频总时长**（不切时间轴），这样字幕、配音、进度全部不用重算。

## 具体改动（都在 `C:\Users\Administrator\Desktop\视频剪影解说\server.js`）

### A. 文案自动换行（新增函数，放在 `makeAdCard` 之前）

```js
/* 广告文案自动换行：drawtext 不会自己折行，长文案会直接冲出画面右边。
 * 按「中文字宽 ≈ 1 个字号的像素」估算每行能放几个字，再优先在标点处断。
 */
function wrapAdLines(text, w) {
  const fontSize = Math.max(24, Math.round(w / 26))
  const perLine = Math.max(6, Math.floor((w * 0.78) / fontSize))
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return []
  const out = []
  let buf = ''
  for (const ch of s) {
    buf += ch
    const cut = /[。！？；，、,.!?;:]/.test(ch)
    if (buf.length >= perLine || (cut && buf.length >= perLine * 0.6)) {
      out.push(buf)
      buf = ''
    }
  }
  if (buf) out.push(buf)
  if (out.length > 4) {
    const kept = out.slice(0, 4)
    kept[3] = kept[3].slice(0, Math.max(1, perLine - 1)) + '…'
    return kept
  }
  return out
}
```

### B. `makeAdCard` 用 textfile（多行），不要再用单行 text

`drawtext` 的 `text=` 里塞换行转义很脆；改成把多行写进一个 txt 文件，用 `textfile=`。
（`ffEsc` 已经能把 Windows 路径转成滤镜可用形式，直接用它。）

```js
async function makeAdCard(text, seconds, w, h, fps, outFile) {
  const fontFile = 'C\\:/Windows/Fonts/msyh.ttc'
  const fontSize = Math.max(24, Math.round(w / 26))
  const lines = wrapAdLines(text, w)
  const txtFile = outFile.replace(/\.mp4$/i, '.txt')
  // drawtext 的 textfile 按行渲染，天然支持多行
  fs.writeFileSync(txtFile, lines.join('\n'), 'utf8')
  const args = [
    '-y',
    '-f', 'lavfi', '-i', `color=c=0x0f1115:s=${w}x${h}:r=${fps}:d=${seconds}`,
    '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo',
    '-vf',
    `drawtext=fontfile='${fontFile}':textfile='${ffEsc(txtFile)}':fontsize=${fontSize}:fontcolor=0xffffff:line_spacing=${Math.round(fontSize * 0.5)}:x=(w-text_w)/2:y=(h-text_h)/2`,
    '-t', String(seconds),
    '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '24', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '96k', '-ar', '44100', '-ac', '2',
    outFile,
  ]
  const r = await run(FF.ffmpeg, args, { timeout: 180000 })
  if (r.code !== 0) throw new Error('生成广告卡失败：' + (r.err || '').slice(-300))
  return outFile
}
```

### C. 中段也生成广告卡

`composeJob` 里这一行：

```js
if (useAd && adPos !== 'mid') {
```
改成

```js
if (useAd) {
```

（head/tail/mid 都生成卡，mid 的卡用来整屏覆盖。）

### D. 拼接那段要排除 mid

现在是 `if (adCard) { ... concat ... }`，mid 不该 concat，改成：

```js
if (adCard && adPos !== 'mid') {
```

### E. 删掉旧的 mid drawtext，换成整屏覆盖

把第 1186–1199 行整块（`// 中段广告：在 45% 处起叠一条角标` 那一段）替换为：

```js
  /* 中段广告：整屏卡片覆盖 adSec 秒，不改时间轴。
   * 必须 repeatlast=0 + eof_action=pass：默认 repeatlast=1 会把广告最后一帧
   * 一直重复到片尾，整部片子就都被广告盖住了。
   */
  if (useAd && adPos === 'mid' && adCard) {
    const from = Math.max(1, Math.round((total + headShift) * 0.45))
    const adpTag = tag()
    const ovTag = tag()
    filters.push(
      `[${adIdx}:v]scale=${W}:${H},setsar=1,fps=${fps},setpts=PTS-STARTPTS+${from}/TB[${adpTag}]`
    )
    filters.push(`[${cur}][${adpTag}]overlay=eof_action=pass:repeatlast=0[${ovTag}]`)
    cur = ovTag
  }
```

注意：这一段的位置必须在**字幕滤镜之后**（现在它就在 `assName` 那段之后，保持这个顺序），
这样广告卡才会盖住字幕，出现「广告期间没有解说字幕」的正确效果。

### F. 清理中间文件

合成成功后删 `s_*.ass`/`s_*.srt` 那段（大约 1295 行「广告卡这种中间产物，合成完就删」），
把 `ad_*.txt` 也一起删掉。

## 自测要求

你的 shell 工具之前时好时坏。能跑就跑，跑不了就如实说。

跑得动的话，用最短路径验证（不需要走完整 App）：

```
# 120 秒片段 + 中段广告，不带配音，最快
curl -s --noproxy '*' -X POST -H "Content-Type: application/json" \
  -d '{"uploadName":"<uploads 里某个 mp4>","clip":{"start":0,"end":120},"ad":{"pos":"mid","text":"找个AI学外语扮演角色就去找个AI朋友APP"},"outName":"_adtest.mp4"}' \
  http://127.0.0.1:8787/api/compose
```
然后等任务跑完，`ffmpeg -ss 54 -i out/_adtest.mp4 -frames:v 1 out/_adtest.png` 抽 45% 处的帧，
确认：整屏是广告卡、文案换行居中完整、没有被切边、看不到下面的字幕。

**验收由我来跑，你只要保证代码逻辑对、语法过 `node --check server.js`。**

## 回帖要求

- 改了哪几处（函数名 + 行号）
- `node --check server.js` 过没过
- 有没有真的跑过 curl 自测，没跑就说没跑
