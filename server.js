/* 视频自动剪切解说系统 — 本地引擎
 *
 * 裸 Node（无第三方依赖，除了可选的 ws）+ ffmpeg。
 * 起服务：node server.js   → http://127.0.0.1:8787
 * 开局域网：set VSX_LAN=1   → 手机能连（双击 run-lan.bat）
 *
 * 这一版修掉的硬伤（都是实测出来的，不是猜的）：
 *   1) /app.js 原来没有路由，页面 HTML 打开了但所有按钮都点不动
 *   2) /out/ 原来没有路由，成片下载 404
 *   3) 合成时 ffmpeg 参数里根本没有 -i 输入，命令必然失败
 *   4) 字幕时间码用 mm:ss，不是合法 SRT，libass 直接拒收整份字幕
 *   5) 配音「成功」了但存下来的是一张 HTML 错误页 —— 假成功比失败更坏
 *   6) 模型地址写成 api.agnes.ai（根本不存在），正确是 apihub.agnes-ai.com
 *   7) 上传接口返回时 probe 还没跑完，前端永远拿不到时长
 */
const http = require('http')
const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')
const { spawn } = require('child_process')
const { STYLES } = require('./styles')

const APP = 'VSX'
const VERSION = '0.2.6'
const PORT = Number(process.env.PORT || 8787)
const LAN = (() => {
  const v = String(process.env.VSX_LAN || '').toLowerCase()
  return v === '1' || v === 'true' || v === 'yes' || v === 'on'
})()
const HOST = process.env.VSX_HOST || (LAN ? '0.0.0.0' : '127.0.0.1')

const ROOT = __dirname
const PUB = path.join(ROOT, 'public')
const UPLOADS = path.join(ROOT, 'uploads')
const OUT = path.join(ROOT, 'out')
const FRAMES = path.join(ROOT, 'frames')
const VOICE = path.join(ROOT, 'voice')
const DATA = path.join(ROOT, 'data')
const APP_VERSION = '1.0.0'
const TMP = path.join(ROOT, 'data', 'tmp')
;[UPLOADS, OUT, FRAMES, VOICE, DATA, TMP].forEach((d) => {
  if (!fs.existsSync(d)) fs.mkdirSync(d, { recursive: true })
})

/* ------------------------------------------------------------------ 设置 */
const SETTINGS_FILE = path.join(DATA, 'settings.json')

// 出厂默认。key 留空 —— 真正的 key 放在 data/settings.json 里，
// 由设置页管，不写进源码（源码会进 git，key 会漏）。
const DEFAULTS = {
  base: 'https://apihub.agnes-ai.com/v1',
  model: 'agnes-3.0-flash',
  key: '',
  temp: 0.8,
  ad_pos: 'none',
  ad_text: '',
  ad_url: '',
  // 中段广告条挂多久（秒）。8 秒念不完一句完整的话，所以给 8 / 16 / 25 三档。
  ad_sec: 8,
  tts_engine: 'sapi',
  // 备用模型：主模型超时/报错时自动顶上，格式 [{base, key, model}]
  fallback: [],
}

function loadSettings() {
  let s = {}
  try {
    s = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
  } catch (e) {
    s = {}
  }
  s = Object.assign({}, DEFAULTS, s)
  s.keys = normalizeKeys(s)
  return s
}
function saveSettings(patch) {
  const s = Object.assign(loadSettings(), patch || {})
  s.keys = normalizeKeys(s)
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(s, null, 2), 'utf8')
  return s
}

// 归一化 key 池：兼容旧的 s.key + s.fallback，统一成 s.keys 数组（只放内存，不回写文件）。
// 每条 key 的字段严格固定，前端靠 id 删改，靠 cooldownUntil/failCount 显示状态。
function normalizeKeys(s) {
  if (Array.isArray(s.keys) && s.keys.length) {
    return s.keys.map((k) => ({
      id: String(k.id || '') || genKeyId(k.base, k.model, k.key),
      name: String(k.name || ''),
      base: String(k.base || '').replace(/\/+$/, ''),
      model: String(k.model || ''),
      key: String(k.key || ''),
      enabled: k.enabled === false ? false : true,
      failCount: Number(k.failCount) || 0,
      lastError: String(k.lastError || ''),
      lastUsedAt: Number(k.lastUsedAt) || 0,
      cooldownUntil: Number(k.cooldownUntil) || 0,
    }))
  }
  // 没有 s.keys：用旧 s.key + s.fallback 拼出来
  const out = []
  if (s.key) out.push(mkKey(s.name || '', s.base, s.model, s.key))
  const fb = Array.isArray(s.fallback) ? s.fallback : []
  for (const f of fb) {
    if (f && f.key && f.base && f.model) out.push(mkKey(f.name || '', f.base, f.model, f.key))
  }
  return out
}

function genKeyId(base, model, key) {
  // 稳定 id：同一条 key 无论什么时候算，id 都一样。
  // 早先是用 Date.now() 生成的 —— 那样每次 loadSettings 把旧配置迁移成池子，
  // id 都会变一次，前端刚拿到列表，点「删除」就已经找不到那条了。
  const h = crypto.createHash('sha1').update(String(base) + '|' + String(model) + '|' + String(key)).digest('hex')
  return 'k_' + h.slice(0, 10)
}

function mkKey(name, base, model, key) {
  return {
    id: genKeyId(base, model, key),
    name: String(name || ''),
    base: String(base || '').replace(/\/+$/, ''),
    model: String(model || ''),
    key: String(key || ''),
    enabled: true,
    failCount: 0,
    lastError: '',
    lastUsedAt: 0,
    cooldownUntil: 0,
  }
}

function maskKey(k) {
  const v = String(k || '')
  if (!v) return ''
  // 前端会把这里产出的脱敏值原样回传（「不改 key 只改名」的场景），
  // 所以 POST /api/keys 靠「含 **** 就当没传」来判断。
  // 两边的格式必须是同一个 —— 早先这里用省略号，前端回传时判定不上，
  // 结果把真 key 覆盖成了 "sk-Bkg0t…1cVX"。别改这个格式。
  if (v.length <= 12) return '****'
  return v.slice(0, 6) + '****' + v.slice(-4)
}

/* ------------------------------------------------------------- 访问口令 */
const TOKEN_FILE = path.join(DATA, 'app_token.txt')
function loadToken() {
  try {
    const t = fs.readFileSync(TOKEN_FILE, 'utf8').trim()
    if (/^\d{6}$/.test(t)) return t
  } catch (e) {
    /* 没有就生成 */
  }
  const t = String(Math.floor(100000 + Math.random() * 900000))
  try {
    fs.writeFileSync(TOKEN_FILE, t, 'utf8')
  } catch (e) {
    /* 写不下就内存里用 */
  }
  return t
}
const TOKEN = loadToken()

/* ---------------------------------------------------------------- ffmpeg */
function exeOk(p) {
  return new Promise((resolve) => {
    let done = false
    try {
      const c = spawn(p, ['-version'])
      c.on('error', () => !done && ((done = true), resolve(false)))
      c.on('close', (code) => !done && ((done = true), resolve(code === 0)))
    } catch (e) {
      resolve(false)
    }
  })
}

let FF = { ffmpeg: '', ffprobe: '', ok: false }

async function detectFfmpeg() {
  const s = loadSettings()
  const sep = process.platform === 'win32' ? '.exe' : ''
  const nodeDir = path.dirname(process.execPath)
  const win = process.platform === 'win32'
  const cands = [
    s.ffmpeg,
    process.env.FFMPEG,
    path.join(nodeDir, '..', 'ffmpeg', 'ffmpeg' + sep),
    path.join(nodeDir, 'ffmpeg', 'ffmpeg' + sep),
    path.join(__dirname, 'bin', 'ffmpeg' + sep),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'ffmpeg' + sep),
    win ? 'C:////ffmpeg////bin////ffmpeg.exe' : '',
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'ffmpeg', 'bin', 'ffmpeg' + sep),
    path.join(process.env.ProgramFiles || '', 'ffmpeg', 'bin', 'ffmpeg' + sep),
    path.join(process.env.ProgramData || '', 'chocolatey', 'bin', 'ffmpeg' + sep),
    'ffmpeg',
  ].filter(Boolean)
  for (const c of cands) {
    /* 带路径的先看一眼文件在不在。便携版的临时目录被清掉之后，exeOk 每次都要
     * 等一个 ENOENT 才返回 false，串起来能拖好几秒。 */
    if (/[\\/]/.test(c) && !fs.existsSync(c)) continue
    if (await exeOk(c)) {
      let probe = c.replace(/ffmpeg(\.exe)?$/i, (m) => (m.toLowerCase().endsWith('.exe') ? 'ffprobe.exe' : 'ffprobe'))
      if (!(await exeOk(probe))) probe = 'ffprobe'
      FF = { ffmpeg: c, ffprobe: probe, ok: true }
      return FF
    }
  }
  FF = { ffmpeg: '', ffprobe: '', ok: false }
  return FF
}

let ffCheckedAt = 0

/* 不带路径分隔符的（'ffmpeg'）走 PATH，算「在」；带路径的要看文件还在不在。 */
function ffOnDisk(p) {
  if (!p) return false
  if (!/[\\/]/.test(p)) return true
  try {
    return fs.existsSync(p)
  } catch (e) {
    return false
  }
}

/**
 * 用 ffmpeg 之前必须过这一道。
 *
 * 便携版把 ffmpeg 解压到 %TEMP%\<随机>\resources\ffmpeg，而启动器在退出时会删掉
 * 整个临时目录。如果这时引擎进程还活着（detached 的孤儿进程，或者刚关窗那一小段
 * 时间），FF 里存的绝对路径就悬空了 —— 进程还在、/api/health 还回 true，可每次
 * spawn 都是 ENOENT，于是「生成配音」「合成成片」「抽帧写解说词」一起废掉。
 * 2026-11-13 就踩到了：整个 resources/ffmpeg 目录消失，而 health 仍报 ffmpeg:true。
 */
async function ensureFF(force) {
  const stale = FF.ffmpeg && !ffOnDisk(FF.ffmpeg)
  if (FF.ok && !stale && !force) return FF
  /* 刚找过还没找到就别每次请求都重跑一遍 exeOk（那是十几个子进程） */
  if (!force && Date.now() - ffCheckedAt < 10000) return FF
  ffCheckedAt = Date.now()
  const before = FF.ffmpeg
  const r = await detectFfmpeg()
  if (r.ok && before && before !== r.ffmpeg) {
    console.log('[ffmpeg] ' + before + ' 不可用，改用 ' + r.ffmpeg)
  }
  return r
}

const FFMPEG_PATH = process.env.FFMPEG || 'ffmpeg'
const FFPROBE_PATH = process.env.FFPROBE || 'ffprobe'

function run(cmd, args, opt = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { cwd: opt.cwd, windowsHide: true })
    let out = ''
    let err = ''
    let killed = false
    const timer = setTimeout(() => {
      killed = true
      try {
        p.kill()
      } catch (e) {
        /* ignore */
      }
    }, opt.timeout || 1800000)
    p.stdout.on('data', (d) => {
      out += d
      if (opt.onStdout) opt.onStdout(d.toString())
    })
    p.stderr.on('data', (d) => {
      err += d
      if (opt.onStderr) opt.onStderr(d.toString())
    })
    p.on('error', async (e) => {
      clearTimeout(timer)
      /* 可执行文件不见了，不等于命令写错了。先重新找一次 ffmpeg 再跑，
       * 免得把「spawn C://...//Temp//xxx//ffmpeg.exe ENOENT」这种话甩给用户。 */
      if (e && e.code === 'ENOENT' && opt._retry !== false && /ffmpeg|ffprobe/i.test(String(cmd))) {
        try {
          const v = await ensureFF(true)
          const alt = /ffprobe/i.test(String(cmd)) ? v.ffprobe : v.ffmpeg
          if (v.ok && alt && alt !== cmd) {
            resolve(await run(alt, args, Object.assign({}, opt, { _retry: false })))
            return
          }
        } catch (_) {}
      }
      reject(e)
    })
    p.on('close', (code) => {
      clearTimeout(timer)
      resolve({ code, out, err, killed })
    })
  })
}

async function probe(file) {
  const r = await run(FF.ffprobe, ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', file], {
    timeout: 60000,
  })
  if (r.code !== 0) throw new Error('ffprobe 读不了这个文件：' + (r.err || '').slice(0, 200))
  const j = JSON.parse(r.out || '{}')
  const v = (j.streams || []).find((s) => s.codec_type === 'video') || (j.streams || [])[0] || {}
  const a = (j.streams || []).find((s) => s.codec_type === 'audio') || {}
  const dur = Number((j.format && j.format.duration) || v.duration || 0) || 0
  // r_frame_rate 形如 30000/1001，转成小数，取整到 2 位，合成时用它保持一致
  let fps = 25
  const raw = String(v.r_frame_rate || '')
  if (raw.includes('/')) {
    const [n, d] = raw.split('/').map(Number)
    if (n && d) fps = Math.round((n / d) * 100) / 100
  } else if (Number(raw)) {
    fps = Number(raw)
  }
  return {
    dur: Math.round(dur * 100) / 100,
    w: Number(v.width) || 0,
    h: Number(v.height) || 0,
    fps,
    hasAudio: !!a.codec_type,
    vcodec: v.codec_name || '',
    size: Number((j.format && j.format.size) || 0) || 0,
  }
}

/* ------------------------------------------------------- 画面冻结区间解析 */
/**
 * 把 freezedetect 的 stderr 解析成「合并后的区间并集总长」。
 * 不能直接累加所有 freeze_duration —— 连续的冻结会被切成多段（0→5、5→10 是同一冻结），
 * 累加遇到重叠就会算重。正确做法：start/end 配对成区间，合并重叠/相邻（容忍 0.5 秒缝隙）。
 * 不同 ffmpeg 版本字段名可能带 lavfi.freezedetect. 前缀，正则里两种都匹配。
 */
function freezeUnionSec(errText) {
  const segs = []
  let cur = null
  for (const line of String(errText).split(/\r?\n/)) {
    const m = line.match(/freezedetect\.(freeze_start|freeze_end|freeze_duration):\s*([\d.]+)/)
    if (!m) continue
    const v = Number(m[2]) || 0
    if (m[1] === 'freeze_start') cur = { a: v, b: v }
    else if (m[1] === 'freeze_end' && cur) {
      cur.b = v
      segs.push(cur)
      cur = null
    }
  }
  if (cur) segs.push(cur) // 片子结尾还在冻结，没有 end
  // 合并重叠/相邻区间
  segs.sort((x, y) => x.a - y.a)
  let total = 0
  let cs = null
  for (const s of segs) {
    if (!cs) {
      cs = { a: s.a, b: s.b }
      continue
    }
    if (s.a <= cs.b + 0.5) cs.b = Math.max(cs.b, s.b) // 容忍 0.5 秒缝隙
    else {
      total += cs.b - cs.a
      cs = { a: s.a, b: s.b }
    }
  }
  if (cs) total += cs.b - cs.a
  return { total, segs: segs.length }
}

/* ------------------------------------------------------------------- LLM */
/**
 * 把带图的多模态消息压成纯文字 —— 备用模型往往不支持 image_url。
 * 图看不见了，但至少能按标题和上下文写出一版稿子，不至于整单失败。
 */
function stripImages(messages) {
  return (messages || []).map((m) => {
    if (typeof m.content === 'string') return m
    if (!Array.isArray(m.content)) return m
    const texts = []
    let imgs = 0
    for (const part of m.content) {
      if (part && part.type === 'text') texts.push(String(part.text || ''))
      else if (part && part.type === 'image_url') imgs++
    }
    let body = texts.join('\n')
    if (imgs) {
      body +=
        `\n（原本附了 ${imgs} 张画面截图，但当前模型看不了图，` +
        '请根据上面的标题和上下文写，不要编造具体人物长相和台词。）'
    }
    return { role: m.role, content: body }
  })
}

/** 一次请求：返回 content，失败抛错。503/429 这类瞬时错误自动退避重试 */
async function callOnce(base, key, model, messages, temp, timeoutMs, maxTokens) {
  let lastErr = null
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return await callOnceRaw(base, key, model, messages, temp, timeoutMs, maxTokens)
    } catch (e) {
      lastErr = e
      const msg = String((e && e.message) || '')
      // 只有「服务端忙」才值得等，别对 400 参数错误白等 9 秒
      const busy = /503|429|服务繁忙|queue is full|ServiceUnavailable|overload|rate.?limit/i.test(msg)
      if (!busy || attempt === 2) throw e
      await new Promise((r) => setTimeout(r, 3000 * (attempt + 1)))
    }
  }
  throw lastErr
}

async function callOnceRaw(base, key, model, messages, temp, timeoutMs, maxTokens) {
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  let res
  try {
    res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + key },
      body: JSON.stringify({ model, messages, temperature: temp, max_tokens: maxTokens }),
      signal: ctrl.signal,
    })
  } catch (e) {
    clearTimeout(timer)
    const why = e && e.name === 'AbortError' ? '等了 ' + Math.round(timeoutMs / 1000) + ' 秒没回' : e && e.message
    throw new Error('连不上模型接口（' + base + '）：' + (why || String(e)))
  }
  clearTimeout(timer)
  const text = await res.text()
  let j
  try {
    j = JSON.parse(text)
  } catch (e) {
    throw new Error('模型返回的不是 JSON（HTTP ' + res.status + '）：' + text.slice(0, 200))
  }
  if (!res.ok) {
    const msg = j && j.error ? j.error.message || JSON.stringify(j.error) : text.slice(0, 200)
    throw new Error('模型接口报错（HTTP ' + res.status + '）：' + msg)
  }
  const msg = (j.choices && j.choices[0] && j.choices[0].message) || {}
  const content = String(msg.content || '')
  const reasoning = String(msg.reasoning_content || msg.reasoning || '')
  if (content.trim()) return content
  // 推理型模型（glm-4.5-air / deepseek-reasoner 之类）有时把正文全放在 reasoning_content 里，
  // 正文是空的。这里退回用 reasoning，否则这个 key 会被误判成「空内容」踢掉。
  if (reasoning.trim()) {
    const m = reasoning.match(/\{[\s\S]*\}\s*$/) // 里面常包着要的 JSON
    return m ? m[0] : reasoning.trim()
  }
  throw new Error('模型返回了空内容')
}

/* 从池子里挑候选：enabled===true 且不在冷却的，按 lastUsedAt 升序（最久没用的排前 = 真轮询） */
function pickCandidates(s, respectCooldown) {
  const now = Date.now()
  const cands = (s.keys || []).filter((k) => k && k.enabled !== false && k.key && k.base && k.model)
  // 注意 cands 是 const，不能写成 `cands = cands.filter(...)`（那会直接抛
  // "Assignment to constant variable."，整个 /api/script 全挂）。
  const live = respectCooldown ? cands.filter((k) => (k.cooldownUntil || 0) <= now) : cands
  return live.sort((a, b) => (a.lastUsedAt || 0) - (b.lastUsedAt || 0))
}

let keyPersistTimer = null
function persistKeyState(keys) {
  /* 轮询靠 lastUsedAt 排序，故障切换靠 cooldownUntil 冷却 —— 这两样如果只改内存，
   * loadSettings() 下次还是从文件重新读，值全是 0：
   *   排序结果永远一样 → 实际效果是「永远只用第一条」，轮询等于没做；
   *   冷却也不生效 → 坏 key 每次请求都要先撞一次墙，白等几十秒。
   * 所以状态必须落盘。攒 400ms 写一次，避免高频调用把磁盘写满。
   */
  if (keyPersistTimer) return
  keyPersistTimer = setTimeout(() => {
    keyPersistTimer = null
    try {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'))
      /* 只把「运行状态」四个字段合并回文件，key 列表以文件为准。
       * 早先是直接 `raw.keys = keys`（内存快照整体覆盖），结果：
       * 用户刚在设置页加了一条 KEY，恰好有一次写稿在跑，
       * 400ms 后这次落盘拿着修改前的 4 条快照把文件覆盖回去 —— 新加的 KEY 凭空消失。
       * 状态是运行态数据，配置是用户数据，两者必须分开写。
       */
      const mem = new Map((keys || []).map((k) => [k.id, k]))
      raw.keys = (Array.isArray(raw.keys) ? raw.keys : []).map((rk) => {
        const m = mem.get(rk.id)
        if (!m) return rk
        rk.failCount = Number(m.failCount) || 0
        rk.lastError = String(m.lastError || '')
        rk.lastUsedAt = Number(m.lastUsedAt) || 0
        rk.cooldownUntil = Number(m.cooldownUntil) || 0
        return rk
      })
      // 同步第一条到旧字段，老版本页面还按 base/model/key 读
      const first = raw.keys.find((k) => k && k.enabled !== false && k.key)
      if (first) {
        raw.base = first.base
        raw.model = first.model
        raw.key = first.key
      }
      fs.writeFileSync(SETTINGS_FILE, JSON.stringify(raw, null, 2), 'utf8')
    } catch (e) {
      /* 写不进去只影响下次的轮询顺序，不影响这次调用，别让合成因为写配置失败而挂掉 */
    }
  }, 400)
  if (keyPersistTimer.unref) keyPersistTimer.unref()
}

async function tryOne(k, msgs, temp, timeoutMs, maxTokens, s) {
  const base = k.base.replace(/\/+$/, '')
  // 每次调用前立刻写回 lastUsedAt（不等成功），让轮询顺序立刻摊平
  k.lastUsedAt = Date.now()
  try {
    const content = await callOnce(base, k.key, k.model, msgs, temp, timeoutMs, maxTokens)
    k.failCount = 0
    k.lastError = ''
    k.cooldownUntil = 0
    persistKeyState(s.keys)
    return content
  } catch (e) {
    // 模型不支持图片（400 + image/vision 字样）：去掉图再试一次
    const msg = String((e && e.message) || '')
    if (/400/.test(msg) && /image|vision|多模态|modality|unsupported.*content/i.test(msg)) {
      try {
        const content = await callOnce(base, k.key, k.model, stripImages(msgs), temp, timeoutMs, maxTokens)
        k.failCount = 0
        k.lastError = ''
        k.cooldownUntil = 0
        persistKeyState(s.keys)
        return content
      } catch (e2) {
        markFail(k, String((e2 && e2.message) || e2))
        throw e2
      }
    }
    markFail(k, msg)
    persistKeyState(s.keys)
    throw e
  }
}

function markFail(k, err) {
  k.failCount = (Number(k.failCount) || 0) + 1
  k.lastError = String(err || '').slice(0, 160)
  // 冷却到 now + min(10min, 30s × failCount) 之前不排它
  k.cooldownUntil = Date.now() + Math.min(600000, 30000 * k.failCount)
}

async function callLLM(messages, override) {
  const s = loadSettings()
  const o = override || {}
  const temp = o.temp != null ? Number(o.temp) : Number(s.temp) || 0.8
  const timeoutMs = Number(o.timeout) || 240000
  const maxTokens = Number(o.max_tokens) || 2400

  /* 显式给了 base/key/model 就只试这一条（测试某一个 KEY 的路径），不进池子 */
  if (o.key) {
    const base = String(o.base || s.base || DEFAULTS.base).replace(/\/+$/, '')
    const model = String(o.model || s.model || DEFAULTS.model)
    return await callOnce(base, String(o.key), model, messages, temp, timeoutMs, maxTokens)
  }

  /* 池子轮询：最久没用的排前，依次试；某条挂了冷却它、切下一条 */
  let cands = pickCandidates(s, true)
  const errs = []
  for (const k of cands) {
    try {
      const content = await tryOne(k, messages, temp, timeoutMs, maxTokens, s)
      return content
    } catch (e) {
      errs.push('· ' + (k.name || maskKey(k.key)) + '：' + String((e && e.message) || e).slice(0, 80))
    }
  }
  // 候选全失败且都因冷却被跳过 → 无视冷却再试一轮，别让用户干等 30 秒
  if (!cands.length) {
    cands = pickCandidates(s, false)
    for (const k of cands) {
      try {
        const content = await tryOne(k, messages, temp, timeoutMs, maxTokens, s)
        return content
      } catch (e) {
        errs.push('· ' + (k.name || maskKey(k.key)) + '：' + String((e && e.message) || e).slice(0, 80))
      }
    }
  }
  if (!cands.length) throw new Error('还没配模型 KEY：去「设置 → 模型」里加一个')
  throw new Error('所有模型都不可用：\n' + errs.join('\n'))
}

/** 秒或 mm:ss 或 hh:mm:ss → 秒 */
function toSec(v) {
  if (typeof v === 'number' && isFinite(v)) return Math.max(0, v)
  const s = String(v == null ? '' : v).trim()
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s)
  const m = s.match(/^(\d{1,2}):(\d{1,2})(?::(\d{1,2}))?/)
  if (!m) return 0
  if (m[3] != null) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  return Number(m[1]) * 60 + Number(m[2])
}

/**
 * 把模型返回揉成 {scenes, parsed}。
 * 模型很爱在 JSON 外面套 ```json 围栏，或者在前后加一句「好的，这是解说词」，
 * 所以先把最外层的大括号捞出来再 parse。
 */
function parseScenes(text, totalDur) {
  let body = String(text || '')
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (fence) body = fence[1]
  let data = null
  const first = body.indexOf('{')
  const last = body.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      data = JSON.parse(body.slice(first, last + 1))
    } catch (e) {
      data = null
    }
  }
  if (!data) return { scenes: [], parsed: false }
  const arr = Array.isArray(data.scenes) ? data.scenes : Array.isArray(data.segments) ? data.segments : null
  if (!arr || !arr.length) return { scenes: [], parsed: false }
  const scenes = arr
    .map((s, i) => {
      let lines = Array.isArray(s.lines)
        ? s.lines.map((x) => String(x || '').trim()).filter(Boolean)
        : s.text
        ? [String(s.text).trim()]
        : []
      // 模型经常偷懒，一段只塞一个七八十字的长句。
      // 配音是按句切的，这样会一口气念二十秒，听着像背课文 —— 按标点拆开。
      const out = []
      for (const ln of lines) {
        if (ln.length > 45) {
          const bits = ln
            .split(/(?<=[。！？!?；;])/)
            .map((x) => x.trim())
            .filter(Boolean)
          if (bits.length > 1) {
            out.push(...bits)
            continue
          }
        }
        out.push(ln)
      }
      lines = out
      return {
        start: toSec(s.start),
        end: toSec(s.end),
        name: String(s.name || s.title || '第 ' + (i + 1) + ' 段').trim(),
        lines,
        cue: String(s.cue || s.frame || '').trim(),
      }
    })
    .filter((s) => s.lines.length || s.name)
  // 模型给的 end 常缺失或倒挂，这里修一遍：按下一段的 start 补，最后一段用总时长
  for (let i = 0; i < scenes.length; i++) {
    const next = scenes[i + 1]
    if (!scenes[i].end || scenes[i].end <= scenes[i].start) {
      scenes[i].end = next ? Math.max(scenes[i].start + 2, next.start) : totalDur || scenes[i].start + 5
    }
  }
  return { scenes, parsed: true }
}

/* ------------------------------------------------------------------- TTS */
/**
 * 配音走 Windows 系统语音（System.Speech）。
 *
 * 为什么不是 Edge 在线音色：微软 2025 起给那个接口加了 Sec-MS-GEC 校验，
 * 本地三种握手（不同版本号、不带校验、旧参数）实测全部 403，这条路走不通。
 * 系统语音是离线的，装了就有，音质不如在线，但保证能出声。
 *
 * 一台机器只装了一个中文女声时，用变调做几档区分 —— 说实话，
 * 这不是「多音色」，是同一个人换了嗓音。
 */
const SAPI_SCRIPT = `
param([string]$out, [string]$txt, [string]$voice, [int]$rate, [int]$vol)
Add-Type -AssemblyName System.Speech
$s = New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SetOutputToWaveFile($out)
$s.Rate = $rate
$s.Volume = $vol
if ($voice) { try { $s.SelectVoice($voice) } catch { } }
$t = [IO.File]::ReadAllText($txt, [Text.Encoding]::UTF8)
$s.Speak($t)
$s.Dispose()
Write-Output 'DONE'
`

async function sapiVoiceList() {
  const sc = path.join(TMP, 'voices.ps1')
  fs.writeFileSync(
    sc,
    [
      'Add-Type -AssemblyName System.Speech',
      '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
      '$s.GetInstalledVoices() | ForEach-Object { $i = $_.VoiceInfo; Write-Output ($i.Name + "|" + $i.Gender + "|" + $i.Culture.Name) }',
      '$s.Dispose()',
    ].join('\n'),
    'utf8'
  )
  const r = await run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', sc], {
    timeout: 60000,
  })
  const list = []
  String(r.out || '')
    .split(/\r?\n/)
    .forEach((line) => {
      const p = line.trim().split('|')
      if (p.length >= 3 && p[0]) {
        list.push({
          name: p[0],
          gender: p[1] === 'Female' ? '女' : p[1] === 'Male' ? '男' : p[1],
          culture: p[2],
        })
      }
    })
  return list
}

/** 系统音色的英文名映射成中文，不然手机上一排 Microsoft xxx Desktop 没法选 */
function cnName(raw) {
  const low = String(raw || '').toLowerCase()
  const map = [
    ['huihui', '慧慧（女·中文）'],
    ['kangkang', '康康（男·中文）'],
    ['yaoyao', '瑶瑶（女·中文）'],
    ['xiaoxiao', '晓晓（女·中文）'],
    ['yunxi', '云希（男·中文）'],
    ['zira', 'Zira（女·英文）'],
    ['david', 'David（男·英文）'],
    ['mark', 'Mark（男·英文）'],
  ]
  for (const [k, v] of map) if (low.includes(k)) return v
  return String(raw || '').replace(/^Microsoft\s+/i, '').replace(/\s*Desktop$/i, '')
}

/** 给前端用的音色列表：系统音色 + 中文女声的变调档 */
function buildVoices(sys) {
  const out = []
  const cn = sys.filter((v) => /^zh/i.test(v.culture))
  const rest = sys.filter((v) => !/^zh/i.test(v.culture))
  /* 同一个系统音色也能听出不同味道：语速和音高改一改，就是「激昂」「快节奏」
   * 「低语」几种播讲腔。音色本身换不了（系统里就装了那么几个），
   * 但至少不同片子能有不同的讲法 —— 这就是没有在线音色时的下限。 */
  const TONES = [
    { suffix: '原声', pitch: 1.0, rate: 0, tags: [] },
    { suffix: '沉稳旁白', pitch: 0.94, rate: -1, tags: ['悬疑', '犯罪', '纪录片'] },
    { suffix: '低沉磁性', pitch: 0.88, rate: -2, tags: ['压抑', '复仇', '黑色'] },
    { suffix: '清亮', pitch: 1.12, rate: -1, tags: ['年轻', '都市', '轻快'] },
    { suffix: '激昂', pitch: 1.06, rate: 2, tags: ['热血', '战争', '动作'] },
    { suffix: '快节奏', pitch: 1.02, rate: 3, tags: ['吐槽', '盘点', '爽片'] },
    { suffix: '慢叙述', pitch: 0.96, rate: -3, tags: ['温情', '治愈', '情感'] },
    { suffix: '低语', pitch: 0.9, rate: -4, tags: ['恐怖', '惊悚', '悬念'] },
  ]
  cn.forEach((v) => {
    const base = cnName(v.name)
    const stem = base.replace(/（.*?）$/, '')
    TONES.forEach((t) => {
      out.push({
        id: 'sapi|' + v.name + '|' + t.pitch.toFixed(2) + '|' + t.rate,
        name: stem + '（' + t.suffix + '）',
        engine: 'sapi',
        gender: v.gender,
        culture: v.culture,
        tags: t.tags,
      })
    })
  })
  rest.forEach((v) => {
    out.push({ id: 'sapi|' + v.name + '|1.00|0', name: cnName(v.name) + '（' + v.culture + '）', engine: 'sapi', gender: v.gender, culture: v.culture, tags: [] })
  })
  return out
}

