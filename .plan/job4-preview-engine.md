# Job 4：网上找片 —— 引擎侧加「预览取流」+「下载去重」

## 背景（已实测，不要重新猜）

- 项目：`C:\Users\Administrator\Desktop\视频剪影解说`，唯一要改的文件是 `find.js`（674 行）。
- 已有路由在 `find.js` 的 `route()` 里（约 588-674 行）：`/api/find/status`、`/search`、`/cover`、`/download`、`/task`、`/tasks`。
- 下载已能跑，`publicTask()` 已输出 `percent / speed / eta / file / state`，**进度解析不要动**。
- **关键实测结论（务必照做，别改方案）**：
  1. `python -m yt_dlp -g -f "b[height<=720]/b" <B站链接>` → `ERROR: Requested format is not available`。B 站现在**只有 DASH 分离格式**（`video only` + `audio only`），没有带音轨的 progressive 文件。
  2. 所以**不能**用「代理直链喂给 `<video>`」的方式播 B 站：只有画面没有声音，用户判断不了是不是想要的片子。
  3. B 站官方嵌入播放器 `https://player.bilibili.com/player.html?bvid=BV...&autoplay=0&danmaku=0` 实测 HTTP 200，**没有 X-Frame-Options**，允许第三方 iframe 嵌入。B 站预览走它。
  4. 抖音/小红书/资源站/直链的 mp4，由引擎代理取流（需要带 Referer/UA，浏览器 `<video>` 自己带不了）。

## 要做的事

### 1. `GET /api/find/preview?url=<encodeURIComponent 后的链接>`

返回 JSON，让前端决定用哪种播放器：

```json
// B 站
{"ok":true,"kind":"bilibili","embedUrl":"https://player.bilibili.com/player.html?bvid=BV13S411A72D&page=1&autoplay=0&danmaku=0&high_quality=1","streamUrl":"","title":"","note":"B站预览用官方播放器"}
// 其他源
{"ok":true,"kind":"direct","embedUrl":"","streamUrl":"/api/find/stream?url=<encoded>","note":"直连播放"}
// 拿不到
{"ok":false,"kind":"none","error":"这个链接没法预览：<人类可读原因>","canDownload":true}
```

实现要点：
- 从 URL 里抠 bvid：`/video/(BV[0-9A-Za-z]{10})/`，也兼容 `b23.tv` 短链 → 先跟随重定向（用现成的 `httpGet` 看 `location`，最多跟 3 跳）再抠 bvid；短链拿到 bvid 后同样走 iframe。
- `embedUrl` 里的 `&` 原样返回（JSON 里不用转义成 `&amp;`，那是前端拼 HTML 时的事）。
- `kind:'direct'` 时不验证直链能否真的拉到（会拖慢响应），只做 URL 合法性检查；能不能播由 `/stream` 说话。
- 非法 URL（非 http/https）→ 400 + `{ok:false,error:'给一个 http/https 开头的链接'}`。
- 这个接口要在 2 秒内返回（不能因为网络慢卡住弹层）。

### 2. `GET /api/find/stream?url=<encoded>` —— 视频流代理（支持 Range）

浏览器 `<video>` 播放时会先发 `Range: bytes=0-`，必须正确处理，否则拖不动进度条。

实现：
- 直链缓存：`const DIRECt = new Map()`，key 是原始页面 URL，value `{direct, at}`，TTL **15 分钟**（B 站直链约 2 小时过期，缓存短一点更稳）。
- 取直链：复用 `ytdlp()` 拿 `{ok, exe, base}`，跑
  `python -m yt_dlp -g -f "bv*[height<=720]+ba/b[height<=720]/b" --no-playlist --no-warnings <url>`
  输出可能是 1 行或 2 行（DASH 会输出 video + audio 两行）。**取第一行**作为 direct；两行时第一行通常是视频轨（无音轨），对非 B 站源一般只有 1 行，够用。
  取不到就退一步 `-f "b"` 再试一次；两次都失败 → `502 + {"ok":false,"error":"取不到可播放地址：<原因>"}`。
