# 视频剪影解说 · 引擎（VSX Engine）

**本地视频自动剪辑 + AI 解说 + 配音 + 字幕合成引擎。**

[English](README_EN.md) · 界面仓库：[vsx-app](https://github.com/highzo/vsx-app) · 版本 v0.2.x

> 这是干活的引擎（后端）。手机 / Windows 界面在 [vsx-app](https://github.com/highzo/vsx-app)，
> 本引擎只提供 HTTP 接口，界面通过它上传视频、写稿、配音、合成、出发布素材。


跑在本机的剪辑引擎：上传视频 → AI 写分段时间轴解说词 → 系统语音配音 → ffmpeg 烧字幕合成成片 →
出各平台发布素材。

引擎只负责干活，界面在另一个工程 `..\视频剪影解说-App`（uni-app，Windows 桌面版 + Android 手机端）。

---

## 怎么跑

```
node server.js          # 只监听本机
```

或者双击 `run-lan.bat`：开局域网模式（手机才能连），顺手把 8787 端口放进防火墙，再打开浏览器。

启动后窗口里会打印：

```
本机：http://127.0.0.1:8787
手机连：http://192.168.x.x:8787  口令 123456
ffmpeg：C:\...\ffmpeg.exe
```

控制台打开 `http://127.0.0.1:8787` 是状态面板（地址、口令、素材/成片目录）。它不是完整界面。

环境：Node 20+（要 `fetch`）、ffmpeg/ffprobe 在 PATH 里或有绝对路径、Windows 系统语音（中文包）。

---

## 这一版修掉了什么

上一版有五个硬伤，全是实测出来的，不是猜的：

| 问题 | 症状 | 现在 |
|---|---|---|
| `/app.js` 没有路由 | 页面 HTML 打得开，但所有按钮都点不动 | 静态路由补齐 |
| `/out/` 没有路由 | 成片下载 404 | 加了目录清单 + Range 分段 |
| 合成命令缺 `-i` 输入 | ffmpeg 必报错，永远出不了片 | 重写合成，输入/滤镜/映射都补全 |
| 字幕时间码写成 `00:03` | libass 拒收整份字幕，报「Unable to open xxx.srt」（看着像找不到文件） | 改成 `00:00:03,000` |
| 配音「成功」但存的是张 HTML | 15127 字节的网页当成 mp3，合成时才炸 | 出完必须 ffprobe 验时长，不成直接报错 |
| 模型地址写成 `api.agnes.ai` | 这个域名根本不存在，写词必失败 | 改成 `apihub.agnes-ai.com/v1` |
| 上传返回没等 probe | 永远拿不到时长，时间轴按 0 秒算 | 上传时同步 probe 再返回 |

另外字幕位置有一处隐蔽错位：片头广告插了 3 秒，字幕文件整体后移 3 秒，但字幕滤镜如果加在
拼接**之前**，滤镜看到的是原片时间轴（0~6 秒），两边一错位，画面里就晚 3 秒。顺序改成
「统一尺寸 → 拼广告卡 → 烧字幕 → 叠角标」之后才对。这个错不会报错，只会悄悄错。

---

## 字幕改成顶部一行小字（v0.2.3）

原来的字幕是**画面正中、两行、字很大**，把影视画面挡住一大半。改成纪录片旁白那样
贴在顶上的一行小字。

两个必须知道的实现选择：

1. **不用 SRT，直接输出 ASS。** 试过在 `subtitles` 滤镜里传
   `force_style='...Alignment=8...'`，这个 ffmpeg 版本对 SRT 输入**不生效** ——
   字幕仍然排在画面中部（实测约 49% 高度）。改成写 `.ass` 文件、样式放在
   `[V4+ Styles]` 里，同一台机器同一个 ffmpeg，字幕准确落在顶部。
2. **每行限 32 字。** 字号是 `max(16, H/26)`（720p→28，1080p→42），
   1280 宽一行能放 33 个汉字。超过就在标点处切成多条 cue，时间按字数占比平分；
   没标点的长句硬切。每条至少 0.5 秒，避免出现 0 秒字幕。

ASS 的时间码是 `0:00:03.50`（厘秒两位、点号分隔、小时不补零），
和 SRT 的 `00:00:03,500` 不是一个东西 —— 写错了 libass 会拒收**整份**文件，
报错却是「Unable to open xxx.ass」，看着像文件找不到。

`writeSrt()` 保留着没删（别处可能还在调），合成路径走的是 `writeAss()`。

---

## 接口

都在 `127.0.0.1:8787`。除 `/api/health`、`/out/`、`/uploads/`、`/frames/`、`/voice/` 外，
非本机请求都要带 `X-VSX: <6 位口令>`。

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/health` | 探活，`{app:"VSX", platform, ffmpeg}` |
| GET | `/api/app/info` | 版本、端口、局域网地址、口令、引擎目录 |
| GET/POST | `/api/settings` | 模型 base/model/key、广告位、语音引擎 |
| GET | `/api/keys` | 模型 KEY 池（脱敏 + 每条状态），自动轮询 |
| POST | `/api/keys` | 加一条 / 改一条，`{id?, name, base, model, key}` |
| POST | `/api/keys/remove` | 删一条，`{id}` |
| POST | `/api/keys/test` | 实测一条，`{id}` 或 `{base, model, key}` |
| GET | `/api/motion?name=` | 检测片子画面是否基本不动（封面/文字型素材） |
| POST | `/api/probe_key` | 试一下 key 能不能用，回耗时和模型回话 |
| GET | `/api/videos` | 素材库（带时长/分辨率缓存） |
| POST | `/upload` | 上传视频，支持 multipart 和裸二进制，回时长 |
| GET | `/api/cover?file=&t=` | 抽一帧当封面 |
| POST | `/api/script` | 写解说词，**服务端已把 JSON 解析成 scenes** |
| GET | `/api/voices` | 系统音色 + 中文女声的三档变调 |
| POST | `/api/tts` | 配音，回 mp3 + 真实时长 |
| POST | `/api/compose` | 提交合成，立刻回 job id（异步） |
| GET | `/api/job/<id>` | 进度 `{state, pct, msg, out, size, seconds}` |
| POST | `/api/publish/plan` | 按平台拼标题/文案/标签 |

字幕要 `scenes` 传成 `[{start, end, lines:[...]}]`，秒数。

`/api/compose` 多一个可选字段 `motion`：`'none'`（默认）或 `'kenburns'`（缓慢推镜）。
给静态素材用 —— 一张封面图靠缓慢推近模拟运镜，不然出片就是「一张图在配音」。

---

## 多 KEY 轮询（v0.2.1）

以前是一个主 KEY 打天下，挂了才降级到 `fallback`，而且失败不记状态：
下次请求还是先撞一次墙，白等几十秒。

现在 `data/settings.json` 里有一个 `keys` 数组，每条：

```json
{ "id": "k_1a2b3c4d5e", "name": "Agnes 主",
  "base": "https://apihub.agnes-ai.com/v1", "model": "agnes-3.0-flash",
  "key": "sk-...", "enabled": true,
  "failCount": 0, "lastError": "", "lastUsedAt": 0, "cooldownUntil": 0 }
```

调用时的规则：

1. **按 `lastUsedAt` 升序挑**（最久没用的排最前）→ 真正的轮询，用量自动摊平
2. 这条失败 → `failCount+1`，冷却 `min(10 分钟, 30 秒 × 失败次数)`，切换下一个
3. 成功一次 → 失败计数清零、冷却解除
4. 候选全在冷却中 → **无视冷却再试一轮**，不让用户干等
5. 全挂 → 抛错，错误信息里带每一条的失败摘要

旧的 `base` / `model` / `key` / `fallback` 仍然认：首次读到会归并成 `keys` 池子。

状态（`lastUsedAt` / `cooldownUntil` / `failCount`）会**落盘**，只合并这四个状态字段，
不覆盖 key 列表本身 —— 早先是整包快照写回，用户刚在设置页加的 KEY 会被一次并发的写稿覆盖掉。

**推理型模型的坑**：`glm-4.5-air`、`deepseek-reasoner` 这类模型会把正文全放进
`reasoning_content`，`content` 是空字符串。早先按「空内容」判失败，好 key 被当成坏 key 踢掉。
现在正文空时退回用 `reasoning_content`。

---

## 画面基本不动的素材（v0.2.2）

B 站上大量「专辑 / 原声带 / 歌曲合集 / 播客」类视频，画面是一张固定封面，只有曲目名在变。
直接解说这类片子，成片就是「一张图在讲解」，用户会以为是自己软件坏了。

`GET /api/motion?name=` 用 ffmpeg 内置的 `freezedetect` 量全片画面冻结时长：

- 把 `freeze_start` / `freeze_end` 配成区间，**合并后求并集**（不能把 `freeze_duration` 直接相加，
  连续的冻结会被切成一段一段，累加就重复算了）
- `ratio = 冻结总时长 / 片长`，`static = ratio >= 0.6`
- 结果按 `文件名 + 大小 + 修改时间` 缓存 10 分钟（49 分钟的片子跑一次要一分钟）

实测那个《笑傲江湖》原声 O.S.T：`dur=2941.7`、`freezeTotal=2939.7`、`ratio=0.999`、`static=true`
—— 99.9% 的时间画面完全不动。这不是合成出错，是素材本身没有画面。

前端（App）选片后会自动调这个接口，`static` 为真时提示「一张图在讲解」并自动打开缓慢推镜。

---

## 目录

```
server.js     引擎本体（单文件，无第三方依赖）
public/       状态面板
uploads/      上传的原片
voice/        配音 mp3、字幕 srt
out/          合成成片
frames/       抽帧封面
data/         settings.json（模型配置）、app_token.txt（6 位口令）
run-lan.bat   局域网模式启动
```

---

## 已知限制（不美化）

- **配音只有系统语音**：Edge 在线音色被微软加了 `Sec-MS-GEC` 校验，本地三种握手全部 403，走不通。
  这台机器只装了「慧慧」一个中文女声，用变调做了三档（原声 / 低沉 / 清亮），本质是一个人的三种嗓音。
- **广告位只支持文字**：片头/片尾是整屏文字卡（3 秒 / 5 秒），中段是右上角叠 8 秒标。贴图片/视频素材没做。
- **一键发布做不了**：抖音/小红书/快手/微信视频号/TikTok 个人没有开放平台资质。只产出「标题 + 文案 + 成片」。
- **合成是单线程的**：一条片子合成时再点一次会排队，没有并发调度。
- 字幕样式固定（微软雅黑、白字黑边、贴底居中），不做逐段调整。

---

## 自检

```
curl http://127.0.0.1:8787/api/health
curl http://127.0.0.1:8787/api/videos
```

合成一条测试片：

```
ffmpeg -y -f lavfi -i "testsrc=size=640x360:rate=25:duration=6" -f lavfi -i "sine=frequency=440:duration=6" \
  -c:v libx264 -preset ultrafast -c:a aac -shortest t.mp4
curl -X POST http://127.0.0.1:8787/upload -F "file=@t.mp4"
curl -X POST http://127.0.0.1:8787/api/compose -H "Content-Type: application/json" \
  -d '{"uploadName":"t.mp4","mp3Name":"","scenes":[{"start":0,"end":3,"lines":["第一句"]}],"ad":{"pos":"head","text":"本视频由某某赞助"}}'
```