async function sapiSynth(text, voiceId, outMp3) {
  const parts = String(voiceId || '').split('|')
  const voice = parts[1] || ''
  const pitch = Number(parts[2] || 1) || 1
  const rate = Number(parts[3] || 0) || 0

  const wav = outMp3.replace(/\.mp3$/i, '.wav')
  const txt = path.join(TMP, 'tts_' + Date.now() + '.txt')
  // 文案走文件，不塞进命令行：中文引号、换行、$ 符号都不会把 PowerShell 脚本弄坏
  fs.writeFileSync(txt, String(text || ''), 'utf8')
  const sc = path.join(TMP, 'tts_' + Date.now() + '.ps1')
  fs.writeFileSync(sc, SAPI_SCRIPT, 'utf8')

  // 参数用 -File 后面的具名参数传，不做字符串替换 —— 替换会把 param 块里
  // 的 $out 也一起换掉，脚本直接语法错误。
  const r = await run(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', sc,
      '-out', wav, '-txt', txt, '-voice', String(voice || ''), '-rate', String(rate), '-vol', '100'],
    { timeout: 180000 }
  )
  let wavOk = false
  try {
    wavOk = fs.statSync(wav).size > 2000
  } catch (e) {
    wavOk = false
  }
  if (!wavOk) {
    throw new Error('系统语音没出声：' + (r.err || r.out || '没有任何输出').slice(0, 200))
  }

  // wav → mp3（顺便变调）。变调用 asetrate 改采样率再拉回时长，音高变、语速不变。
  const args = ['-y', '-i', wav]
  if (Math.abs(pitch - 1) > 0.01) {
    const sr = 22050
    args.push('-filter:a', `asetrate=${Math.round(sr * pitch)},aresample=${sr},atempo=${(1 / pitch).toFixed(4)}`)
  }
  args.push('-c:a', 'libmp3lame', '-b:a', '96k', outMp3)
  const e = await run(FF.ffmpeg, args, { timeout: 180000 })
  try {
    fs.unlinkSync(wav)
  } catch (err) {
    /* ignore */
  }
  try {
    fs.unlinkSync(txt)
  } catch (err) {
    /* ignore */
  }
  try {
    fs.unlinkSync(sc)
  } catch (err) {
    /* ignore */
  }
  if (e.code !== 0) throw new Error('配音转 mp3 失败：' + (e.err || '').slice(-300))

  // 必须验一下产物是不是真音频。上一版「成功」了却存下一张 15KB 的 HTML 错误页，
  // 前端以为配音好了，合成时才炸。
  const p = await probe(outMp3)
  if (!p.dur || p.dur < 0.3) throw new Error('配音文件是空的（' + (p.dur || 0) + ' 秒）')
  return { seconds: p.dur, engine: 'sapi' }
}

/* ======================================================================
 * 在线音色（微软 Edge TTS）
 *
 * 系统语音通常只装了一个「慧慧」，配什么片都是同一个声音，听三分钟就腻。
 * Edge 那边有二十多个中文音色（年轻男声、沧桑旁白、东北话、粤语、台湾腔），
 * 还能按百分比调语速和音高 —— 这才是听书那种「一个人一本小说」的效果。
 *
 * 为什么走 Python 而不是自己实现：它要 Sec-MS-GEC 签名，算法是刻意混淆过的
 * （自定义 SHA256 初值 + CS64 混淆），用 JS 复刻既容易错，微软一改就全废。
 * 机器上有 Python + edge_tts 就用它，没有就老老实实退回系统语音 ——
 * 「少几个音色」比「点了合成报错」好得多。
 * ====================================================================== */
/**
 * 在线音色表（edge-tts）。
 *
 * ★ 只能用真实存在的 base voice。2026-11-13 用户抱怨「男声一个都没有」，
 *   一部分原因是 Python 没被找到，另一部分是这张表里我凭想当然写了 6 个
 *   根本不存在的音色（云野/云泽/晓墨/晓萱/晓辰/晓睿）—— 选中就合成失败，
 *   等于列表看着热闹、一半是哑的。
 *   微软 zh 系列实际只有 14 个 base voice：
 *     zh-CN  晓晓(女) 晓伊(女) 云健(男) 云希(男) 云夏(男) 云扬(男) 小北(东北女) 小妮(陕西女)
 *     zh-HK  曉曼(女) 曉佳(女) 雲龍(男)
 *     zh-TW  曉臻(女) 曉雨(女) 雲哲(男)
 *   男声只有 6 个，靠 rate/pitch 变调拉出不同气质，所以同一个 base voice
 *   会重复出现，只是语速和音高不同 —— 听感差别比想象中大。
 *   下面的 edgeVoiceList() 还会用真实名单再过滤一遍，双保险。
 */
const EDGE_PRESETS = [
  /* ---------------- 男声 12 档 ---------------- */
  { v: 'zh-CN-YunjianNeural', r: '+0%', p: '-1Hz', name: '云健 · 沉稳旁白（纪录片/悬疑）', g: '男', tags: ['悬疑', '纪录片', '犯罪', '沉稳'] },
  { v: 'zh-CN-YunjianNeural', r: '-8%', p: '-4Hz', name: '云健 · 低沉磁性（黑色/复仇）', g: '男', tags: ['悬疑', '犯罪', '压抑', '压抑'] },
  { v: 'zh-CN-YunjianNeural', r: '+10%', p: '+1Hz', name: '云健 · 激昂高燃（战争/动作）', g: '男', tags: ['热血', '战争', '动作'] },
  { v: 'zh-CN-YunjianNeural', r: '-16%', p: '-3Hz', name: '云健 · 沧桑老者（年代/回忆）', g: '男', tags: ['年代', '历史', '乡土', '回忆'] },
  { v: 'zh-CN-YunxiNeural', r: '+4%', p: '+1Hz', name: '云希 · 年轻清亮（都市/爱情）', g: '男', tags: ['都市', '爱情', '爽片', '年轻'] },
  { v: 'zh-CN-YunxiNeural', r: '+20%', p: '+3Hz', name: '云希 · 快节奏爆点（爽片/盘点）', g: '男', tags: ['爽片', '盘点', '快节奏', '搞笑'] },
  { v: 'zh-CN-YunxiNeural', r: '-8%', p: '-2Hz', name: '云希 · 温柔低语（治愈/独白）', g: '男', tags: ['治愈', '情感', '温情'] },
  { v: 'zh-CN-YunyangNeural', r: '+6%', p: '+1Hz', name: '云扬 · 新闻播报（科普/纪实）', g: '男', tags: ['科普', '纪实', '纪录片'] },
  { v: 'zh-CN-YunyangNeural', r: '+16%', p: '+2Hz', name: '云扬 · 热血战意（体育/燃向）', g: '男', tags: ['热血', '战争', '体育', '动作'] },
  { v: 'zh-CN-YunxiaNeural', r: '+10%', p: '+3Hz', name: '云夏 · 少年感（校园/成长）', g: '男', tags: ['校园', '成长', '轻松'] },
  { v: 'zh-HK-WanLungNeural', r: '+2%', p: '+0Hz', name: '雲龍 · 粤语男（港片/警匪）', g: '男', tags: ['香港', '粤语', '警匪', '犯罪'] },
  { v: 'zh-TW-YunJheNeural', r: '+4%', p: '+0Hz', name: '雲哲 · 台湾男（台剧/青春）', g: '男', tags: ['台湾', '台剧', '青春'] },

  /* ---------------- 女声 14 档 ---------------- */
  { v: 'zh-CN-XiaoxiaoNeural', r: '+0%', p: '+0Hz', name: '晓晓 · 温柔知性（情感/治愈）', g: '女', tags: ['情感', '治愈', '温情'] },
  { v: 'zh-CN-XiaoxiaoNeural', r: '-10%', p: '-2Hz', name: '晓晓 · 低沉叙事（悬疑/故事）', g: '女', tags: ['悬疑', '恐怖', '故事', '推理'] },
  { v: 'zh-CN-XiaoxiaoNeural', r: '+14%', p: '+2Hz', name: '晓晓 · 明亮轻快（盘点/日常）', g: '女', tags: ['盘点', '快节奏', '日常'] },
  { v: 'zh-CN-XiaoxiaoNeural', r: '-18%', p: '-3Hz', name: '晓晓 · 气声耳语（惊悚/私语）', g: '女', tags: ['惊悚', '悬疑', '压抑'] },
  { v: 'zh-CN-XiaoyiNeural', r: '+6%', p: '+3Hz', name: '晓伊 · 甜妹俏皮（甜宠/喜剧）', g: '女', tags: ['甜宠', '喜剧', '年轻'] },
  { v: 'zh-CN-XiaoyiNeural', r: '+18%', p: '+4Hz', name: '晓伊 · 快嘴吐槽（吐槽/鬼畜）', g: '女', tags: ['吐槽', '快节奏', '搞笑'] },
  { v: 'zh-CN-XiaoyiNeural', r: '-6%', p: '+0Hz', name: '晓伊 · 软糯撒娇（甜宠/恋爱）', g: '女', tags: ['甜宠', '爱情', '温柔'] },
  { v: 'zh-CN-liaoning-XiaobeiNeural', r: '+6%', p: '+0Hz', name: '小北 · 东北话（接地气/搞笑）', g: '女', tags: ['东北', '方言', '搞笑', '乡土'] },
  { v: 'zh-CN-shaanxi-XiaoniNeural', r: '+6%', p: '+0Hz', name: '小妮 · 陕西话（乡土/亲切）', g: '女', tags: ['陕西', '方言', '乡土'] },
  { v: 'zh-HK-HiuMaanNeural', r: '+4%', p: '+0Hz', name: '曉曼 · 粤语女（港片/港剧）', g: '女', tags: ['香港', '粤语', '港片'] },
  { v: 'zh-HK-HiuGaaiNeural', r: '-6%', p: '-1Hz', name: '曉佳 · 粤语女·沉静（港片/怀旧）', g: '女', tags: ['香港', '粤语', '年代'] },
  { v: 'zh-TW-HsiaoChenNeural', r: '+4%', p: '+1Hz', name: '曉臻 · 台湾女（台剧/温柔）', g: '女', tags: ['台湾', '台剧', '温柔'] },
  { v: 'zh-TW-HsiaoYuNeural', r: '+10%', p: '+2Hz', name: '曉雨 · 台湾女·活泼（台剧/青春）', g: '女', tags: ['台湾', '台剧', '青春', '轻松'] },
  { v: 'zh-CN-XiaoxiaoNeural', r: '+6%', p: '-1Hz', name: '晓晓 · 综艺旁白（娱乐/八卦）', g: '女', tags: ['娱乐', '八卦', '盘点'] },
];

let _edge = { at: 0, ok: false, py: '' }

let _pyCache = []

/**
 * 找 Python。
 *
 * 原来只查 PATH 里的 python/python3 和 %LOCALAPPDATA%\Programs\Python\*。
 * 2026-11-13 用户反馈「只有女声、男声一个都没有」，查下来是：这台机器上
 * Python 3.13 + edge-tts 都装好了，但装在 .workbuddy 的私有目录里，
 * engine 从 PATH 里看不到它 → edgeReady() 判断不可用 → 音色表只剩
 * Windows 自带的「慧慧」（女）和 Zira（英文女）。于是「没有一个男声」。
 *
 * 所以候选目录要铺开：官方安装器（含按用户安装）、Python Launcher、
 * Program Files、根目录、conda，以及各种自带 Python 的运行时目录。
 * 顺序即优先级：官方的优先，私有运行时的放后面。
 */
function _pyCandidates() {
  if (_pyCache.length) return _pyCache
  const out = []
  const add = (p) => {
    if (p && out.indexOf(p) < 0) out.push(p)
  }
  const win = process.platform === 'win32'
  const exe = win ? 'python.exe' : 'python'
  const env = process.env
  const home = env.USERPROFILE || env.HOME || ''

  if (env.VSX_PYTHON) add(env.VSX_PYTHON)
  add('python')
  add('python3')
  if (win) add('py')

  /* 往一个目录里扫一层子目录，把 name 命中的都收进来 */
  const scan = (base, filter, sub) => {
    if (!base) return
    try {
      const dir = sub ? path.join(base, sub) : base
      fs.readdirSync(dir).forEach((d) => {
        if (filter && !filter.test(d)) return
        const f = sub ? path.join(dir, d, exe) : path.join(dir, d)
        try {
          if (fs.statSync(f).isFile()) add(f)
        } catch (e) {}
      })
    } catch (e) {
      /* 目录不存在很正常，继续看下一个 */
    }
  }

  /* ① 官方安装器：按用户装 / 全体装 / 老式默认路径 */
  scan(env.LOCALAPPDATA, /^Python3/i, path.join('Programs', 'Python'))
  scan(env.ProgramFiles, /^Python3/i)
  scan(env['ProgramFiles(x86)'], /^Python3/i)
  if (win) {
    scan('C:////', /^Python3/i)
  }
  add(home ? path.join(env.LOCALAPPDATA || '', 'Programs', 'Python', 'Launcher', 'py.exe') : '')

  /* ② conda / miniconda */
  scan(path.join(home, 'anaconda3'), null)
  scan(path.join(home, 'miniconda3'), null)

  /* ③ 各种「自带 Python 的运行时」。工作流工具、AI 客户端、IDE 插件常把
   *    Python 塞在自己的目录里，PATH 里一个都看不见。用户装了 edge-tts 却没生效，
   *    多半就落在这一类。 */
  scan(path.join(home, '.workbuddy', 'binaries', 'python', 'versions'), null)
  scan(path.join(home, '.codex', 'binaries', 'python', 'versions'), null)
  scan(path.join(env.LOCALAPPDATA || '', 'Programs'), /^Python/i)
  scan(path.join(env.LOCALAPPDATA || '', 'uv', 'python'), null)
  scan(path.join(home, '.local', 'share', 'uv', 'python'), null)

  /* ④ 兜底：注册表里登记的安装路径。只在上面全落空时才值得起个进程，
   *    所以放最后，而且失败就算了。 */
  if (win && !out.some((x) => x !== 'python' && x !== 'python3' && x !== 'py')) {
    try {
      const cp = require('child_process')
      for (const hive of ['HKCU', 'HKLM']) {
        const r = cp.execSync(
          `reg query "${hive}\\SOFTWARE\\Python\\PythonCore" /s /v ExecutablePath`,
          { encoding: 'utf8', timeout: 4000, windowsHide: true }
        )
        String(r || '').replace(/ExecutablePath\s+REG_SZ\s+(.+)/g, (m, f) => {
          add(String(f).trim())
          return m
        })
      }
    } catch (e) {
      /* 没装就不查了 */
    }
  }

  _pyCache = out
  return out
}

/** 有没有可用的 Python + edge_tts。结果缓存 10 分钟，别每次都 spawn 一个进程试。 */
async function edgeReady() {
  if (Date.now() - _edge.at < 10 * 60 * 1000) return _edge
  _edge = { at: Date.now(), ok: false, py: '' }
  for (const py of _pyCandidates()) {
    const r = await run(py, ['-c', 'import edge_tts'], { timeout: 15000 })
    if (!r.code && !r.err) {
      _edge = { at: Date.now(), ok: true, py }
      break
    }
  }
  return _edge
}

/* 微软那边真正存在的 voice 名单，拿到之后缓存 6 小时 */
let _edgeReal = { at: 0, names: [] }

async function edgeRealVoices(py) {
  if (Date.now() - _edgeReal.at < 6 * 3600 * 1000) return _edgeReal.names
  try {
    const r = await run(py, ['-m', 'edge_tts', '--list-voices'], { timeout: 45000 })
    const names = String(r.out || '')
      .split(/\r?\n/)
      .map((l) => l.trim().split(/\s+/)[0])
      /* 别写死成「语言-地区-名字」三段：方言音的格式是
       * zh-CN-liaoning-XiaobeiNeural，多一段，三段式正则会把小北、小妮
       * 两个方言音色整个滤掉 —— 列表里方言档凭空消失，用户以为没做。 */
      .filter((x) => /^[a-z]{2,3}-.+Neural$/.test(x))
    if (names.length > 20) {
      _edgeReal = { at: Date.now(), names }
      return names
    }
  } catch (e) {
    /* 拿不到就信任预设，别把整张表清空 */
  }
  return _edgeReal.names
}

/**
 * 列表里只留真实存在的 base voice。
 *
 * 这一步是给「预设写错」兜底的：合成时才报错，用户根本不知道为什么。
 * 拿不到真实名单（离线）就不校验 —— 宁可让用户选到哑的，也不能把整张表清掉。
 */
async function edgeVoiceList() {
  const st = await edgeReady()
  const real = st.ok ? await edgeRealVoices(st.py) : []
  const out = EDGE_PRESETS.filter((x) => !real.length || real.indexOf(x.v) >= 0)
  if (real.length && out.length < EDGE_PRESETS.length) {
    const bad = EDGE_PRESETS.filter((x) => real.indexOf(x.v) < 0).map((x) => x.v)
    console.log('[voices] 这些音色线上已不存在，已隐藏：' + bad.join(', '))
  }
  return out.map((x) => ({
    id: 'edge|' + x.v + '|' + x.r + '|' + x.p,
    name: x.name,
    engine: 'edge',
    gender: x.g,
    culture: /^zh-HK/.test(x.v) ? 'zh-HK' : /^zh-TW/.test(x.v) ? 'zh-TW' : 'zh-CN',
    tags: x.tags,
  }))
}

/**
 * 用 Edge 合成。
 * 文案走 --file 而不是命令行：解说稿里有引号、括号、换行，
 * 拼进命令行会被 shell 吃掉一半（系统语音那边也是同样的原因）。
 */
async function edgeSynth(text, voiceId, outMp3) {
  const parts = String(voiceId || '').split('|')
  const voice = parts[1] || 'zh-CN-YunxiNeural'
  const rate = parts[2] || '+0%'
  const pitch = parts[3] || '+0Hz'
  const st = await edgeReady()
  if (!st.ok) throw new Error('没有可用的 Python + edge_tts')

  const txt = path.join(TMP, 'edge_' + Date.now() + '.txt')
  fs.writeFileSync(txt, String(text || ''), 'utf8')
  const raw = outMp3.replace(/\.mp3$/i, '.raw.mp3')
  const r = await run(
    st.py,
    /* ★ rate/pitch 必须用「--rate=-6%」这种等号写法。
     * 写成「--rate -6%」时 argparse 会把 -6% 当成一个未知选项，
     * 直接打印用法错误退出 —— 表现是「在线配音失败」但看不出原因。 */
    ['-m', 'edge_tts', '--voice=' + voice, '--rate=' + rate, '--pitch=' + pitch,
      '--file=' + txt, '--write-media=' + raw],
    { timeout: 180000 }
  )
  try { fs.unlinkSync(txt) } catch (e) {}
  let size = 0
  try { size = fs.statSync(raw).size } catch (e) { size = 0 }
  if (r.code !== 0 || size < 2000) {
    try { fs.unlinkSync(raw) } catch (e) {}
    throw new Error('在线配音失败：' + String(r.err || r.out || '没有产物').slice(-200))
  }
  /* 统一重采样成 24k 单声道：在线音色是 24k/48k 混着的，
   * 不统一的话几节配音拼起来音量忽大忽小，成片里特别明显。 */
  const e = await run(FF.ffmpeg, ['-y', '-i', raw, '-ar', '24000', '-ac', '1',
    '-c:a', 'libmp3lame', '-b:a', '96k', outMp3], { timeout: 120000 })
  try { fs.unlinkSync(raw) } catch (e2) {}
  if (e.code !== 0) throw new Error('在线配音转码失败')
  const p = await probe(outMp3)
  if (!p.dur || p.dur < 0.3) throw new Error('在线配音产物是空的')
  return { seconds: p.dur, engine: 'edge' }
}

/** 在线音色挂了就退回系统语音，别让用户卡在「合成失败」上 */
function sapiFallbackId(voices, gender) {
  const cn = (voices || []).filter((v) => v.engine === 'sapi' && /^zh/i.test(v.culture || ''))
  const hit = cn.find((v) => !gender || v.gender === gender) || cn[0]
  return hit ? hit.id : ''
}

/* ------------------------------------------------------- Kokoro 本地配音 */
/**
 * 为什么要有这一路：
 *   edge-tts 音质好、零体积，但它要联网。断网、微软改接口、公司网络封端口，
 *   都会让「生成配音」直接失败 —— 而配音是成片的必需品，不能有单点。
 *   Kokoro-82M 是 MIT 开源的小模型，跑在 CPU 上就够，装上之后断网也能配音。
 *
 * 为什么同一个 base voice 有好多档：
 *   Kokoro 中文只有 8 个 base voice（4 男 4 女）。用户要的是「选择够多」，
 *   所以用语速 + 音高（ffmpeg 重采样，不改时长）把每个 base 拉出几种气质。
 *   就像一个人憋着嗓子说话、笑着说话 —— 听感差别比数字上看着大。
 */
const KOKO_PRESETS = [
  /* ---------------- 男声 7 档 ---------------- */
  { v: 'zm_yunjian', s: 0.95, p: 1.0, name: '云健 · 沉稳旁白（本地）', g: '男', tags: ['悬疑', '纪录片', '犯罪', '沉稳'] },
  { v: 'zm_yunjian', s: 0.87, p: 0.93, name: '云健 · 低沉磁性（本地）', g: '男', tags: ['犯罪', '压抑', '悬疑', '年代'] },
  { v: 'zm_yunjian', s: 1.06, p: 1.03, name: '云健 · 激昂高燃（本地）', g: '男', tags: ['热血', '战争', '动作'] },
  { v: 'zm_yunxi', s: 1.0, p: 1.05, name: '云希 · 年轻清亮（本地）', g: '男', tags: ['都市', '爱情', '爽片', '年轻'] },
  { v: 'zm_yunxi', s: 1.16, p: 1.06, name: '云希 · 快节奏爆点（本地）', g: '男', tags: ['爽片', '盘点', '快节奏', '搞笑'] },
  { v: 'zm_yunyang', s: 1.0, p: 1.0, name: '云扬 · 新闻播报（本地）', g: '男', tags: ['科普', '纪实', '纪录片'] },
  { v: 'zm_yunxia', s: 1.08, p: 1.08, name: '云夏 · 少年感（本地）', g: '男', tags: ['校园', '成长', '轻松'] },
  /* ---------------- 女声 8 档 ---------------- */
  { v: 'zf_xiaoxiao', s: 0.95, p: 1.0, name: '晓晓 · 温柔知性（本地）', g: '女', tags: ['情感', '治愈', '温情'] },
  { v: 'zf_xiaoxiao', s: 0.88, p: 0.96, name: '晓晓 · 低沉叙事（本地）', g: '女', tags: ['悬疑', '恐怖', '故事', '推理'] },
  { v: 'zf_xiaoxiao', s: 1.1, p: 1.03, name: '晓晓 · 明亮轻快（本地）', g: '女', tags: ['盘点', '日常', '快节奏'] },
  { v: 'zf_xiaoyi', s: 1.02, p: 1.06, name: '晓伊 · 甜妹俏皮（本地）', g: '女', tags: ['甜宠', '喜剧', '年轻'] },
  { v: 'zf_xiaoyi', s: 1.18, p: 1.07, name: '晓伊 · 快嘴吐槽（本地）', g: '女', tags: ['吐槽', '快节奏', '搞笑'] },
  { v: 'zf_xiaobei', s: 0.95, p: 0.95, name: '小北 · 沉静厚实（本地）', g: '女', tags: ['年代', '乡土', '压抑'] },
  { v: 'zf_xiaoni', s: 1.0, p: 1.02, name: '小妮 · 亲切日常（本地）', g: '女', tags: ['乡土', '日常', '温情'] },
]

let _koko = { at: 0, ok: false, py: '', why: '' }
let _kokoW = null
let _kokoSeq = 0
let _kokoBuf = ''
const _kokoWait = new Map()

function kokoLog(msg) {
  try { console.log('[koko] ' + msg) } catch (e) {}
}

function kokoPaths() {
  const dir = path.join(VOICE, 'models')
  return { model: path.join(dir, 'kokoro-v1.0.onnx'), voices: path.join(dir, 'voices-v1.0.bin'), dir }
}

/**
 * 本地配音能不能用。三件事都齐才行：模型文件在、Python 在、Python 里装了包。
 * 少一样就把原因记下来 —— 前端只说「不可用」，用户根本不知道要装什么。
 */
async function kokoReady(force) {
  if (!force && Date.now() - _koko.at < 60000) return _koko
  const p = kokoPaths()
  const st = await edgeReady()
  const why = []
  if (!fs.existsSync(p.model)) why.push('缺 kokoro-v1.0.onnx')
  if (!fs.existsSync(p.voices)) why.push('缺 voices-v1.0.bin')
  if (!st.ok) why.push('没找到 Python')
  if (why.length) {
    _koko = { at: Date.now(), ok: false, py: '', why: why.join('，') }
    return _koko
  }
  const r = await run(st.py, ['-c', 'import kokoro_onnx, misaki, onnxruntime'], { timeout: 40000 })
  if (r.code !== 0) {
    _koko = { at: Date.now(), ok: false, py: st.py, why: '没装 kokoro-onnx / misaki（pip install kokoro-onnx "misaki[zh]"）' }
    return _koko
  }
  _koko = { at: Date.now(), ok: true, py: st.py, why: '' }
  return _koko
}

/**
 * 常驻 worker。
 *
 * 为什么不让每次合成起一个新进程：模型 325MB，加载 + jieba 建词典要 6 秒左右。
 * 一段解说词切成十几段，每段都重来就是两分钟白等。所以一个进程一直跑，
 * 用 stdin/stdout 逐行收发 JSON（协议见 voice/kokoro_worker.py 顶部）。
 */
function kokoEnsureWorker(py) {
  if (_kokoW && _kokoW.exitCode === null && !_kokoW.killed) return _kokoW
  const script = path.join(VOICE, 'kokoro_worker.py')
  if (!fs.existsSync(script)) {
    kokoLog('缺少 worker 脚本：' + script)
    return null
  }
  const w = spawn(py, [script], {
    cwd: ROOT,
    windowsHide: true,
    env: Object.assign({}, process.env, {
      PYTHONIOENCODING: 'utf-8',
      PYTHONUTF8: '1',
      PYTHONUNBUFFERED: '1',
    }),
  })
  w.stdout.setEncoding('utf8')
  w.stdout.on('data', (d) => {
    _kokoBuf += d
    let i
    while ((i = _kokoBuf.indexOf('\n')) >= 0) {
      const line = _kokoBuf.slice(0, i).trim()
      _kokoBuf = _kokoBuf.slice(i + 1)
      if (!line) continue
      let m = null
      try { m = JSON.parse(line) } catch (e) { continue }
      if (!m.id) { kokoLog(m.ok ? 'worker 就绪' : 'worker 初始化失败：' + m.error); continue }
      const fn = _kokoWait.get(m.id)
      if (fn) {
        _kokoWait.delete(m.id)
        fn(m)
      }
    }
  })
  w.stderr.on('data', (d) => {
    const s = String(d).trim()
    if (s) kokoLog(s.slice(0, 240))
  })
  w.on('error', (e) => kokoLog('worker 起不来：' + ((e && e.message) || e)))
  w.on('exit', (c) => {
    kokoLog('worker 退出 code=' + c)
    _kokoW = null
    for (const [, fn] of _kokoWait) fn({ ok: false, error: 'worker 已退出' })
    _kokoWait.clear()
  })
  _kokoW = w
  return w
}

/** 用 Kokoro 合成一段。返回 { seconds, engine } */
async function kokoSynth(text, voiceId, outMp3) {
  const parts = String(voiceId || '').split('|')
  const voice = parts[1] || 'zf_xiaoxiao'
  const speed = Number(parts[2]) || 1
  const pitch = Number(parts[3]) || 1
  const st = await kokoReady()
  if (!st.ok) throw new Error('本地配音还没准备好' + (st.why ? '：' + st.why : ''))
  const w = kokoEnsureWorker(st.py)
  if (!w) throw new Error('本地配音进程起不来')

  const id = 'k' + (++_kokoSeq)
  const wav = path.join(TMP, 'koko_' + Date.now() + '_' + _kokoSeq + '.wav')
  const res = await new Promise((resolve) => {
    const timer = setTimeout(() => {
      _kokoWait.delete(id)
      resolve({ ok: false, error: '合成超时（180 秒），这段太长或者电脑太忙' })
    }, 180000)
    _kokoWait.set(id, (m) => { clearTimeout(timer); resolve(m) })
    try {
      w.stdin.write(JSON.stringify({ id, text, voice, speed, out: wav }) + '\n')
    } catch (e) {
      clearTimeout(timer)
      _kokoWait.delete(id)
      resolve({ ok: false, error: '写不进配音进程：' + ((e && e.message) || e) })
    }
  })
  if (!res.ok) {
    try { fs.unlinkSync(wav) } catch (e) {}
    throw new Error('本地配音失败：' + (res.error || '没有产物'))
  }

  /* 音高：asetrate 把采样率抬/降 → 音高跟着变、时长也变；
   * 再 atempo 把时长拉回来（系数取倒数）。这样「沉稳」和「激昂」是
   * 同一个人的不同气质，而不是快放慢放。 */
  const args = ['-y', '-i', wav]
  if (Math.abs(pitch - 1) > 0.01) {
    args.push('-af', [
      `asetrate=24000*${pitch.toFixed(3)}`,
      'aresample=24000',
      `atempo=${(1 / pitch).toFixed(4)}`,
    ].join(','))
  }
  args.push('-ar', '24000', '-ac', '1', '-c:a', 'libmp3lame', '-b:a', '96k', outMp3)
  const e = await run(FF.ffmpeg, args, { timeout: 120000 })
  try { fs.unlinkSync(wav) } catch (e2) {}
  if (e.code !== 0) throw new Error('本地配音转码失败：' + String(e.err || '').slice(-160))
  const p = await probe(outMp3)
  if (!p.dur || p.dur < 0.2) throw new Error('本地配音产物是空的')
  return { seconds: p.dur, engine: 'koko' }
}

