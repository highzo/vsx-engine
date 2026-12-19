# Job 9 — 解说只在原片没人说话时出现（避让人声）

## 用户原话

> 原视频说话时候我们解说应该不要插嘴，不然影响看正片呢，也就是解说要人家不说话时候，
> 可与少说但是句句经典。

## 现在是什么情况（我已确认）

`composeJob` 里是这么干的：把整条配音 mp3 从 0 秒开始铺，原声压到 22% 垫底
（`[0:a]volume=0.22` + `amix`）。结果就是**主角在念台词的时候，解说也一直在说**，两条人声糊在一起。

要做到「不插嘴」，必须知道**原片哪里有人说话、哪里是静的**，然后把解说逐句塞进安静的缝隙里。
塞不下的句子就丢掉——这正是用户说的「宁可少说，但句句经典」。

## 技术路线（已想清楚，照做）

1. 用 `silencedetect` 找原片（当前这一节）的静音区间 → 取补集就是「没说话的缝隙」。
2. 把这一节的解说词**按句子拆开**，每条单独合成语音（引擎已有 `sapiSynth(text, voice, outMp3)`，
   它会返回 `{ seconds }`，`/api/tts` 路由里就是这么用的）。
3. 按顺序把每句塞进缝隙：这条缝隙放不下就试下一条缝隙；所有缝隙都放不下就**丢掉这句**。
4. 用「静音 + 语音」拼出一条对齐好的解说音轨，替换掉原来那条整段 mp3。
5. 字幕时间轴改成**按实际放进去的位置**生成，这样字幕和声音严丝合缝，丢掉的句子也不会有字幕。
6. 中段广告那 8 秒不能放解说。

## 具体改动

### A. 引擎 `server.js`

#### A1. 新增两个函数（放在 `composeJob` 之前）

