# Job 5：网上找片 —— App 侧加「点击预览播放」+「下载进度可见 + 防重复点」

## 背景

- 项目：`C:\Users\Administrator\Desktop\视频剪影解说-App`（uni-app + Vue3，H5/Electron 打包）。
- 现在的问题（用户原话）：
  1. 搜到片子点一下**直接就下载**了，没法先看看是不是想要的 → 要能点进去播放预览，确认了再下载。
  2. 点下载**没有任何提示，也看不到进度**，用户就一直点，下了一堆重复的 → 点击要有明确反馈 + 进度看得见 + 重复点不能重复下。
- 相关文件与位置：
  - `pages/work/work.vue`：搜索面板模板在 **82-125 行**（`v-if="findOpen"`），搜索/下载逻辑在 **558-690 行**（`findItems / dlList / doFind / startFindDownload / pollFind`）。
  - `common/api.js`：find 接口在 **149-159 行**。**规矩：页面里不许出现 uni.request，所有请求走 api.js。**
  - `styles/app.css`：`.find-*` 样式在里面，新样式加在这个文件末尾。
- 引擎侧已由另一个同事在改（Job 4），你不用动 `视频剪影解说/find.js`。你只需要按下面的**接口契约**对接：

```js
// GET /api/find/preview?url=<encodeURIComponent(url)>
{ ok:true, kind:'bilibili', embedUrl:'https://player.bilibili.com/player.html?bvid=BV...&autoplay=0', streamUrl:'', note:'' }
{ ok:true, kind:'direct',   embedUrl:'', streamUrl:'/api/find/stream?url=...', note:'' }
{ ok:false, kind:'none', error:'这个链接没法预览：...', canDownload:true }

// POST /api/find/download  → 现在会返回去重标记
{ ok:true, dup:true,    task:{...} }   // 同一个链接正在下载，没新建任务
{ ok:true, exists:true, task:{...} }   // 这个链接已经下过了，文件还在
{ ok:true,              task:{...} }   // 新开的任务

// task 结构（publicTask）
{ id, state:'running'|'done'|'failed', percent, speed, eta, bytes, total, file, url, title, error }
```

## 要做的事

### 1. `common/api.js` 加两个接口

```js
findPreview: (url) => get('/api/find/preview?url=' + encodeURIComponent(url), { timeout: 12000 }),
findTasks: () => get('/api/find/tasks', { timeout: 8000 }),   // 打开面板时拉一次，恢复历史进度
```
另外导出（或直接在 work.vue 用 `fileUrl()` 拼）取流地址的方法：
```js
export function findStreamUrl(url) {
  return fileUrl('/api/find/stream?url=' + encodeURIComponent(url))
}
```
`fileUrl` 已经存在（`common/api.js` 60 行），会带 base 和 token，直接复用。

### 2. 搜索条目改成「点击预览」，不再直接下载

模板 **101 行** 那条 `@click="downloadItem(it)"` 改成 `@click="openPreview(it)"`。

条目右侧（现在写死 `<text class="find-go">下载</text>`）改成状态徽章，按链接查当前状态：

| 情况 | 徽章文字 | 样式 |
|---|---|---|
| 没下过 | `预览` | 灰/主色描边 |
| 正在下载 | `下载中 45%` | 主色高亮 |
| 已下过 | `已在库` | 绿色 |

状态来源：`dlList` 里按 `src`（下载任务的原始 url）匹配 `findItems[i].url`。

### 3. 新增预览弹层（本轮核心）

页面上加一个全屏遮罩弹层，`v-if="pvOpen"`：

```
┌─────────────────────────────────────┐
│ 标题（最多两行，可截断）        ✕   │
│ 时长 · 作者                          │
├─────────────────────────────────────┤
│                                     │
│        播放区（16:9，黑底）          │
│   kind==='bilibili' → iframe        │
│   kind==='direct'   → <video>       │
│   loading           → 正在取播放地址…│
│   kind==='none'     → 错误原因       │
│                                     │
├─────────────────────────────────────┤
│ [ 下载这段 ]  ← 带进度              │
│ ▓▓▓▓▓▓░░░░░░  45%  1.2MB/s  剩 12s  │
└─────────────────────────────────────┘
```

要点：
- 打开弹层 → 立刻 `pvLoading=true`，调 `api.findPreview(it.url)`。
- `kind==='bilibili'`：播放区放 iframe，`src = pv.embedUrl`，`allowfullscreen`、`frameborder="0"`、宽高 100%。
  - **uni-app H5 模板里直接写 `<iframe>` 可能编译不过**。先试直接写 `<iframe :src="...">`；如果 `npm run build` / 预览报编译错误，改成 `<view class="pv-frame" v-html="pvHtml"></view>`，`pvHtml = '<iframe src="' + encodeURI(pv.embedUrl).replace(/#/g,'%23') + '" ...>'` —— 注意 `v-html` 里属性值中的 `&` 要写成 `&amp;`。