/** 本地音色列表（只有可用了才返回，不然下拉里全是点不动的选项） */
async function kokoVoiceList() {
  const st = await kokoReady()
  if (!st.ok) return []
  return KOKO_PRESETS.map((x) => ({
    id: 'koko|' + x.v + '|' + x.s + '|' + x.p,
    name: x.name,
    engine: 'koko',
    gender: x.g,
    culture: 'zh-CN',
    tags: x.tags,
  }))
}


/* 音色表整张缓存 90 秒：列系统语音要起一个 PowerShell，设置页每切一次都重来太慢 */
let _voiceCache = { at: 0, list: [], edge: false, py: '' }

async function allVoices(force) {
  if (!force && Date.now() - _voiceCache.at < 90000) return _voiceCache
  let sys = []
  try { sys = await sapiVoiceList() } catch (e) { sys = [] }
  const sapi = buildVoices(sys)
  const st = await edgeReady()
  const edge = st.ok ? await edgeVoiceList() : []
  /* 本地 Kokoro 排在在线后面：音质还是 edge 更好，Kokoro 的价值是断网也能用。
   * 排在这儿用户顺手能选到，但默认推荐不会把「听起来差一点」的那个塞给他。 */
  const koko = await kokoVoiceList().catch(() => [])
  const kst = await kokoReady().catch(() => ({ ok: false, why: '' }))
  _voiceCache = {
    at: Date.now(),
    list: edge.concat(koko, sapi),
    edge: st.ok,
    koko: kst.ok,
    kokoWhy: kst.why || '',
    py: st.py,
    sapi: sys.length > 0,
  }
  return _voiceCache
}

/**
 * 哪种风格配哪个声音。规则很朴素：风格的 voiceTags 和音色的 tags 有交集就算分，
 * 命中的标签越多、且是在线音色（听感明显更好）就优先。
 * 用户当然可以自己改，这只是把默认值放到「大概率好听」那一格。
 */
function recommendVoices(voices) {
  const out = {}
  /* 听感排序：edge > koko > 系统语音。Kokoro 断网可用但音色偏「电子」，
   * 只作为第二选择，不抢默认位。 */
  const rank = (v) => (v.engine === 'edge' ? 2 : v.engine === 'koko' ? 1 : 0)
  const sorted = voices.slice().sort((a, b) => rank(b) - rank(a))
  STYLES.forEach((st) => {
    const want = st.voiceTags || []
    let best = null
    let bestScore = -1
    sorted.forEach((v) => {
      const tags = v.tags || []
      let score = 0
      want.forEach((t) => { if (tags.indexOf(t) >= 0) score += 2 })
      if (v.engine === 'edge') score += 1
      if (score > bestScore) { bestScore = score; best = v }
    })
    if (best && bestScore > 0) out[st.id] = { id: best.id, name: best.name }
  })
  return out
}

/* ----------------------------------------------------------------- 字幕 */
function srtTime(sec) {
  const t = Math.max(0, Number(sec) || 0)
  const h = String(Math.floor(t / 3600)).padStart(2, '0')
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, '0')
  const s = String(Math.floor(t % 60)).padStart(2, '0')
  const ms = String(Math.round((t - Math.floor(t)) * 1000)).padStart(3, '0')
  return `${h}:${m}:${s},${ms}`
}

/**
 * 写 SRT。
 *
 * 时间码必须是 00:00:03,000。少写毫秒（00:03）libass 会拒绝整份字幕，
 * 报的错还是「Unable to open xxx.srt」—— 看着像找不到文件，实际是格式不合法。
 * 上一版就是栽在这里。
 */
function writeSrt(cues, fname, shiftSec, baseSec) {
  const MAX_CUE_CHARS = 20
  const PUNCT = /[。！？；，、,.!?;:]/
  // 把超过 MAX_CUE_CHARS 的长句切成多条 cue，按字符数占比平分时间
  function splitCue(line, a, b) {
    const totalChars = line.length
    if (totalChars <= MAX_CUE_CHARS) {
      return [{ text: line, a, b }]
    }
    // 先按标点拆成碎片
    const frags = []
    let buf = ''
    for (let ch of line) {
      buf += ch
      if (PUNCT.test(ch)) {
        frags.push(buf)
        buf = ''
      }
    }
    if (buf) frags.push(buf)
    // 把碎片再合并到不超过 MAX_CUE_CHARS 的段
    const segs = []
    let cur = ''
    for (const f of frags) {
      if (!f) continue
      if (cur && (cur.length + f.length) > MAX_CUE_CHARS) {
        segs.push(cur)
        cur = f
      } else {
        cur += f
      }
    }
    if (cur) segs.push(cur)
    // 对单段仍超长的做硬切
    const finalSegs = []
    for (const s of segs) {
      if (s.length <= MAX_CUE_CHARS) {
        finalSegs.push(s)
      } else {
        for (let k = 0; k < s.length; k += MAX_CUE_CHARS) {
          finalSegs.push(s.slice(k, k + MAX_CUE_CHARS))
        }
      }
    }
    // 按字符数占比分配时间
    const segChars = finalSegs.map((s) => s.length)
    const totalSegChars = segChars.reduce((a, b) => a + b, 0) || 1
    const span = b - a
    const result = []
    let t = a
    for (let i = 0; i < finalSegs.length; i++) {
      const dur = i === finalSegs.length - 1 ? b - t : Math.round((span * segChars[i]) / totalSegChars)
      result.push({ text: finalSegs[i], a: t, b: t + dur })
      t += dur
    }
    // 保证时间连续不重叠：最后一条的结束必须是 b
    if (result.length && result[result.length - 1].b !== b) {
      result[result.length - 1].b = b
    }
    return result
  }

  const shift = Number(shiftSec) || 0
  const hasBase = baseSec != null && isFinite(Number(baseSec))
  const base = hasBase ? Number(baseSec) : 0
  const win = hasBase ? Number(arguments[4]) || 0 : 0
  let out = ''
  let i = 1
  for (const c of cues || []) {
    const line = String((c.lines || [c.line || '']).join('')).replace(/\r?\n/g, ' ').trim()
    if (!line) continue
    const cs = toSec(c.start)
    const ce = toSec(c.end)
    if (hasBase && win > 0 && (ce <= base || cs >= base + win)) continue
    const a = Math.max(0, cs - base + shift)
    let b = ce - base + shift
    if (b <= a) b = a + 2
    const parts = splitCue(line, a, b)
    for (const p of parts) {
      out += `${i++}\n${srtTime(p.a)} --> ${srtTime(p.b)}\n${p.text}\n\n`
    }
  }
  const p = path.join(VOICE, fname)
  fs.writeFileSync(p, out, 'utf8')
  return p
}

/**
 * 写 ASS。样式直接写进 [V4+ Styles]，Alignment=8（顶部居中），
 * MarginV 是离顶部的距离。比 SRT + force_style 可靠 —— 这个版本的 ffmpeg
 * 里 force_style 的 Alignment 对 SRT 输入不生效，实测字幕还是落在画面中部。
 *
 * 时间码是 ASS 格式：0:00:03.50（厘秒 2 位、点号分隔、小时不补零），
 * 不是 SRT 的 00:00:03,500。时间码不合法 libass 会拒绝整份文件，
 * 报的错却是「Unable to open xxx.ass」，看着像找不到文件。
 */
function assTime(sec) {
  const t = Math.max(0, Number(sec) || 0)
  const h = Math.floor(t / 3600)
  const m = String(Math.floor((t % 3600) / 60)).padStart(2, '0')
  const s = String(Math.floor(t % 60)).padStart(2, '0')
  // 厘秒要防进位：59.996 秒不能变成 ...59.100
  let cs = Math.round((t - Math.floor(t)) * 100)
  if (cs >= 100) cs = 99
  return `${h}:${m}:${s}.${String(cs).padStart(2, '0')}`
}