```js
/* 找原片的「静音缝」：silencedetect 报的是静音区间，取补集才是能插话的地方。 */
async function detectGaps(src, start, dur, noiseDb) {
  const args = [
    '-v', 'error', '-ss', String(start), '-t', String(dur), '-i', src,
    '-af', 'silencedetect=noise=' + (noiseDb || -32) + 'dB:d=0.45',
    '-f', 'null', '-',
  ]
  const r = await run(FF.ffmpeg, args, { timeout: 300000 })
  const log = (r.err || '') + (r.out || '')
  const sil = []
  let cur = null
  for (const line of log.split(/\r?\n/)) {
    const a = /silence_start:\s*(-?[\d.]+)/.exec(line)
    const b = /silence_end:\s*(-?[\d.]+)/.exec(line)
    if (a) cur = { start: Math.max(0, Number(a[1])), end: dur }
    if (b) {
      if (cur) { cur.end = Number(b[1]); sil.push(cur); cur = null }
    }
  }
  if (cur) sil.push(cur)
  // 一句静音都没检测到 → 说明整条都有声音，没有缝可插
  const gaps = []
  let t = 0
  for (const s of sil) {
    if (s.start - t >= 0.9) gaps.push({ start: t, end: s.start })
    t = Math.max(t, s.end)
  }
  if (dur - t >= 0.9) gaps.push({ start: t, end: dur })
  return gaps
}

/* 把解说逐句塞进静音缝，拼出一条「只有缝里有人声」的音轨。
 * 返回 null 表示一句都塞不进去，调用方要能退回老逻辑。
 */
async function buildGapNarration(opt) {
  const { src, clipStart, total, gaps, lines, voice, tag, headShift } = opt
  const segs = []
  let gi = 0
  let cursor = gaps.length ? gaps[0].start + 0.15 : 0
  const MAX_LINES = 60          // 一节的句子上限，防止合成几百次
  let dropped = 0
  let idx = 0
  for (const raw of (lines || []).slice(0, MAX_LINES)) {
    const text = String(raw || '').trim()
    if (text.length < 2) continue
    const mp3 = path.join(VOICE, 'g_' + tag + '_' + idx + '.mp3')
    idx++
    let sec = 0
    try {
      const r = await sapiSynth(text, voice, mp3)
      sec = Number(r.seconds) || 0
    } catch (e) {
      dropped++
      continue
    }
    if (!(sec > 0.2)) { dropped++; continue }
    // 找一条放得下的缝：这条缝剩余空间够，或者稍微超一点就加速塞进去
    let placed = null
    for (let k = gi; k < gaps.length; k++) {
      const from = k === gi ? Math.max(gaps[k].start + 0.15, cursor) : gaps[k].start + 0.15
      const room = gaps[k].end - 0.15 - from
      if (room >= sec + 0.1) { placed = { start: from, dur: sec, file: mp3 }; gi = k; break }
      if (room >= sec * 0.86 && room > 0.8) {
        // 差一点就加速（最多 1.16 倍，再快人耳能听出来）
        placed = { start: from, dur: room, file: mp3, tempo: sec / room }
        gi = k
        break
      }
    }
    if (!placed) { dropped++; try { fs.unlinkSync(mp3) } catch (e) {} ; continue }
    cursor = placed.start + placed.dur + 0.15
    segs.push({ ...placed, text })
  }
  if (!segs.length) return null

  // 拼音轨：一条 total 长的静音 + 每句按 adelay 挪到位，amix 起来
  const inputs = ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=' + total.toFixed(3)]
  segs.forEach((s) => { inputs.push('-i', s.file) })
  const f = []
  const mixLabels = ['[0:a]']
  segs.forEach((s, i) => {
    const ms = Math.round((s.start + (headShift || 0)) * 1000)
    const t = s.tempo ? 'atempo=' + Math.min(1.2, s.tempo).toFixed(4) + ',' : ''
    f.push('[' + (i + 1) + ':a]' + t + 'adelay=' + ms + '|' + ms + ',apad[a' + i + ']')
    mixLabels.push('[a' + i + ']')
  })
  f.push(
    mixLabels.join('') + 'amix=inputs=' + mixLabels.length + ':duration=first:normalize=0[aout]'
  )
  const outMp3 = path.join(VOICE, 'gap_' + tag + '.mp3')
  const r2 = await run(
    FF.ffmpeg,
    inputs.concat(['-filter_complex', f.join(';'), '-map', '[aout]',
      '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2', outMp3]),
    { timeout: 600000 }
  )
  if (r2.code !== 0) return null
  segs.forEach((s) => { try { fs.unlinkSync(s.file) } catch (e) {} })
  return { audio: outMp3, segs, dropped }
}
```

#### A2. `composeJob` 里接入

在配音那段之前（大约在 `const mp3 = ...` / `hasVoice` 之后）加：

```js
  /* 解说避让人声：body.voiceFit === 'gaps' 时不用整段 mp3，
   * 改成按句塞进原片的静音缝里。
   */
  let gapVoice = null
  let gapCues = null
  let gapNote = ''
  if (hasVoice && body.voiceFit === 'gaps') {
    set(14, '找人声空隙')
    try {
      const flat = []
      for (const sc of Array.isArray(body.scenes) ? body.scenes : []) {
        for (const ln of (sc && sc.lines) || []) flat.push(ln)
      }
      if (flat.length) {
        const gaps = await detectGaps(src, clipStart, total, -32)
        // 中段广告那 8 秒不放解说
        const adFrom = useAd && adPos === 'mid' ? Math.max(1, Math.round((total + headShift) * 0.45)) - headShift : -1
        const usable = gaps.filter((g) => !(adFrom >= 0 && g.end > adFrom && g.start < adFrom + adSec))
        if (usable.length) {
          gapVoice = await buildGapNarration({
            src, clipStart, total, gaps: usable, lines: flat,
            voice: body.voice || '', tag: String(Date.now()), headShift,
          })
          if (gapVoice) {
            // 字幕按实际位置重建：一句一条 cue
            gapCues = gapVoice.segs.map((s) => ({
              start: clipStart + s.start,
              end: clipStart + s.end,
              lines: [s.text],
            }))
            gapNote = '解说只填人声空隙：用了 ' + gapVoice.segs.length + '/' + flat.length + ' 句'
            set(16, gapNote)
          }
        }
      }
    } catch (e) {
      gapVoice = null
      gapCues = null
    }
  }
```

