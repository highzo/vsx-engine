# Job 6 — 「选视频」素材列表加播放按钮（本地预览）

## 用户原话

> 我意思这里选择视频时候就可以点击播放看看是不是自己要的视频，你在圈图地方做一个播放按钮。

截图圈的是 **01 选视频** 卡片里的素材列表条目（`find-1794272734597-【人在囧途（下）】…mp4` 那一行）。
现在点整行只会「选中」，用户没法先看一眼片子内容对不对。要的是：**每条素材右侧一个播放按钮，点了弹出播放器直接播本地文件。**

## 只改这两个文件

1. `C:\Users\Administrator\Desktop\视频剪影解说-App\pages\work\work.vue`
2. `C:\Users\Administrator\Desktop\视频剪影解说-App\styles\app.css`

**不要改** `server.js`、`find.js`、`common/api.js`。引擎侧我已经实测好了（见下「已确认的事实」）。

## 已确认的事实（不要再验证、不要重新设计）

- 引擎托管 `/uploads/`，且**支持 Range**：实测
  `curl -H "Range: bytes=0-1023" http://127.0.0.1:8787/uploads/<中文名.mp4>`
  → `206` `video/mp4` `1024` 字节。所以直接 `<video src="fileUrl('/uploads/'+name)">` 就能播、能拖进度条。
- `fileUrl()` 已存在于 `common/api.js`，会把相对路径拼成 `http://127.0.0.1:8787/...` 完整地址，并自动带 `X-VSX` 头（不走这里也行，`<video>` 直接吃完整 URL）。
- 素材条目对象 `v` 的字段：`{ file, dur, w, h, size }`。`v.file` 是**含中文、`【】（）：！` 的文件名**，拼 URL 时必须 `encodeURIComponent`。
- 现有「网上找片」预览弹层 `pv-mask / pv-card / pv-head / pv-title / pv-sub / pv-body / pv-video / pv-foot` 的样式都能直接复用，**部局已经是 16:9 黑框**，不要再往 `pv-body` 里面塞文字（上一轮踩过这个坑：塞进去播放器被压扁）。

## 要做的改动

### A. 列表条目加播放按钮（必须）

`pages/work/work.vue` 第 56–72 行的素材列表：

```html
<view class="between">
  <view class="grow">
    <view class="t">{{ v.file }}</view>
    <view class="m">{{ dur(v.dur) }} · {{ v.w }}×{{ v.h }} · {{ size(v.size) }}</view>
  </view>
  <view class="mat-play" @click.stop="openLocal(v)"><text class="mat-play-ic">▶</text></view>
  <view v-if="S.file === v.file" class="badge on">已选</view>
</view>
```

**`@click.stop` 是硬要求**：外层行有 `@click="choose(v)"`，如果播放按钮不 stop，点播放会顺手把片子选中并触发 `checkMotion` + `ensureParts`（49 分钟长片切节要跑几十秒），用户只是想看一眼却被卡住。

### B. 本地预览弹层（必须）

在现有「找片预览弹层」（`v-if="pvOpen"` 那一整块，第 260–296 行）**后面**新增一块，不要改动 pv 那块：

```html
<!-- 本地素材预览：点列表里的播放按钮打开 -->
<view v-if="lvOpen" class="pv-mask" @click="closeLocal">
  <view class="pv-card" @click.stop="">
    <view class="pv-head">
      <view class="grow">
        <view class="pv-title">{{ lvFile }}</view>
        <view class="pv-sub">{{ lvMeta }}</view>
      </view>
      <text class="pv-x" @click="closeLocal">✕</text>
    </view>
    <view class="pv-body">
      <video class="pv-video" :src="lvUrl" controls autoplay playsinline></video>
    </view>
    <view class="pv-foot">
      <button class="btn grow" @click="lvPick">就选这个</button>
      <button class="btn sm ghost" @click="closeLocal">关闭</button>
    </view>
  </view>
</view>
```

### C. 逻辑（必须）

```js
const lvOpen = ref(false)
const lvItem = ref(null)
const lvFile = computed(() => (lvItem.value ? lvItem.value.file : ''))
const lvUrl = computed(() =>
  lvItem.value ? fileUrl('/uploads/' + encodeURIComponent(lvItem.value.file)) : ''
)
const lvMeta = computed(() => {
  const v = lvItem.value
  if (!v) return ''
  return [dur(v.dur), v.w + '×' + v.h, size(v.size)].filter(Boolean).join(' · ')
})
function openLocal(v) {
  lvItem.value = v
  lvOpen.value = true
}
function closeLocal() {
  lvOpen.value = false
  lvItem.value = null
}
async function lvPick() {
  const v = lvItem.value
  closeLocal()
  if (v) await choose(v)
}
```

**关闭时必须把 `lvItem` 置空**，否则 `<video>` 不卸载，声音会在后台一直放。

### D. 样式（必须，追加到 `styles/app.css` 末尾）

```css
/* 素材条目右侧的播放按钮（点它只预览，不选中） */
.mat-play {
  flex: none;
  width: 30px; height: 30px; border-radius: 50%;
  display: flex; align-items: center; justify-content: center;
  border: 1px solid var(--line); background: var(--panel-2); color: var(--accent);
  margin-left: 8px;
}
.mat-play .mat-play-ic { font-size: 11px; line-height: 1; margin-left: 1px; }
.item.on .mat-play { border-color: var(--accent); background: var(--accent-soft); }
@media (hover: hover) { .mat-play:hover { border-color: var(--accent); } }
```

### E. 顶部「已选」区再加一个小播放按钮（做得到就做）

第 26–31 行 `class="drop has"` 那块（显示当前选中的片子名）。加一个右上角小按钮 `▶ 预览一下`，同样 `@click.stop="openLocal(selectedVideo)"`。

这里**排版容易坏**（原来是居中文字）。加完必须自己确认居中没被破坏；如果会挤坏布局，就**不要做这一项**，只做 A–D。宁可少一个按钮，也不要再出现上次那种播放器被压扁的问题。

## 自测要求

你的 shell 工具前几轮一直报 `TypeError: unsupported operand`。**如果这轮还是坏的，不要硬试命令**，直接读代码逐行核对，然后如实告诉我哪几项没跑。

能跑就跑这几条（跑不跑由你的工具决定，别假装）：

1. `node -e` 或人工核对：`lvUrl` 对 `find-1794272734597-【人在囧途（下）】终于更新啦！来看看吧！.mp4` 生成的 URL 编码正确
2. `cd 视频剪影解说-App && npm run build:h5` 编译通过
3. 构建产物 `dist/build/h5/assets/pages-work-work*.js` 里能看到 `mat-play` 和 `lvOpen`

## 回帖格式

- 改了哪几处（文件 + 行号）
- E 项做了还是没做，为什么
- 哪些自测真跑了、哪些没跑成（如实说，不要编）

构建、截图、DOM 断言验收我来做。
