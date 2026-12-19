# Job 4b：修 3 个实测不通过的缺陷 + 1 个防重复增强

我在你上一轮的 find.js 上跑了真实自测，**4 条里有 3 条不过**。下面每条都带实测证据，按要求改，改完我这边直接复验。

---

## FAIL 1：`POST /api/find/download` 去重能用，但 `/api/find/tasks` 路由被你弄丢了（回归）

实测：
```
$ curl -s http://127.0.0.1:8787/api/find/tasks
{"ok":false,"error":"没有这个接口：/api/find/tasks"}
$ grep -n "find/tasks" find.js
（无匹配）
```
原文件 674 行附近本来有这条路由：
```js
/* GET /api/find/tasks */
if (path0 === '/api/find/tasks') {
  const arr = Array.from(TASKS.values()).map(publicTask).reverse()
  sendJson(res, 200, { ok: true, tasks: arr })
  return
}
```
**改法**：在 `/api/find/task` 那条路由后面把这条原样加回来（注意顺序：先匹配 `/api/find/task`，不要写成 `/api/find/task` 前缀吞掉 `/tasks`；用全等判断顺序无所谓，但两条都要在）。前端靠它恢复「关掉面板再打开，进度还在」。

---

## FAIL 2：`parseSize()` 单位换算错，`total` 输出 22 字节

实测（下载 vjs oceans.mp4，实际 23,014,356 字节）：
```json
{"percent":1.1,"speed":"295.94KiB/s","eta":"01:15","bytes":0,"total":22}
```
`total` 应该是 23014356 左右，实际是 `22`。

根因在 405-413 行：
```js
const unit = (m[2] || '').toUpperCase().replace('I', '')   // "MiB" → "MB"
const mult = { B: 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[unit] || 1
```
`"MiB".toUpperCase()` = `"MIB"`，`.replace('I','')` = `"MB"`，而 map 的键是 `"M"` → 取不到 → `|| 1` → 按 1 字节算 → 123 变 123 字节。

**改法**（取首字母，别整串替换）：
```js
function parseSize(s) {
  const m = String(s == null ? '' : s).trim().match(/([\d.]+)\s*([KMGT]?)i?B?/i)
  if (!m) return 0
  const n = Number(m[1])
  if (!isFinite(n)) return 0
  const unit = (m[2] || '').toUpperCase()          // '' | K | M | G | T
  const mult = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[unit] || 1
  return Math.round(n * mult)
}
```
自测要求（必须贴输出）：
```
node -e "1" 不行的话，直接在 find.js 里临时加 console.log 或用 node -e 复制函数体跑：
parseSize('123.45MiB') === 129450005 左右
parseSize('1.2GiB')    === 1288490189 左右
parseSize('512KiB')    === 524288
parseSize('887.3KB')   === 908595 左右
parseSize('')          === 0
```
`bytes` 也要跟着对：`bytes = Math.round(total * percent / 100)`（total 为 0 时保持 0）。

---

## FAIL 3：`extractBvid()` 对**非 B 站链接**也发 HTTP GET，会把整段视频拉一遍

实测：
```
$ curl -w "%{time_total}" ".../api/find/preview?url=https%3A%2F%2Fmedia.w3.org%2F2010%2F05%2Fsintel%2Ftrailer.mp4"
{"ok":true,"kind":"direct",...} [耗时0.479614s]
```
B 站链接是 0.005s，直链是 0.48s —— 因为它对任意 URL 都跑了一遍 `httpGet(cur, ...)`。`httpGet` 是 **GET 且会收整个 body**，遇到几百兆的 mp4 会一直读到 8 秒超时（甚至吃内存），弹层就卡住了。任务单要求 2 秒内返回。

根因（349-362 行）：只对 `b23.tv|bilibili.com/video|bvid=` 做了 break，其他 URL 一律进 httpGet 跟跳。

**改法**：非 B 站域名**根本不跟跳**，直接回空字符串：
```js
async function extractBvid(raw) {
  let cur = String(raw || '').trim()
  const m0 = cur.match(BVID_RE)
  if (m0) return m0[1].toUpperCase()
  // 只有 B 站自己的短链/页面才需要跟跳，别的站跟跳既没用又可能把整个视频拉下来
  if (!/(^https?:\/\/)?([\w-]+\.)*(b23\.tv|bilibili\.com)\//i.test(cur)) return ''
  for (let hop = 0; hop < 3; hop++) {
    let loc = ''
    try {
      const r = await httpGet(cur, { Referer: 'https://www.bilibili.com/' }, 8000)
      loc = String(r.headers.location || r.headers.Location || '').trim()
    } catch (e) {
      return ''
    }
    if (!loc) return ''
    cur = new URL(loc, cur).toString()
    const m = cur.match(BVID_RE)
    if (m) return m[1].toUpperCase()
  }
  return ''
}
```
自测要求：直链 preview 耗时应 < 0.05s（不再发任何网络请求）。

---

## 增强 4：已下载记录落盘，引擎重启后也不再重复下载

现在去重只查内存 `TASKS`（最多 30 条，重启即清空）。用户关掉 App 再打开 → 引擎重启 → 同一个片子点下载又下一份，这正是用户抱怨的「下了一堆」。

**改法**（都在 find.js 内，零新依赖）：
- 新文件 `data/find-done.json`，结构：`{ "https://页面url": { "file": "find-xxx.mp4", "at": "2026-11-10T00:00:00.000Z" } }`
- 启动时读一次到内存 `const DONE = new Map()`（`try/catch`，文件不存在就是空）。
- `startDownload` 的 `close` 回调里，`state==='done'` 时：`DONE.set(task.src, {file: task.file, at: new Date().toISOString()})`，然后 `saveDone()`。
- `saveDone()`：先写 `find-done.json.tmp` 再 `fs.renameSync`，失败静默（`try/catch`），超过 500 条时只保留最近 500 条。
- `POST /api/find/download` 去重顺序改成：
  1. 内存 `TASKS` 里同 src 且 running → `dup:true`
  2. 内存 `DONE` 里有同 src 且 `fs.existsSync(path.join(UPLOADS, file))` → `exists:true`（task 用 `{id:'', state:'done', percent:100, file, url:'/uploads/'+file, title:'', src}` 造一个假的返回结构）
  3. 内存 `TASKS` 里 done 且文件在 → `exists:true`（原来这条保留）
- `ctx.DATA` 就是 `data` 目录，用 `path.join(DATA, 'find-done.json')`，不要硬编码绝对路径。

自测要求：
```
1) 下完一条 → cat data/find-done.json 能看到这条记录
2) 杀掉引擎重启 → 再 POST 同一个 url → 应返回 "exists":true（不是重新下载）
```

---

## 边界（别越界）

- 只改 `find.js` 一个文件（`data/find-done.json` 是运行时产物，不算代码改动）。
- 不要动 `startDownload` 里的 percent/speed/eta/Destination/Merging 解析；只在其 close 回调里加 `DONE.set + saveDone()`。
- 不要动 `/search`、`/cover`、`/status`、`/api/find/stream` 的实现（stream 我实测过了：206/Range/HEAD 全对，别碰）。
- `/api/find/preview` 只改 `extractBvid` 的域名判断，返回结构别变。

改完 `node --check find.js` 必须过，然后回帖说明四处各改了哪几行。引擎重启和 curl 验证我这边跑，你只要保证语法过 + 逻辑按上面写。