function writeAss(cues, fname, shiftSec, baseSec, win, W, H) {
  const MAX_CUE_CHARS = 32
  const PUNCT = /[。！？；，、,.!?;:]/
  // 字号按实际高度算：720p → 30，1080p → 49，别让大片的字显得小。
  // 上一版按 H/26 算偏小（1068 高只有 41px），压在原剧字幕旁边像注释。
  const fontSize = Math.max(18, Math.round(H / 22))
  const topMargin = Math.max(14, Math.round(H / 30))
  // 把超过 MAX_CUE_CHARS 的长句切成多条 cue，按字符数占比平分时间
  function splitCue(line, a, b) {
    const totalChars = line.length
    if (totalChars <= MAX_CUE_CHARS) {
      return [{ text: line, a, b }]
    }
    // 先按标点拆成碎片
    const frags = []
    let buf = ''
    for (let ch of line) {
      buf += ch
      if (PUNCT.test(ch)) {
        frags.push(buf)
        buf = ''
      }
    }
    if (buf) frags.push(buf)
    // 把碎片再合并到不超过 MAX_CUE_CHARS 的段
    const segs = []
    let cur = ''
    for (const f of frags) {
      if (!f) continue
      if (cur && (cur.length + f.length) > MAX_CUE_CHARS) {
        segs.push(cur)
        cur = f
      } else {
        cur += f
      }
    }
    if (cur) segs.push(cur)
    // 对单段仍超长的做硬切
    const finalSegs = []
    for (const s of segs) {
      if (s.length <= MAX_CUE_CHARS) {
        finalSegs.push(s)
      } else {
        for (let k = 0; k < s.length; k += MAX_CUE_CHARS) {
          finalSegs.push(s.slice(k, k + MAX_CUE_CHARS))
        }
      }
    }
    // 按字符数占比分配时间
    const segChars = finalSegs.map((s) => s.length)
    const totalSegChars = segChars.reduce((a, b) => a + b, 0) || 1
    const span = b - a
    const result = []
    let t = a
    for (let i = 0; i < finalSegs.length; i++) {
      // 每条至少显示 0.5 秒，避免 Math.round 在短句上算出 0 时长
      const raw = i === finalSegs.length - 1 ? b - t : (span * segChars[i]) / totalSegChars
      const dur = Math.max(0.5, raw)
      result.push({ text: finalSegs[i], a: t, b: t + dur })
      t += dur
    }
    // 保证时间连续不重叠：最后一条的结束必须是 b
    if (result.length && result[result.length - 1].b !== b) {
      result[result.length - 1].b = b
    }
    return result
  }
  // ASS 的 Text 字段里 {} 是标签定界符，转成全角
  const esc = (s) => String(s).replace(/\{/g, '｛').replace(/\}/g, '｝')

  const shift = Number(shiftSec) || 0
  const hasBase = baseSec != null && isFinite(Number(baseSec))
  const base = hasBase ? Number(baseSec) : 0
  const winNum = hasBase ? Number(win) || 0 : 0

  const lines = [
    '[Script Info]',
    'ScriptType: v4.00+',
    `PlayResX: ${W}`,
    `PlayResY: ${H}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Top,Microsoft YaHei,${fontSize},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,0,0,0,0,100,100,0,0,1,2.4,1.2,8,40,40,${topMargin},1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ]
  for (const c of cues || []) {
    const line = String((c.lines || [c.line || '']).join('')).replace(/\r?\n/g, ' ').trim()
    if (!line) continue
    const cs = toSec(c.start)
    const ce = toSec(c.end)
    if (hasBase && winNum > 0 && (ce <= base || cs >= base + winNum)) continue
    const a = Math.max(0, cs - base + shift)
    let b = ce - base + shift
    if (b <= a) b = a + 2
    const parts = splitCue(line, a, b)
    for (const p of parts) {
      lines.push(`Dialogue: 0,${assTime(p.a)},${assTime(p.b)},Top,,0,0,0,,${esc(p.text)}`)
    }
  }
  const p = path.join(VOICE, fname)
  fs.writeFileSync(p, lines.join('\n') + '\n', 'utf8')
  return p
}

/* ------------------------------------------------------------- 广告卡生成 */
function ffEsc(p) {
  // ffmpeg 滤镜里 Windows 盘符的冒号必须转义，反斜杠换正斜杠
  return String(p).replace(/\\/g, '/').replace(/:/g, '\\:')
}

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

async function makeAdCard(text, seconds, w, h, fps, outFile) {
  const fontFile = 'C\\:/Windows/Fonts/msyh.ttc'
  const fontSize = Math.max(24, Math.round(w / 26))
  const lines = wrapAdLines2(text, w)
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

function wrapAdLines2(text, w) {
  const fontSize = Math.max(24, Math.round(w / 26))
  const maxEm = (w * 0.78) / fontSize
  return wrapByEm(text, maxEm, 4)
}

/** 按「中文字宽 = 1em、英文按 0.55em」折行，最多 maxLines 行。 */
function wrapByEm(text, maxEm, maxLines) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return []
  const tokens = s.match(/[A-Za-z0-9.:/\-_]+|[\s\S]/g) || []
  const emOf = (t) => (/^[A-Za-z0-9.:/\-_]+$/.test(t) ? t.length * 0.55 : 1)
  const out = []
  let buf = ''
  let em = 0
  for (const t of tokens) {
    const add = emOf(t)
    if (em + add > maxEm && buf) { out.push(buf.replace(/\s+$/, '')); buf = t; em = add }
    else { buf += t; em += add }
  }
  if (buf.trim()) out.push(buf.trim())
  if (maxLines && out.length > maxLines) {
    const kept = out.slice(0, maxLines)
    kept[maxLines - 1] = kept[maxLines - 1].slice(0, Math.max(2, kept[maxLines - 1].length - 1)) + '…'
    return kept
  }
  return out
}

/**
 * 中段广告条：一条半透明横幅压在画面最上面，原片画面照常往下走。
 *
 * 上一版是整屏黑卡盖 8 秒 —— 用户原话「广告那段导致原来画面都没有了」。
 * 这里出的是 PNG（带 alpha），合成时用 -loop 1 当输入，
 * 比逐帧 geq 便宜得多：实测 0.07 秒出图，再长也不会拖慢合成。
 */
async function makeAdBanner(text, link, w, h, outFile) {
  const fontSize = Math.max(20, Math.round(w / 46))
  const linkFont = Math.max(15, Math.round(fontSize * 0.72))
  const pad = Math.max(10, Math.round(fontSize * 0.5))
  const maxEm = Math.max(6, Math.floor((w * 0.92 - 64) / fontSize))
  const lines = wrapByEm(text, maxEm, 2)
  const lineH = Math.round(fontSize * 1.34)
  const textH = Math.max(lineH, lines.length * lineH)
  const linkTxt = link ? String(link).replace(/^https?:\/\//i, '').replace(/\/+$/, '') : ''
  const linkH = linkTxt ? Math.round(linkFont * 1.7) : 0
  const bh = Math.max(56, Math.min(Math.round(h * 0.3), pad * 2 + textH + linkH))

  const txt = outFile.replace(/\.png$/i, '.txt')
  const ltxt = outFile.replace(/\.png$/i, '-url.txt')
  fs.writeFileSync(txt, lines.join('\n'), 'utf8')
  if (linkTxt) fs.writeFileSync(ltxt, '点我 → ' + linkTxt, 'utf8')

  const font = 'C\\:/Windows/Fonts/msyhbd.ttc'
  const parts = [
    'format=rgba',
    // 半透明底：0.82 的不透明度，下面画面还能透出一点，不至于像块黑板
    `drawbox=x=0:y=0:w=${w}:h=${bh}:color=0x0f1115@0.82:t=fill`,
    // 左侧竖条是唯一的高亮色，视频平台压缩后也还看得见
    `drawbox=x=0:y=0:w=${Math.max(6, Math.round(w / 190))}:h=${bh}:color=0xff4d4f@1.0:t=fill`,
    `drawtext=fontfile='${font}':textfile='${ffEsc(txt)}':fontsize=${fontSize}:fontcolor=0xffffff:line_spacing=${Math.round(fontSize * 0.34)}:x=${pad + 30}:y=${pad}`,
  ]
  if (linkTxt) {
    parts.push(
      `drawtext=fontfile='${font}':textfile='${ffEsc(ltxt)}':fontsize=${linkFont}:fontcolor=0xffd166:x=${pad + 30}:y=${pad + textH + 4}`
    )
  }
  const args = [
    '-y',
    '-f', 'lavfi', '-i', `color=c=black@0.0:s=${w}x${bh}:r=25:d=1`,
    '-vf', parts.join(','),
    '-frames:v', '1',
    outFile,
  ]
  const r = await run(FF.ffmpeg, args, { timeout: 60000 })
  if (r.code !== 0) throw new Error('生成广告条失败：' + (r.err || '').slice(-300))
  return { file: outFile, h: bh, txt, ltxt }
}

/* ----------------------------------------------------------------- 任务队列 */
const jobs = new Map()
let jobSeq = 0

function newJob() {
  const id = 'j' + Date.now().toString(36) + (jobSeq++).toString(36)
  const rec = { id, state: 'queued', pct: 0, msg: '排队中', out: '', size: 0, seconds: 0, error: '' }
  jobs.set(id, rec)
  // 只留最近 30 个，别把内存堆爆
  if (jobs.size > 30) {
    const first = jobs.keys().next().value
    jobs.delete(first)
  }
  return rec
}

/* 找原片的「静音缝」：silencedetect 报出来的是静音区间，取补集才是能插话的地方。 */
/* 有背景音乐时 silencedetect 抓不到静音，用音量曲线找「比周围明显安静」的窗口：
 * 每 0.1 秒一次 RMS，平滑到 0.5 秒，再跟本身前后 10 秒的中位数比，低 6 dB 以上才算没人说话。
 * 不能用固定分位当门限 —— 全片一直在响的片子（正片对白 + 配乐）最低点也只比中位数低 5 dB，
 * 那样切出来的全是假空隙，解说照样插嘴。
 */
async function detectQuietGaps(src, start, dur) {
  const name = 'rms_' + Date.now() + '.txt'
  const f = path.join(process.cwd(), name)
  try {
    const r = await run(FF.ffmpeg, ['-v', 'error', '-ss', String(start), '-t', String(dur), '-i', src, '-af', 'asetnsamples=n=4410:pad=1,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=' + name, '-f', 'null', '-'], { timeout: 300000 })
    if (r.code !== 0) return []
    const txt = fs.readFileSync(f, 'utf8')
    const vals = []
    for (const line of txt.split(/\r?\n/)) {
      const m = /RMS_level=(-?[\d.]+|-inf)/.exec(line)
      if (m) vals.push(m[1] === '-inf' ? -80 : Number(m[1]))
    }
    if (vals.length < 20) return []
    /* 一块 = 4410 采样 ≈ 0.1 秒。3 块合成一档 = 0.3 秒 ——
     * 用 0.5 秒平滑会把句与句之间的短停顿直接抹平，那样永远找不到缝。
     * 步进也必须是 3 块，否则下标和真实时间对不上（会被放大好几倍）。
     */
    const STEP = 0.3
    const smooth = []
    for (let i = 0; i + 3 <= vals.length; i += 3) {
      let s = 0
      for (let k = 0; k < 3; k++) s += vals[i + k]
      smooth.push(s / 3)
    }
    const R = Math.round(10 / STEP)
    /* 切窗口：某个 0.3 秒块比它前后各 10 秒的中位数低 drop 以上，就算「安静」。
     * 用固定分位当门限是不行的 —— 全程压着配乐的片子，最低点也只比中位低 2~3 dB，
     * 那种片子会被切出一大堆假空隙，解说照样插在人声上。
     */
    const cut = (drop, minLen, join) => {
      const out = []
      let cur = null
      for (let i = 0; i < smooth.length; i++) {
        const lo = Math.max(0, i - R)
        const hi = Math.min(smooth.length - 1, i + R)
        const seg = smooth.slice(lo, hi + 1).sort((a, b) => a - b)
        const med = seg[Math.floor(seg.length / 2)]
        if (smooth[i] <= med - drop) {
          if (!cur) cur = { start: i * STEP, end: i * STEP + STEP }
          else cur.end = i * STEP + STEP
        } else if (cur) { out.push(cur); cur = null }
      }
      if (cur) out.push(cur)
      /* 中间只隔 0.3 秒以内的才合并；放到 0.8 秒会把一小段对白并进来。 */
      const merged = []
      for (const g of out) {
        const last = merged[merged.length - 1]
        if (last && g.start - last.end <= join) last.end = g.end
        else merged.push({ start: g.start, end: g.end })
      }
      return merged.filter((g) => g.end - g.start >= minLen && g.start < dur - 0.2)
    }
    const coverOf = (gs) => gs.reduce((a, g) => a + (g.end - g.start), 0)
    /* 三层降级：先找真正的停顿（低 6 dB），够不着再退到明显低谷（低 4 dB），
     * 再退到相对安静（低 2.2 dB）。哪层先凑够片长的 8% 就用哪层。
     * 返回值带 tier，交给上层决定要不要再补「最轻的低谷」。
     */
    const t1 = cut(6, 1.0, 0.3)
    if (coverOf(t1) >= dur * 0.08) return { gaps: t1, tier: 'pause' }
    const t2 = cut(4, 0.9, 0.3)
    if (coverOf(t2) >= dur * 0.08) return { gaps: t2, tier: 'dip' }
    const t3 = cut(2.2, 0.8, 0.3)
    /* 整片一条平线时（全程配乐 + 对白），低谷只有几秒，一句话都放不下。
     * 这时取全片最轻的 25% 当落点 —— 解说永远落在相对最轻的位置，
     * 不会压在最响的对白上；能少说就少说，但至少还有得说。
     */
    const sorted = smooth.slice().sort((a, b) => a - b)
    const th = sorted[Math.floor(0.25 * (sorted.length - 1))]
    const out = []
    let cur = null
    smooth.forEach((v, i) => {
      if (v <= th) {
        if (!cur) cur = { start: i * STEP, end: i * STEP + STEP }
        else cur.end = i * STEP + STEP
      } else if (cur) { out.push(cur); cur = null }
    })
    if (cur) out.push(cur)
    const merged = []
    for (const g of out) {
      const last = merged[merged.length - 1]
      if (last && g.start - last.end <= 0.3) last.end = g.end
      else merged.push({ start: g.start, end: g.end })
    }
    const soft25 = merged.filter((g) => g.end - g.start >= 0.8 && g.start < dur - 0.2)
    if (coverOf(t3) >= dur * 0.06) {
      /* 低谷和「最轻 25%」并起来用：按开始时间排，重叠的合成一段。 */
      const all = t3.concat(soft25).sort((a, b) => a.start - b.start)
      const uni = []
      for (const g of all) {
        const last = uni[uni.length - 1]
        if (last && g.start <= last.end) last.end = Math.max(last.end, g.end)
        else uni.push({ start: g.start, end: g.end })
      }
      return { gaps: uni, tier: 'soft' }
    }
    return { gaps: soft25, tier: 'soft' }
  } catch (e) {
    return { gaps: [], tier: 'none' }
  } finally {
    try { fs.unlinkSync(f) } catch (e) {}
  }
}

/**
 * 把全片按时间均分成 segments 段，每段必须有解说落点。
 * 如果某段没有可用缝隙，退到「这一段里相对最轻的位置」强制落一句。
 */
function ensureCoverage(total, gaps, segments = 6) {
  const segDur = total / segments
  const out = []
  for (let si = 0; si < segments; si++) {
    const segStart = si * segDur
    const segEnd = (si + 1) * segDur
    const inSeg = gaps.filter(g => g.end > segStart && g.start < segEnd)
    if (inSeg.length) {
      out.push(...inSeg)
      continue
    }
    out.push({ start: segStart, end: segEnd, forced: true, segIndex: si })
  }
  return out
}

async function detectGaps(src, start, dur, noiseDb) {
  const args = ['-v', 'error', '-ss', String(start), '-t', String(dur), '-i', src,
    '-af', 'silencedetect=noise=' + (noiseDb || -32) + 'dB:d=0.45', '-f', 'null', '-']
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
  /* 一条静音都没检测到（片子一直有背景音乐）就返回空。
   * 不能走到下面「补尾段」那一步 —— sil 为空时 t 一直是 0，
   * 会返回一整段 0~dur 当空隙，等于认定「整片都没人说话」，
   * 解说照样从 0 秒开始铺，正好就是用户抱怨的插嘴。
   */
  if (!sil.length) return []
  const gaps = []
  let t = 0
  for (const s of sil) {
    if (s.start - t >= 0.9) gaps.push({ start: t, end: s.start })
    t = Math.max(t, s.end)
  }
  if (dur - t >= 0.9) gaps.push({ start: t, end: dur })
  return gaps
}

/* 量一条音轨的峰值电平（dBFS），拿不到就返回 null。 */
async function peakDb(file) {
  const r = await run(FF.ffmpeg, ['-hide_banner', '-i', file, '-af', 'volumedetect', '-f', 'null', '-'], { timeout: 120000 })
  const s = (r.err || '') + (r.out || '')
  const m = /max_volume:\s*(-?[\d.]+|-inf) dB/.exec(s)
  if (!m || m[1] === '-inf') return null
  return Number(m[1])
}

/* 把一句配音的峰值拉到统一电平。
 * SAPI 逐句合成出来的音量差别很大（实测有 8 dB），不统一的话
 * 有的句子听得清清楚楚、有的被子原片盖掉，听起来像漏了一句。
 */
async function normalizePeak(file, targetDb) {
  const p = await peakDb(file)
  if (p == null) return
  const gainDb = targetDb - p
  if (Math.abs(gainDb) < 0.5) return
  const g = Math.pow(10, gainDb / 20)
  const tmp = file.replace(/\.mp3$/i, '_n.mp3')
  const r = await run(FF.ffmpeg, ['-y', '-i', file, '-af', 'volume=' + g.toFixed(3),
    '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2', tmp], { timeout: 120000 })
  if (r.code === 0 && fs.existsSync(tmp)) {
    try { fs.renameSync(tmp, file) } catch (e) {}
  }
}

/* 把解说逐句塞进静音缝，拼出一条「只有缝里有人声」的音轨。返回 null 表示一句都塞不进去。
 * 关键改动：
 * 1. 先按时间均分全片（默认 6 段），每段必须有落点；无缝隙段强制落点（forced=true）
 * 2. 句子切得更短（6~8 字），允许最高 1.8 倍语速
 * 3. 广告窗口（45% 起 16 秒）绝对不放解说
 */
async function buildGapNarration(opt) {
  const { total, gaps, lines, voice, tag, headShift, adMidFrom, adSec } = opt
  const segs = []
  let idx = 0

  /* 总量预算：解说最多占片长的 35% */
  const budget = total * 0.35
  let used = 0

  const adStart = adMidFrom >= 0 ? adMidFrom : -1
  const adEnd = adMidFrom >= 0 ? adMidFrom + (adSec || 0) : -1

  /* 把全片切成 6 段，每段一条独立的落点队列。
   * 为什么要分段：上一版所有句子都从第一个缝开始找，结果 25 句全叠在
   * 8.8 秒和 35.5 秒两个点上，一句盖一句，听感就是「只有一两句」。
   * 分段 + 每段各自的 cursor 之后，落点天然单调递增，而且每段都有声音。
   */
  const SEGS = 6
  const segDur = total / SEGS
  const lanes = []
  for (let i = 0; i < SEGS; i++) {
    const s0 = i * segDur
    const s1 = (i + 1) * segDur
    const list = []
    for (const g of gaps) {
      const a = Math.max(g.start, s0)
      const b = Math.min(g.end, s1)
      if (b - a < 0.45) continue
      /* 广告窗口里的缝一律不用：那几秒屏幕上是广告条 */
      if (adStart >= 0 && b > adStart && a < adEnd) continue
      list.push({ start: a, end: b })
    }
    list.sort((x, y) => x.start - y.start)
    /* 这一段连一个 1.2 秒的缝都没有（原片太满时很常见）：在段中间硬开一个落点。
     * 会稍微压到人声，但比整段一声不吭强 —— 用户的原话就是「广告之前没解说」。
     */
    const hasRoom = list.some((g) => g.end - g.start >= 1.2)
    if (!hasRoom) {
      const mid = s0 + segDur * 0.5
      const a = Math.max(s0 + 0.3, mid - 0.7)
      const b = Math.min(s1 - 0.3, a + 1.4)
      const inAd = adStart >= 0 && b > adStart && a < adEnd
      if (!inAd && b - a >= 0.8) list.push({ start: a, end: b, forced: true })
    }
    lanes.push({ list, li: 0, cursor: -1 })
  }

  /* 先把所有句子展开成短语，再轮转分配到各段：
   * 第 1 句给第 1 段、第 2 句给第 2 段……第 7 句再回第 1 段。
   * 轮转是最省事也最稳的「均匀铺满」，不会前面一句没有、后面挤成一坨。
   */
  const phrases = []
  for (const raw of (lines || []).slice(0, 80)) {
    const text = String(raw || '').trim()
    if (text.length < 2) continue
    for (const p of splitShort(text, 8)) {
      const q = String(p || '').trim()
      if (q.length >= 2) phrases.push(q)
    }
  }
  if (!phrases.length) return null

  let turn = 0
  for (let i = 0; i < phrases.length; i++) {
    if (used >= budget || segs.length >= 60) break
    const phrase = phrases[i]
    const mp3 = path.join(VOICE, 'g_' + tag + '_' + idx + '.mp3')
    idx++
    let sec = 0
    try {
      const r = await sapiSynth(phrase, voice, mp3)
      sec = Number(r.seconds) || 0
    } catch (e) {
      continue
    }
    if (!(sec > 0.2)) { try { fs.unlinkSync(mp3) } catch (e) {} ; continue }
    await normalizePeak(mp3, -3)

    let placed = null
    /* 从当前轮到的段开始，最多转两圈，找第一个放得下的位置。
     * 每段有自己的 cursor —— 这就是「不叠在一起」的关键。
     */
    for (let n = 0; n < SEGS * 2 && !placed; n++) {
      const si = (turn + n) % SEGS
      const lane = lanes[si]
      while (lane.li < lane.list.length) {
        const g = lane.list[lane.li]
        const from = Math.max(g.start + 0.12, lane.cursor + 0.15)
        const room = g.end - 0.12 - from
        if (room < 0.4) { lane.li++; continue }
        const tempo = sec > room ? sec / room : 1
        /* 缝太窄又不是强制段：这句交给后面的段，别硬挤 */
        if (tempo > 2.2 && !g.forced) { lane.li++; continue }
        const tp = Math.max(1, Math.min(1.8, tempo))
        placed = { start: from, dur: sec / tp, file: mp3, tempo: tp }
        lane.cursor = placed.start + placed.dur
        /* 这条缝还剩 0.6 秒以上就留给下一句，否则换下一条缝 */
        if (g.end - lane.cursor < 0.6) lane.li++
        turn = si + 1
        break
      }
    }
    if (!placed) { try { fs.unlinkSync(mp3) } catch (e) {} ; continue }
    used += placed.dur
    segs.push(Object.assign({}, placed, { text: phrase }))
  }
  if (!segs.length) return null

  const span = total + (headShift || 0)
  const inputs = ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=' + span.toFixed(3)]
  segs.forEach((s) => { inputs.push('-i', s.file) })
  const f = []
  const mixLabels = ['[0:a]']
  segs.forEach((s, i) => {
    const ms = Math.round(s.start * 1000)
    const t = s.tempo ? 'atempo=' + Math.min(1.8, s.tempo).toFixed(4) + ',' : ''
    f.push('[' + (i + 1) + ':a]aformat=sample_rates=44100:channel_layouts=stereo,' + t + 'adelay=' + ms + '|' + ms + '[a' + i + ']')
    mixLabels.push('[a' + i + ']')
  })
  f.push(mixLabels.join('') + 'amix=inputs=' + mixLabels.length + ':duration=first:normalize=0[aout]')
  const outMp3 = path.join(VOICE, 'gap_' + tag + '.mp3')
  const r2 = await run(FF.ffmpeg, inputs.concat(['-filter_complex', f.join(';'), '-map', '[aout]'],
    ['-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2', outMp3]), { timeout: 600000 })
  if (r2.code !== 0) return null
  segs.forEach((s) => { try { fs.unlinkSync(s.file) } catch (e) {} })
  return { audio: outMp3, segs, dropped: 0 }
}

/**
 * 把一条连续配音「撒」到全片 —— 话要少，还得散开。
 *
 * 起因（2026-11-18，用户第二次提抢话）：
 *   稿子字数从「铺满七成半」压到「只讲三成」之后，配音 mp3 只剩 60 秒，
 *   而画面有 180 秒。如果照旧从 0 秒整条铺下去，前 60 秒解说连成一串、
 *   后 120 秒一句没有 —— 听感还是「解说自顾自把话说完」，只是抢的时间短了。
 *
 * 做法：
 *   ① 用 silencedetect 把配音切成句（TTS 句与句之间必有停顿，这是天然的切点）；
 *   ② 算一个句间留白 = (片长 - 配音总长) / (句数 + 1)，均匀插进去；
 *      下限 1.5 秒，没有上限 —— 话越少留白越长，这正是「话少要经典」的听感；
 *   ③ 句首也留一份，片头几秒先让原片自己开。
 *
 * 这条音轨大部分时间是静音，混音时侧链压缩只在有声音的几十秒里压原片，
 * 其余时间原声 100% —— 这就是「原片说话时不抢」的实现方式。
 *
 * @returns {Promise<null|{audio:string, segs:Array<{start:number,dur:number}>, dropped:number}>}
 *          null = 这条配音不适合撒（没有句间停顿 / 已经跟画面一样长）
 */
async function buildSparseNarration(opt) {
  const { src, span, tag, adMidFrom, adSec } = opt
  if (!FF.ok || !(span > 3)) return null

  /* ① 找句间停顿。noise 用 -38dB 而不是 -32：TTS 的句子之间是真静音，
   * 但整条 mp3 带一点底噪，-32 会把短停顿也吞掉，切出来就变成一大段。 */
  let voiceDur = 0
  const raw = []
  try {
    const vi = await probe(src)
    voiceDur = Number(vi.dur) || 0
    const r = await run(FF.ffmpeg, ['-hide_banner', '-i', src,
      '-af', 'silencedetect=noise=-38dB:d=0.22', '-f', 'null', '-'], { timeout: 300000 })
    const log = (r.err || '') + (r.out || '')
    const sil = []
    let cur = null
    for (const line of log.split(/\r?\n/)) {
      const a = /silence_start:\s*(-?[\d.]+)/.exec(line)
      const b = /silence_end:\s*(-?[\d.]+)/.exec(line)
      if (a) cur = { start: Math.max(0, Number(a[1])), end: voiceDur }
      if (b) { if (cur) { cur.end = Number(b[1]); sil.push(cur); cur = null } }
    }
    if (cur) sil.push(cur)
    let t = 0
    for (const s of sil) {
      if (s.start - t >= 0.4) raw.push({ s: t, d: s.start - t })
      t = Math.max(t, s.end)
    }
    if (voiceDur - t >= 0.4) raw.push({ s: t, d: voiceDur - t })
  } catch (e) {
    console.log('[sparse] 切句失败：' + ((e && e.message) || e))
    return null
  }
  /* 只有一句 = 这条配音是连着的，切不开；那就别动它，交给原来的整段铺 */
  if (raw.length < 2) return null

  const totalVoice = raw.reduce((a, x) => a + x.d, 0)
  if (totalVoice < span * 0.05) return null
  /* 配音已经占到画面八成以上：没有留白可插，硬撒只会让句子错位 */
  if (totalVoice > span * 0.82) return null

  const parts = raw.filter((x) => x.d >= 0.35)
  if (parts.length < 2) return null
  const useVoice = parts.reduce((a, x) => a + x.d, 0)

  /* ② 均匀插空。留白不设上限：稿子越短，间隔越大，越像「旁边有人在给你讲」。 */
  let gap = (span - useVoice) / (parts.length + 1)
  if (!(gap > 0)) return null
  const minGap = 1.5
  const gapUse = Math.max(minGap, gap)

  const adFrom = adMidFrom >= 0 ? adMidFrom : -1
  const adTo = adMidFrom >= 0 ? adMidFrom + (adSec || 0) : -1
  const segs = []
  let cursor = gapUse
  for (const p of parts) {
    let start = cursor
    /* 广告条挂着的那几秒不放解说：屏幕上已经是广告，底下还在念剧情最乱 */
    if (adFrom >= 0 && start + p.d > adFrom - 0.6 && start < adTo + 0.6) {
      start = adTo + 0.6
    }
    if (start + p.d > span - 0.15) break
    segs.push({ start: Math.round(start * 100) / 100, dur: Math.round(p.d * 100) / 100, srcStart: p.s })
    cursor = start + p.d + gapUse
  }
  if (!segs.length) return null

  /* ③ 拼成一条全长音轨：anullsrc 打底 + 每句 adelay 到自己的落点。
   * 用 -ss/-t 逐个取句（mp3 的输入定位误差是一个帧，26ms，听不出来），
   * 比在 filter 里 asplit 十几路更好懂，也不会因为标签写错只出一路声音。 */
  const inputs = ['-y', '-f', 'lavfi', '-i', 'anullsrc=r=44100:cl=stereo:d=' + span.toFixed(3)]
  segs.forEach((s) => { inputs.push('-ss', String(s.srcStart), '-t', String(s.dur), '-i', src) })
  const f = []
  const labels = ['[0:a]']
  segs.forEach((s, i) => {
    const ms = Math.round(s.start * 1000)
    f.push('[' + (i + 1) + ':a]aformat=sample_rates=44100:channel_layouts=stereo,'
      + 'adelay=' + ms + '|' + ms + '[a' + i + ']')
    labels.push('[a' + i + ']')
  })
  f.push(labels.join('') + 'amix=inputs=' + labels.length + ':duration=first:normalize=0[aout]')

  const outMp3 = path.join(VOICE, 'sp_' + tag + '.mp3')
  try {
    const r2 = await run(FF.ffmpeg, inputs.concat([
      '-filter_complex', f.join(';'), '-map', '[aout]',
      '-c:a', 'libmp3lame', '-b:a', '128k', '-ar', '44100', '-ac', '2', outMp3,
    ]), { timeout: 600000 })
    if (r2.code !== 0 || !fs.existsSync(outMp3)) {
      console.log('[sparse] ffmpeg 失败：' + String((r2 && r2.err) || '').slice(-300))
      return null
    }
  } catch (e) {
    console.log('[sparse] ffmpeg 异常：' + ((e && e.message) || e))
    return null
  }
  /* 整条归一到 -3dB 峰值，跟 gap 模式一致：主链还会再抬 3dB + 限幅 */
  await normalizePeak(outMp3, -3)
  return {
    audio: outMp3,
    segs: segs.map((s) => ({ start: s.start, dur: s.dur })),
    dropped: parts.length - segs.length,
  }
}

/**
 * 把整篇稿子的文字按「每句配音的时长占比」切开，给稀疏铺排的字幕用。
 *
 * 音频切句和文字切句不可能天然对齐（TTS 会把数字、英文读成好几种音节），
 * 但语速是均匀的，所以「时长占比 ≈ 字数占比」够准了 ——
 * 字幕是给人扫一眼的，不需要逐字对齐到卡拉 OK 的程度。
 */
function splitTextByDurs(text, durs) {
  const flat = String(text || '').replace(/\s+/g, '')
  if (!durs || !durs.length) return []
  if (!flat) return durs.map(() => '')
  const units = flat.match(/[^。！？；，、!?;,]+[。！？；，、!?;,]?/g) || [flat]
  const total = durs.reduce((a, b) => a + (Number(b) || 0), 0) || 1
  const out = []
  let ui = 0
  for (let i = 0; i < durs.length; i++) {
    const want = Math.max(4, Math.round(((Number(durs[i]) || 0) / total) * flat.length))
    let buf = ''
    while (ui < units.length && buf.length < want) buf += units[ui++]
    out.push(buf.replace(/[。！？；，、!?;,]+$/, ''))
  }
  if (ui < units.length && out.length) out[out.length - 1] += units.slice(ui).join('')
  return out
}

/** 把长句按标点优先切成 maxLen 字以内的短句 */
function splitShort(text, maxLen) {
  const s = String(text || '').trim()
  if (s.length <= maxLen) return [s]
  const parts = s.split(/([。！？；，、,.!?;:])/)
  const out = []
  let buf = ''
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]
    if (!p) continue
    buf += p
    const isPunct = /[。！？；，、,.!?;:]/.test(p)
    if (isPunct || buf.length >= maxLen) {
      out.push(buf)
      buf = ''
    }
  }
  if (buf) out.push(buf)
  /* 兜底：单句仍超长做硬切 */
  return out.flatMap(x => x.length <= maxLen ? [x] : x.match(new RegExp('.{1,' + maxLen + '}', 'g')) || [x])
}

/**
 * 找平台水印的矩形框，只找四个角。
 *
 * 上一版是「检测到水印就把上下各裁掉一条」—— 实测截图里原剧字幕被
 * 从中间切成两半，画面也被放大。改成只在水印那一小块上糊一片模糊：
 * 画面一像素不裁，底部原剧字幕一个字不动。
 *
 * 判定要同时满足两条：
 *   1) 三帧采样里这个像素几乎不变 —— 水印是钉死的，画面内容一直在动，
 *      原剧字幕也一直在换字，只有水印能三帧全中；
 *   2) 局部有细节 —— 和上下左右 4 像素的亮度差得开，排除掉大片静止背景。
 * 四条边都留着（左/右、上/下），因为水印实际会出现在左上、右上，
 * 也会出现在左下角（实测这版素材左下角就有一个红印章）。
 */
async function detectWatermarks(src, dur, from, maxArea) {
  const TMPD = path.join(TMP, 'wm_' + Date.now())
  try {
    fs.mkdirSync(TMPD, { recursive: true })
    const SW = 480
    /* 取 4 帧、要 3 帧同时命中。3 帧全中太严 —— 有的水印只在部分片段出现，
     * 采样点一错就整条漏掉；4 选 3 既能把只在部分片段出现的水印捞到，
     * 又不至于把背景里碰巧相似的边缘当成水印糊掉。
     * from 是这一节的起点：分节合成时只在节内采样，才不会漏掉这一节才有的水印。
     */
    const base0 = Math.max(0, Number(from) || 0)
    const len = Math.max(1, Number(dur) || 0)
    const times = [0.08, 0.32, 0.6, 0.85].map((p) => base0 + Math.max(0.4, len * p))
    const bufs = []
    for (let i = 0; i < times.length; i++) {
      const f = path.join(TMPD, 'f' + i + '.raw')
      const r = await run(FF.ffmpeg, ['-y', '-v', 'error', '-ss', String(times[i]), '-i', src,
        '-frames:v', '1', '-vf', 'scale=' + SW + ':-2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', f],
        { timeout: 60000 })
      if (r.code !== 0) return []
      bufs.push(fs.readFileSync(f))
    }
    const HH = Math.floor(bufs[0].length / (SW * 3))
    if (!HH) return []
    const px = (b, x, y) => {
      const o = (y * SW + x) * 3
      return [b[o], b[o + 1], b[o + 2]]
    }
    const lumOf = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2]
    /* 判据用「梯度」而不是「像素值」：
     * 水印是半透明的，底下画面一换，同一个像素的 RGB 就变了 ——
     * 第一版按「三帧 RGB 几乎不变」筛，实测命中 0 个（背景一动值就变）。
     * 但笔画边缘的梯度位置是钉死的：三帧都在同一处有强边缘，才可能是水印。
     * 背景物体的边缘三帧对不上，这一条能把它们筛掉。
     */
    const grads = bufs.map((b) => {
      const g = new Float32Array(SW * HH)
      for (let y = 1; y < HH - 1; y++) {
        for (let x = 1; x < SW - 1; x++) {
          g[y * SW + x] =
            Math.abs(lumOf(px(b, x + 1, y)) - lumOf(px(b, x - 1, y))) +
            Math.abs(lumOf(px(b, x, y + 1)) - lumOf(px(b, x, y - 1)))
        }
      }
      return g
    })
    const cand = new Uint8Array(SW * HH)
    for (let i = 0; i < SW * HH; i++) {
      let votes = 0
      for (const g of grads) if (g[i] > 18) votes++
      if (votes >= 3) cand[i] = 1
    }
    /* 四个角框。中上部给到 36%，是因为「UP 名 + 平台 logo」常常横着排出去很远；
     * 底部只取左右各 18% 的窄角 —— 底部正中间是原剧字幕，绝对不能碰。
     */
    const zones = [
      { x0: 0.0, x1: 0.36, y0: 0.0, y1: 0.16 },
      { x0: 0.64, x1: 1.0, y0: 0.0, y1: 0.16 },
      { x0: 0.0, x1: 0.18, y0: 0.82, y1: 1.0 },
      { x0: 0.82, x1: 1.0, y0: 0.82, y1: 1.0 },
    ]
    const out = []
    for (const z of zones) {
      const xa = Math.round(z.x0 * SW), xb = Math.round(z.x1 * SW)
      const ya = Math.round(z.y0 * HH), yb = Math.round(z.y1 * HH)
      const xs = []
      const ys = []
      for (let y = ya; y < yb; y++) {
        for (let x = xa; x < xb; x++) {
          if (!cand[y * SW + x]) continue
          xs.push(x)
          ys.push(y)
        }
      }
      const cnt = xs.length
      // 命中太少多半是胶片颗粒，糊上去反而比水印更显眼
      if (cnt < 40) continue
      /* 取 2%~98% 分位，不取 max/min：少数几个孤立的噪点会把框撑大一倍，
       * 框越大糊得越显眼 —— 实测 684x178 的框比水印本身大了一倍多。
       */
      xs.sort((a, b) => a - b)
      ys.sort((a, b) => a - b)
      const lo = (arr) => arr[Math.floor(arr.length * 0.02)]
      const hi = (arr) => arr[Math.min(arr.length - 1, Math.floor(arr.length * 0.98))]
      const minX = lo(xs), maxX = hi(xs), minY = lo(ys), maxY = hi(ys)
      if (maxX - minX < 10 || maxY - minY < 3) continue
      const padX = 5 / SW
      const padY = 5 / HH
      const nx = Math.max(0, minX / SW - padX)
      const ny = Math.max(0, minY / HH - padY)
      const bw = Math.min(1, (maxX + 1) / SW + padX) - nx
      const bh = Math.min(1, (maxY + 1) / HH + padY) - ny
      /* maxArea 是「只认小水印」的闸门：节内采样的几帧背景几乎一样，
       * 墙上的花纹也会被当成固定边缘，框会撑得很大（实测 652x190）。
       * 真水印都是小的，超过这个面积的一律不认。
       */
      if (maxArea && bw * bh > maxArea) continue
      out.push({ x: nx, y: ny, w: bw, h: bh, px: cnt })
    }
    return out
  } catch (e) {
    return []
  } finally {
    try { fs.rmSync(TMPD, { recursive: true, force: true }) } catch (e) { /* ignore */ }
  }
}

/* ----------------------------------------------------------------- 合成成片 */
const AD_SECONDS = { head: 3, tail: 5, mid: 8 }

async function composeJob(job, body) {
  const set = (pct, msg) => {
    job.pct = Math.max(0, Math.min(99, Math.round(pct)))
    job.msg = msg
  }
  const s = loadSettings()
  /* 「原剧输出」：不写稿、不配音，只把广告植进原片就出片。
   *
   * 用 body.raw 显式声明，不靠 style 判断 —— 合成本来就不该关心风格，
   * 而且老前端/脚本直连很可能把上一轮的 mp3 和 scenes 一起带上来，
   * 靠风格猜会漏掉那种「界面选了原剧输出、请求里还挂着旧配音」的情况。
   * 把这两样关掉之后，下面所有配音、字幕、避让、稀疏铺排的分支自然全部跳过，
   * 剩下的就是「原片 + 广告卡/横幅 + 去水印」，正是用户要的。
   */
  const RAW = body.raw === true || String(body.style || '') === 'raw'
  const uploadName = String(body.uploadName || '')
  const src = path.join(UPLOADS, uploadName)
  if (!uploadName || !fs.existsSync(src)) throw new Error('找不到原片：' + uploadName)

  const info = await probe(src)
  const W = Math.max(2, info.w - (info.w % 2))
  const H = Math.max(2, info.h - (info.h % 2))
  const fps = info.fps || 25

  /* 只合成一节：clip = { start, end }（整片绝对秒数）。
   * 用 -ss/-t 放在 -i 前面（输入侧 seek，快且准到关键帧附近），
   * 之后所有时间轴（字幕、进度、中段广告位置）都按这一节的长度算。
   */
  const clip = body.clip && isFinite(Number(body.clip.start)) && isFinite(Number(body.clip.end)) ? body.clip : null
  const clipStart = clip ? Math.max(0, Number(clip.start)) : 0
  const clipEnd = clip ? Math.min(info.dur || Number(clip.end), Number(clip.end)) : 0
  const clipDur = clip ? Math.max(0.5, clipEnd - clipStart) : 0
  const total = clip ? clipDur : info.dur || 0

  /* 平台水印：只糊那一小块，画面一个像素都不裁。
   * 上一版是上下各裁一条 —— 底部原剧字幕被从中间切掉，用户一眼就看出来了。
   * body.clean === 'off' 可以整段关掉。
   * 采样点必须落在「这一节」里面：按整部片采样时，只在中途某几段出现的
   * 角落水印（左下角那种红印章）会被整条漏掉，成片里还留着。
   */
  let wmBoxes = []
  if (body.clean !== 'off') {
    try {
      /* 跑两遍：
       *   ① 整片采样 —— 帧间隔大，背景对不上，只有真正的固定水印能连中，最可靠；
       *   ② 节内采样 —— 只在中途某几段出现的角落水印（左下角红印章那种）只有这一遍能捞到，
       *      但节内几帧背景几乎一样，容易把墙上的花纹当成水印，所以加面积闸门，只认小框。
       */
      const film = await detectWatermarks(src, info.dur || 0, 0)
      const inClip = clip ? await detectWatermarks(src, clipDur, clipStart, 0.02) : []
      const overlaps = (a, b) => {
        const ax2 = a.x + a.w, ay2 = a.y + a.h, bx2 = b.x + b.w, by2 = b.y + b.h
        const iw = Math.min(ax2, bx2) - Math.max(a.x, b.x)
        const ih = Math.min(ay2, by2) - Math.max(a.y, b.y)
        if (iw <= 0 || ih <= 0) return false
        const inter = iw * ih
        return inter / Math.min(a.w * a.h, b.w * b.h) > 0.4
      }
      const merged = film.slice()
      for (const b of inClip) if (!merged.some((m) => overlaps(m, b))) merged.push(b)
      wmBoxes = merged
        .map((b) => {
          const x = Math.max(0, Math.round(b.x * W)) & ~1
          const y = Math.max(0, Math.round(b.y * H)) & ~1
          return {
            x,
            y,
            w: Math.min(Math.max(16, Math.round(b.w * W) & ~1), (W - x) & ~1),
            h: Math.min(Math.max(12, Math.round(b.h * H) & ~1), (H - y) & ~1),
          }
        })
        .filter((b) => b.w >= 16 && b.h >= 12)
      if (wmBoxes.length) {
        job.msg = '抹掉 ' + wmBoxes.length + ' 处平台水印（画面不裁，字幕不动）'
        console.log('[wm] ' + JSON.stringify(wmBoxes))
      }
    } catch (e) {
      wmBoxes = []
    }
  }

  const ad = body.ad || {}
  const adPos = ['head', 'mid', 'tail'].includes(ad.pos) ? ad.pos : 'none'
  const adText = String(ad.text != null ? ad.text : s.ad_text || '').trim()
  const adLink = String(ad.url != null ? ad.url : s.ad_url || '').trim()
  const useAd = adPos !== 'none' && !!adText
  /* 时长：优先用前端传的，其次用设置里的，最后按位置取默认。
   * 8 秒念不完一句完整广告词，所以给了 16 / 25 两档更长可选。
   */
  const adSec = useAd
    ? Math.max(3, Math.min(60, Math.round(Number(ad.sec) || Number(s.ad_sec) || AD_SECONDS[adPos] || 8)))
    : 0
  const headShift = useAd && adPos === 'head' ? adSec : 0

  /* 解说避让人声（body.voiceFit === 'gaps'）：不用整段 mp3，改成逐句塞进原片静音缝。
   * 必须在写字幕之前算出来 —— 字幕要按实际落点重建，丢掉的句子也不该有字幕。
   */
  let gapVoice = null
  let gapCues = null
  let gapNote = ''
  const voiceName = RAW ? '' : String(body.mp3Name || '')
  const voiceFile = voiceName ? path.join(VOICE, voiceName) : ''
  if (voiceFile && fs.existsSync(voiceFile) && body.voiceFit === 'gaps') {
    set(14, '找人声空隙')
    try {
      const flat = []
      for (const sc of Array.isArray(body.scenes) ? body.scenes : []) {
        for (const ln of (sc && sc.lines) || []) flat.push(ln)
      }
      /* 一句话太长就塞不进人声缝隙。按标点切成短句（每句尽量 <= 10 字），
       * 这样一句只占 1.5~2.5 秒，小缝也能放下 —— 也正好符合用户说的「宁可少说，但句句经典」。
       */
      const phrases = []
      for (const ln of flat) {
        const parts = String(ln || '').split(/[。！？；，、,.!?;:]/)
        for (const p of parts) {
          let t = p.trim()
          while (t.length > 11) {
            phrases.push(t.slice(0, 10))
            t = t.slice(10)
          }
          if (t.length >= 2) phrases.push(t)
        }
      }
      if (phrases.length) {
        let gapsAll = await detectGaps(src, clipStart, total, -32)
        let gapTier = gapsAll.length ? 'silence' : 'none'
        const gapCover = gapsAll.reduce((a, g) => a + (g.end - g.start), 0)
        if (gapCover < total * 0.05) {
          const quiet = await detectQuietGaps(src, clipStart, total)
          if (quiet.gaps && quiet.gaps.length) { gapsAll = quiet.gaps; gapTier = quiet.tier }
        }
        const adFrom = useAd && adPos === 'mid' ? Math.round(total * 0.45) : -1
        const usable = gapsAll.filter((g) => !(adFrom >= 0 && g.end > adFrom && g.start < adFrom + adSec))
        if (usable.length) {
          gapVoice = await buildGapNarration({
            total, gaps: usable, lines: phrases,
            voice: body.voice || '', tag: String(Date.now()), headShift,
            adMidFrom: adFrom, adSec: adSec
          })
          if (gapVoice) {
            /* segs 里只有 start / dur，没有 end。上一版直接写 `end: s.end`，
             * 拿到的永远是 undefined → toSec(undefined) = 0 → 每条 cue 都被判成
             * 「结束时间早于本节开头」整批丢弃。成片看着「成功」，字幕一条没有。
             */
            gapCues = gapVoice.segs.map((s) => ({
              start: clipStart + s.start,
              end: clipStart + s.start + Math.max(0.6, Number(s.dur) || 2),
              lines: [s.text],
            }))
            /* 说清楚为什么只用了这么几句 —— 免得用户以为解说丢了。
             * 原片越满，能插的位置越少，这是「宁可少说，也不插嘴」的代价。
             */
            const n = gapVoice.segs.length
            /* 塞不进一半，就说明这个片子根本没法「避让」。
             * 实测 170 秒的剧情片只塞进 13 句，稿子一千多字，成片听着几乎没有解说 ——
             * 用户会直接认为「配音没生成」。这种时候宁可压一点对白也要把话说完。 */
            if (n < phrases.length * 0.5) {
              gapVoice = null
              gapCues = null
              gapNote = '人声空隙只够说 ' + n + '/' + phrases.length + ' 句，已改回整段配音'
              set(16, gapNote)
            } else {
              gapNote =
                gapTier === 'pause' || gapTier === 'silence'
                  ? '解说只填人声空隙：' + n + '/' + phrases.length + ' 句'
                  : '原片基本不停嘴，解说只在最轻的地方说了 ' + n + ' 句'
              set(16, gapNote)
            }
          }
        }
      }
    } catch (e) {
      console.log('[gap] ERROR ' + ((e && e.message) || e))
      gapVoice = null
      gapCues = null
    }
  }

  /* --------------------------------------------------------- 稀疏铺排
   *
   * 2026-11-18 用户的要求：「解说还是自顾自抢话，可以话少要经典」。
   * 稿子那边已经把字数压到片长的三成左右，但一条 60 秒的配音铺在 180 秒画面上，
   * 位置不对还是白搭 —— 前半段连着说完，后半段一句没有，听着仍然像在抢。
   *
   * 这里不再依赖前端传什么模式：只要配音明显短于画面（15%~78%），
   * 就自动按句撒开，句与句之间留几秒纯原片。用户点一次「合成」就该拿到这个效果，
   * 不需要再去理解「避让 / 整段」这两个开关有什么区别。
   */
  let sparseVoice = null
  let sparseCues = null
  if (!gapVoice && voiceFile && fs.existsSync(voiceFile)) {
    try {
      const vspan = total
      const vi = await probe(voiceFile)
      const vdur = Number(vi.dur) || 0
      if (vdur > 2 && vdur < vspan * 0.78) {
        set(15, '给解说排落点')
        sparseVoice = await buildSparseNarration({
          src: voiceFile,
          span: vspan,
          tag: String(Date.now()),
          adMidFrom: useAd && adPos === 'mid' ? Math.max(1, Math.round(vspan * 0.45)) : -1,
          adSec,
        })
        if (sparseVoice) {
          const flatText = (Array.isArray(body.scenes) ? body.scenes : [])
            .map((sc) => (sc.lines || []).join(''))
            .join('')
          const texts = splitTextByDurs(flatText, sparseVoice.segs.map((s) => s.dur))
          sparseCues = sparseVoice.segs.map((s, i) => ({
            start: s.start,
            end: s.start + Math.max(0.9, s.dur + 0.3),
            lines: [texts[i] || ''],
          })).filter((c) => c.lines[0])
          set(15, '解说撒在 ' + sparseVoice.segs.length + ' 个点上，句间留白')
          console.log('[sparse] ' + sparseVoice.segs.length + ' 句落点，留白 '
            + Math.round((vspan - sparseVoice.segs.reduce((a, s) => a + s.dur, 0))
              / (sparseVoice.segs.length + 1) * 10) / 10 + ' 秒')
        }
      }
    } catch (e) {
      console.log('[sparse] ERROR ' + ((e && e.message) || e))
      sparseVoice = null
      sparseCues = null
    }
  }

  /* 字幕：统一算成「成片时间轴」再交给 writeAss，写文件那一步不再做窗口过滤。
   *
   * 上一版把窗口过滤放在 writeAss 里，一旦模型给的场景时间是「相对这一节」的，
   * 就会被整段当成越界丢掉 —— 结果是 ass 文件写出来了、里面一条 Dialogue 都没有，
   * 用户看到的就是「解说字幕全没了」。现在先在调用侧归一化，写文件只负责排版。
   */
  set(6, '写字幕')
  /* 原剧输出没有我们自己写的字幕 —— 原片自带的字幕是烧在画面里的，不用管。
   * 强行把 body.scenes 画上去，会出现「界面里残留的旧稿」叠在原片字幕上。 */
  const rawCues = RAW ? [] : gapCues || sparseCues || (Array.isArray(body.scenes) ? body.scenes : [])
  const wBase = clip ? clipStart : 0
  let looksRelative = false
  if (clip && !gapCues && rawCues.length) {
    /* 判相对还是绝对，只看「有没有早于这一节开头的时间」：
     * 绝对时间不可能早于 clipStart，出现早于它的说明这批 cue 是 0 起的相对时间。
     * 早先按「最大值不超过本节长度」判，会误伤绝对时间 —— 比如第 1 节从 60 秒开始、
     * 场景落在 63~80 秒，两个条件同时成立，结果整批被平移出窗口，字幕全丢。
     */
    let minStart = Infinity
    for (const c of rawCues) minStart = Math.min(minStart, toSec(c.start))
    looksRelative = clipStart > 0.5 && minStart < clipStart - 0.5
  }
  const adMidFrom = useAd && adPos === 'mid' ? Math.max(1, Math.round((total + headShift) * 0.45)) : -1
  const collectCues = (relative) => {
    const list = []
    for (const c of rawCues) {
      const text = String((c.lines || [c.line || '']).join('')).trim()
      if (!text) continue
      /* 两种 cue 都要先落到「这一节内部的时间」：
       *   避让模式 → 已经是整片绝对时间，减掉本节开头；
       *   普通模式 → 绝对时间同理；被判成相对时间的（模型从 0 起写）原样保留。
       */
      const shiftTo = relative ? 0 : -wBase
      let a0 = toSec(c.start) + shiftTo + headShift
      let b0 = toSec(c.end) + shiftTo + headShift
      // end 缺失 / 不合法时按默认时长补，别让整条字幕被 0 值判死
      if (!isFinite(b0) || b0 <= a0) b0 = a0 + 2.5
      // 片头广告卡那几秒还没有原片，字幕不该压在广告卡上
      if (headShift && b0 <= headShift) continue
      if (headShift && a0 < headShift) a0 = headShift
      if (b0 <= 0 || a0 >= total + headShift + 0.5) continue
      // 广告条挂着的时候不抢字幕：那几秒屏幕上方是广告，字幕挤上去只会打架
      if (adMidFrom >= 0 && b0 > adMidFrom && a0 < adMidFrom + adSec) continue
      list.push({
        start: Math.max(0, a0),
        end: Math.min(total + headShift, Math.max(a0 + 0.8, b0)),
        lines: [text],
      })
    }
    return list
  }
  let cueList = collectCues(looksRelative)
  /* 兜底：按绝对时间算完一条都不剩，说明判错了，按相对时间再来一次。
   * 上一版就是在这里默默写出 0 条字幕，成片里「解说字幕全没了」而任务显示成功。
   */
  if (!cueList.length && rawCues.length && clip && !gapCues && !looksRelative) {
    const alt = collectCues(true)
    if (alt.length) {
      console.log('[ass] 场景时间按绝对时间全越界，改按相对时间重算，落 ' + alt.length + ' 条')
      cueList = alt
    }
  }
  let assName = ''
  if (cueList.length) {
    assName = 's_' + Date.now() + '.ass'
    writeAss(cueList, assName, 0, 0, 0, W, H)
    console.log('[ass] 落 ' + cueList.length + ' 条字幕（gap=' + (gapCues ? 'yes' : 'no') + '）')
    if (!/Dialogue:/.test(fs.readFileSync(path.join(VOICE, assName), 'utf8'))) {
      console.log('[ass] 写出 0 条字幕，原始 cue ' + rawCues.length + ' 条')
    }
  } else if (rawCues.length) {
    console.log(
      '[ass] 没有可落地的字幕（原始 ' + rawCues.length + ' 条全部越界）' +
        ' 样例=' + JSON.stringify(rawCues.slice(0, 3).map((c) => [c.start, c.end])) +
        ' clipStart=' + clipStart + ' total=' + total + ' rel=' + looksRelative + ' ad=' + adMidFrom
    )
  }

  /* 广告素材：片头/片尾还是整屏卡片（那几秒没有原片，整屏才不显脏）；
   * 中段改成顶部半透明横幅，画面照常走，底下还要念广告词。
   */
  let adCard = ''
  let adBanner = null
  let adVoice = ''
  if (useAd) {
    if (adPos === 'mid') {
      set(12, '生成广告条')
      adBanner = await makeAdBanner(adText, adLink, W, H, path.join(VOICE, 'bn_' + Date.now() + '.png'))
    } else {
      set(12, '生成广告卡')
      adCard = path.join(VOICE, 'ad_' + Date.now() + '.mp4')
      await makeAdCard(adText, adSec, W, H, fps, adCard)
    }
    /* 广告词要念出来。念的时长可能比广告位长，也可能比它短 —— 都不裁剪，
     * 直接混在成片音轨上；短了画面继续走，长了也不会把广告卡切掉（音频有 apad）。
     */
    try {
      const adMp3 = path.join(VOICE, 'adv_' + Date.now() + '.mp3')
      const r0 = await sapiSynth(adText, body.voice || '', adMp3)
      if (r0 && r0.seconds > 0.3) adVoice = adMp3
      else {
        try { fs.unlinkSync(adMp3) } catch (e) { /* ignore */ }
      }
    } catch (e) {
      console.log('[ad] 广告词配音失败：' + ((e && e.message) || e))
    }
  }

  // 配音
  const mp3Name = RAW ? '' : String(body.mp3Name || '')
  const mp3 = mp3Name ? path.join(VOICE, mp3Name) : ''
  let hasVoice = !!mp3 && fs.existsSync(mp3)
  /* 开了「避让」却一句都塞不进空隙。
   *
   * 原来的处理是「这条片子就不放解说了」—— 理由是「别把用户特意关掉的插嘴打开」。
   * 但用户是照着一份稿子点合成的，他要的是这段话被念出来；结果拿到一条画面完整、
   * 却一句解说都没有的成片，只会认为「配音没生成」。
   * 所以退回整段铺，并在成片说明里讲明白为什么。原声会被压到 0.22，听得见但不抢。
   */
  if (hasVoice && body.voiceFit === 'gaps' && !gapVoice) {
    body.voiceFit = 'full'
    set(20, '原片几乎没留空隙，改回整段配音')
    if (!gapNote) gapNote = '原片人声太满，没走避让，整段铺了解说（会压低原声）'
  }

  /* 配音比画面长的时候，`-shortest` 会把后面的话连人带声一起截掉。
   * 3 分钟的节经常写多几十秒（实测 840 字配 216 秒，画面只有 180 秒），
   * 直接截断会「说到一半没了」。这里量一下，超了就用 atempo 压缩进画面时长。
   * 1.25 倍以内人耳基本听不出来，再快就明显了。
   */
  const videoSpan = total + headShift
  let voiceDur = 0
  let tempo = 1
  if (hasVoice) {
    try {
      const vi = await probe(mp3)
      voiceDur = Number(vi.dur) || 0
    } catch (e) {
      voiceDur = 0
    }
    if (voiceDur > videoSpan * 1.02 && videoSpan > 1) {
      tempo = Math.min(1.35, voiceDur / videoSpan)
    }
  }
  /* 稀疏铺排的音轨本身就是全长的（静音打底 + 逐句落点），不能再加速，
   * 一加速落点全往前挤，白撒了。 */
  if (gapVoice || sparseVoice) tempo = 1
  const tempoFilter = tempo > 1.005 ? `atempo=${tempo.toFixed(4)},` : ''

  set(18, '准备合成')
  const inputs = ['-y']
  if (clip) inputs.push('-ss', String(clipStart), '-t', String(clipDur))
  inputs.push('-i', src) // 0
  let inIdx = 1
  let voiceIdx = -1
  if (hasVoice) {
    inputs.push('-i', gapVoice ? gapVoice.audio : sparseVoice ? sparseVoice.audio : mp3)
    voiceIdx = inIdx++
  }
  let adIdx = -1
  if (adCard) {
    inputs.push('-i', adCard)
    adIdx = inIdx++
  }
  let bnIdx = -1
  if (adBanner) {
    // 一张 PNG 拉长成 adSec 秒，比逐帧画便宜几百倍
    inputs.push('-loop', '1', '-framerate', String(fps), '-t', String(adSec), '-i', adBanner.file)
    bnIdx = inIdx++
  }
  let adVIdx = -1
  if (adVoice) {
    inputs.push('-i', adVoice)
    adVIdx = inIdx++
  }

  const filters = []
  /* 静态素材（封面 + 曲目名那种「一张图在响」）出片像 PPT，
   * 打开 motion=kenburns 给它加一点缓慢推镜，画面才有呼吸感。
   * 只推不放：90 秒的片推到 1.10 就停住，再放大就糊了。
   * 必须显式给 s=WxH 和 fps，否则 zoompan 会吐原始尺寸/默认 25fps，
   * 后面 concat 拼片头广告会因为尺寸不一致直接失败。
   */
  const motion = body.motion === 'kenburns' ? 'kenburns' : 'none'
  const baseParts = [
    `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease`,
    `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`,
    'setsar=1',
    `fps=${fps}`,
  ]
  if (motion === 'kenburns') {
    baseParts.push(
      `zoompan=z='min(zoom+0.00035,1.10)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=1:s=${W}x${H}:fps=${fps}`
    )
  }
  const baseChain = baseParts.join(',')

  /* 滤镜顺序有讲究，别随便调：
   *   统一尺寸 → 抹水印 → 拼广告卡 → 烧字幕 → 叠中段广告条
   * 字幕必须放在拼接「之后」。放前面的话字幕滤镜看到的是原片时间轴（0~6 秒），
   * 而字幕文件为了对齐片头广告已经整体加了 3 秒，两边一错位，画面里就会晚 3 秒 ——
   * 实测 7.5 秒处还在显示第一段。这个顺序错了不会报错，只会悄悄错位。
   * 水印必须先糊：糊完再烧字幕，字幕就不会被自己糊掉。
   */
  let n = 0
  const tag = () => 'v' + n++
  let cur = tag()

  if (wmBoxes.length) {
    /* 只糊水印那一小块：crop 出来 → boxblur → overlay 回原位。
     * 画面尺寸完全不动，底部原剧字幕一个像素都没碰。
     */
    const splits = []
    for (let i = 0; i <= wmBoxes.length; i++) splits.push(`[ws${i}]`)
    filters.push(`${baseChain},split=${wmBoxes.length + 1}${splits.join('')}`)
    let srcLbl = 'ws0'
    wmBoxes.forEach((b, i) => {
      const bv = tag()
      const ov = i === wmBoxes.length - 1 ? cur : tag()
      // 半径跟着块的高度走：块越高，糊得越开，不然还能看出个影子。
      // boxblur 的色度半径上限是 26，超了直接 -22 报「Invalid chroma_param radius」。
      const br = Math.max(6, Math.min(26, Math.round(b.h / 4)))
      filters.push(
        `[ws${i + 1}]crop=${b.w}:${b.h}:${b.x}:${b.y},boxblur=${br}:2:${Math.max(2, Math.round(br / 2))}:2[${bv}]`
      )
      filters.push(`[${srcLbl}][${bv}]overlay=${b.x}:${b.y}[${ov}]`)
      srcLbl = ov
    })
  } else {
    filters.push(`${baseChain}[${cur}]`)
  }

  if (adCard && adPos !== 'mid') {
    const adTag = tag()
    const catTag = tag()
    filters.push(`[${adIdx}:v]scale=${W}:${H},setsar=1,fps=${fps}[${adTag}]`)
    if (adPos === 'head') filters.push(`[${adTag}][${cur}]concat=n=2:v=1:a=0[${catTag}]`)
    else filters.push(`[${cur}][${adTag}]concat=n=2:v=1:a=0[${catTag}]`)
    cur = catTag
  }

  if (assName) {
    const subTag = tag()
    // 样式已写进 ASS 文件的 [V4+ Styles]，不再传 force_style（有覆盖风险且 Alignment 实测无效）
    filters.push(`[${cur}]subtitles=${assName}[${subTag}]`)
    cur = subTag
  }

  /* 中段广告条：一条半透明横幅压在最上面 adSec 秒，画面照常走、声音照常有。
   * 必须 repeatlast=0 + eof_action=pass：默认 repeatlast=1 会把横幅最后一帧
   * 一直重复到片尾，整部片子顶上就都挂着广告了。
   */
  if (useAd && adPos === 'mid' && bnIdx >= 0 && adBanner) {
    const bt = tag()
    const ov = tag()
    filters.push(
      `[${bnIdx}:v]format=rgba,scale=${W}:${adBanner.h},setsar=1,fps=${fps},setpts=PTS-STARTPTS+${adMidFrom}/TB[${bt}]`
    )
    filters.push(`[${cur}][${bt}]overlay=0:0:eof_action=pass:repeatlast=0:format=auto[${ov}]`)
    cur = ov
  }

  const vlabel = cur

  /* 音频这条链有个坑：`-shortest` 是按「最短的那路」收尾。
   * 配音只有 5.9 秒、画面 11 秒时，加 -shortest 会把画面从 5.9 秒处剪断 ——
   * 片尾广告卡直接没了，成片还「成功」。所以音频一律 apad 补静音，
   * 让画面长度成为唯一的结束条件。
   */
  let alabel = '0:a'
  /* 片头广告是「只拼画面」进去的（concat a=0），画面整体后移了 headShift 秒。
   * 原片声音必须同样后移，否则全片音画差 3 秒 —— 嘴型对不上，广告也像没插进去。
   */
  const bgDelay = headShift ? `adelay=${Math.round(headShift * 1000)}:all=1,` : ''
  /* 广告条挂着的那几秒，原声和解说都压下去，广告词才听得清。
   * 不能等到挂完再压 —— 用户听广告词的时候底下还在念剧情就全糊一起了。
   */
  const duck =
    adMidFrom >= 0 ? `volume=0.22:enable='between(t,${adMidFrom},${adMidFrom + adSec})',` : ''
  const mix = []
  /* ★ 原片给解说让路（sidechain ducking）
   *
   * 用户的原话是「原片说话的时候配音去抢话，应该原片不说话时再解说」。
   * 之前是这么处理的：避让模式下原声只压到 85%（心想「反正它只落在静音缝里」），
   * 整段模式下才压到 22%。问题是避让模式的前提根本不成立 ——
   * 实测《三体》（一口气看完这类素材）180 秒里 silencedetect 只找到 7 段 0.5 秒静音，
   * 笑傲江湖前 120 秒只有 4 段。没有真缝隙，代码只能退回「相对最轻的位置」，
   * 那还是人说话的地方；原声 85% + 解说 100% 两条人声同音量叠在一起，
   * 听感就是抢话，谁说的都听不清。
   *
   * 所以换掉「按模式拍一个固定音量」的做法，改成**侧链压缩**：
   * 解说当侧链，原片当被控信号。解说一出声，原片自动让路（实测压 28dB，
   * 只剩一层很轻的垫底）；解说一停，release 之内原片自己回到原音量。
   * 不需要精确知道原片哪里有人说话 —— 检测准不准都不影响「听到的时候不打架」。
   *
   * 顺带记一笔排除掉的路子，免得下次再走一遍：
   * 试过 webrtcvad（webrtcvad-wheels，cp313 有轮子）做真人声检测，
   * 三种素材判「有人说话」占比 91%~100%，mode 0~3、加
   * highpass=250/低通 3400 的带通全都是这个结果 —— 它把满铺的配乐当人声。
   * 在这类片子上「只找没人说话的缝」是不可能的，只能让原片让路。
   *
   * 参数是按实测调的。用户那条《三体》成片拆开量出来的数字是：
   *   原片 -11.8dB（商业混音，压得很响）→ 成片里被压到 -23.4dB
   *   解说本身 -23.2dB
   * 两条声音电平几乎一模一样 —— 这就是「抢话」的真正原因，不是谁压得不够，
   * 而是**两边一样响**，人耳分不出主次。只压原片不够，还得把解说抬起来。
   *
   * 所以分两步：
   *   ① 原片压到 -40dB 以下：threshold=0.002 / ratio=20 / level_sc=6。
   *      sidechain 的增益只由侧链（解说）电平决定，跟原片本身多大声无关，
   *      所以同一条参数对不同片子压下去的绝对电平是一样的，稳定。
   *      实测《三体》原片 -12.1 → -40.7dB（压 28dB）。
   *   ② 解说抬 3dB + 限幅：解说语音的峰均比有 20dB（峰值 -0.9、RMS -23），
   *      直接加音量会削波，用 alimiter 兜住峰值。
   *      alimiter 的 level 必须显式写 0 —— 默认是 1，它会把输出自动归一到 limit，
   *      等于把我们加上去的 3dB 又吃掉了。
   *      最终解说停在 -20.2dB，跟原片差 20dB，谁主谁次一耳朵就分得出来。
   *
   * attack 20ms（别让第一个字被原片盖住，又别切得太硬）、release 500ms
   * （太短会在解说句之间一顿一顿地抽吸，太长下一句还没压下去）。
   */
  const duckTarget = 'threshold=0.002:ratio=20:attack=20:release=500:knee=4:level_sc=6:mix=1'
  /* 解说抬音量。gap 模式的逐句 mp3 已经 normalizePeak 到 -3dB 峰值，
   * 1.4 倍（+3dB）刚好，再多就全靠限幅器硬压，齿音会发毛。
   */
  const voiceGain = 'volume=1.4,alimiter=limit=0.95:attack=5:release=60:level=0,'
  if (info.hasAudio) {
    if (hasVoice) {
      filters.push(`[0:a]${duck}${bgDelay}aformat=sample_rates=44100:channel_layouts=stereo[org]`)
      filters.push(`[org][voSC]sidechaincompress=${duckTarget}[bg]`)
      mix.push('[bg]')
    } else {
      /* 一句解说都没有的时候必须保持 100% —— 原声被压成蚊子叫，用户会以为「声音坏了」 */
      filters.push(`[0:a]volume=1,${duck}${bgDelay}anull[bg]`)
      mix.push('[bg]')
    }
  }
  if (hasVoice) {
    const delay = headShift ? Math.round(headShift * 1000) : 0
    // 先加速、再补前置静音，顺序反了会把静音段也压短
    const vTail = delay ? 'adelay=' + delay + '|' + delay : 'anull'
    if (info.hasAudio) {
      /* 一路去混音，一路当侧链。asplit 必须分开走 —— 同一个标签用两次，
       * ffmpeg 会报「Filter has an unconnected output」或者干脆只给一路声音。
       */
      filters.push(
        `[${voiceIdx}:a]${tempoFilter}${voiceGain}${duck}${vTail},aformat=sample_rates=44100:channel_layouts=stereo,asplit=2[voM][voSC]`
      )
      mix.push('[voM]')
    } else {
      filters.push(`[${voiceIdx}:a]${tempoFilter}${voiceGain}${duck}${vTail}[vo]`)
      mix.push('[vo]')
    }
  }
  if (adVIdx >= 0) {
    const at = Math.round((adPos === 'head' ? 0 : adPos === 'tail' ? videoSpan : adMidFrom) * 1000)
    filters.push(`[${adVIdx}:a]${at > 0 ? 'adelay=' + at + '|' + at + ',' : ''}volume=1.0[adv]`)
    mix.push('[adv]')
  }
  if (mix.length === 1) {
    filters.push(`${mix[0]}apad[aout]`)
    alabel = 'aout'
  } else if (mix.length > 1) {
    filters.push(
      `${mix.join('')}amix=inputs=${mix.length}:duration=longest:dropout_transition=0:normalize=0,apad[aout]`
    )
    alabel = 'aout'
  }

  const stem = uploadName.replace(/\.[^.]+$/, '')
  const partNo = clip && Number(clip.part) > 0 ? Number(clip.part) : 0
  const defOut = partNo ? stem + '_第' + String(partNo).padStart(2, '0') + '节.mp4' : stem + '_成片.mp4'
  const outName = String(body.outName || defOut)
  const outFile = path.join(OUT, outName)

  const args = inputs.concat(['-filter_complex', filters.join(';'), '-map', `[${vlabel}]`])
  if (info.hasAudio || hasVoice || adVIdx >= 0) {
    // 滤镜产出的标签必须带方括号，0:a 这种流选择器不带。混着写 ffmpeg 会报
    // "Trailing garbage after stream specifier"。
    args.push('-map', alabel.includes(':') ? alabel : `[${alabel}]`)
  }
  args.push(
    '-c:v',
    'libx264',
    '-preset',
    'ultrafast',
    '-crf',
    '23',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '128k',
    '-ar',
    '44100',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    '-progress',
    'pipe:1',
    '-nostats',
    '-shortest',
    outFile
  )

  job.state = 'running'
  set(22, 'ffmpeg 合成中')

  let lastPct = 22
  const r = await run(FF.ffmpeg, args, {
    cwd: VOICE, // 字幕文件在这，裸文件名才找得到
    timeout: 3600000,
    onStdout: (chunk) => {
      const m = chunk.match(/out_time_ms=(\d+)/g)
      if (m && m.length) {
        const last = m[m.length - 1]
        const us = Number(last.split('=')[1]) || 0
        const cur = us / 1000000
        const span = total + headShift + (useAd && adPos === 'tail' ? adSec : 0)
        if (span > 0) {
          const pct = 22 + Math.min(72, (cur / span) * 72)
          if (pct > lastPct + 1) {
            lastPct = pct
            set(pct, `ffmpeg 合成中 ${Math.round((cur / span) * 100)}%`)
          }
        }
      }
    },
  })

  // 广告卡这种中间产物，合成完就删，别占地方
  if (adCard) {
    try {
      fs.unlinkSync(adCard)
    } catch (e) {
      /* ignore */
    }
    /* 文案临时文件跟广告卡是一对，必须一起删。
     * 之前挂在 gapVoice 分支下面，不开避让时 txt 就永远留着了。
     */
    try {
      fs.unlinkSync(adCard.replace(/\.mp4$/i, '.txt'))
    } catch (e) {
      /* ignore */
    }
  }
  // 广告条是 png + 两个文案文件，外加念广告词的 mp3，一起清掉
  if (adBanner) {
    for (const f of [adBanner.file, adBanner.txt, adBanner.ltxt]) {
      try {
        if (f) fs.unlinkSync(f)
      } catch (e) {
        /* ignore */
      }
    }
  }
  if (adVoice) {
    try {
      fs.unlinkSync(adVoice)
    } catch (e) {
      /* ignore */
    }
  }
  if (gapVoice && gapVoice.audio) {
    try {
      if (!process.env.KEEP_GAP) fs.unlinkSync(gapVoice.audio)
    } catch (e) {
      /* ignore */
    }
  }
  if (sparseVoice && sparseVoice.audio) {
    try {
      if (!process.env.KEEP_GAP) fs.unlinkSync(sparseVoice.audio)
    } catch (e) {
      /* ignore */
    }
  }
  // 字幕文件同样是中间产物。一次合成一个 s_<时间戳>.ass，不删的话 voice/ 会慢慢堆满。
  // 只在合成成功后删：失败了留下来方便查是哪份字幕出的问题。
  // KEEP_ASS=1 时可以留一份，用来核对字幕落点和样式。
  if (r.code === 0 && assName && !process.env.KEEP_ASS) {
    try {
      fs.unlinkSync(path.join(VOICE, assName))
    } catch (e) {
      /* ignore */
    }
  }

  if (r.code !== 0) {
    // 台账：失败时把完整命令和完整 stderr 打到引擎日志。
    // 只回最后 6 行给前端，但排查要看到全量。
    console.log('[ffmpeg fail] args:\n' + args.join(' '))
    console.log('[ffmpeg fail] stderr:\n' + (r.err || ''))
    const tail = (r.err || '').split(/\r?\n/).filter(Boolean).slice(-6).join('\n')
    throw new Error('ffmpeg 合成失败：\n' + tail)
  }
  const p = await probe(outFile)
  job.state = 'done'
  job.pct = 100
  // 把「只说了几句」带进最终提示：不然用户会以为解说丢了
  job.msg = gapNote ? '成片好了 · ' + gapNote : '成片好了'
  job.out = path.basename(outFile)
  job.size = fs.statSync(outFile).size
  job.seconds = p.dur
  return job
}

