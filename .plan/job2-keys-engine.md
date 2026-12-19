# 任务单 2A：模型 KEY 轮询池（引擎侧）

**唯一允许修改的文件**：`C:\Users\Administrator\Desktop\视频剪影解说\server.js`
不要改 `视频剪影解说-App` 里的文件（那是任务 2B 的事），不要动 `data/settings.json`（验收方会自己配 KEY），不要新建文件。

## 现在的状况（已确认，不用重新调研）

`data/settings.json` 长这样：

```json
{
  "base": "https://apihub.agnes-ai.com/v1",
  "model": "agnes-3.0-flash",
  "key": "sk-xxx",
  "fallback": [{ "base": "...", "key": "...", "model": "glm-4.5-air" }]
}
```

`callLLM()`（约 281~326 行）的逻辑是：**永远先用 `s.base/s.key/s.model`**，失败了才遍历 `s.fallback` 试一遍。
问题：
- 没有轮询。主 KEY 每次都第一个被用，用量全压在它身上；它限流时所有请求都先撞一次墙再降级，白等几十秒
- 一个 KEY 失效后不会记住，下一次还是从它开始撞
- 用户没法在设置里管理多个 KEY，只能手改 JSON

用户的明确要求（原话）：「模型设置哪里可以多个KEY做轮流，如果这个用不了就切换下一个可以用的」

## 改成什么样

### 1. 设置结构：新增 `keys` 数组，旧字段继续认

`loadSettings()` 之后要做一次归一化（写在 `loadSettings` 里，或单独一个 `normalizeKeys(s)`，两边都行）：

- 有 `s.keys` 且是非空数组 → 用它
- 没有 `s.keys` → 用旧的 `s.key` 造一条，再把 `s.fallback` 每条追加进去，都加上 `id`、`name`、`enabled: true`、`failCount: 0`、`lastError: ''`、`lastUsedAt: 0`、`cooldownUntil: 0`
- 归一化结果**只放内存**，不要回写文件（避免把用户的旧配置改坏）

每条 key 的字段（严格照这个来，前端要用）：

```js
{
  id: 'k_' + 时间戳 + 随机3位,   // 稳定不变，前端靠它删改
  name: 'Agnes 主',              // 显示名，可空，空就显示 base 的域名
  base: 'https://...',           // 必填，末尾斜杠要去掉
  model: 'agnes-3.0-flash',      // 必填
  key: 'sk-...',                 // 必填
  enabled: true,                 // false 就完全跳过
  failCount: 0,                  // 连续失败次数，成功一次清零
  lastError: '',                 // 最后一次失败的原因（给人看）
  lastUsedAt: 0,                 // 毫秒时间戳，用来算轮询顺序
  cooldownUntil: 0               // 毫秒时间戳，冷却到这个时间点之前不排它
}
```

### 2. `callLLM()` 改成轮询 + 自动切下一个

调用顺序（严格按这个来）：

1. 如果 `override` 里显式给了 `base`/`key`/`model`（`o.key` 有值），就**只试这一条**，不进池子。
   这是「测试某一个 KEY」的路径，不能因为别的 KEY 能通就掩盖它自己的问题。
2. 否则从池子里挑：`enabled === true` 且 `cooldownUntil <= now` 的全部候选，**按 `lastUsedAt` 升序排**
   （最久没用的排前面 = 真正的轮询，负载会自动摊平）
3. 依次尝试，每次调用前**立刻**把这条的 `lastUsedAt = Date.now()` 写回内存（不是等成功）
4. 成功 → `failCount = 0`、`lastError = ''`、`cooldownUntil = 0`，返回内容
5. 失败 → `failCount += 1`、`lastError = 错误摘要`，
   `cooldownUntil = now + min(10 分钟, 30 秒 × failCount)`，继续试下一个
6. 候选全试完还失败：
   - 如果所有 key 都在冷却中（步骤 2 候选为空），**无视冷却再试一轮**，别让用户干等 30 秒
   - 还是不行就抛错，错误信息要含每一条的失败摘要，形如：
     `所有模型都不可用：\n· Agnes 主：HTTP 401 无效 key\n· 智谱：HTTP 402 余额不足`

其它要求：
- `stripImages()` 的降级逻辑保留：某条 key 的模型不支持图片（400 报错）时，这条重试一次要去掉图片。
  判定「不支持图片」沿用现有做法（看报错里有没有 image / vision / 多模态 相关字样），没有就按原样重试一次去掉图片。
- 心跳打印：每次切换 key 都 `console.log('[key] 切换：' + 名字 + ' → ' + 原因)`，方便事后查
- 池子为空时抛错：`还没配模型 KEY：去「设置 → 模型」里加一个`
- `callOnce()` 的签名可以不改，避免牵连别处

### 3. 新增 4 个接口（都在现有 `if (path0 === ...)` 那串路由里加）

**`GET /api/keys`** —— 返回脱敏后的池子

```json
{ "ok": true, "keys": [
  { "id": "k_...", "name": "Agnes 主", "base": "...", "model": "...",
    "key": "sk-****B6G6", "enabled": true,
    "status": "ok" | "cooling" | "failed" | "off",
    "failCount": 0, "lastError": "", "cooldownLeft": 0 }
] }
```
- `key` 必须脱敏：只留前 6 位 + `****` + 后 4 位；长度不足 12 的直接全 `*`
- `status` 判定：`enabled === false` → `off`；`cooldownUntil > now` → `cooling`；`failCount > 0` → `failed`；否则 `ok`
- `cooldownLeft` 是剩余秒数（向上取整），没冷却就是 0