然后：

- **字幕**：现在是
  ```js
  const cues = Array.isArray(body.scenes) ? body.scenes : []
  ```
  改成
  ```js
  const cues = gapCues || (Array.isArray(body.scenes) ? body.scenes : [])
  ```
  （注意顺序：`gapCues` 要在写 ASS 之前算出来，所以上面那段代码必须放在「写字幕」之前。
   如果不好挪，就把写字幕整块往下移到 gapVoice 计算之后。）

- **配音文件**：`const mp3 = ...` 那段之后加
  ```js
  const voiceSrc = gapVoice ? gapVoice.audio : mp3
  ```
  后面所有用 `mp3` 做输入的地方改成 `voiceSrc`，`hasVoice` 变成 `!!voiceSrc && fs.existsSync(voiceSrc)`。

- **加速**：gapVoice 已经是排好的，`tempo` 必须固定为 1：
  ```js
  if (gapVoice) { voiceDur = total; tempo = 1 }
  ```
  放在原来算 tempo 的那段前面，让它不触发 atempo。

- **混音音量**：现在 `[0:a]volume=0.22`，避让模式下原声不再需要压这么低：
  ```js
  filters.push(`[0:a]volume=${gapVoice ? 0.85 : 0.22}[bg]`)
  ```

- **结尾**：`job.msg` 出片成功后带上 `gapNote`（如果非空）。

#### A3. 清理

合成结束后删 `gap_*.mp3`（和现在删 `s_*.ass` 放一起）。

### B. App 前端（`pages/work/work.vue` + `common/api.js`）

1. `S` 里加一个字段 `voiceFit`，默认 `'gaps'`（避让人声），存草稿里。
2. 制作页「02 解说词」卡片里，在音色选择器下面加一个开关：
   ```
   解说只在原片没人说话时出现（宁可少说，不打断正片）
   ```
   绑 `S.voiceFit === 'gaps'`，切换时写 `'gaps'` / `'mix'`，并 `saveDraft()`。
3. `doCompose` 的 `api.compose({...})` 里加两个字段：
   ```js
   voiceFit: S.voiceFit || 'gaps',
   voice: S.voice || '',
   ```

## 自测要求

能跑就跑，跑不了如实说。至少：

1. `node --check server.js` 必须过
2. 用一节有人物对白的片段（就是「人在囧途」那个），配一小段解说词，走 `/api/compose`：
   ```
   curl -s --noproxy '*' -X POST -H "Content-Type: application/json" -d '{"uploadName":"find-1794272734597-【人在囧途（下）】终于更新啦！来看看吧！.mp4","mp3Name":"","voice":"","voiceFit":"gaps","clip":{"start":0,"end":120},"scenes":[{"start":0,"end":120,"lines":["这一趟回家的路，从一开始就不顺利。","两个人挤在一张票上，谁都不肯让。","后来他们才发现，路上遇到的每个人都不容易。"]}],"outName":"_gaptest.mp4"}' http://127.0.0.1:8787/api/compose
   ```
3. 出片后，对成片跑 `silencedetect` 看解说是不是落在原片静音段里。

**验收我来跑。** 你保证逻辑对、语法过。

## 回帖要求

- 改了哪几处（文件 + 函数名 + 行号）
- `node --check` 过没过
- 自测跑没跑，实际输出是什么（没跑就写没跑）
- 有没有你判断有风险、需要我重点验的地方