- `kind==='direct'`：`<video class="pv-video" :src="pvStream" controls autoplay playsinline>`，`pvStream = findStreamUrl(it.url)`。
- `kind==='none'`：显示 `pv.error`，下面给一句「可以先下载试试，下完在素材库里能看」，下载按钮照常可用。
- 弹层背景 `rgba(0,0,0,.72)`，卡片 `max-width: 760px; width: 92%;`，点遮罩关闭（点卡片内部不关）。
- 关闭时清空 `pv`、`pvOpen=false`，iframe 随之销毁（别让它在后台继续播）。

### 4. 下载按钮：点一次就有反馈，且不能重复点

`startFindDownload(url, title)` 重写为：

1. 进函数先查重（**前端第一道闸**）：
   - `dlList` 里有同 `url` 且 `state==='running'` → `toast('正在下载中，别急')`，**直接 return，不发请求**。
   - 有同 `url` 且 `state==='done'` → `toast('这段已经在素材库里了')`，return。
2. 发请求前：`pvDling=true`（按钮变「开始下载…」并 disabled）、`toast('开始下载…')`。
3. 拿到响应：
   - `dup:true` → toast('这段已经在下载了')，把已有 task 塞进 `dlList`（没塞过的话），接着轮询。
   - `exists:true` → toast('这段已经在素材库里了')，按钮状态改为「已在库」。
   - 正常 → 塞任务、开始轮询。
4. 轮询中：按钮文字实时变 `下载中 45%` 且 disabled；弹层内进度条 + 速度 + ETA 可见（用 `task.percent / speed / eta / bytes / total`，`bytes/total` 用 `size()` 格式化，`common/fmt.js` 已有）。
5. `state==='done'` → toast('下好了，已经在素材库里')、按钮变「已在库」、`reloadVideos()`。
6. `state==='failed'` → 按钮恢复「重试下载」可点，显示 `task.error`。

**注意**：`startFindDownload` 现在是 `async`，模板里 `<button @click="downloadItem(it)">` 这种写法不 await，连点会并发进入 —— 闸门必须是函数体第一段同步判断（`if (dlList.value.some(...)) return`），不能放在 `await` 之后。

### 5. 搜索面板顶部固定「当前下载」条（解决「看不到」）

在 `v-if="findOpen"` 面板的最上面（搜索框上方）加一条常驻状态条，只要 `dlList` 里有 running 就显示：

```
↓ 正在下载 三体第01集   45%  ▓▓▓▓░░░░  1.2MB/s
```
- 横向进度条（高度 6px，圆角），`width: percent%`。
- 多于 1 个 running 时后面跟 `等 N 个`。
- 全部结束且没有失败项时，3 秒后自动隐藏（用 `setTimeout` 清个 `hideDone` 标志，别让条一直占着）。
- 这条**放在面板顶部**，用户不滚动也能看到。

### 6. 打开搜索面板时恢复历史任务

`toggleFind()` / `findOpen=true` 时调一次 `api.findTasks()`，把还在 running 的塞进 `dlList` 并启动轮询。否则关掉面板再打开，进度就丢了（用户会觉得「又看不到了」）。

### 7. 样式（加在 `styles/app.css` 末尾）

需要新类：`.find-cur`（当前下载条）、`.find-cur-pg`、`.find-badge`（列表徽章，含 `.is-run`/`.is-done`）、`.pv-mask`、`.pv-card`、`.pv-head`、`.pv-title`、`.pv-frame`、`.pv-video`、`.pv-foot`、`.pv-pg`、`.pv-pg-in`。
- 深色遮罩 + 卡片跟 App 现有配色（别引入新色系，现有 `.card` 的底色/圆角/边框照着抄）。
- 播放区固定 `aspect-ratio: 16/9; background:#000; border-radius: 10px; overflow:hidden;`。
- 手机竖屏（`@media (max-width: 520px)`）时卡片宽度 96%，播放区仍是 16:9。

## 不许做的事

- 不许改「本地上传 / 分节 / 配音 / 合成」这些跟找片无关的逻辑。
- 不许在页面里直接 `uni.request` 或 `fetch` 引擎接口。
- 不许把 `<video>` 的 `src` 直接设成 B 站页面地址（播不了）。
- 不许在下载按钮上加 `debounce` 了事 —— 必须有真实的「同 url 任务查重」。

## 自测（必须真跑）

引擎同事改完后（`http://127.0.0.1:8787/api/health` 通，`/api/find/preview` 已上线），在 App 里：
1. 搜「三体」→ 点第一条 → 弹层出现 B 站播放器，**能播放、有声音**。
2. 弹层里点「下载这段」→ 立刻出现「开始下载…」→ 进度条从 0 走到 100，中途显示速度和 ETA。
3. 连点 5 次下载按钮 → 只产生 **1 个**下载任务（`GET /api/find/tasks` 只有 1 条）。
4. 下完关闭弹层，重新点同一条 → 徽章显示「已在库」，点下载提示「已经在素材库里了」，不再发请求。
5. 关掉搜索面板再打开 → 正在下载的任务进度还在。

改完回帖：改了哪几处（文件 + 行号）、自测 5 条的实际结果。