**`POST /api/keys`** —— 新增或更新，body：
```json
{ "id": "可选，有就是更新", "name": "", "base": "...", "model": "...", "key": "..." }
```
- `base` / `model` / `key` 三个必填，缺就 400
- 新增时生成 `id`，`failCount/lastError/cooldownUntil` 归零
- 更新时如果 `key` 传的是脱敏串（含 `****`），**保留原来的真 key 不动**（这是前端把脱敏值回传的常见情况，处理错了会把用户 key 覆盖成星号）
- 保存后写回 `data/settings.json`，同时把 `s.keys` 和旧的 `s.key`/`s.base`/`s.model` 同步（第一条 = 旧字段），保证老前端还能读
- 返回脱敏后的整池

**`POST /api/keys/remove`** —— body `{ "id": "..." }`，删掉这条并保存，返回整池。删不存在的 id 返回 404。

**`POST /api/keys/test`** —— body 二选一：
- `{ "id": "..." }`：测池子里这条
- `{ "base": "...", "model": "...", "key": "..." }`：测一条还没保存的（设置页「先测再存」）
- 实测发一句 `messages: [{role:'user', content:'只回复两个字：可用'}]`，**`max_tokens: 200`**，超时 30 秒
  （不能给 20：推理型模型会把额度全花在 `reasoning_content` 上，正文空，误判成 key 不可用）
- 判定通过的条件是「有正文 **或** 有 reasoning 内容」，不是「正文非空」：
  `content.trim() || reasoning_content.trim()` 有一个就算通
- 成功：`{ "ok": true, "ms": 1234, "reply": "可用", "model": "..." }`（`reply` 取正文，正文空就取 reasoning 的前 40 字）
- 失败：`{ "ok": false, "ms": 1234, "error": "HTTP 401 ..." }`，**HTTP 状态码仍然给 200**（前端靠 `ok` 字段判断，不要用 4xx 让前端 catch 两次）
- 测通过后顺手把这条的 `failCount` 清零、`cooldownUntil` 归零

### 5. 顺手补一个必须修的真 bug：推理型模型的正文是空的

验收方实测：用智谱 `glm-4.5-air` 的 key，发
`{"model":"glm-4.5-air","messages":[...],"max_tokens":30}`，返回是：

```json
{"choices":[{"message":{"content":"","reasoning_content":"\n用户要求只回复两个字：「可用」。我需要确认...","role":"assistant"},"finish_reason":"length"}]}
```

`content` 是**空字符串**，正文全在 `reasoning_content` 里。`callOnce()` 现在看到 `content` 为空就 throw
`模型返回了空内容`，于是这个 key 会被判成不可用 —— 用户给的智谱 key 明明能通，却被轮询池当成坏 key 踢掉。

修法（改 `callOnce()` 里 `const content = ...` 那段，约 276~278 行）：

```js
const msg = (j.choices && j.choices[0] && j.choices[0].message) || {}
const content = String(msg.content || '')
const reasoning = String(msg.reasoning_content || msg.reasoning || '')

if (content.trim()) return content
// 推理型模型（glm-4.5-air / deepseek-reasoner 之类）有时把正文全放在 reasoning_content 里，
// 正文是空的。这里退回用 reasoning，否则这个 key 会被误判成「空内容」踢掉。
if (reasoning.trim()) {
  const m = reasoning.match(/\{[\s\S]*\}\s*$/)   // 里面常包着要的 JSON
  return m ? m[0] : reasoning.trim()
}
throw new Error('模型返回了空内容')
```

注意：
- 不要为了绕开这个问题就把 `max_tokens` 调到很大（治不了，推理会一直吃额度）
- 不要因此把这种 key 排除出池子

### 6. 不要做的事

- 不要改 `callOnce()` 里 `response_format` 那段的重试逻辑（400 时去掉 `response_format` 再重试，这个是对的，保留）
- 不要改写稿、分节、合成、TTS 任何业务逻辑
- 不要动 `data/settings.json`（重复一遍：验收方自己配 KEY）
- 不要把真 key 打日志（`console.log` 里只能出现脱敏值）

## 改完必须自测（做不到就别交）

1. `node --check C:\Users\Administrator\Desktop\视频剪影解说\server.js` 无输出
2. 起一个临时实例（换端口，别抢 8787）：
   ```
   cd C:\Users\Administrator\Desktop\视频剪影解说
   PORT=8899 node server.js
   ```
   然后：
   - `curl http://127.0.0.1:8899/api/keys` 拿到脱敏列表（贴出来）
   - `curl -X POST http://127.0.0.1:8899/api/keys/test -d '{"base":"https://httpbin.org","model":"x","key":"y"}'`
     确认失败时回的是 `{"ok":false,...}` 而不是 500
   - 造一个假 key 加进池子里（`POST /api/keys`），确认它的 `status` 变成 `failed`、`lastError` 有内容
3. 贴出 `/api/keys` 的返回、以及 `api/keys/test` 失败时的返回

## 交付格式

回三句话：改了哪几处、`/api/keys` 的实际返回（脱敏后的）、自测里那个假 key 的 `status` 是什么。
不要贴整段代码。