- 拉上游：`http.get(direct, { headers: { 'User-Agent': UA, Referer: 源站 Referer, ...(req.headers.range ? {Range: req.headers.range} : {}) } })`。
  Referer 规则：URL 含 `bilibili.com` → `https://www.bilibili.com/`；含 `douyin.com` → `https://www.douyin.com/`；含 `xiaohongshu.com` → `https://www.xiaohongshu.com/`；其他用 `new URL(url).origin + '/'`。
- 回给前端：
  - 上游 206 → 透传 `206`，带头 `Content-Range`（上游有就透传，没有就按 Range 自己算）、`Content-Length`、`Accept-Ranges: bytes`。
  - 上游 200 → 回 200，带 `Content-Length`、`Accept-Ranges: bytes`。
  - `Content-Type`：上游是 `video/*` 就透传，是 `application/octet-stream` 或其他 → 统一写 `video/mp4`（`<video>` 认这个最稳）。
  - 加 `Access-Control-Allow-Origin: *`（引擎和页面可能不同源）。
- 上游 403/410（直链过期）→ 清掉缓存条目，**重新取一次直链再拉**；还是失败就 502 + 明确原因。
- 支持 `HEAD`：只发请求头，不 pipe body（`<video>` 有时先探一次）。
- 客户端断开（`req.on('close')`）要 `upstreamReq.destroy()`，别把上游连接挂着。
- 超时 20 秒。

### 3. `/api/find/download` 加去重（这是本轮重点之一）

用户抱怨「看不到进度就一直点，下了一堆重复的」。服务端必须兜住：

- 同 `src` 已有 `state==='running'` 的任务 → **不要新建**，直接 `{ok:true, dup:true, task: publicTask(已有任务)}`。
- 同 `src` 已有 `state==='done'` 且 `UPLOADS` 里那个 `file` 还存在（`fs.existsSync`）→ `{ok:true, exists:true, task: publicTask(已有任务)}`，不新建。
- 否则正常 `startDownload()`，返回 `{ok:true, task}`。
- 已经在下载但任务已 failed 的，允许重开（不要因为历史失败挡住重试）。

### 4. `publicTask()` 补两个字段

`bytes`（已下字节数）和 `total`（总字节数，拿不到填 0）。从 yt-dlp 输出行里解析：
- `[download]  45.2% of  123.45MiB at  1.23MiB/s ETA 00:32`
  → `total = 123.45MiB 换算成字节`，`bytes = total * percent / 100`（估个大概就够，前端只是显示「12.3MB / 45.6MB」）。
- 解析写个小工具函数 `parseSize(str)`（支持 KiB/MiB/GiB）。

## 不许做的事

- 不许改 `startDownload` 里已有的 `percent/speed/eta/Destination/Merging` 解析逻辑（那是上一轮刚修好的）。
- 不许改 `/search`、`/cover`、`/status` 的行为。
- 不许动 `server.js`（`/api/find/` 前缀已经在 `server.js` 里挂好了，`find.js` 是独立模块）。
- 不许引入新依赖（零依赖原则，`find.js` 头部注释写着的）。

## 自测（必须真跑，把结果贴给我）

1. `curl -s "http://127.0.0.1:8787/api/find/preview?url=https%3A%2F%2Fwww.bilibili.com%2Fvideo%2FBV13S411A72D"` → 应返回 `kind:"bilibili"` + 带 `bvid=BV13S411A72D` 的 `embedUrl`。
2. `curl -s -o /dev/null -w "%{http_code} %{size_download}" -H "Range: bytes=0-1023" "http://127.0.0.1:8787/api/find/stream?url=<某个直链 mp4>"` → 应返回 `206` 且约 1024 字节。
3. 连续两次 `POST /api/find/download` 同一个 B 站链接 → 第二次响应里应有 `"dup":true`，且 `GET /api/find/tasks` 只有 1 条 running。
4. 下载一条后，同链接再 POST → 应 `"exists":true`，不新建任务。

改完先 `node -c find.js` 之类确认语法（`node --check find.js`），再重启引擎验证。**引擎重启前先 `taskkill` 旧的 8787 进程**，重启后 `GET /api/health` 要通。

改完在下面回帖：改了哪几处、自测 4 条的实际输出。
