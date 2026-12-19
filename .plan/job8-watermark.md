# Job 8 — 去掉下载素材里烧死的平台水印

## 用户原话

> 就是下载来自哪里水印应该取消，应该给他取消掉

## 我实测的事实（先看懂，别重新设计）

抽帧看了 `uploads/find-1794272734597-【人在囧途（下）】终于更新啦！来看看吧！.mp4`（1920×974）：

- **左上角**「爱森公寓楼主 bilibili」水印：包围盒 `x 32–372, y 32–85`
- **右上角**点赞/投币/收藏三个圆按钮：包围盒 `x 1642–1882, y 30–73`
- **最底部**一条绿色进度条：`y 972–973`（很薄）

这不是 B 站给文件加的标记，是**上传者拿手机录屏**录下来的，水印和按钮都是画面像素的一部分，
拿不到「干净版」。唯一可靠办法是**把这几个边条裁掉**，再把画面放大回原来的尺寸。

方法已验证可行：抽 3 帧、找「三帧都近白」的像素（水印是半透明白字，背景在变而字一直在），
按行统计就能定位到上面这些带。

## 要做的改动（只改 `C:\Users\Administrator\Desktop\视频剪影解说\server.js`）

### A. 新增检测函数（放在 `probe()` 附近，或 `composeJob` 之前）

```js
/* 检测「录屏烧进画面」的平台 UI（UP 名 + logo、点赞按钮、底部进度条）。
 * 这些是像素，不是元数据，去不掉，只能裁边。
 * 做法：抽 3 帧降到 480 宽，找三帧都「近白」的像素 —— 半透明白色水印会一直亮，
 * 而动着的背景不会三帧都近白。再按行统计，找出顶部/底部连续的水印带。
 */
async function detectUiBands(src, dur) {
  const TMPD = path.join(TMP, 'band_' + Date.now())
  try {
    fs.mkdirSync(TMPD, { recursive: true })
    const times = [dur * 0.1, dur * 0.45, dur * 0.8].map((t) => Math.max(0.5, t))
    const files = []
    for (let i = 0; i < times.length; i++) {
      const f = path.join(TMPD, 'f' + i + '.raw')
      const r = await run(
        FF.ffmpeg,
        ['-y', '-v', 'error', '-ss', String(times[i]), '-i', src, '-frames:v', '1',
          '-vf', 'scale=480:-2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', f],
        { timeout: 60000 }
      )
      if (r.code !== 0) return { top: 0, bottom: 0 }
      files.push(f)
    }
    const bufs = files.map((f) => fs.readFileSync(f))
    const perRow = 480 * 3
    const rows = Math.floor(bufs[0].length / perRow)
    if (!rows) return { top: 0, bottom: 0 }

    const isWhite = (b, i) => {
      const o = i * 3
      const r = b[o], g = b[o + 1], bl = b[o + 2]
      const lum = 0.299 * r + 0.587 * g + 0.114 * bl
      return lum > 195 && Math.abs(r - bl) < 40
    }
    const hit = new Uint8Array(480 * rows)
    for (let i = 0; i < 480 * rows; i++) {
      if (isWhite(bufs[0], i) && isWhite(bufs[1], i) && isWhite(bufs[2], i)) hit[i] = 1
    }

    const rowCount = (y) => {
      let c = 0
      for (let x = 0; x < 480; x++) c += hit[y * 480 + x]
      return c
    }

    // 顶部 30% 里，从上往下找最后一行命中 >= 6 个像素的
    let topRow = -1
    const topLimit = Math.floor(rows * 0.3)
    for (let y = 0; y < topLimit; y++) if (rowCount(y) >= 6) topRow = y

    // 底部 10% 里，从下往上找第一行命中 >= 30 个像素的（进度条是横向长条）
    let botRow = -1
    for (let y = rows - 1; y >= Math.floor(rows * 0.9); y--) {
      if (rowCount(y) >= 30) { botRow = y; break }
    }

    // 太多就不像水印了（比如画面本身一大片白），放弃
    if (topRow > rows * 0.22) topRow = -1

    return {
      top: topRow >= 0 ? Math.round(((topRow + 1) / rows) * 10000) / 10000 : 0, // 比例
      bottom: botRow >= 0 ? Math.round(((rows - botRow) / rows) * 10000) / 10000 : 0,
    }
  } catch (e) {
    return { top: 0, bottom: 0 }
  } finally {
    try { fs.rmSync(TMPD, { recursive: true, force: true }) } catch (e) { /* ignore */ }
  }
}
```

返回的是**比例**（0~1），不是像素，这样原片缩放也不影响。

### B. `composeJob` 里算裁切量

在 `const fps = info.fps || 25` 之后加：

```js
  /* 素材如果是录屏，边条里烧着平台 UI，直接裁掉再放大回原尺寸。
   * body.clean === 'off' 可以手动关掉；默认 auto 只在检测到水印时才裁。
   */
  let cleanTop = 0
  let cleanBottom = 0
  if (body.clean !== 'off') {
    try {
      const band = await detectUiBands(src, info.dur || 0)
      if (band.top > 0) {
        cleanTop = Math.min(Math.round(H * band.top) + 10, Math.round(H * 0.2))
        cleanBottom = Math.min(Math.round(H * band.bottom) + 6, Math.round(H * 0.12))
        job.msg = '检测到画面水印，裁掉 ' + cleanTop + '/' + cleanBottom + ' 像素边条'
      }
    } catch (e) {
      cleanTop = 0
      cleanBottom = 0
    }
  }
```

### C. `baseParts` 加上裁切 + 放大回原尺寸

现在是：

```js
  const baseParts = [
    `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease`,
    `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
    `fps=${fps}`,
  ]
```

改成：

```js
  /* 有裁切时不能再用 pad（会加黑边），改成「放大后裁满」，
   * 否则 16:9 的片子裁掉上下后会变成带黑框的窄片。
   */
  const cropChain =
    cleanTop + cleanBottom > 0
      ? [
          `[0:v]crop=iw:ih-${cleanTop}-${cleanBottom}:0:${cleanTop}`,
          `scale=${W}:${H}:force_original_aspect_ratio=increase`,
          `crop=${W}:${H}`,
          'setsar=1',
          `fps=${fps}`,
        ]
      : [
          `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease`,
          `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`,
          'setsar=1',
          `fps=${fps}`,
        ]
  const baseParts = cropChain
```

（后面的 kenburns `zoompan` 那段保持不动，它接在 baseParts 之后。）

## 自测要求

能跑就跑：

```
# 60 秒片段，不带配音，最快
curl -s --noproxy '*' -X POST -H "Content-Type: application/json" \
  -d '{"uploadName":"find-1794272734597-【人在囧途（下）】终于更新啦！来看看吧！.mp4","clip":{"start":0,"end":60},"outName":"_wmtest.mp4"}' \
  http://127.0.0.1:8787/api/compose
```

跑完抽帧 `ffmpeg -ss 20 -i out/_wmtest.mp4 -frames:v 1 out/_wmtest.png`，
确认左上「爱森公寓楼主 bilibili」和右上三个按钮都没了，且画面没有黑边、没有变形。

**验收我来跑。** 你至少要保证 `node --check server.js` 过。

## 回帖要求

- 改了哪几处（函数名 + 行号）
- `node --check server.js` 过没过
- 自测跑没跑，没跑如实说