/* ------------------------------------------------------------ 发布素材拼装 */
/* 每个平台的标题上限（超了直接被拒或自动截断，体验很差）：
 *   小红书 20 字是硬限制，超一个字就发不出去；
 *   视频号「短标题」16 字；
 *   抖音标题 30 字，再长会被折叠。
 * 这些数字宁可保守 —— 标题短一点不影响推荐，发不出去才是零。 */
const TITLE_MAX = { douyin: 30, wechat: 16, kuaishou: 28, xhs: 20, tiktok: 100, youtube: 90 }

/**
 * 「描述 + 话题」加起来的字数上限（含空格）。
 *
 * 快手官方写的是 500 字符，但那是后台的极限值，实际发布时描述一长就被折叠，
 * 而且它是唯一一个「文案超了整条发不出去」的平台 —— 按最紧的那个来定，
 * 一条文案发六家才不会出现「抖音过了快手不过」。
 *
 * 2026-11-18 用户的原话：「描述字数必须控制，不然快手那里有字数限制」。
 * 所以这里不是「大概截一下」，是硬闸门：clipDesc 一定不超过这个数，
 * 还要先把话题占的位置留出来。
 */
const DESC_MAX = { douyin: 200, wechat: 200, kuaishou: 150, xhs: 300, tiktok: 150, youtube: 800 }

/**
 * 标题里只能有什么。
 *
 * 2026-11-13 用户实测：带 # 的标题在视频号被判「含特殊字符」直接拒发。
 * 2026-11-18 他又踩了一次，把要求说死了：「除了文字和数字其他不能有」。
 * 上一版还留着《》【】、。：；这些「平台都认」的符号，结果照样被卡 ——
 * 各平台判定标准不公开、还随时会改，与其逐个试，不如统一成最保守的一版：
 * 只留汉字、字母、数字、空格。少两个装饰符号不影响推荐，发不出去才是零。
 */
function cleanTitle(s) {
  return String(s || '')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    /* \u3007 是汉字「〇」，落在 4e00-9fa5 之外，得单独放行 */
    .replace(/[^\u4e00-\u9fa5\u3007a-zA-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 截到 max，但尽量保住末尾的两位序号（三体 01 比 三体… 有用） */
function fitTitle(t, max) {
  const s = cleanTitle(t) || '影视解说'
  if (s.length <= max) return s
  const m = s.match(/^(.*?)\s*(\d{2})$/)
  if (m) {
    const head = m[1].trim().slice(0, Math.max(1, max - 3)).trim()
    return (head ? head + ' ' : '') + m[2]
  }
  return s.slice(0, max).trim()
}

/**
 * 描述按「整句」截，不在半句话上断。
 *
 * 直接 slice 会切出「……他没想到去福州的路竟然那么」这种断头话，
 * 复制到平台上是实打实的减分项。这里按句末标点累加，
 * 到一个合理长度就停 —— 短一点没关系，读着通顺才有人点开。
 */
function clipDesc(text, limit) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim()
  if (!flat) return ''
  if (flat.length <= limit) return flat
  const parts = flat.match(/[^。！？；!?;]+[。！？；!?;]?/g) || [flat]
  let out = ''
  for (const p of parts) {
    if (!p) continue
    /* 至少留 60% 的额度再收手，否则第一句只有 8 个字就停了，描述会空得离谱 */
    if ((out + p).length > limit) break
    out += p
    if (out.length >= limit * 0.62) break
  }
  return (out || flat.slice(0, limit)).trim()
}

/** 后缀加得下才加。加不下就只留标题本身，别为了塞一句修饰把片名截掉 */
function withSuffix(title, suffix, max) {
  const t = String(title || '').trim() || '影视解说'
  if (!suffix) return fitTitle(t, max)
  if ((t + suffix).length <= max) return t + suffix
  return fitTitle(t, max)
}

function publishPlan(body) {
  const platform = String(body.platform || 'douyin')
  /* 先洗再截：反过来的话「《三体》01 #电影解说」会先被截掉序号，
   * 洗完才发现后半段根本不该存在。 */
  const rawTitle = cleanTitle(body.title) || '视频'
  const max = TITLE_MAX[platform] || 30
  const title = fitTitle(rawTitle, max)
  const script = String(body.script || '')
  const flat = script.replace(/\s+/g, ' ').trim()
  /* ★ 标题里不再拼「#电影解说」这种后缀。
   * 2026-11-13 用户实测：带 # 的标题在视频号被判「含特殊字符」直接拒发，
   * 删掉才过。话题标签本来就该在 tags / 简介里，标题只负责说清是什么片子。 */
  const map = {
    douyin: { title: withSuffix(title, '', max), tags: ['#电影解说', '#悬疑', '#高分电影'] },
    wechat: { title: withSuffix(title, '', max), tags: ['#电影', '#解说'] },
    kuaishou: { title: withSuffix(title, '', max), tags: ['#影视解说', '#老铁'] },
    /* 小红书以前是 title + '｜一部被低估的片子'，一句话就 10 个字，
     * 标题只要超过 10 字就必定超 20 字上限 —— 用户遇到的「小红书发不出去」就是这个。 */
    xhs: { title: withSuffix(title, '', max), tags: ['#电影推荐', '#片单', '#解说'] },
    tiktok: { title: withSuffix(title, '', max), tags: ['#movie', '#film', '#clips'] },
    /* YouTube 的竖线也换成空格：cleanTitle 会把它清掉，直接拼「｜完整解说」
     * 会出现「三体 01 完整解说」少了分隔、看着像连在一起。 */
    youtube: { title: withSuffix(title, ' 完整解说', max), tags: ['电影解说', 'movie recap'] },
  }
  const m = map[platform] || map.douyin
  /* 「原剧输出」的文案和「解说」不是一回事：片子里一句解说都没有，
   * 还挂着 #电影解说 会被平台当成标题党，用户自己看着也拧巴。
   * 话题整组换掉，标题只补「完整原片」这种如实描述。 */
  const isRaw = body.raw === true || String(body.style || '') === 'raw'
  const tags = isRaw
    ? platform === 'tiktok'
      ? ['#movie', '#fullmovie', '#classic']
      : platform === 'youtube'
        ? ['完整原片', 'movie', 'classic']
        : ['#完整原片', '#原声', '#经典影视']
    : m.tags || []
  const outTitle = isRaw
    ? /* 标题里已经有「原片」就别再补一遍 —— 实测会拼出
       * 「人在囧途 原片 完整原片」，一眼就是机器拼的。 */
      withSuffix(title, platform === 'youtube' && !/原片|完整/.test(title) ? ' 完整原片' : '', max)
    : m.title
  /* 先扣掉话题占的位置，剩下的才是描述能用的字数 —— 平台算的是「描述 + 话题」总长，
   * 只盯描述本身，加上三个标签就又超了。 */
  const tagLen = tags.join(' ').length
  const descMax = Math.max(30, (DESC_MAX[platform] || 150) - tagLen - 2)
  /* 原剧输出没有稿子，描述不能留那句「还没生成解说词」—— 用户拿它去发，
   * 平台和观众都会以为这是个半成品。这里给一句如实的话，按整句截。
   * 不再拼片名：标题就在正上方，重复一遍只会显得像没写完。 */
  const fallbackDesc = isRaw
    ? clipDesc('完整原片，原声全部保留，没有加解说。', descMax)
    : '（还没有解说词，先去制作页生成）'
  const desc = clipDesc(flat, descMax) || fallbackDesc
  return {
    platform,
    title: outTitle,
    titleMax: max,
    desc,
    descMax,
    tags,
    raw: isRaw,
    cover: body.cover || '',
    video: body.outName ? '/out/' + body.outName : '',
  }
}

/* ------------------------------------------------------------------ 静态 */
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.srt': 'text/plain; charset=utf-8',
}

function sendJson(res, code, obj) {
  const body = JSON.stringify(obj)
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * 发文件，支持 Range。
 * 视频必须支持 Range：不然桌面壳里拖动进度条会用不了，或者从头开始播。
 */
function sendFile(req, res, file, opts) {
  let st
  try {
    st = fs.statSync(file)
  } catch (e) {
    res.writeHead(404, { 'Access-Control-Allow-Origin': '*' })
    res.end('not found')
    return
  }
  if (st.isDirectory()) {
    res.writeHead(404)
    res.end('not found')
    return
  }
  const ext = path.extname(file).toLowerCase()
  const type = MIME[ext] || 'application/octet-stream'
  const range = req.headers.range
  const headers = {
    'Content-Type': type,
    'Access-Control-Allow-Origin': '*',
    'Accept-Ranges': 'bytes',
    'Cache-Control': opts && opts.noStore ? 'no-store' : 'public, max-age=60',
  }
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range)
    if (m) {
      let start = m[1] ? parseInt(m[1], 10) : 0
      let end = m[2] ? parseInt(m[2], 10) : st.size - 1
      if (isNaN(start) || start < 0) start = 0
      if (isNaN(end) || end >= st.size) end = st.size - 1
      if (start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${st.size}` })
        res.end()
        return
      }
      headers['Content-Range'] = `bytes ${start}-${end}/${st.size}`
      headers['Content-Length'] = end - start + 1
      res.writeHead(206, headers)
      fs.createReadStream(file, { start, end }).pipe(res)
      return
    }
  }
  headers['Content-Length'] = st.size
  res.writeHead(200, headers)
  fs.createReadStream(file).pipe(res)
}

/* ------------------------------------------------------- 分节持久化（长片） */
/* 长片按 target 秒切成若干节，每节的稿子/配音/成片状态存在 data/parts/<key>.json。
 * key 用 uploadName 的 sha1 前 12 位 —— 文件名里有中文、空格、括号，
 * 直接拿来当文件名在 Windows 上迟早出事。
 */
const PARTS_DIR = path.join(DATA, 'parts')

function partsKey(uploadName) {
  return crypto.createHash('sha1').update(String(uploadName || '')).digest('hex').slice(0, 12)
}

function partsFile(uploadName) {
  return path.join(PARTS_DIR, partsKey(uploadName) + '.json')
}

function loadParts(uploadName) {
  if (!uploadName) return null
  try {
    const j = JSON.parse(fs.readFileSync(partsFile(uploadName), 'utf8'))
    if (!j || !Array.isArray(j.parts)) return null
    return j
  } catch (e) {
    return null
  }
}

function saveParts(uploadName, obj) {
  if (!fs.existsSync(PARTS_DIR)) fs.mkdirSync(PARTS_DIR, { recursive: true })
  const p = partsFile(uploadName)
  fs.writeFileSync(p, JSON.stringify(obj, null, 2), 'utf8')
  return p
}

/** 按 id 取风格；没有就退回「原剧解说」。sys 是给模型的人设。
 *
 * ★ 回落目标必须写死成 plain，不能用 STYLES[0]。
 *   表头现在是「原剧输出」（raw，根本不出稿），拿它当默认的话，
 *   任何一次没带 style 的请求都会变成「不写稿」—— 用户会以为模型坏了。
 */
function styleOf(id) {
  const list = STYLES
  const k = String(id || '').trim()
  return list.find((s) => s.id === k) || list.find((s) => s.plain) || list[0]
}

/**
 * 角色称呼。影视解说最容易露怯的地方：同一个人一会儿「这个男人」、
 * 一会儿「李成」、一会儿「他」——观众听三句就跟丢了。
 * 规矩只有一条：**全篇只用你给的那个称呼**，第一次出现点明身份，后面不再换。
 *
 * body.cast = { male, female, other }
 *   male/female 可以填「小帅」这种代称，也可以直接填演员真名
 *   other 是配角怎么称呼，比如「老板/警察按身份叫」
 */
function castHint(body, plain) {
  const c = (body && body.cast) || {}
  /* 原剧解说不能用「小帅/小美」这种外号 —— 这类代称本身就属于「加的东西」。
   * 前端默认填的就是这两个占位名，所以选了原剧解说就把它们当没填，
   * 让模型按画面里能指认的身份叫人；用户真填了名字（「李成」）照样生效。 */
  const PLACEHOLDER = /^(小帅|小美|男主|女主|男主角|女主角)$/
  let male = String(c.male || '').trim()
  let female = String(c.female || '').trim()
  const other = String(c.other || '').trim()
  if (plain) {
    if (PLACEHOLDER.test(male)) male = ''
    if (PLACEHOLDER.test(female)) female = ''
  }
  if (!male && !female && !other) return ''
  const lines = []
  if (male) lines.push('男主角一律叫「' + male + '」')
  if (female) lines.push('女主角一律叫「' + female + '」')
  if (other) lines.push('其余角色按身份称呼：' + other)
  return (
    '**角色称呼固定**：' + lines.join('；') + '。' +
    '人物第一次出场时用一句话点明他是谁（例：「这是' + (male || '男主') + '，一个……的人」），' +
    '此后全篇只用上面这个称呼，不要一会儿换名字、一会儿叫「这个男人」「那个女的」「他老婆」。' +
    '同一场戏里有两个人时，用称呼区分，不要用两个「他」。'
  )
}

/**
 * 原剧解说的最后一道兜底：把「镜头切到」「画面淡出」这类拍片术语剔掉。
 *
 * 为什么不能只靠提示词：实测小模型即使被明确禁掉，仍然会写「镜头切至城墙下」
 * 「镜头在此处定格」——它只看到几帧截图，用摄影机口吻是最省力的描述方式。
 * 所以这里做确定性清洗：按标点切小句，含禁词的小句整句丢掉；一句都不剩就删掉这条。
 * 只用于 plain 风格，别碰人设风格（那些人设本来就可以玩镜头梗）。
 */
function stripCameraTalk(scenes) {
  /* 除了拍片术语，还要拦「念字幕/念职员表」：素材是别人剪的解说视频，
   * 画面上常烧着字幕和片尾名单，模型很爱照着念（「武术指导名单…程小东」）。
   * 这类句子对观众没用，整句丢掉，剩下的留给真正讲人和事的句子。 */
  const BAN = /镜头|画面|特写|定格|转场|画外音|字幕|职员表|演职员|名单|毛笔字|书法|字迹|片名|分镜/
  const cleaned = []
  ;(scenes || []).forEach((sc) => {
    const lines = (sc.lines || [])
      .map((l) => String(l || '').trim())
      /* lookbehind 让每个小句带着自己的标点，丢句子不会把标点连带丢了 */
      .map((l) => l.split(/(?<=[，,。；;！!？?])/).filter((c) => c.trim() && !BAN.test(c)).join('').trim())
      .filter((l) => l.length >= 6)
    if (lines.length) cleaned.push(Object.assign({}, sc, { lines }))
  })
  return cleaned
}

/* --------------------------------------------- 原剧资料：写稿前先查一遍片子 */

const FILM_DIR = path.join(DATA, 'films')

/**
 * 从标题 / 文件名里猜片名。
 * 「find-1794572018462-香港电影~ 笑傲江湖2：东方不败.mp4」这种名字直接丢给模型，
 * 它会当成「一部叫香港电影~的片子」去回忆，所以先把时间戳、扩展名、营销词削掉。
 */
function cleanFilmName(s) {
  const t = String(s || '')
    .replace(/\.(mp4|mkv|avi|mov|flv|m4v|ts|rmvb)$/i, '')
    .replace(/^find-\d+-/, '')
    .replace(/[《》【】\[\]]/g, ' ')
    /* 片名前常挂的营销前缀：「香港电影~」「高分电影：」「影视解说」……
     * 不去掉，模型会以为片名就叫「香港电影~ 笑傲江湖2」，一查就查到别的片。 */
    .replace(/^(?:香港电影|台湾电影|国产电影|欧美电影|韩国电影|日本电影|高分电影|经典电影|电影|影视|电视剧)[\s~～:：\-]*/i, ' ')
    .replace(/一口气看完|完整版|未删减|高清|1080p|国语|粤语|中字|电影解说|速看/gi, ' ')
    .replace(/\d+\s*集(全)?/g, ' ')
    /* 「终于更新啦！来看看吧」这类吆喝整句砍掉，留着会把检索带偏 */
    .replace(/(终于更新|来看看|来看吧|抢先看|全集).*$/, ' ')
    /* 只削「01」这种补零的节号，不动「变形金刚 3」里的 3 */
    .replace(/\s+0\d$/, '')
    .replace(/\s+第\d+[节集]$/, '')
    .replace(/[\s~～:：·]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
  return t.slice(0, 40)
}

/** 从模型回答里抠 JSON（可能有 ``` 围栏、可能有前后废话） */
function grabJson(text) {
  const body = String(text || '')
  const fence = body.match(/```(?:json)?\s*([\s\S]*?)```/i)
  const src = fence ? fence[1] : body
  const a = src.indexOf('{')
  const b = src.lastIndexOf('}')
  if (a < 0 || b <= a) return null
  try {
    return JSON.parse(src.slice(a, b + 1))
  } catch (e) {
    return null
  }
}

/**
 * 必应搜几条摘要当参考。纯参考：超时、失败、被拦一律返回空串，
 * 不许因为搜不到就把「生成解说词」搞挂 —— 这一步是加分项，不是依赖。
 */
async function webSnippets(q, timeoutMs) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), timeoutMs || 8000)
  try {
    const r = await fetch('https://cn.bing.com/search?q=' + encodeURIComponent(q), {
      signal: ctl.signal,
      headers: {
        'User-Agent':
          'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    })
    if (!r.ok) return ''
    const html = await r.text()
    const items = Array.from(html.matchAll(/<li class="b_algo"[\s\S]*?<\/li>/g)).slice(0, 6)
    const strip = (s) =>
      String(s)
        .replace(/<script[\s\S]*?<\/script>/gi, ' ')
        .replace(/<style[\s\S]*?<\/style>/gi, ' ')
        .replace(/<[^>]+>/g, ' ')
        .replace(/&nbsp;|&ensp;|&#\d+;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim()
    return items
      .map((m) => strip(m[0]).slice(0, 320))
      .filter(Boolean)
      .join('\n')
  } catch (e) {
    return ''
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 原剧资料：这片子叫什么、里面有哪些人、大概讲什么。
 *
 * 用户 2026-11-18 提的问题：「解说之前去搜原剧大概情节、人物角色名字，
 * 不然解说牛头不对马嘴」。根因很实在 —— 模型只拿到这一节的 4 帧截图，
 * 不知道这是第几分钟、也不知道画面里那人叫东方不败还是令狐冲，
 * 于是按「黑衣人」「那个男人」硬编，一开口就露怯。
 *
 * 结果缓存到 data/films/<sha1>.json：一部 40 节的长片只查一次，
 * 后面 39 节直接用缓存，不额外花时间也不额外烧 token。
 */
async function filmProfile(film) {
  const name = cleanFilmName(film)
  if (!name) return null
  try {
    fs.mkdirSync(FILM_DIR, { recursive: true })
  } catch (e) {
    /* ignore */
  }
  const fp = path.join(FILM_DIR, crypto.createHash('sha1').update(name).digest('hex').slice(0, 14) + '.json')
  try {
    const j = JSON.parse(fs.readFileSync(fp, 'utf8'))
    /* v 变了就重查：资料格式（比如「不许写演员名」是后加的）改了，
     * 旧缓存会把上一版错的东西一直喂下去。 */
    if (j && j.film && j.v === 3) return j.failed ? null : j
  } catch (e) {
    /* 没缓存，往下走 */
  }

  /* 两轮问：
   * 第一轮按「剧情 角色 演员表」搜，正常片一次就够；
   * 实测会翻车 —— 拿到的是原著小说资料时，模型宁可一个角色都不写，
   * 结果人物表为空，写稿又退回「一个年轻女人」。所以角色少于 3 个就换一组检索词再问一次，
   * 并且明确告诉它「要影视剧版本的角色」，不许空着交。 */
  const rounds = [
    { q: ' 剧情 角色 演员表', strict: false },
    { q: ' 电视剧 电影 角色介绍 主演', strict: true },
  ]
  let prof = null
  for (const rd of rounds) {
    const snippets = await webSnippets(name + rd.q)
    const sys =
      '你在给影视解说做写稿前的资料准备。只输出一个 JSON 对象，不要解释、不要 markdown 代码块。\n' +
      '格式：{"film":"片名","year":"影视剧上映/播出年份（不是小说出版年）","characters":[{"name":"角色名","who":"身份 + 外形特征（性别、年龄段、服装/发型），要能在画面里认出来"}],' +
      '"plot":["按时间顺序的大情节，每条不超过 30 字"],"notes":"容易搞错的地方，比如同名不同版、角色改名"}\n' +
      '**characters 只写片中角色名**：绝对不许写演员名、导演名 —— 演职员表里那些是演员不是角色，' +
      '把「林青霞」写成角色名会直接导致解说对错脸。\n' +
      '**每个名字都要有出处**：能在下面给的搜索片段里看到，或者你有十足把握。拿不准的角色干脆不要写，' +
      '宁可比实际少两三个，也不许拿不存在的角色凑数。\n' +
      'who 必须写外形（性别/年龄感/衣服/发型），只说「男主角」这种没法对画面。\n' +
      'characters 给 5~10 个主要角色；同一部片有多个版本时，按最出名的版本给，并在 notes 里写明是哪个版本。\n' +
      'plot 给 6~15 条，够看懂整部片就行，不要复述细节。' +
      (rd.strict
        ? '\n**这一轮特别注意**：这是要解说的影视剧，不是原著小说。哪怕片名和小说同名，' +
          '也要给影视剧版本的角色；实在记不全就按你能确定的那几个写，但至少要给 3 个，不许交空数组。'
        : '')
    const user =
      `片名：${name}\n` +
      (snippets ? `网上搜到的片段（有噪声，只用来核对人名和梗概，跟片名对不上的直接忽略）：\n${snippets}\n` : '') +
      '请给这部片的人物和剧情资料。'
    try {
      const out = await callLLM([{ role: 'system', content: sys }, { role: 'user', content: user }], {
        max_tokens: 1600,
        temp: 0.3,
        timeout: 90000,
      })
      const p = grabJson(out)
      if (p && p.film) {
        /* 第一轮给了角色就收工；给了空表就留着当备胎继续问第二轮 */
        if (!prof || ((p.characters || []).filter((c) => c && c.name).length > (prof.characters || []).filter((c) => c && c.name).length)) {
          prof = p
        }
        if ((p.characters || []).filter((c) => c && c.name).length >= 3) break
      }
    } catch (e) {
      console.log('[film] 查资料失败：' + ((e && e.message) || e))
    }
  }
  if (!prof || !prof.film) {
    /* 查不到也缓存一个空壳：不然每一节都要重查一遍，40 节就是 40 次白等 */
    try {
      fs.writeFileSync(fp, JSON.stringify({ film: name, failed: true, v: 3 }))
    } catch (e) {
      /* ignore */
    }
    console.log('[film] 没查到资料：' + name)
    return null
  }
  prof.film = String(prof.film || name)
  prof.v = 3
  try {
    fs.writeFileSync(fp, JSON.stringify(prof))
  } catch (e) {
    /* ignore */
  }
  console.log(
    '[film] ' + prof.film + '：角色 ' + (prof.characters || []).length + ' 个，情节 ' + (prof.plot || []).length + ' 条'
  )
  return prof
}

/**
 * 把资料拼成提示词里的一段。
 * 最关键的一句是「认不出就用身份称呼」—— 名字对不上脸比不叫名字更糟，
 * 用户说的「牛头不对马嘴」就是硬套名字套出来的。
 */
function filmHintText(prof) {
  if (!prof || !prof.film) return ''
  /* 候选名单先按剧情过滤：整部剧的角色表里混着后面几季才出场的人
   * （三体第 1 集怎么会有人叫「程心」），模型一旦拿它去套脸就是硬错。
   * 只留「剧情梗概里出现过」的角色；过滤完太少（<3）就退回原名单。 */
  const plotText = (prof.plot || []).join(' ')
  const allCast = (prof.characters || []).filter((c) => c && c.name)
  const inPlot = allCast.filter((c) => plotText.indexOf(c.name) >= 0)
  const chars = (inPlot.length >= 3 ? inPlot : allCast)
    .slice(0, 8)
    .map((c) => '- ' + c.name + (c.who ? '：' + c.who : ''))
    .join('\n')
  const plot = (prof.plot || [])
    .filter(Boolean)
    .slice(0, 10)
    .map((p, i) => i + 1 + '. ' + String(p))
    .join('\n')
  return (
    '**这部片的资料（写稿前查到的，用来把人和名字对上）**\n' +
    '片名：' + prof.film + (prof.year ? '（' + prof.year + '）' : '') + '\n' +
    (chars ? '主要角色：\n' + chars + '\n' : '') +
    (plot ? '大致剧情：\n' + plot + '\n' : '') +
    (prof.notes ? '注意：' + String(prof.notes) + '\n' : '') +
    '**怎么用（重要，用错就是牛头不对马嘴）**：\n' +
    '1. 叫名字要过两道：① 外形对得上（性别、年龄感、衣服、发型至少两条）；' +
    '② 这个时间点他出场了 —— 资料剧情里这一场有没有他。' +
    '两道都过就叫名字，别一直说「男子」「女人」；过不了就用身份称呼。\n' +
    '2. 名字叫错比不叫更难听：核对不上就改说「穿官服的人」「那个白衣男人」。\n' +
    '3. 资料里出现的人名如果明显是演员/明星（不是片中角色），一律不要用；\n' +
    '4. 剧情只用来判断「现在演到哪」，不许提前讲还没演到的情节，也不许把资料里没拍到的人和事写进来。\n'
  )
}

/**
 * 先用画面认人，再写稿。
 *
 * 为什么必须单独一步：只靠「片名 + 资料」认人，翻车是必然的 ——
 * 实测一条《三体》素材，资料是按 2023 电视剧查的，画面其实是别人剪的解说视频，
 * 模型就把第一集里一个年轻女人叫成了「程心」（那是后面几季才出场的人）。
 * 名字一旦从「推算」变成「看着画面确认」，这类错就没了。
 *
 * certain 只放能确认的；guess 只作参考，不许用来叫名字。
 */
async function identifyFrames(imgs, title) {
  const sys =
    '你在看几帧画面，判断它们属于哪部影视剧、画面里出现了谁。只输出一个 JSON 对象：\n' +
    '{"title":"片名，判断不出就写空","certain":[{"name":"角色名","why":"依据：长相/服装/发型/道具/台词字幕"}],' +
    '"guess":[{"name":"角色名","why":"依据"}],"subtitles":["画面上真实出现的字幕或台词原文"],' +
    '"beats":["按时间顺序，这一段发生了什么，每条 20 字内"],"note":"还有什么不确定"}\n' +
    '**certain 的门槛很高**：能看清脸、认得出具体长相，或者画面字幕/台词里直接点了名，才放进去。' +
    '远景、背影、人很小、只看得到衣服看不清脸 —— 一律不许写进 certain，最多放 guess。' +
    '拿不准就交空数组：空数组不扣分，认错人会让整段解说报废。\n' +
    '**name 写片中角色名，不许写演员名**（「林青霞」不是角色名，「东方不败」才是）。\n' +
    '画面是动画、游戏、漫画还是真人，也要看准：版式不一样就别硬套真人剧的角色。\n' +
    '**subtitles 只抄字**：画面上烧死的字幕、台词、旁白，原样抄下来（最多 8 条），没有就空数组；' +
    '不许把你自己想的话写进去。\n' +
    '**beats 是这一段的事件顺序**：只写画面或字幕能支撑的，3~6 条，别编道具、别编表情、别猜心理。'
  const content = [{ type: 'text', text: `视频标题：${title}\n这几帧按时间顺序取自同一段视频。` }]
  imgs.forEach((b64) => content.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } }))
  const out = await callLLM([{ role: 'system', content: sys }, { role: 'user', content }], {
    max_tokens: 700,
    temp: 0.2,
    timeout: 60000,
  })
  return grabJson(out)
}

/** 把「画面确认到的人」拼成提示词中的一段，这是叫名字的唯一白名单 */
function onScreenHint(idn, cast) {
  const fromFrames = ((idn && idn.certain) || []).filter((c) => c && c.name).slice(0, 6)
  const subs = ((idn && idn.subtitles) || []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 8)
  const beats = ((idn && idn.beats) || []).map((x) => String(x || '').trim()).filter(Boolean).slice(0, 6)

  /* 原片字幕里点了名，就是最硬的证据 —— 这是原片自己写的字，不是我们推的。
   * 例：字幕写「东方不败为了练成葵花宝典」，这一段就可以叫东方不败。 */
  const subsText = subs.join(' ')
  const named = (cast || [])
    .filter((c) => c && c.name && subsText.indexOf(c.name) >= 0)
    .slice(0, 6)
    .map((c) => ({ name: c.name, why: '原片字幕点了名' }))
  const seen = {}
  const certain = fromFrames.concat(named).filter((c) => {
    if (seen[c.name]) return false
    seen[c.name] = 1
    return true
  })
  let out = ''
  if (certain.length) {
    const list = certain.map((c) => c.name + (c.why ? '（依据：' + c.why + '）' : '')).join('；')
    out +=
      '**这一节画面里认出来的人（只有这几个可以叫名字）**：' + list + '。\n' +
      '其他人一律用身份称呼；资料里别的角色，哪怕剧情上应该在场，也不许叫名字。\n'
  } else {
    out +=
      '**这一节画面里没有能确认是谁的人**：一律用身份称呼（「穿官服的人」「那个白衣男人」），' +
      '不许出现任何角色名，也不许把资料里的人名往里套。\n'
  }
  if (subs.length) {
    out +=
      '**原片自带的字幕/台词（这一段最可靠的事实来源，共 ' + subs.length + ' 条）**：\n' +
      subs.map((x, i) => i + 1 + '. ' + x).join('\n') + '\n' +
      '这些字是原片自己写的，剧情以它为准；但要用自己的话讲，**不许整句照搬，也不许写「字幕显示」**。\n'
  }
  if (beats.length) {
    out +=
      '**这一段按顺序发生的事（从画面和字幕看得出来，最多写这些，别再加）**：\n' +
      beats.map((x, i) => i + 1 + '. ' + x).join('\n') + '\n'
  }
  return out
}

/** 秒 → mm:ss，写分段 txt 用 */
function mmss(sec) {
  const t = Math.max(0, Math.round(Number(sec) || 0))
  return String(Math.floor(t / 60)).padStart(2, '0') + ':' + String(t % 60).padStart(2, '0')
}

/**
 * 解说词字数不够时，让模型就着同一份稿子扩写。
 *
 * 只让它加句子，不许动 start/end/name —— 时间轴是排版和字幕的基准，
 * 一改就得重排，划不来。扩写的是「画面里看到了什么」的细节，不是车轱辘话。
 */
async function expandScript(text, st, pDur, needChars, maxChars) {
  const cap = Number(maxChars) > 0 ? '不要超过 ' + maxChars + ' 字' : ''
  /* 原剧解说扩写要补的是「画面里的动作」，不是「转折和金句」—— 补成评论就变味了。 */
  const howFill = st && st.plain
    ? '**补的是片子里的具体动作和反应**：谁走过来、手里拿着什么、对方怎么应。' +
      '不要补评论、不要补猜想、不要重复已经说过的句子，也不要写「镜头」「画面」这类词。'
    : '**只补关键信息和转折，不许把画面逐句复述一遍** —— 补多了就又是抢话，宁可差几十字。'
  const sys =
    st.sys +
    `\n这是同一段 ${pDur} 秒视频的解说词初稿，字数太少，配音几乎不出声（这台机器的系统语音约 3.6 字/秒）。` +
    `请保持每一段的 start/end/name 不变，把 lines 补到每段 1~2 句、每句 12~20 字，` +
    `整节总字数达到 ${needChars} 字左右${cap}。不许新增或删除段，不许重复同一句话，不许解释。` +
    howFill + '\n' +
    '只输出一个 JSON 对象：{"scenes":[{"start":0,"end":18,"name":"...","lines":["..."],"cue":"..."}]}'
  const out = await callLLM(
    [
      { role: 'system', content: sys },
      { role: 'user', content: '初稿：\n' + String(text || '').slice(0, 6000) + '\n\n请扩写。' },
    ],
    /* 扩写出来是一份完整的 JSON，2400 token 很容易在中途用完 —— 截断就解析不出来，
     * 字数一个字都涨不上去，白跑一轮。 */
    { max_tokens: 4096 }
  )
  return out
}

/* --------------------------------------------------------------- 上传解析 */
function safeName(name) {
  return String(name || '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/\.\./g, '_')
    .slice(-160)
}

function readAll(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    req.on('data', (c) => {
      total += c.length
      if (limitBytes && total > limitBytes) {
        reject(new Error('文件太大了（超过 ' + Math.round(limitBytes / 1048576) + ' MB）'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

/** uni.uploadFile 发的是 multipart/form-data，这里自己拆，不装依赖 */
function parseMultipart(buf, boundary) {
  const delim = Buffer.from('--' + boundary)
  const parts = []
  let idx = buf.indexOf(delim)
  while (idx >= 0) {
    const start = idx + delim.length
    const next = buf.indexOf(delim, start)
    if (next < 0) break
    const slice = buf.slice(start, next)
    // 每段开头是 \r\n，结尾是 \r\n
    const bodyStart = slice.indexOf('\r\n\r\n')
    if (bodyStart > 0) {
      const head = slice.slice(0, bodyStart).toString('utf8')
      let body = slice.slice(bodyStart + 4)
      if (body.length >= 2 && body[body.length - 2] === 0x0d && body[body.length - 1] === 0x0a) {
        body = body.slice(0, body.length - 2)
      }
      const nameM = /name="([^"]*)"/i.exec(head)
      const fileM = /filename="([^"]*)"/i.exec(head)
      parts.push({ field: nameM ? nameM[1] : '', filename: fileM ? fileM[1] : '', data: body })
    }
    idx = next
  }
  return parts
}

/* ----------------------------------------------------------------- 路由 */
function clientIsLocal(req) {
  const a = (req.socket && req.socket.remoteAddress) || ''
  return a === '127.0.0.1' || a === '::1' || a === '::ffff:127.0.0.1'
}

function apiAllowed(req, p) {
  if (clientIsLocal(req)) return true
  if (p === '/api/health') return true
  // 视频/图片标签带不了自定义头，这些路径不校验口令
  if (p.startsWith('/out/') || p.startsWith('/uploads/') || p.startsWith('/frames/')) return true
  // 搜索结果封面是 <image> 直接加载的，同样带不了头；而且它只代理白名单图床
  if (p === '/api/find/cover') return true
  const t = req.headers['x-vsx'] || req.headers['x-ai-humen'] || ''
  return String(t).trim() === TOKEN
}

function lanAddresses() {
  const out = []
  const ifs = os.networkInterfaces()
  Object.keys(ifs).forEach((k) => {
    ;(ifs[k] || []).forEach((i) => {
      if (i.family === 'IPv4' && !i.internal) out.push(i.address)
    })
  })
  return Array.from(new Set(out))
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x')
  const p = decodeURIComponent(u.pathname)

  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Content-Type, X-VSX, X-AI-HUMEN, X-Filename',
      'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
      'Access-Control-Max-Age': '86400',
    })
    res.end()
    return
  }

  // 静态：页面本体
  if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
    sendFile(req, res, path.join(PUB, 'index.html'), { noStore: true })
    return
  }
  if (req.method === 'GET' && (p.startsWith('/public/') || p === '/app.js' || p === '/style.css')) {
    let rel = p === '/app.js' ? 'app.js' : p === '/style.css' ? 'style.css' : p.replace(/^\/public\/?/, '')
    const f = path.normalize(path.join(PUB, rel))
    if (!f.startsWith(PUB)) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    sendFile(req, res, f)
    return
  }
  if (
    req.method === 'GET' &&
    (p.startsWith('/out/') || p.startsWith('/uploads/') || p.startsWith('/frames/') || p.startsWith('/voice/'))
  ) {
    const root = p.startsWith('/out/')
      ? OUT
      : p.startsWith('/uploads/')
      ? UPLOADS
      : p.startsWith('/voice/')
      ? VOICE
      : FRAMES
    const rel = safeName(p.replace(/^\/(out|uploads|frames|voice)\//, ''))
    if (!rel) {
      // 目录本身：给一个能点的清单，比 404 有用
      let items = []
      try {
        items = fs.readdirSync(root).map((f) => {
          const st = fs.statSync(path.join(root, f))
          return { f, size: st.size, t: st.mtime.toISOString() }
        })
      } catch (e) {
        items = []
      }
      items.sort((a, b) => String(b.t).localeCompare(String(a.t)))
      const dir = p.replace(/\/$/, '')
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Access-Control-Allow-Origin': '*' })
      res.end(
        '<!doctype html><meta charset="utf-8"><title>' + dir + '</title>' +
          '<style>body{font:14px/1.8 "Microsoft YaHei",system-ui;background:#f4f2ec;color:#22201c;margin:0;padding:24px}' +
          'a{color:#14615c}li{margin:2px 0}code{color:#7a746a}</style>' +
          '<h3>' + dir + '</h3><ul>' +
          (items.length
            ? items
                .map(
                  (i) =>
                    '<li><a href="' + dir + '/' + encodeURIComponent(i.f) + '">' + i.f + '</a> <code>' +
                    (i.size > 1048576 ? (i.size / 1048576).toFixed(1) + ' MB' : Math.round(i.size / 1024) + ' KB') +
                    '</code></li>'
                )
                .join('')
            : '<li>（空）</li>') +
          '</ul>'
      )
      return
    }
    const f = path.normalize(path.join(root, rel))
    if (!f.startsWith(root)) {
      res.writeHead(403)
      res.end('forbidden')
      return
    }
    sendFile(req, res, f)
    return
  }

  if (!apiAllowed(req, p)) {
    sendJson(res, 401, { ok: false, error: '口令不对。电脑上 run-lan.bat 窗口里那 6 位数字。', need_token: true })
    return
  }

  /* ------------------------------------------------------------ 上传 */
  if (req.method === 'POST' && p === '/upload') {
    try {
      const ct = String(req.headers['content-type'] || '')
      // 上限 800MB。整段视频是先读进内存再落盘的（multipart 要拆边界），
      // 放宽到几个 G 会把内存吃满 —— 剪辑素材通常都是短片，够用。
      const buf = await readAll(req, 800 * 1024 * 1024)
      let fileBuf = null
      let name = ''
      if (ct.includes('multipart/form-data')) {
        const m = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(ct)
        const boundary = m ? m[1] || m[2] : ''
        const parts = parseMultipart(buf, boundary)
        const filePart = parts.find((x) => x.filename) || parts.find((x) => x.field === 'file') || parts[0]
        if (!filePart || !filePart.data || !filePart.data.length) throw new Error('没收到视频内容')
        fileBuf = filePart.data
        name = filePart.filename || 'v_' + Date.now() + '.mp4'
      } else {
        if (!buf.length) throw new Error('没收到视频内容')
        fileBuf = buf
        name = String(req.headers['x-filename'] || 'v_' + Date.now() + '.mp4')
      }
      const safe = safeName(name) || 'v_' + Date.now() + '.mp4'
      const fp = path.join(UPLOADS, safe)
      fs.writeFileSync(fp, fileBuf)
      // 这里必须 await：上一版是 fire-and-forget，返回里永远没有时长
      let meta = {}
      try {
        meta = await probe(fp)
      } catch (e) {
        meta = {}
      }
      sendJson(res, 200, { ok: true, file: safe, size: fs.statSync(fp).size, ...meta, url: '/uploads/' + safe })
    } catch (e) {
      sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
    }
    return
  }

  /* ------------------------------------------------------- 读请求体 */
  let body = {}
  if (req.method === 'POST' || req.method === 'DELETE') {
    try {
      const raw = await readAll(req, 8 * 1024 * 1024)
      const t = raw.toString('utf8').trim()
      if (t) body = JSON.parse(t)
    } catch (e) {
      body = {}
    }
  }

  const path0 = p.replace(/\/+$/, '') || '/'

  try {
    /* ------------------------------------------------------ 网上找片 */
    if (path0.startsWith('/api/find/')) {
      try {
        /* ffmpeg 要传下去：找片预览要拿它把 B站的视频轨+音频轨合成一个能播的文件 */
        await require('./find').route(path0, req, res, body, {
          UPLOADS,
          DATA,
          ffmpeg: (FF && FF.ffmpeg) || FFMPEG_PATH,
        })
      } catch (e) {
        sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
      }
      return
    }

    /* --------------------------------------------------------- 探活 */
    if (path0 === '/api/health') {
      /* 不要直接报 FF.ok —— 那只是「启动那一刻找到过」。便携版临时目录被清掉之后
       * health 还会一直说 true，前端于是照样放行，用户点下去才失败。 */
      const ff = await ensureFF()
      sendJson(res, 200, {
        ok: true,
        app: APP,
        version: VERSION,
        platform: process.platform,
        arch: process.arch,
        port: PORT,
        lan: LAN,
        ffmpeg: ff.ok,
        ffmpegPath: ff.ffmpeg || '',
      })
      return
    }

    if (path0 === '/api/app/info') {
      sendJson(res, 200, {
        ok: true,
        app: APP,
        version: VERSION,
        app_version: APP_VERSION,
        platform: process.platform,
        arch: process.arch,
        port: PORT,
        lan: LAN,
        addresses: lanAddresses(),
        token: TOKEN,
        root: ROOT,
        ffmpeg: await (async () => { const v = await ensureFF(); return { ok: v.ok, ffmpeg: v.ffmpeg, ffprobe: v.ffprobe } })(),
      })
      return
    }

    /* --------------------------------------------------------- 设置 */
    if (path0 === '/api/settings' && req.method === 'GET') {
      const s = loadSettings()
      sendJson(res, 200, {
        ok: true,
        settings: {
          base: s.base,
          model: s.model,
          key_masked: maskKey(s.key),
          has_key: !!s.key,
          temp: s.temp,
          ad_pos: s.ad_pos,
          ad_text: s.ad_text,
          ad_url: s.ad_url,
          ad_sec: Number(s.ad_sec) || 8,
          tts_engine: s.tts_engine,
        },
      })
      return
    }
    if (path0 === '/api/settings' && req.method === 'POST') {
      const patch = {}
      ;['base', 'model', 'temp', 'ad_pos', 'ad_text', 'ad_url', 'ad_sec', 'tts_engine'].forEach((k) => {
        if (body[k] !== undefined) patch[k] = body[k]
      })
      // key 只在真给了新值时才覆盖，空字符串表示「不改」
      if (typeof body.key === 'string' && body.key.trim()) patch.key = body.key.trim()

      /* 兼容旧网页版（public/index.html）的设置页：它只会 POST base/model/key 这三个字段。
       * 但写稿用的是 keys 池子，如果只改 s.base/s.key，池子里那条没动，
       * 用户在网页上换了模型 → 看起来保存成功 → 实际写稿还是用旧的，静默失效。
       * 所以这里把这三个字段落到池子的第一条上。
       */
      if (patch.base || patch.model || patch.key) {
        const cur = loadSettings()
        if (cur.keys.length) {
          const k0 = cur.keys[0]
          if (patch.base) k0.base = String(patch.base).replace(/\/+$/, '')
          if (patch.model) k0.model = String(patch.model)
          if (patch.key) k0.key = patch.key
          patch.keys = cur.keys
        } else if (patch.base && patch.model && patch.key) {
          patch.keys = [mkKey('', patch.base, patch.model, patch.key)]
        }
      }

      const s = saveSettings(patch)
      sendJson(res, 200, {
        ok: true,
        settings: {
          base: s.base,
          model: s.model,
          key_masked: maskKey(s.key),
          has_key: !!s.key,
          temp: s.temp,
          ad_pos: s.ad_pos,
          ad_text: s.ad_text,
          ad_url: s.ad_url,
          ad_sec: Number(s.ad_sec) || 8,
          tts_engine: s.tts_engine,
        },
      })
      return
    }

    if (path0 === '/api/probe_key') {
      const t0 = Date.now()
      const text = await callLLM([{ role: 'user', content: '只回两个字：可以' }], {
        base: body.base,
        key: body.key,
        model: body.model,
      })
      sendJson(res, 200, { ok: true, ms: Date.now() - t0, reply: text.trim().slice(0, 40) })
      return
    }

    /* ------------------------------------------- 模型 KEY 轮询池：/api/keys */
    function keyStatus(k, now) {
      if (k.enabled === false) return 'off'
      if ((k.cooldownUntil || 0) > now) return 'cooling'
      if ((k.failCount || 0) > 0) return 'failed'
      return 'ok'
    }
    function keyView(k) {
      const now = Date.now()
      const cdLeft = Math.max(0, (k.cooldownUntil || 0) - now)
      return {
        id: k.id, name: k.name || '', base: k.base, model: k.model,
        key: maskKey(k.key), enabled: k.enabled !== false,
        status: keyStatus(k, now), failCount: Number(k.failCount) || 0,
        lastError: String(k.lastError || ''),
        cooldownLeft: cdLeft > 0 ? Math.ceil(cdLeft / 1000) : 0,
      }
    }
    function ensureKeyFields(k) {
      k.id = String(k.id || '') || genKeyId(k.base, k.model, k.key)
      k.name = String(k.name || '')
      k.base = String(k.base || '').replace(/\/+$/, '')
      k.model = String(k.model || '')
      k.key = String(k.key || '')
      k.enabled = k.enabled === false ? false : true
      k.failCount = Number(k.failCount) || 0
      k.lastError = String(k.lastError || '')
      k.lastUsedAt = Number(k.lastUsedAt) || 0
      k.cooldownUntil = Number(k.cooldownUntil) || 0
      return k
    }
    function defaultKeyIdx(s) {
      let d = -1
      for (let i = 0; i < s.keys.length; i++) {
        if (s.keys[i] && s.keys[i].enabled !== false && s.keys[i].key) { d = i; break }
      }
      return d
    }
    function syncLegacy(s) {
      const d = defaultKeyIdx(s)
      const dk = d >= 0 ? s.keys[d] : null
      s.base = dk ? dk.base : (s.base || DEFAULTS.base)
      s.model = dk ? dk.model : (s.model || DEFAULTS.model)
      s.key = dk ? dk.key : ''
      s.fallback = s.keys.filter((k, i) => i !== d)
    }
    function maskKeySafe(v) {
      const s = String(v || '')
      if (s.includes('****')) return s
      return maskKey(s)
    }
    if (path0 === '/api/keys' && req.method === 'GET') {
      const s = loadSettings()
      sendJson(res, 200, { ok: true, keys: s.keys.map(keyView) })
      return
    }
    if (path0 === '/api/keys' && req.method === 'POST') {
      const s = loadSettings()
      const b = body || {}
      if (b.id) {
        const i = s.keys.findIndex((k) => k.id === b.id)
        if (i < 0) { sendJson(res, 404, { ok: false, error: '找不到这个 KEY（id=' + b.id + '）' }); return }
        const k = s.keys[i]
        if (typeof b.name === 'string') k.name = b.name
        if (typeof b.base === 'string' && b.base.trim()) k.base = b.base.trim().replace(/\/+$/, '')
        if (typeof b.model === 'string' && b.model.trim()) k.model = b.model.trim()
        if (typeof b.key === 'string' && b.key.trim() && !b.key.includes('****')) k.key = b.key.trim()
        if (b.enabled !== undefined) k.enabled = b.enabled !== false
        ensureKeyFields(k)
      } else {
        if (!b.base || !b.model || !b.key) { sendJson(res, 400, { ok: false, error: 'base / model / key 三个必填' }); return }
        s.keys.push(ensureKeyFields({
          name: b.name || '', base: String(b.base).trim().replace(/\/+$/, ''),
          model: String(b.model).trim(), key: String(b.key).trim(), enabled: b.enabled !== false,
        }))
      }
      syncLegacy(s)
      saveSettings({ keys: s.keys, base: s.base, model: s.model, key: s.key, fallback: s.fallback })
      const s2 = loadSettings()
      sendJson(res, 200, { ok: true, keys: s2.keys.map(keyView) })
      return
    }
    if (path0 === '/api/keys/remove' && req.method === 'POST') {
      const s = loadSettings()
      const id = (body && body.id) || ''
      const i = s.keys.findIndex((k) => k.id === id)
      if (i < 0) { sendJson(res, 404, { ok: false, error: '找不到这个 KEY（id=' + id + '）' }); return }
      s.keys.splice(i, 1)
      syncLegacy(s)
      saveSettings({ keys: s.keys, base: s.base, model: s.model, key: s.key, fallback: s.fallback })
      const s2 = loadSettings()
      sendJson(res, 200, { ok: true, keys: s2.keys.map(keyView) })
      return
    }
    if (path0 === '/api/keys/test' && req.method === 'POST') {
      const b = body || {}
      const s = loadSettings()
      let target = null
      if (b.id) target = s.keys.find((k) => k.id === b.id) || null
      if (!target && (b.base || b.key)) target = ensureKeyFields({
        id: '', name: b.name || '', base: String(b.base || '').trim().replace(/\/+$/, ''),
        model: String(b.model || '').trim(), key: String(b.key || '').trim(), enabled: true,
      })
      if (!target || !target.base || !target.model || !target.key) {
        sendJson(res, 200, { ok: false, ms: 0, error: '没给要测的 KEY（需要 id，或 base+model+key）' })
        return
      }
      const t0 = Date.now()
      const isPool = !!b.id && s.keys.some((k) => k.id === b.id)
      try {
        // max_tokens 给 200 而不是 20：推理模型会把额度全花在 reasoning_content 上导致正文空
        const reply = await callOnce(target.base, target.key, target.model, [{ role: 'user', content: '只回复两个字：可用' }], 0.2, 30000, 200)
        const ms = Date.now() - t0
        if (isPool) {
          const pk = s.keys.find((k) => k.id === b.id)
          if (pk) { pk.failCount = 0; pk.cooldownUntil = 0; pk.lastError = '' }
          saveSettings({})
        }
        sendJson(res, 200, { ok: true, ms, reply: String(reply).trim().slice(0, 40), model: target.model })
      } catch (e) {
        const ms = Date.now() - t0
        const why = String((e && e.message) || e).slice(0, 200)
        if (isPool) {
          const pk = s.keys.find((k) => k.id === b.id)
          if (pk) markFail(pk, why)
          saveSettings({})
        }
        sendJson(res, 200, { ok: false, ms, error: why, model: target.model })
      }
      return
    }

    /* --------------------------------------------------------- 素材 */
    if (path0 === '/api/videos') {
      const files = fs
        .readdirSync(UPLOADS)
        .filter((f) => /\.(mp4|mov|mkv|webm|avi|flv|m4v)$/i.test(f))
        .map((f) => {
          const fp = path.join(UPLOADS, f)
          const st = fs.statSync(fp)
          let cache = {}
          const cacheFile = path.join(DATA, 'probe_' + crypto.createHash('md5').update(f + st.size).digest('hex') + '.json')
          try {
            cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
          } catch (e) {
            cache = {}
          }
          return { file: f, size: st.size, mtime: st.mtime.toISOString(), url: '/uploads/' + f, _cache: cache, _cacheFile: cacheFile }
        })
      const out = []
      for (const v of files) {
        let meta = v._cache
        if (!meta || !meta.dur) {
          try {
            meta = await probe(path.join(UPLOADS, v.file))
            fs.writeFileSync(v._cacheFile, JSON.stringify(meta), 'utf8')
          } catch (e) {
            meta = { dur: 0, w: 0, h: 0 }
          }
        }
        out.push({ file: v.file, size: v.size, mtime: v.mtime, url: v.url, dur: meta.dur || 0, w: meta.w || 0, h: meta.h || 0 })
      }
      out.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)))
      sendJson(res, 200, { ok: true, videos: out })
      return
    }

    if (path0 === '/api/videos/delete' && req.method === 'POST') {
      const f = safeName(body.file)
      const fp = path.join(UPLOADS, f)
      if (f && fs.existsSync(fp)) fs.unlinkSync(fp)
      sendJson(res, 200, { ok: true })
      return
    }

    if (path0 === '/api/cover') {
      const f = safeName(u.searchParams.get('file') || '')
      const t = Number(u.searchParams.get('t') || 1) || 1
      const src = path.join(UPLOADS, f)
      if (!f || !fs.existsSync(src)) {
        sendJson(res, 400, { ok: false, error: '没这个视频：' + f })
        return
      }
      /* 平台封面比例不一样：抖音横封面 4:3、竖封面 3:4，小红书 3:4。
       * 不裁的话上传上去平台会自己裁，经常把人物脑袋切掉一半。
       * 先铺满再裁（increase + crop），保证填满不出现黑边。 */
      const ratio = String(u.searchParams.get('ratio') || '')
      const SIZES = {
        '4:3': [1080, 810],
        '3:4': [810, 1080],
        '16:9': [1280, 720],
        '9:16': [720, 1280],
        '1:1': [900, 900],
      }
      const wh = SIZES[ratio]
      const png = 'c_' + Date.now() + '.jpg'
      const args = ['-y', '-ss', String(t), '-i', src]
      if (wh) {
        args.push('-vf', `scale=${wh[0]}:${wh[1]}:force_original_aspect_ratio=increase,crop=${wh[0]}:${wh[1]}`)
      } else {
        /* 不指定比例时也要放大到 1080 宽：抖音上传封面会校验
         * 「分辨率大于 672*420」，原片小一点点就会被拒，报错还只弹 3 秒，
         * 用户根本来不及看见，只看到「封面没设上」。
         * -2 让高度按比例取偶数（yuvj 要求偶数）。 */
        args.push('-vf', 'scale=1080:-2')
      }
      args.push('-frames:v', '1', '-q:v', '2', path.join(FRAMES, png))
      const r = await run(FF.ffmpeg, args, { timeout: 60000 })
      if (r.code !== 0) {
        sendJson(res, 500, { ok: false, error: '抽帧失败：' + (r.err || '').slice(-200) })
        return
      }
      sendJson(res, 200, { ok: true, png, url: '/frames/' + png, w: wh ? wh[0] : 0, h: wh ? wh[1] : 0 })
      return
    }

    /* --------------------------------------------- 画面冻结检测 /api/motion */
    if (path0 === '/api/motion') {
      const f = safeName(u.searchParams.get('name') || '')
      const src = path.join(UPLOADS, f)
      if (!f || !fs.existsSync(src)) {
        sendJson(res, 404, { ok: false, error: '找不到这个片子' })
        return
      }
      if (!FF.ok) {
        sendJson(res, 500, { ok: false, error: 'ffmpeg 不可用，没法检测画面冻结' })
        return
      }
      // 按 name + 文件大小 + 修改时间缓存 10 分钟：49 分钟的片子跑一次要几十秒
      const st = fs.statSync(src)
      const cacheKey = crypto.createHash('md5').update(f + '|' + st.size + '|' + st.mtimeMs).digest('hex')
      const cacheFile = path.join(DATA, 'motion_' + cacheKey + '.json')
      let cached = null
      try {
        const cj = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
        if (cj && typeof cj.freezeTotal === 'number' && Date.now() - (cj.t || 0) < 600000) cached = cj
      } catch (e) {
        cached = null
      }
      let probeMeta = null
      if (cached) {
        probeMeta = cached
      } else {
        // 时长用 probe 拿；检测跑一遍全片 freezedetect（不截片段，截了不算数）
        probeMeta = await probe(src)
        const r = await run(FF.ffmpeg, [
          '-hide_banner',
          '-nostats',
          '-i',
          src,
          '-vf',
          'freezedetect=n=0.003:d=2',
          '-map',
          '0:v',
          '-f',
          'null',
          '-',
        ], { timeout: 180000 })
        if (r.code !== 0) {
          sendJson(res, 500, { ok: false, error: 'freezedetect 跑失败：' + (r.err || '').slice(-200) })
          return
        }
        const fu = freezeUnionSec(r.err)
        const dur = Number(probeMeta.dur) || 0
        const ratio = dur > 0 ? fu.total / dur : 0
        probeMeta = Object.assign({}, probeMeta, {
          freezeTotal: Math.round(fu.total * 10) / 10,
          ratio: Math.round(ratio * 1000) / 1000,
          static: ratio >= 0.6,
          segments: fu.segs,
          t: Date.now(),
        })
        try {
          fs.writeFileSync(cacheFile, JSON.stringify(probeMeta), 'utf8')
        } catch (e) {
          /* 缓存写不下就下次重跑 */
        }
      }
      const advice =
        probeMeta.static
          ? '这个片子画面基本不动（封面/文字型素材），出片会像「一张图在讲解」。建议换一个有实际画面的片子，或者打开「缓慢推镜」让它有点动感。'
          : '画面有正常运动，可以正常出片。'
      sendJson(res, 200, {
        ok: true,
        name: f,
        dur: probeMeta.dur,
        freezeTotal: probeMeta.freezeTotal,
        ratio: probeMeta.ratio,
        static: !!probeMeta.static,
        segments: probeMeta.segments,
        advice,
        cached: !!cached,
      })
      return
    }

    /* ------------------------------------------------------ 解说词 */
    if (path0 === '/api/script' && req.method === 'POST') {
      const title = String(body.title || '这部作品').trim()
      const durSec = Number(body.dur) || 0
      const style = String(body.style || 'plain')
      const extra = String(body.extra || '').trim()
      const partIndex = Number(body.partIndex) || 0

      /* 「原剧输出」这一档不经过大模型。
       * 正常流程前端不会调到这儿（02/03 两步已经收起来了），
       * 但老版本的包、或者脚本直连还会打过来 —— 与其让它花 20 秒写一份
       * 用户根本不想要的稿子，不如当场说清楚「这一档没有稿」。
       */
      if (styleOf(style).raw) {
        sendJson(res, 400, {
          ok: false,
          error: '「原剧输出」不写解说词：这一档只加广告、保留原声。想有解说请换成「原剧解说」。',
        })
        return
      }

      /* ---------- 按节写（长片）：抽 4 帧喂给模型，让它照着画面写 ---------- */
      if (partIndex > 0) {
        const uploadName = String(body.uploadName || '')
        const src = path.join(UPLOADS, safeName(uploadName))
        if (!uploadName || !fs.existsSync(src)) {
          sendJson(res, 400, { ok: false, error: '找不到原片：' + uploadName })
          return
        }
        const project = loadParts(uploadName)
        if (!project) {
          sendJson(res, 400, { ok: false, error: '还没分节，先调 /api/split 切分' })
          return
        }
        const part = project.parts[partIndex - 1]
        if (!part) {
          sendJson(res, 400, { ok: false, error: '没有第 ' + partIndex + ' 节' })
          return
        }
        const pStart = Number(part.start) || 0
        const pEnd = Number(part.end) || 0
        const pDur = Math.max(1, Math.round((pEnd - pStart) * 100) / 100)
        const st = styleOf(style)
        const cast = castHint(body, !!st.plain)

        // 等距抽 4 帧：25% / 45% / 65% / 85%。某张抽不出来就跳过，不许整单失败。
        const imgs = []
        if ((await ensureFF()).ok) {
          const ratios = [0.15, 0.3, 0.45, 0.6, 0.75, 0.9]
          for (let k = 0; k < ratios.length; k++) {
            const t = Math.round((pStart + pDur * ratios[k]) * 100) / 100
            const jpg = path.join(TMP, 'part_' + partIndex + '_' + k + '.jpg')
            try {
              const r = await run(
                FF.ffmpeg,
                ['-y', '-ss', String(t), '-i', src, '-frames:v', '1', '-vf', 'scale=640:-2', '-q:v', '5', jpg],
                { timeout: 30000 }
              )
              if (r.code === 0 && fs.existsSync(jpg) && fs.statSync(jpg).size > 500) {
                imgs.push(fs.readFileSync(jpg).toString('base64'))
              }
            } catch (e) {
              /* 这张没抽出来就算了 */
            }
            try {
              fs.unlinkSync(jpg)
            } catch (e) {
              /* ignore */
            }
          }
        }

        /* 字数必须按「配音语速」算，不能凭感觉。
         * 实测这台机器的系统语音是 3.64 字/秒（193 字配了 53.06 秒）。
         * 所以：2.2 字/秒 = 只讲六成时间，留出画面呼吸；3.2 字/秒 = 讲满九成，
         * 再多就会比这一节还长，合成时被 -shortest 从中间截断。
         */
        /* 系统语音实测 3.9~4.0 字/秒（1117 字配出 280 秒）。
         *
         * ★ 2026-11-18 第二次改：用户又提「解说还是自顾自抢话」，并且直接给了方向：
         *   「可以话少要经典，也就是解说不要抢话」。
         *
         * 上一版是 2.4~3.5 字/秒 —— 等于要求解说占掉 65%~95% 的时长，
         * 原片人物一张嘴、解说也还在说，怎么调音量都像抢。密度是根因，不是响度。
         *
         * 这一版按「说三成、听七成」定：1.0~1.7 字/秒，目标 1.35。
         * 180 秒的节只写 240 字左右，配出来约 65 秒；合成时再按句撒到全片，
         * 句与句之间留出几秒纯原片。解说只在转折处点一句，其余时间还给原片。
         */
        const minChars = Math.round(pDur * 1.0)
        const wantChars = Math.round(pDur * 1.35)
        const maxChars = Math.round(pDur * 1.7)

        /* 两种写法共用的「壳」：JSON 格式、段数、句长、字数硬指标。
         *
         * 拆出来是因为「原剧解说」和其余 35 种人设的写作规则是相互冲突的：
         * 人设风格要求「只在转折处点一句、不要复述画面」，原剧解说恰恰要求
         * 逐幕讲画面里谁在做什么。之前 copypaste 一整段 rules，加风格就得改三处，
         * 现在内容规则按 st.plain 二选一，壳只有一份。
         */
        const plain = !!st.plain

        /* 句数配额必须从字数反推。
         * 老规则写的是「每段 1~2 句、每句 12~20 字」，180 秒的节只要 3~5 段 ——
         * 满打满算 120 字，而下限是 180 字，规则自己跟自己打架。
         * 模型只能二选一：要么守句数（字数不够），要么守字数（每段写四句）。
         * 实测就是这么掉到 114 字的。现在直接按目标字数算该写几句。 */
        const minSent = Math.max(4, Math.round(minChars / 22))
        const wantSent = Math.max(6, Math.round(wantChars / 18))

        /* 原剧解说：写稿前先查这部片的人和梗概。
         * 只在这一种风格上做 —— 人设风格（吐槽、川味、猫视角）本来就不在乎真名，
         * 查了反而多等十几秒。查到的结果按片名缓存，同一部片的第二节开始秒回。 */
        let filmTxt = ''
        let filmInfo = null
        let onScreenTxt = ''
        let onScreen = null
        if (plain) {
          try {
            filmInfo = await filmProfile(body.filmName || title || body.uploadName)
            filmTxt = filmHintText(filmInfo)
          } catch (e) {
            console.log('[film] 跳过：' + ((e && e.message) || e))
          }
          /* 认人这一步比查资料更要紧：资料可能查错版本，画面不会。
           * 失败就当没认出来（一律用身份称呼），绝不因为认人失败就整单挂掉。 */
          if (imgs.length) {
            try {
              const idn = await identifyFrames(imgs, title)
              onScreen = idn
              onScreenTxt = onScreenHint(idn, (filmInfo && filmInfo.characters) || [])
              const okNames = ((idn && idn.certain) || []).map((c) => c && c.name).filter(Boolean)
              console.log('[film] 画面确认角色：' + (okNames.length ? okNames.join('、') : '（无）'))
            } catch (e) {
              console.log('[film] 认人失败：' + ((e && e.message) || e))
            }
          }
        }
        const head =
          `你在给一段 ${pDur} 秒的视频写解说词。只输出一个 JSON 对象，不要任何多余文字、不要 markdown 代码块。\n` +
          `格式：{"scenes":[{"start":0,"end":18,"name":"${plain ? '开场' : '开场钩子'}","lines":["口播第一句","口播第二句"],"cue":"${plain ? '这一段在演什么' : '画面上在发生什么'}"}]}\n` +
          `start/end 用**相对这一节开头**的秒数，必须覆盖 0 到 ${pDur}，段与段不重叠不留空。\n` +
          'scenes 数量：90 秒以内 2~3 段，90~200 秒 3~5 段，超过 200 秒 4~7 段。\n' +
          `每段 2~4 句，每句 14~24 个字 —— 整节大约 ${wantSent} 句（少于 ${minSent} 句就是写少了）。` +
          '句子之间要留大段空白，那是给原片说话的。\n' +
          `**整节口播总字数必须落在 ${minChars}~${maxChars} 字之间（目标 ${wantChars} 字），这是双向硬指标。**\n`

        /* 原剧解说：只讲画面上真实存在的人和事。
         *
         * 用户 2026-11-18：「这样就解说原剧，不加其他的，里面角色是谁就解说谁，
         * 里面干嘛就干嘛」。所以这一段的核心不是「怎么讲得精彩」，而是「别加东西」：
         * 不加评价、不猜动机、不剧透、不起外号。称呼必须落在画面能指认的身份上，
         * 因为这类片子的角色名往往是听出来的，模型最容易在这里瞎编「小帅」「小美」。
         */
        const plainRule =
          '**你是原剧解说：画面里是谁就讲谁，画面里在做什么就讲什么。**' +
          '每一句都要能在画面上指出来 —— 这个人是谁、他在哪、他做了什么、他说了什么。\n' +
          '**不许加画面外的东西**：不评价好坏、不猜他心里想什么、不剧透还没发生的事、' +
          '不发感慨、不玩梗、不起「小帅」「小美」这种外号、不编画面里没有的人物和情节。\n' +
          /* 这类素材多半是别人剪好的解说视频，画面上烧着原片字幕/旁白。
           * 字幕本身就是最准的剧情信息，用它判断这一段在讲什么；
           * 但只能当依据，不能照抄，也不能写成「字幕显示」。 */
          '**画面里如果有原片的字幕或台词，那是最好用的线索**：用它确认这一段在讲什么、谁在说话；' +
          '但要用自己的话讲出来，不许照抄，更不许写「字幕显示」「屏幕上写着」。\n' +
          '**版本对不上就别用资料**：如果画面是动画、游戏、漫画，而资料写的是真人剧，' +
          '说明查错了版本 —— 这时候一个名字、一条剧情都不要用，只讲画面上看到的事。\n' +
          '**讲人，不讲镜头**：「镜头」「画面」「特写」「定格」「转场」「字幕显示」「画外音」这些词一个都不许出现。' +
          '把「镜头切到黑衣人」改成「黑衣人走进院子」，把「画面淡出」直接删掉 —— ' +
          '你是坐在这儿给人讲戏的人，不是放电影的人。\n' +
          '**别拿「字幕」「字」当主语**：字幕只用来让你知道剧情，讲的时候直接讲人和事 ——' +
          '写「东方不败在练葵花宝典」，不写「字幕交代了东方不败在练功」「白底上出现黑色毛笔字」。\n' +
          '**字幕里提到、画面上还没演到的，不讲**：不许拿字幕当剧透工具说「后来」「后面会」。\n' +
          '**这一段如果主要就是片尾名单/字幕条**：一两句带过收尾就行，别逐行念、别硬编戏。\n' +
          '**看不清就别编**：远景、背影、一闪而过的人，只写「几个人站在坡上」「一人抬手示意」这种看得见的；' +
          '不要替他编手里拿着什么、脸上什么表情、心里想什么。\n' +
          '**说大白话，不写作文**：不要「衣摆翻飞」「剑尖划出一道寒光」「杀机四起」这种修辞，' +
          '改成「他一剑刺过去，对方侧身躲开」；一句只讲一个动作，句子短。\n' +
          '人物称呼：片名、台词里出现过名字就用名字；实在听不出才按身份叫（「穿官服的人」「门口那个警察」），' +
          '第一次点明，后面一直用这个称呼，不要一会儿换一个。\n' +
          '顺序跟着戏走，一幕讲完再讲下一幕；可以用「随后」「紧接着」衔接，但不许提前讲还没发生的事。\n' +
          '**叫名字只能从「画面确认名单」里挑**：名单上有谁就叫谁 —— 观众要听的是「东方不败做了什么」，'
          '不是「一个红衣人做了什么」；名单上没有的人，一律用身份称呼，不许从资料里另外挑人来叫。\n' +
          '**不许因为认不出人就少写**：认不出就用身份称呼，但这一段发生了什么照样要讲清楚；' +
          '字数硬指标跟认不认得出人无关，该讲的动作、该交代的结果一个都不能省。\n' +
          '**说话密度照样要少**：原片里有人在说话的时候让给他，宁可少讲一个细节，' +
          '也不能少讲一件发生过的事，更不能连成一片盖住原片的声音。\n' +
          '写完自己检查一遍：凡是画面里看不见、听不到的内容，一律删掉；凡是带「镜头」「画面」的句子，全部改写成人话。'

        /* 人设风格：只在转折处点一句，其余时间把画面还给原片 */
        const voiceRule =
          '**核心原则：原片里的人正在说话时，你闭嘴。**你只在两种地方开口 —— 剧情转折、人物做了一个关键选择。' +
          '一句话把这件事点透就停，把画面还给原片。不要复述画面，不要形容表情，不要「接下来」「与此同时」这种过渡话。\n' +
          '写完自己数一遍：如果读起来像剧情简介那样一句接一句停不下来，就是写多了，删掉一半。\n' +
          '**必须照着给定的画面写**：写你真实看到的人物、动作、场景、道具；看不清是谁就用「他/她/这个人」，绝对不要编造画面里没有的剧情和人物。'

        /* 资料放前面（先知道这是谁），cast 放最后（用户指定的称呼优先级最高） */
        const rules =
          head +
          (plain ? plainRule : voiceRule) +
          (filmTxt ? '\n' + filmTxt : '') +
          (onScreenTxt ? '\n' + onScreenTxt : '') +
          (cast ? '\n' + cast : '')

        // 上一节最后 2 句，接得上气
        let prevTail = '这是第一节'
        if (partIndex > 1) {
          const prev = project.parts[partIndex - 2]
          const lines = []
          ;(prev && Array.isArray(prev.scenes) ? prev.scenes : []).forEach((sc) => {
            ;(sc.lines || []).forEach((l) => lines.push(String(l || '').trim()))
          })
          const tail = lines.filter(Boolean).slice(-2)
          if (tail.length) prevTail = tail.join(' ')
        }

        const userText =
          `视频标题：${title}\n` +
          `这是第 ${partIndex}/${project.parts.length} 节，时间 ${Math.round(pStart)}~${Math.round(pEnd)} 秒（共 ${pDur} 秒）。\n` +
          /* 告诉模型「这是全片的第几分钟」：原剧解说的资料里有一整条剧情线，
           * 没有坐标它就容易拿开头的人物去配中段的画面。 */
          (Number(body.dur) > 0 && Number(body.dur) > pDur
            ? `这一节在原片的第 ${Math.round(pStart)}~${Math.round(pEnd)} 秒（全片 ${Math.round(Number(body.dur))} 秒），` +
              '请按资料里这个位置的剧情讲，不要拿别处的桥段套到这一段上。\n'
            : '') +
          `上一节最后说的话：${prevTail}\n` +
          (extra ? `补充要求：${extra}\n` : '') +
          '请写这一节的解说词。'

        const userContent = [{ type: 'text', text: userText }]
        imgs.forEach((b64) => {
          userContent.push({ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,' + b64 } })
        })

        const countChars = (arr) => (arr || []).reduce((n, sc) => n + (sc.lines || []).join('').length, 0)

        /* 一次提问。抽出来的 4 帧通过 userContent 带进去，重问时不用重新抽。 */
        const ask = (sysExtra) =>
          callLLM(
            [
              { role: 'system', content: st.sys + '\n' + rules + (sysExtra ? '\n' + sysExtra : '') },
              { role: 'user', content: userContent },
            ],
            /* 2400 对于 180 秒的节不够：9 段 × 5 句的 JSON 很容易被从中间截断，
             * 截断的 JSON 解析不出来，前端拿到空 scenes，按钮全灰。 */
            { max_tokens: 4096 }
          )

        /**
         * 时间轴可不可信：要从这一节的开头起，铺到结尾。
         * 只查结尾不够 —— 实测有一次模型给了 11 段，全挤在最后 25 秒里，
         * 结尾「到」了所以检查通过，结果前面 145 秒一个字都没有。
         */
        const spanOk = (arr) => {
          if (!arr || !arr.length) return false
          const first = arr[0]
          const last = arr[arr.length - 1]
          return Number(first.start) <= pDur * 0.15 && Number(last.end) >= pDur * 0.85
        }

        let text = await ask('')
        let parsed = parseScenes(text, pDur)
        let finalText = text

        /* ① 解析失败先重问一次，别急着把空稿子交给前端。
         * 2026-11-13 用户看到的就是「生成了解说词，但一段都没有」：模型在 JSON 外面
         * 加了一句话或者输出被截断，这里直接 return scenes:[]，于是配音/成片的按钮
         * 全是灰的，看着像功能坏了。 */
        if (!parsed.parsed) {
          try {
            const t2 = await ask(
              '上一次的回答不是合法 JSON（或者被截断了）。这次只输出一个 JSON 对象：不要解释、不要 markdown 代码围栏、不要结尾的客套话。'
            )
            const p2 = parseScenes(t2, pDur)
            if (p2.parsed) {
              text = t2
              parsed = p2
              finalText = t2
            }
          } catch (e) {
            /* 重问也失败就算了，下面照旧把原文回给前端 */
          }
        }

        if (!parsed.parsed) {
          // 解析失败不覆盖已有稿子，只把原文回给前端
          sendJson(res, 200, { ok: true, text: finalText, scenes: [], parsed: false, part: { i: partIndex, start: pStart, end: pEnd, dur: pDur } })
          return
        }

        /* ② 覆盖度闸门：只写了开头就得重写。
         * 180 秒的节，模型有时只给「开场钩子 / 核心冲突」两段，覆盖到 48 秒就收尾，
         * 后面两分多钟一个字都没有。扩写只许加句子、不许动时间轴，救不了这种稿子，
         * 只能整节重来。 */
        if (!spanOk(parsed.scenes)) {
          try {
            const t3 = await ask(
              `上一次只写到了第 ${Math.round((parsed.scenes[parsed.scenes.length - 1] || {}).end || 0)} 秒，` +
                `这一节有 ${pDur} 秒，后面大半段没有解说。这次必须写满：最后一段的 end 要接近 ${pDur}，` +
                '整节至少 6 段，段与段之间的时间不能留空。'
            )
            const p3 = parseScenes(t3, pDur)
            if (p3.parsed && spanOk(p3.scenes) && countChars(p3.scenes) > countChars(parsed.scenes)) {
              text = t3
              parsed = p3
              finalText = t3
            }
          } catch (e) {
            /* 重写失败就用原来那版，别把整单打挂 */
          }
        }

        /* 原剧解说：剔掉拍片术语。放在时间轴闸门之后 —— 闸门看的是「有没有写到结尾」，
         * 清洗只影响句子内容，不影响 start/end，不会把刚补满的时间轴又打断。 */
        if (plain) {
          const keep = countChars(parsed.scenes)
          const cleaned = stripCameraTalk(parsed.scenes)
          const after = countChars(cleaned)
          /* 全被洗空说明模型整篇都在讲镜头，留着空的没法配音，宁可回原文 */
          if (cleaned.length && after > 0) {
            if (after < keep) console.log('[script] 原剧解说清洗：' + keep + ' → ' + after + ' 字')
            parsed = Object.assign({}, parsed, { scenes: cleaned })
          }
        }

        /* 字数闸门：模型经常只写三分之一。这里量一遍，不达标就让它就着同一份稿子
         * 扩写（只加句子，不动时间轴）。最多两轮：一轮常常还差一点，
         * 两轮都补不上就用写得最多的那版，总比让配音只覆盖半节强。
         */
        let chars = countChars(parsed.scenes)
        for (let round = 0; round < 2 && chars < minChars; round++) {
          try {
            const out2 = await expandScript(finalText, st, pDur, wantChars, maxChars)
            const p2 = parseScenes(out2, pDur)
            const c2 = p2.parsed ? countChars(p2.scenes) : 0
            if (c2 > chars) {
              parsed = p2
              finalText = out2
              chars = c2
            } else {
              break // 没变多就停，别在原地烧 token
            }
          } catch (e) {
            console.log('[script] 扩写失败：' + ((e && e.message) || e))
            break // 扩写失败就用原稿，别让整单挂掉
          }
        }

        /* 扩写会把原文里被清掉的「镜头…」重新带回来（它是照着 finalText 补的），
         * 所以扩写之后再洗一遍。 */
        if (plain) {
          const c2 = stripCameraTalk(parsed.scenes)
          if (c2.length && countChars(c2) > 0) parsed = Object.assign({}, parsed, { scenes: c2 })
        }

        /* ②b 下限兜底：扩写两轮还是差一大截，就整节重写一次。
         * 实测有模型被「认不出人别乱叫名字」吓到，只写 49 字（下限 188）——
         * 扩写只肯加一句话，救不回来。这里明确告诉它：认不出照样要讲，字数不能少。 */
        chars = countChars(parsed.scenes)
        if (chars < minChars * 0.75) {
          try {
            const t5 = await ask(
              `上一次只有 ${chars} 字，离这一节该有的 ${wantChars} 字差太多，配出来几乎不出声。` +
                '这次务必写满：照着画面把这一段发生的事讲清楚，认不出是谁就用身份称呼（「穿官服的人」），' +
                '不许因为叫不出名字就少写，也不许只写一句就收尾。'
            )
            const p5 = parseScenes(t5, pDur)
            let c5 = p5.parsed ? countChars(p5.scenes) : 0
            if (c5 > chars) {
              text = t5
              parsed = p5
              finalText = t5
              chars = c5
              if (plain) {
                const c5b = stripCameraTalk(parsed.scenes)
                if (c5b.length && countChars(c5b) > 0) {
                  parsed = Object.assign({}, parsed, { scenes: c5b })
                  chars = countChars(parsed.scenes)
                }
              }
            }
          } catch (e) {
            /* 重写失败就用原来那版 */
          }
        }

        /* ③ 字数上限：超了必须压。
         * 配音是按字数生成时长的（这台机器约 3.6 字/秒），1100 字配出来 280 秒，
         * 而这一节只有 170 秒 —— 合成时 -shortest 会把后半句直接切掉，
         * 用户听到的是「话说到一半没了」。所以宁短勿长。 */
        chars = countChars(parsed.scenes)
        if (chars > maxChars * 1.15) {
          try {
            const t4 = await ask(
              `上一次写了 ${chars} 字，超出这一节能容纳的 ${maxChars} 字（配音会比画面长，合成时会被截断）。` +
                `请保持分段结构不变，把总字数压到 ${wantChars} 字左右，删掉重复的解释和形容词，只留推进剧情的句子。`
            )
            const p4 = parseScenes(t4, pDur)
            if (p4.parsed && countChars(p4.scenes) < chars && p4.scenes.length) {
              text = t4
              parsed = p4
              finalText = t4
              chars = countChars(parsed.scenes)
            }
          } catch (e) {
            /* 压不下来就在下面硬截 */
          }
        }
        if (chars > maxChars * 1.15) {
          /* 硬截：从最后一段往前删句子，直到回到上限。比起被 ffmpeg 截一半，
           * 主动删掉尾巴上的几句至少是有始有终的。 */
          for (let i = parsed.scenes.length - 1; i >= 0 && chars > maxChars; i--) {
            const lines = parsed.scenes[i].lines || []
            while (lines.length > 1 && chars > maxChars) {
              chars -= String(lines.pop() || '').length
            }
          }
        }

        /* ④ 时间轴兜底：模型给的时间轴不可信就按段数均分。
         * 与其让配音只盖住某 25 秒、其余时间干晾着，不如均匀铺满整节 ——
         * 画面和解说会有一点错位，但整段都有声音、字幕也不会一块空一块有。 */
        if (!spanOk(parsed.scenes)) {
          const n = parsed.scenes.length || 1
          const step = pDur / n
          parsed.scenes = parsed.scenes.map((sc, i) => ({
            start: Math.round(i * step * 10) / 10,
            end: Math.round((i + 1) * step * 10) / 10,
            name: sc.name,
            lines: sc.lines,
            cue: sc.cue,
          }))
        }

        // 相对时间 → 整片绝对时间，并夹在这一节窗口内
        const scenes = parsed.scenes.map((sc) => {
          let a = pStart + Number(sc.start || 0)
          let b = pStart + Number(sc.end || 0)
          a = Math.min(Math.max(a, pStart), pEnd)
          b = Math.min(Math.max(b, pStart), pEnd)
          if (b <= a) b = Math.min(pEnd, a + 2)
          return Object.assign({}, sc, { start: Math.round(a * 100) / 100, end: Math.round(b * 100) / 100 })
        })

        part.scenes = scenes
        part.state = part.state === 'voiced' || part.state === 'done' ? part.state : 'scripted'
        part.updatedAt = new Date().toISOString()
        project.style = st.id
        saveParts(uploadName, project)

        // 纯文本落地：每段一行 [00:00-00:18] 第一句 第二句（相对这一节）
        try {
          const txtName = partsKey(uploadName) + '-第' + String(partIndex).padStart(2, '0') + '节.txt'
          const body2 = scenes
            .map(
              (sc) =>
                '[' + mmss(sc.start - pStart) + '-' + mmss(sc.end - pStart) + '] ' + (sc.lines || []).join(' ')
            )
            .join('\n')
          fs.writeFileSync(path.join(PARTS_DIR, txtName), body2 + '\n', 'utf8')
        } catch (e) {
          /* txt 写不下不影响主流程 */
        }

        sendJson(res, 200, {
          ok: true,
          text: finalText,
          scenes,
          parsed: true,
          chars,
          minChars,
          maxChars,
          /* 把查到的原剧资料回给前端：以后可以在界面上显示「已识别：笑傲江湖2，角色 8 个」，
           * 用户一眼能看出名字是不是查对了，不用等到成片才发现牛头不对马嘴 */
          film: filmInfo
            ? { film: filmInfo.film, year: filmInfo.year || '', characters: filmInfo.characters || [], plot: filmInfo.plot || [] }
            : null,
          /* 认人结果也回给前端：排查「名字对不上」时，先看这一步认成了谁 */
          onScreen: onScreen || null,
          part: { i: partIndex, start: pStart, end: pEnd, dur: pDur },
        })
        return
      }

      /* ---------- 整片写（老前端）：行为不变 ---------- */
      /* 老前端走这里（不分节）。原剧解说同样要换成另一套内容规则，
       * 否则会出现「界面选了原剧解说、稿子还是悬念腔」的不一致。 */
      const stAll = styleOf(style)
      const plainAll = !!stAll.plain
      const castAll = castHint(body, plainAll)
      /* 老前端也查一次资料：不然同一条片子，新界面叫得出名字、老界面叫「黑衣人」 */
      let filmTxtAll = ''
      let filmAll = null
      if (plainAll) {
        try {
          filmAll = await filmProfile(body.filmName || title || body.uploadName)
          filmTxtAll = filmHintText(filmAll)
        } catch (e) {
          /* 查不到就照常写 */
        }
      }
      const sys =
        stAll.sys +
        ' 只输出一个 JSON 对象，不要任何多余文字、不要 markdown 代码块。格式：' +
        '{"scenes":[{"start":0,"end":12,"name":"开场","lines":["口播第一句","口播第二句"],"cue":"画面上在发生什么"}]}。' +
        '段数按视频时长来：1 分钟以内 2 段，3 分钟 3~4 段，5 分钟以上 4~6 段。' +
        '每段 lines 只写一到两句、每句 12~20 个字，句句都要有信息量，宁可少说。' +
        'start/end 用秒数，必须覆盖整条视频，段与段之间不要重叠、不要留空。' +
        (plainAll
          ? '**原剧解说：画面里是谁就讲谁，在做什么就讲什么。**' +
            '每一句都要能在画面上指出来，不许评价、不许猜动机、不许剧透、不许起外号、不许编画面里没有的人和事。' +
            '讲人，不讲镜头：不写「镜头切到」「画面渐白」「视频至此结束」；说大白话，不写「衣摆翻飞」这种修辞。' +
            '人物称呼优先用片名/台词里出现过的名字，听不出才按身份叫（「穿官服的人」），第一次点明后一直用。' +
            '**原片里有人在说话的时候就别说**，宁可少讲一个动作，也不要盖住原片的声音。'
          : '**原片里有人在说话的时候就别说**：只在转折和关键选择处点一句，其余时间把画面还给原片。') +
        (filmTxtAll ? '\n' + filmTxtAll : '') +
        (castAll ? '\n' + castAll : '')
      const user =
        `视频标题：${title}\n视频时长：${durSec ? Math.round(durSec) + ' 秒' : '未知'}\n` +
        (extra ? `补充要求：${extra}\n` : '') +
        '请写这份解说词。'
      const text = await callLLM([
        { role: 'system', content: sys },
        { role: 'user', content: user },
      ])
      const parsed = parseScenes(text, durSec)
      sendJson(res, 200, {
        ok: true,
        text,
        scenes: parsed.scenes,
        parsed: parsed.parsed,
        film: filmAll ? { film: filmAll.film, characters: filmAll.characters || [], plot: filmAll.plot || [] } : null,
      })
      return
    }

    /* ------------------------------------------------------ 长片分节 */
    if (path0 === '/api/split' && req.method === 'POST') {
      const uploadName = String(body.uploadName || '')
      const src = path.join(UPLOADS, safeName(uploadName))
      if (!uploadName || !fs.existsSync(src)) {
        sendJson(res, 400, { ok: false, error: '找不到原片：' + uploadName })
        return
      }
      if (!FF.ok) {
        sendJson(res, 500, { ok: false, error: 'ffmpeg 不可用，没法分节' })
        return
      }
      const info = await probe(src)
      const dur = info.dur || 0
      let target = Number(body.target) || 180
      target = Math.max(60, Math.min(600, target))

      const old = loadParts(uploadName)

      /* 镜头切点：整段场景检测很慢（602 秒的片子要跑几十秒），
       * 所以最多等 60 秒，超时/失败就用固定切点，绝不让接口报错。
       * 结果缓存进 parts.json 的 cuts，第二次切分直接复用。
       */
      let cuts = old && Array.isArray(old.cuts) && old.cuts.length ? old.cuts.slice() : null
      if (!cuts) {
        cuts = []
        try {
          const r = await run(
            FF.ffmpeg,
            ['-hide_banner', '-i', src, '-vf', "select='gt(scene,0.3)',showinfo", '-an', '-f', 'null', '-'],
            { timeout: 60000 }
          )
          const re = /pts_time:([0-9]+(?:\.[0-9]+)?)/g
          let m
          while ((m = re.exec(String(r.err || '')))) {
            const t = Number(m[1])
            if (isFinite(t) && t > 0.5 && t < dur - 0.5) cuts.push(Math.round(t * 100) / 100)
          }
          cuts = Array.from(new Set(cuts)).sort((a, b) => a - b)
        } catch (e) {
          cuts = []
        }
      }

      // 理论切点 → 吸附到 ±10 秒内最近的镜头切点
      const bounds = [0]
      let snapped = false
      if (dur < target * 1.15) {
        bounds.push(dur)
      } else {
        let prev = 0
        for (let t = target; t < dur - 0.4 * target; t += target) {
          let best = t
          let bestD = 10.0001
          for (const c of cuts) {
            const d = Math.abs(c - t)
            if (d < bestD) {
              bestD = d
              best = c
            }
          }
          if (best !== t) snapped = true
          // 和前一节至少差 30 秒，不然会切出一节几秒钟的碎片
          if (best - prev < 30) best = prev + target
          if (best >= dur - 0.4 * target) break
          bounds.push(Math.round(best * 100) / 100)
          prev = bounds[bounds.length - 1]
        }
        bounds.push(dur)
      }

      const parts = []
      for (let i = 0; i < bounds.length - 1; i++) {
        const st = Math.round(bounds[i] * 100) / 100
        const en = Math.round(bounds[i + 1] * 100) / 100
        const keep = old && old.parts && old.parts[i]
        // 切点没变就保留人家写好的稿子/配音/成片，变了就清空重来
        const same = keep && Math.abs(Number(keep.start) - st) < 0.05 && Math.abs(Number(keep.end) - en) < 0.05
        parts.push({
          i: i + 1,
          start: st,
          end: en,
          dur: Math.round((en - st) * 100) / 100,
          state: same ? String(keep.state || 'pending') : 'pending',
          scenes: same && Array.isArray(keep.scenes) ? keep.scenes : [],
          mp3: same ? String(keep.mp3 || '') : '',
          out: same ? String(keep.out || '') : '',
          updatedAt: same ? String(keep.updatedAt || '') : '',
        })
      }

      const obj = {
        video: uploadName,
        dur,
        target,
        style: (old && old.style) || 'suspense',
        cuts,
        parts,
      }
      saveParts(uploadName, obj)
      sendJson(res, 200, {
        ok: true,
        video: uploadName,
        dur,
        target,
        snapped,
        parts: parts.map((p) => ({ i: p.i, start: p.start, end: p.end, dur: p.dur, state: p.state })),
      })
      return
    }

    if (path0 === '/api/parts' && req.method === 'GET') {
      const uploadName = String(u.searchParams.get('uploadName') || '')
      const project = loadParts(uploadName)
      sendJson(res, 200, { ok: true, project })
      return
    }

    if (path0 === '/api/parts/save' && req.method === 'POST') {
      const uploadName = String(body.uploadName || '')
      const index = Number(body.index) || 0
      const project = loadParts(uploadName)
      if (!project) {
        sendJson(res, 200, { ok: false, error: '还没有分节记录，先切分' })
        return
      }
      const p = project.parts[index - 1]
      if (!p) {
        sendJson(res, 200, { ok: false, error: '没有第 ' + index + ' 节' })
        return
      }
      // scenes 每次都可以传；mp3/out 只在传了非空字符串时更新，
      // 免得前端「只想存稿子」时把已经配好的音、出好的片抹掉。
      if (Array.isArray(body.scenes)) p.scenes = body.scenes
      if (typeof body.mp3 === 'string') p.mp3 = body.mp3
      if (typeof body.out === 'string') p.out = body.out
      // 重新写稿时旧配音/成片就不配套了，前端传 clearMedia 要求一并作废，
      // 这时状态必须能降回 scripted —— 否则会出现「有稿子没配音却是 voiced」
      const clearMedia = body.clearMedia === true
      if (clearMedia) {
        p.mp3 = ''
        p.out = ''
        p.state = Array.isArray(body.scenes) && body.scenes.length ? 'scripted' : 'pending'
        p.updatedAt = new Date().toISOString()
        saveParts(uploadName, project)
        sendJson(res, 200, { ok: true, cleared: true })
        return
      }
      const want = String(body.state || '')
      if (want === 'voiced' || want === 'done') p.state = want
      else if (p.state !== 'voiced' && p.state !== 'done') p.state = 'scripted'
      p.updatedAt = new Date().toISOString()
      saveParts(uploadName, project)
      sendJson(res, 200, { ok: true })
      return
    }

    /* -------------------------------------------------------- 风格 */
    if (path0 === '/api/styles') {
      // 只给 id/name/hint，sys 是内部提示词，前端不需要
      sendJson(res, 200, {
        ok: true,
        styles: STYLES.map((s) => ({ id: s.id, name: s.name, hint: s.hint })),
      })
      return
    }

    /* -------------------------------------------------------- 音色 */
    if (path0 === '/api/voices') {
      let vv = { list: [], edge: false, py: '', sapi: false }
      try {
        vv = await allVoices(true)
      } catch (e) {
        vv = { list: [], edge: false, py: '', sapi: false }
      }
      sendJson(res, 200, {
        ok: true,
        voices: vv.list,
        tts: { edge: !!vv.edge, sapi: !!vv.sapi, koko: !!vv.koko, kokoWhy: vv.kokoWhy || '', python: vv.py || '' },
        // 按风格推荐：前端切风格时顺手把音色也切到最搭的那个
        recommend: recommendVoices(vv.list),
        note: (vv.edge
          ? '在线音色已就绪（' + vv.list.filter((v) => v.engine === 'edge').length + ' 种，含方言）'
          : '没检测到 Python + edge_tts，当前只有 Windows 系统语音（通常是女声）；装好 Python 后执行 pip install edge-tts，可解锁 12 档男声、14 档女声和东北/陕西/粤语/台湾腔')
          + (vv.koko ? '；本地 Kokoro 也已就绪（断网可用，' + vv.list.filter((v) => v.engine === 'koko').length + ' 档）' : ''),
      })
      return
    }

    /* -------------------------------------------------------- 配音 */
    if (path0 === '/api/tts' && req.method === 'POST') {
      const text = String(body.text || '').trim()
      if (!text) {
        sendJson(res, 400, { ok: false, error: '要配音的文字是空的' })
        return
      }
      const ffT = await ensureFF()
      if (!ffT.ok) {
        sendJson(res, 500, {
          ok: false,
          error: '找不到 ffmpeg（配音要用它转成 mp3）。到设置里把 ffmpeg.exe 的路径填上就行。',
        })
        return
      }
      const voice = String(body.voice || '')
      const outName = safeName(body.outName || 'v_' + Date.now() + '.mp3')
      const mp3 = path.join(VOICE, outName)
      let r = null
      let fellBack = ''
      if (/^koko\|/.test(voice)) {
        try {
          r = await kokoSynth(text.slice(0, 4000), voice, mp3)
        } catch (e) {
          /* 本地配音失败（模型被杀毒删了、Python 环境坏了、内存不够）不能让
           * 用户卡住。先换同性别在线音色，在线也不行再退系统语音。 */
          fellBack = String((e && e.message) || e).slice(0, 120)
          console.log('[tts koko fallback] ' + fellBack)
          const vv = await allVoices()
          const gender = (vv.list.find((v) => v.id === voice) || {}).gender || ''
          const same = vv.list.find((v) => v.engine === 'edge' && v.gender === gender)
          if (same) {
            try { r = await edgeSynth(text.slice(0, 4000), same.id, mp3) } catch (e2) { r = null }
          }
          if (!r) {
            const fb = sapiFallbackId(vv.list, gender)
            if (!fb) throw e
            r = await sapiSynth(text.slice(0, 4000), fb, mp3)
          }
        }
      } else if (/^edge\|/.test(voice)) {
        try {
          r = await edgeSynth(text.slice(0, 4000), voice, mp3)
        } catch (e) {
          /* 在线音色是一条外部依赖链（Python / 包 / 网络 / 微软改接口），
           * 任何一环断了都不该让用户看到「合成失败」——配音是成片的必需品。
           * 悄悄换成本机同性别的声音，并在返回里说明换了，用户听得出来就行。 */
          const vv = await allVoices()
          const gender = (vv.list.find((v) => v.id === voice) || {}).gender || ''
          const fb = sapiFallbackId(vv.list, gender)
          if (!fb) throw e
          r = await sapiSynth(text.slice(0, 4000), fb, mp3)
          fellBack = String((e && e.message) || e).slice(0, 120)
          console.log('[tts fallback] ' + fellBack)
        }
      } else {
        r = await sapiSynth(text.slice(0, 4000), voice, mp3)
      }
      // mp3 在 voice/ 下，不是 out/。给错目录前端试听会 404。
      sendJson(res, 200, {
        ok: true,
        mp3: path.basename(mp3),
        seconds: r.seconds,
        engine: r.engine,
        fallback: fellBack,
        url: '/voice/' + path.basename(mp3),
      })
      return
    }

    /* -------------------------------------------------------- 合成 */
    if (path0 === '/api/compose' && req.method === 'POST') {
      const ffC = await ensureFF()
      if (!ffC.ok) {
        sendJson(res, 500, { ok: false, error: '找不到 ffmpeg，没法合成。到设置里把 ffmpeg.exe 的路径填上，或者装一个进 PATH。' })
        return
      }
      const job = newJob()
      // 异步跑，接口立刻返回 job id，前端轮询进度
      setTimeout(() => {
        composeJob(job, body).catch((e) => {
          job.state = 'error'
          job.msg = String((e && e.message) || e)
          job.pct = 0
        })
      }, 10)
      sendJson(res, 200, { ok: true, job: job.id })
      return
    }

    if (path0.startsWith('/api/job/')) {
      const id = path0.slice('/api/job/'.length)
      const j = jobs.get(id)
      if (!j) {
        sendJson(res, 404, { ok: false, error: '没有这个任务（可能服务重启过）' })
        return
      }
      sendJson(res, 200, { ok: true, job: j })
      return
    }

    /* -------------------------------------------------------- 成片列表 */
    if (path0 === '/api/out/list' && req.method === 'GET') {
      /* 「我的」页面的成片列表。
       *
       * 两个坑，都踩过：
       * 1. readdirSync 的顺序是文件系统的顺序，不是时间顺序。先 slice 再排序 =
       *    拿到的是 50 个随机文件，最新的成片可能根本不在里面。必须先把目录项
       *    连同 mtime 一起读出来、按时间倒序，再截断。
       * 2. probe() 每次都是一次 ffprobe 进程（几十到几百毫秒）。50 个文件就是
       *    好几秒白屏。所以按「文件名 + 大小 + mtime」做缓存 —— 带上 mtime 是因为
       *    同名文件被重新生成后 dur 会变，只认文件名会拿到过期的时长。
       */
      const items = []
      try {
        const rows = []
        for (const f of fs.readdirSync(OUT)) {
          if (!/\.mp4$/i.test(f)) continue
          const fp = path.join(OUT, f)
          let st
          try { st = fs.statSync(fp) } catch (_) { continue } // 刚好被删掉，跳过
          rows.push({ f, fp, st })
        }
        rows.sort((a, b) => b.st.mtimeMs - a.st.mtimeMs)
        for (const r of rows.slice(0, 30)) {
          const key = r.f + '|' + r.st.size + '|' + Math.round(r.st.mtimeMs)
          const cacheFile = path.join(DATA, 'outprobe_' + crypto.createHash('md5').update(key).digest('hex') + '.json')
          let dur = 0
          try {
            dur = JSON.parse(fs.readFileSync(cacheFile, 'utf8')).dur || 0
          } catch (_) {
            try {
              const p = await probe(r.fp)
              dur = p.dur || 0
              fs.writeFileSync(cacheFile, JSON.stringify({ dur }), 'utf8')
            } catch (_) { dur = 0 } // ffprobe 读不了也给 0，别让整张列表挂掉
          }
          items.push({
            file: r.f,
            size: r.st.size,
            mtime: r.st.mtime.toISOString(),
            url: '/out/' + r.f,
            dur,
          })
        }
      } catch (e) {
        console.error('[out/list]', e && e.message)
      }
      sendJson(res, 200, { ok: true, items })
      return
    }

    /* -------------------------------------------------------- 发布 */
    if (path0 === '/api/publish/plan' && req.method === 'POST') {
      sendJson(res, 200, Object.assign({ ok: true }, publishPlan(body)))
      return
    }

    if (path0 === '/api/publish/record' && req.method === 'POST') {
      const logPath = path.join(DATA, 'publish-log.json')
      let items = []
      try { items = (JSON.parse(fs.readFileSync(logPath, 'utf8')).items) || [] } catch (_) { items = [] }
      items.push({ file: body.file, platform: body.platform, title: body.title, url: body.url, ok: !!body.ok, error: body.error || '', at: new Date().toISOString() })
      if (items.length > 500) items = items.slice(items.length - 500)
      fs.writeFileSync(logPath, JSON.stringify({ items }, null, 2))
      sendJson(res, 200, { ok: true, count: items.length })
      return
    }

    if (path0 === '/api/publish/log' && req.method === 'GET') {
      const logPath = path.join(DATA, 'publish-log.json')
      let items = []
      try { items = (JSON.parse(fs.readFileSync(logPath, 'utf8')).items) || [] } catch (_) { items = [] }
      items = items.slice().reverse()
      sendJson(res, 200, { ok: true, items })
      return
    }

    sendJson(res, 404, { ok: false, error: '没有这个接口：' + path0 })
  } catch (e) {
    // 只回一句 message 的话，出错时前端只能看到「Assignment to constant variable.」
    // 这种根本没法定位的句子。堆栈必须打到引擎日志里。
    console.error('[500]', req.method, path0, e && e.stack ? e.stack : e)
    sendJson(res, 500, { ok: false, error: String((e && e.message) || e) })
  }
})

/* 清扫 voice/ 里遗留的中间产物：逐句配音 wav、广告卡、字幕 ass。
 * 进程被强杀时来不及删，攒久了会占掉几百兆。只删 6 小时前的，避免误删正在跑的任务。
 */
function sweepVoiceDir() {
  const KEEP_MS = 6 * 3600 * 1000
  const now = Date.now()
  let n = 0
  try {
    for (const f of fs.readdirSync(VOICE)) {
      const junk = /^g_\d+_\d+\.(wav|mp3)$/i.test(f) || /^ad_\d+\.(mp4|txt)$/i.test(f) || /^s_\d+\.ass$/i.test(f)
      if (!junk) continue
      const p = path.join(VOICE, f)
      try {
        if (now - fs.statSync(p).mtimeMs > KEEP_MS) { fs.unlinkSync(p); n++ }
      } catch (e) {
        /* 单个文件删不掉就算了 */
      }
    }
  } catch (e) {
    /* 目录读不了就算了 */
  }
  if (n) console.log(`  清理了 ${n} 个过期临时文件`)
}

/* ------------------------------------------------------------------ 启动 */
;(async () => {
  await detectFfmpeg()
  sweepVoiceDir()
  server.listen(PORT, HOST, () => {
    const addrs = lanAddresses()
    console.log(`\n  视频剪影解说引擎 ${VERSION} 已启动`)
    console.log(`  本机：http://127.0.0.1:${PORT}`)
    if (LAN) {
      if (addrs.length) {
        addrs.forEach((a) => console.log(`  手机连：http://${a}:${PORT}  口令 ${TOKEN}`))
      } else {
        console.log('  局域网模式开着，但这台机器没找到局域网地址（没连 WiFi？）')
      }
    } else {
      console.log('  只监听本机。手机要连就双击 run-lan.bat')
    }
    console.log(`  ffmpeg：${FF.ok ? FF.ffmpeg : '没找到（合成不能用）'}`)
    console.log('')
  })
})()
