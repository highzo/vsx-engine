/* 网上找片 —— 搜索 + 下载到素材库（uploads/）
 *
 * 零依赖：只用 node 自带的 http/https/child_process/fs/path。
 * 下载内核用 yt-dlp（python -m yt_dlp 或 bin/yt-dlp.exe）。
 *
 * 对外只导出 { route, ytdlp }，由 server.js 在 /api/find/ 前缀上挂进来。
 */
const fs = require('fs')
const path = require('path')
const https = require('https')
const http = require('http')
const { spawn } = require('child_process')
const crypto = require('crypto')

const ROOT = __dirname
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/* ------------------------------------------------------------ 封面代理 */
// B站图床有防盗链：<image src="https://i0.hdslb.com/..."> 在浏览器里直接拉是灰块。
// 所以由引擎带 Referer 代取一次，前端只用 /api/find/cover?u=...。
const COVER_HOST = /^https?:\/\/[\w.-]+\.(hdslb\.com|bilibili\.com|douyinpic\.com|douyinstatic\.com|xhscdn\.com|xiaohongshu\.com)\//i

function proxyCover(raw, res) {
  if (!COVER_HOST.test(raw)) {
    res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
    res.end('只代理白名单图床')
    return
  }
  const lib = raw.startsWith('https:') ? https : http
  const req2 = lib.get(
    raw,
    { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', Accept: 'image/*' }, timeout: 12000 },
    (r) => {
      if (r.statusCode && r.statusCode >= 400) {
        res.writeHead(404)
        res.end('')
        r.resume()
        return
      }
      res.writeHead(200, {
        'Content-Type': r.headers['content-type'] || 'image/jpeg',
        'Cache-Control': 'public, max-age=86400',
        'Access-Control-Allow-Origin': '*',
      })
      r.pipe(res)
    }
  )
  req2.on('timeout', () => {
    req2.destroy()
    if (!res.writableEnded) {
      res.writeHead(504)
      res.end('')
    }
  })
  req2.on('error', () => {
    if (!res.writableEnded) {
      res.writeHead(502)
      res.end('')
    }
  })
}

/* ------------------------------------------------------------ sendJson */
function sendJson(res, code, obj) {
  if (res.writableEnded) return
  let buf
  try {
    buf = Buffer.from(JSON.stringify(obj), 'utf8')
  } catch (e) {
    buf = Buffer.from(JSON.stringify({ ok: false, error: '返回内容没法序列化：' + String(e && e.message) }), 'utf8')
    code = 500
  }
  try {
    res.writeHead(code, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'no-store',
      'Access-Control-Allow-Origin': '*',
    })
    res.end(buf)
  } catch (e) {
    try {
      res.end()
    } catch (e2) {
      /* ignore */
    }
  }
}

/* -------------------------------------------------------------- http 取 */
/**
 * 极简 GET。故意不带 Accept-Encoding —— 服务端就回明文，省掉 gunzip。
 * 返回 { status, headers, body }
 */
function httpGet(url, headers, timeout) {
  return new Promise((resolve, reject) => {
    let u
    try {
      u = new URL(url)
    } catch (e) {
      reject(new Error('链接不对：' + url))
      return
    }
    const mod = u.protocol === 'http:' ? http : https
    const req = mod.request(
      {
        method: 'GET',
        hostname: u.hostname,
        port: u.port || (u.protocol === 'http:' ? 80 : 443),
        path: u.pathname + u.search,
        headers: Object.assign({ 'User-Agent': UA, Accept: '*/*' }, headers || {}),
      },
      (res) => {
        const chunks = []
        res.on('data', (d) => chunks.push(d))
        res.on('end', () => {
          resolve({ status: res.statusCode || 0, headers: res.headers || {}, body: Buffer.concat(chunks) })
        })
      }
    )
    req.setTimeout(timeout || 20000, () => {
      req.destroy(new Error('请求超时（' + (timeout || 20000) + 'ms）'))
    })
    req.on('error', (e) => reject(e))
    req.end()
  })
}

/* ------------------------------------------------------- yt-dlp 探测 */
const PY =
  'C:\\Users\\Administrator\\.workbuddy\\binaries\\python\\versions\\3.13.12\\python.exe'

let YT = null // { ok, version, cmd, base:[...], label }
let YTProbing = null

function runOnce(cmd, args, timeout) {
  return new Promise((resolve) => {
    let done = false
    let out = ''
    let err = ''
    let child
    const finish = (r) => {
      if (done) return
      done = true
      resolve(r)
    }
    try {
      child = spawn(cmd, args, { windowsHide: true })
    } catch (e) {
      finish({ ok: false, out: '', err: String((e && e.message) || e), code: -1 })
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch (e) {
        /* ignore */
      }
      finish({ ok: false, out, err: err + '\n(超时)', code: -1 })
    }, timeout || 20000)
    child.stdout.on('data', (d) => (out += d.toString()))
    child.stderr.on('data', (d) => (err += d.toString()))
    child.on('error', (e) => {
      clearTimeout(timer)
      finish({ ok: false, out, err: String((e && e.message) || e), code: -1 })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      finish({ ok: code === 0, out, err, code })
    })
  })
}

/** 候选列表：环境变量 → 项目 bin → 指定 python → python → yt-dlp */
function ytdlpCandidates() {
  const list = []
  const env = String(process.env.VSX_YTDLP || '').trim()
  if (env) list.push({ cmd: env, base: [], label: env })
  const local = path.join(ROOT, 'bin', 'yt-dlp.exe')
  list.push({ cmd: local, base: [], label: local })
  list.push({ cmd: PY, base: ['-m', 'yt_dlp'], label: PY + ' -m yt_dlp' })
  list.push({ cmd: 'python', base: ['-m', 'yt_dlp'], label: 'python -m yt_dlp' })
  list.push({ cmd: 'yt-dlp', base: [], label: 'yt-dlp' })
  return list
}

/** 探测一次，结果缓存（成功才缓存；失败也缓存 60 秒，别每次请求都探） */
async function ytdlp() {
  if (YT && (YT.ok || Date.now() - YT.at < 60000)) return YT
  if (YTProbing) return YTProbing
  YTProbing = (async () => {
    for (const c of ytdlpCandidates()) {
      // 绝对路径的 exe 先看存不存在，省一次 spawn
      if (path.isAbsolute(c.cmd) && !fs.existsSync(c.cmd)) continue
      const r = await runOnce(c.cmd, c.base.concat(['--version']), 25000)
      if (r.ok) {
        const version = String(r.out || '').trim().split(/\r?\n/).pop() || ''
        YT = { ok: true, version, cmd: c.label, base: c.base, exe: c.cmd, at: Date.now() }
        return YT
      }
    }
    YT = { ok: false, version: '', cmd: '', base: [], exe: '', at: Date.now() }
    return YT
  })()
  try {
    return await YTProbing
  } finally {
    YTProbing = null
  }
}

/* ------------------------------------------------------------ cookie */
// 各站点的登录 cookie 文件名：bilibili.txt / douyin.txt / xiaohongshu.txt
function cookieFileOf(DATA, site) {
  const f = path.join(DATA || path.join(ROOT, 'data'), 'cookies', String(site || 'bilibili') + '.txt')
  try {
    return fs.existsSync(f) && fs.statSync(f).size > 0 ? f : ''
  } catch (e) {
    return ''
  }
}

function cookieFile(DATA) {
  return cookieFileOf(DATA, 'bilibili')
}

/* 把登录窗导出的 Netscape cookies.txt 转成请求头里的 Cookie 串。
 * 搜索和取流都要带它，否则永远是未登录视角，需要登录的内容搜不到也取不到。
 */
function cookieHeaderOf(DATA, site) {
  const f = cookieFileOf(DATA, site)
  if (!f) return ''
  const pairs = []
  try {
    for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
      if (!line || line.charAt(0) === '#') continue
      const p = line.split('\t')
      if (p.length >= 7 && p[5]) pairs.push(p[5] + '=' + p[6])
    }
  } catch (e) {
    return ''
  }
  return pairs.join('; ')
}

/* ------------------------------------------------------- B站搜索 cookie */
// 数据目录在这里留一份，下面取 cookie 的函数不用层层传参
let DATA_DIR = path.join(ROOT, 'data')
let BILI_COOKIE = ''
let BILI_COOKIE_AT = 0
const BILI_COOKIE_TTL = 10 * 60 * 1000

function parseSetCookie(headers) {
  let sc = headers['set-cookie']
  if (!sc) return []
  if (!Array.isArray(sc)) sc = [sc]
  const pairs = []
  for (const line of sc) {
    const first = String(line).split(';')[0]
    const i = first.indexOf('=')
    if (i > 0) pairs.push(first.slice(0, i).trim() + '=' + first.slice(i + 1).trim())
  }
  return pairs
}

async function biliCookie(force) {
  if (!force && BILI_COOKIE && Date.now() - BILI_COOKIE_AT < BILI_COOKIE_TTL) return BILI_COOKIE
  /* 登录窗导出的 cookie 优先。匿名 cookie 搜不到需要登录的内容，
   * 也拿不到高清流 —— 用户在设置页登录过就用登录态。
   */
  const login = cookieHeaderOf(DATA_DIR, 'bilibili')
  if (login) {
    BILI_COOKIE = login
    BILI_COOKIE_AT = Date.now()
    return BILI_COOKIE
  }
  try {
    const r = await httpGet('https://www.bilibili.com/', { Referer: 'https://www.bilibili.com/' }, 15000)
    const pairs = parseSetCookie(r.headers)
    if (pairs.length) {
      BILI_COOKIE = pairs.join('; ')
      BILI_COOKIE_AT = Date.now()
    }
  } catch (e) {
    // 拿不到 cookie 也继续试一次，有时不带也能出结果
  }
  return BILI_COOKIE
}

/* ------------------------------------------------------------- 搜索 */
function stripTags(s) {
  return String(s == null ? '' : s)
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .trim()
}

function fixPic(pic) {
  const s = String(pic || '').trim()
  if (!s) return ''
  let abs = s
  if (s.startsWith('//')) abs = 'https:' + s
  else if (s.startsWith('http://')) abs = 'https://' + s.slice(7)
  // 图床有防盗链，直接给前端绝对是灰块；统一换成本机代理地址
  if (COVER_HOST.test(abs)) return '/api/find/cover?u=' + encodeURIComponent(abs)
  return abs
}

async function biliSearch(q, page) {
  const kw = String(q || '').trim()
  if (!kw) return []
  const n = Math.max(1, Math.min(50, Number(page) || 1))
  const api =
    'https://api.bilibili.com/x/web-interface/search/type?search_type=video&keyword=' +
    encodeURIComponent(kw) +
    '&page=' +
    n

  const doFetch = async (cookie) => {
    const headers = { Referer: 'https://www.bilibili.com/', Origin: 'https://www.bilibili.com' }
    if (cookie) headers.Cookie = cookie
    return httpGet(api, headers, 20000)
  }

  let cookie = await biliCookie(false)
  let r = await doFetch(cookie)
  let j = null
  try {
    j = JSON.parse(r.body.toString('utf8'))
  } catch (e) {
    j = null
  }
  // 被风控（-412 / 空 result）就换一次新 cookie 再试
  if (!j || (j.code !== 0 && j.code !== undefined)) {
    cookie = await biliCookie(true)
    r = await doFetch(cookie)
    try {
      j = JSON.parse(r.body.toString('utf8'))
    } catch (e) {
      j = null
    }
  }
  if (!j) {
    const head = r.body.toString('utf8').slice(0, 120).replace(/\s+/g, ' ')
    throw new Error('B站搜索返回的不是 JSON（HTTP ' + r.status + '）：' + head)
  }
  if (j.code !== 0) {
    throw new Error('B站搜索报错 code=' + j.code + '：' + (j.message || '未知原因'))
  }
  const list = (j.data && j.data.result) || []
  if (!Array.isArray(list)) return []
  return list
    .map((it) => {
      const bvid = String(it.bvid || '').trim()
      const title = stripTags(it.title)
      if (!bvid && !title) return null
      return {
        id: bvid || String(it.aid || ''),
        source: 'bilibili',
        title: title || '(无标题)',
        author: stripTags(it.author),
        duration: String(it.duration || '').trim(),
        cover: fixPic(it.pic),
        url: bvid ? 'https://www.bilibili.com/video/' + bvid : String(it.arcurl || ''),
        plays: Number(it.play) || 0,
      }
    })
    .filter(Boolean)
}

/* ------------------------------------------------------ 预览/取流辅助 */
// B 站直链只有 DASH 分离轨，没音轨，<video> 放出来没声音，用户判不了是不是想要的片子。
// 所以 B 站一律走官方 iframe 播放器；抖音/小红书/资源站/直链才由引擎代理取流。
const BVID_RE = /video\/(BV[0-9A-Za-z]{10})/i

/** 从 URL 抠 bvid；短链(b23.tv / 其它 302)最多跟 3 跳再抠；抠不到返回 '' */
async function extractBvid(raw) {
  let cur = String(raw || '').trim()
  /* bvid 是大小写敏感的：BV1MMQAYdE6C 和 BV1MMQAYDE6C 是两个不同的视频。
   * 以前这里 toUpperCase 过一次，拼出来的播放器地址会指向别的片子。
   */
  const m0 = cur.match(BVID_RE)
  if (m0) return m0[1]
  // 只有 B 站自己的短链/页面才需要跟跳，别的站跟跳既没用又可能把整个视频拉下来
  if (!new RegExp('(^https?://)?([\\w-]+\\.)*(b23\\.tv|bilibili\\.com)/', 'i').test(cur)) return ''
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
    if (m) return m[1]
  }
  return ''
}

/** 按源站给 Referer；<video> 自己带不了正确的防盗链 Referer，代理必须代劳 */
function refForUrl(url) {
  const s = String(url || '')
  if (/bilibili\.com/i.test(s)) return 'https://www.bilibili.com/'
  if (/douyin\.com/i.test(s)) return 'https://www.douyin.com/'
  if (/xiaohongshu\.com/i.test(s)) return 'https://www.xiaohongshu.com/'
  try {
    return new URL(s).origin + '/'
  } catch (e) {
    return ''
  }
}

/** 直链缓存：B 站直链约 2h 过期，缓存 15min 更稳。key=页面URL */
const DIRECT_CACHE = new Map()
const DIRECT_TTL = 15 * 60 * 1000

/* ------------------------------------------------ B站预览：双轨合成本地文件 */
// B站新版只有 DASH 双轨，-g 拿到的第一行是纯画面，没声音。
// 预览要能看能听，所以用 ffmpeg 把两路合成本地 mp4，再按普通文件给 Range。
const PV_KEEP = 90

function pvDir() {
  return path.join(DATA_DIR, 'pv')
}

/** 取播放地址：返回 video + audio 两路；老片/合集只有合并格式时 audio 为空串 */
async function getDirectPair(url) {
  const yt = await ytdlp()
  if (!yt.ok) return { ok: false, error: '这台机器没找到 yt-dlp，先装 yt-dlp 再预览' }
  const ckFile = cookieFileOf(DATA_DIR, 'bilibili')
  /* 三级降级，缺一层就会有一批片子预览不出来：
   * 1. DASH + H.264 双轨 —— 最常见，也是播放器兼容性最好的
   * 2. DASH 任意编码双轨 —— 有些投稿只有 AV1/HEVC，能播不能播看播放器，总比黑屏强
   * 3. progressive 合并流 —— 老视频和多 P 合集只有这种，一个文件自带声音
   */
  const formats = [
    'bv*[vcodec^=avc1][height<=720]+ba',
    'bv*[height<=720]+ba',
    'b[height<=720]/b',
  ]
  let lastErr = ''
  for (const f of formats) {
    const args = ['-g', '-f', f, '--no-playlist', '--no-warnings']
    if (ckFile) args.push('--cookies', ckFile)
    args.push(String(url))
    const r = await runOnce(yt.exe, yt.base.concat(args), 40000)
    const lines = String(r.out || '').trim().split(/\r?\n/).filter((x) => /^https?:\/\//i.test(x))
    if (lines.length >= 2) return { ok: true, video: lines[0], audio: lines[1], fmt: f }
    if (lines.length === 1) return { ok: true, video: lines[0], audio: '', fmt: f }
    lastErr = String(r.err || '').trim().split(/\r?\n/).pop() || '取不到播放地址'
  }
  return { ok: false, error: lastErr }
}

const PV_JOBS = new Map()

/* 预览文件一份几 MB，看多了会把 data/pv 撑大。超过 PV_MAX 个就按修改时间删最旧的。 */
const PV_MAX = 24
function sweepPreviewDir(dir) {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => /\.mp4$/i.test(f))
      .map((f) => {
        const p = path.join(dir, f)
        try {
          return { p, t: fs.statSync(p).mtimeMs }
        } catch (e) {
          return { p, t: 0 }
        }
      })
      .sort((a, b) => a.t - b.t)
    while (files.length > PV_MAX) {
      const old = files.shift()
      try {
        fs.unlinkSync(old.p)
      } catch (e) {
        /* 删不掉就算了，下次再删 */
      }
    }
  } catch (e) {
    /* 目录都读不了就跳过 */
  }
}

/** 生成（或复用）预览文件，返回本地路径 */
async function buildPreviewMp4(url, ffmpeg) {
  const dir = pvDir()
  const key = crypto.createHash('md5').update(String(url)).digest('hex')
  const out = path.join(dir, key + '.mp4')
  if (fs.existsSync(out)) {
    try {
      if (fs.statSync(out).size > 10000) return out
    } catch (e) {
      /* 读不了就当没有 */
    }
  }
  if (PV_JOBS.has(key)) return PV_JOBS.get(key)
  const job = (async () => {
    fs.mkdirSync(dir, { recursive: true })
    const pair = await getDirectPair(url)
    if (!pair.ok) throw new Error(pair.error || '取不到直链')
    const ref = refForUrl(url) || 'https://www.bilibili.com/'
    const secs = String(PV_KEEP)
    /* 每一路输入前都要单独带 referer：ffmpeg 的 -referer 只作用于紧跟的那个输入，
     * 只写一次的话第二路会 403（B站直链有防盗链）。
     * pair.audio 为空说明是 progressive 单文件，本来就有声音，只喂一路就行。
     */
    const args = ['-v', 'error', '-y', '-nostdin']
    args.push('-referer', ref, '-user_agent', UA, '-ss', '0', '-t', secs, '-i', pair.video)
    if (pair.audio) {
      args.push('-referer', ref, '-user_agent', UA, '-ss', '0', '-t', secs, '-i', pair.audio)
    }
    args.push('-c', 'copy', '-movflags', '+faststart', out)
    const r = await runOnce(ffmpeg, args, 180000)
    let size = 0
    try {
      size = fs.statSync(out).size
    } catch (e) {
      size = 0
    }
    if (size < 10000) {
      try {
        fs.unlinkSync(out)
      } catch (e2) {
        /* ignore */
      }
      throw new Error(String(r.err || '').trim().split(/\r?\n/).pop() || 'ffmpeg 没生成预览文件')
    }
    sweepPreviewDir(dir)
    return out
  })()
  PV_JOBS.set(key, job)
  try {
    return await job
  } finally {
    PV_JOBS.delete(key)
  }
}

/** 把本地文件按 Range 吐出去 */
function serveLocalFile(req, res, file) {
  let size = 0
  try {
    size = fs.statSync(file).size
  } catch (e) {
    sendJson(res, 404, { ok: false, error: '预览文件不见了' })
    return
  }
  const head = {
    'Content-Type': 'video/mp4',
    'Accept-Ranges': 'bytes',
    'Access-Control-Allow-Origin': '*',
    'Cache-Control': 'no-store',
  }
  const range = req.headers.range
  const m = range ? String(range).match(/bytes=(\d+)-(\d*)/i) : null
  if (m) {
    const start = Number(m[1]) || 0
    const end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1
    if (start >= size) {
      res.writeHead(416, { 'Content-Range': 'bytes ' + String.fromCharCode(42) + '/' + size })
      res.end('')
      return
    }
    head['Content-Range'] = 'bytes ' + start + '-' + end + '/' + size
    head['Content-Length'] = end - start + 1
    res.writeHead(206, head)
    if (req.method === 'HEAD') {
      res.end()
      return
    }
    fs.createReadStream(file, { start: start, end: end }).pipe(res)
    return
  }
  head['Content-Length'] = size
  res.writeHead(200, head)
  if (req.method === 'HEAD') {
    res.end()
    return
  }
  fs.createReadStream(file).pipe(res)
}

/** 取可播放直链（取不到返回 { ok:false, error }）。DASH 两行取第一行，再退一步 -f b */
async function getDirect(url) {
  const hit = DIRECT_CACHE.get(url)
  if (hit && Date.now() - hit.at < DIRECT_TTL) return { ok: true, direct: hit.direct }
  const yt = await ytdlp()
  if (!yt.ok) return { ok: false, error: '这台机器没找到 yt-dlp，先装 yt-dlp 再取流' }
  const fmts = ['bv*[height<=720]+ba/b[height<=720]/b', 'b']
  let lastErr = ''
  /* 取流也要带登录 cookie：未登录只能拿到 480p，需要登录的视频直接取不到。
   * 没有 cookies.txt 就不带（yt-dlp 会走匿名）。
   */
  const ckFile = cookieFileOf(DATA_DIR, 'bilibili')
  for (const f of fmts) {
    const args = ['-g', '-f', f, '--no-playlist', '--no-warnings']
    if (ckFile) args.push('--cookies', ckFile)
    args.push(String(url))
    const r = await runOnce(yt.exe, yt.base.concat(args), 30000)
    const line = String(r.out || '').trim().split(/\r?\n/).filter(Boolean)[0] || ''
    if (r.ok && /^https?:\/\//i.test(line)) {
      DIRECT_CACHE.set(url, { direct: line, at: Date.now() })
      return { ok: true, direct: line }
    }
    lastErr = String(r.err || '').trim().split(/\r?\n/).pop() || ('格式 ' + f + ' 取不到')
  }
  return { ok: false, error: lastErr || '取不到可播放地址' }
}

/** 人类可读的字节换算：123.45MiB / 1.2GiB / 512KiB / 纯数字 */
function parseSize(s) {
  const m = String(s == null ? '' : s).trim().match(/([\d.]+)\s*([KMGT]?)i?B?/i)
  if (!m) return 0
  const n = Number(m[1])
  if (!isFinite(n)) return 0
  const unit = (m[2] || '').toUpperCase()          // '' | K | M | G | T
  const mult = { '': 1, K: 1024, M: 1024 ** 2, G: 1024 ** 3, T: 1024 ** 4 }[unit] || 1
  return Math.round(n * mult)
}

/* ------------------------------------------------------------- 任务 */
const TASKS = new Map()
const TASK_MAX = 30
const TASK_TIMEOUT = 30 * 60 * 1000

/* ------------------------------------------------- 已下载记录落盘（重启不丢） */
// 去重只查内存 TASKS（最多 30 条）不够：引擎一重启记录就没了，关掉 App 再打开
// 点同一个片子会重下一份 —— 用户抱怨的「下了一堆」。所以已下完的 url 落到
// data/find-done.json，启动读进内存 DONE，下载完成时写回。
const DONE = new Map()
let DONE_FILE = ''
function loadDone(DATA) {
  DONE_FILE = path.join(DATA || path.join(ROOT, 'data'), 'find-done.json')
  try {
    const j = JSON.parse(fs.readFileSync(DONE_FILE, 'utf8'))
    for (const k of Object.keys(j || {})) DONE.set(k, j[k])
  } catch (e) {
    /* 文件不存在或坏 → 空 */
  }
}
function saveDone() {
  try {
    let recs = Array.from(DONE.entries())
    if (recs.length > 500) recs = recs.slice(recs.length - 500) // 只留最近 500
    const obj = {}
    for (const [k, v] of recs) obj[k] = v
    const tmp = DONE_FILE + '.tmp'
    fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8')
    fs.renameSync(tmp, DONE_FILE)
  } catch (e) {
    /* 落盘失败静默，不影响下载主流程 */
  }
}
// 启动时先按默认目录读一次，route 里拿到 ctx.DATA 后会再读一次对齐真实路径
loadDone()

function trimTasks() {
  while (TASKS.size > TASK_MAX) {
    // Map 保持插入顺序，删最老的
    const first = TASKS.keys().next()
    if (first.done) break
    TASKS.delete(first.value)
  }
}

function newTaskId() {
  return 't-' + Math.random().toString(16).slice(2, 10)
}

function cleanTitle(t) {
  let s = String(t == null ? '' : t)
    .replace(/[\\/:*?"<>|]/g, ' ')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!s) s = 'video'
  if (s.length > 60) s = s.slice(0, 60).trim()
  return s || 'video'
}

/**
 * 下载落盘时叫 `find-1794572018462-<标题>.mp4`。
 * `find-` + 13 位时间戳是给分片识别用的，但这个名字会一路带到素材库、
 * 配音、成片和发布标题上 —— 用户看到的就是「怎么名字这么长」。
 * 下载完成后在这里整理一次：去前缀、取书名号里的片名、砍标题党尾巴。
 *
 * 注意只在**下载完成之后**改，下载过程中 latestByPrefix 还要靠 matchPrefix
 * 去 uploads 里找文件，提前改名会让任务变成「成功了但找不到文件」。
 */
function tidyName(file) {
  const ext = path.extname(file)
  let base = path.basename(file, ext).replace(/^find-\d{10,}-/, '').trim()
  const bk = base.match(/《([^》]{1,24})》/)
  const br = base.match(/^\s*[【\[]([^】\]]{1,24})[】\]]/)
  if (bk) base = bk[1]
  else if (br) base = br[1]
  base = base
    .replace(/[【】\[\]「」]/g, ' ')
    .replace(/[~～]+/g, ' ')
    .replace(/_+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  base = base.replace(/[！!][^！!]*$/, '').trim()
  const cm = base.match(/^([^，,]{4,})[，,](.{10,})$/)
  if (cm) base = cm[1].trim()
  base = base.replace(/^[-_\s]+|[-_\s]+$/g, '').trim()
  if (!base) base = 'video'
  if (base.length > 36) base = base.slice(0, 36).trim()
  return base + ext
}

/** 把文件改成整理后的名字，重名就加 (2)(3)。失败就保留原名，不影响任务。 */
function adoptName(dir, file) {
  const want = tidyName(file)
  if (!want || want === file) return file
  const ext = path.extname(want)
  const stem = want.slice(0, want.length - ext.length)
  let cand = want
  for (let n = 2; n < 60; n++) {
    if (!fs.existsSync(path.join(dir, cand))) break
    cand = stem + ' (' + n + ')' + ext
  }
  try {
    fs.renameSync(path.join(dir, file), path.join(dir, cand))
    return cand
  } catch (e) {
    return file
  }
}

function publicTask(t) {
  // bytes/total：yt-dlp 那行 `45.2% of 123.45MiB at ...` 能拆出 total，bytes 估算成 total*percent/100
  const total = Number(t.total) || 0
  const bytes = total ? Math.round((total * (Number(t.percent) || 0)) / 100) : Number(t.bytes) || 0
  return {
    id: t.id,
    state: t.state,
    percent: Math.round((Number(t.percent) || 0) * 10) / 10,
    speed: t.speed || '',
    eta: t.eta || '',
    bytes,
    total,
    file: t.file || '',
    url: t.file ? '/uploads/' + t.file : '',
    title: t.title || '',
    src: t.src || '',
    error: t.error || null,
    at: t.at,
  }
}

/** 从 yt-dlp 输出里挑出人类看得懂的失败原因 */
function humanError(lines) {
  const tail = lines
    .map((l) => String(l || '').trim())
    .filter(Boolean)
    .filter((l) => !/^\s*File "|^\s*Traceback|^\s*\^+\s*$/.test(l))
    .slice(-3)
  let msg = tail.join(' | ')
  // 去掉堆栈里的绝对路径，别把 C:\Users\... 甩给用户
  msg = msg.replace(/[A-Za-z]:\\[^\s:]+/g, (m) => path.basename(m))
  // 去掉 yt-dlp 自带的「去提 issue / 用 -U 升级」模板，那是对开发说的，不是对用户说的
  msg = msg.replace(/\s*;?\s*please report this issue[\s\S]*$/i, '').replace(/\s*Confirm you are on the latest version[\s\S]*$/i, '').trim()
  if (!msg) msg = 'yt-dlp 没有给出原因'
  const low = msg.toLowerCase()
  let prefix = ''
  // 版权/侵权优先判：优酷这类站点报的是「侵权限制播放」，不是要登录
  if (/版权|侵权|drm|copyright|会员|付费|vip|限制播放/.test(low) || /版权|侵权|会员|付费|限制播放/.test(msg)) {
    prefix = '这个站点这集有版权保护，下不了，换个资源站或别人上传的版本试试。'
  } else if (/iqiyi|爱奇艺/.test(low) && /can't find any video|找不到/.test(low)) {
    prefix = '爱奇艺这个链接没解析出可下载的视频（正片有版权加密，下不了）。要电视剧/电影，改用资源站的播放页链接。'
  } else if (/sign in|log ?in|cookie|需要登录|请先登录|not logged/.test(low)) {
    prefix = '这个站点需要登录，先在应用里登录一次。'
  } else if (/unsupported url|is not a valid url|no video formats/.test(low)) {
    prefix = '这个链接不是视频页或站点不支持。换成视频播放页的地址再试。'
  }
  return prefix ? prefix + '（原始原因：' + msg + '）' : msg
}

/** 扫 UPLOADS 里以 prefix 开头的最新文件 */
function latestByPrefix(dir, prefix) {
  let best = ''
  let bestT = 0
  try {
    for (const f of fs.readdirSync(dir)) {
      if (!f.startsWith(prefix)) continue
      if (/\.(part|ytdl|tmp)$/i.test(f)) continue
      const st = fs.statSync(path.join(dir, f))
      if (st.mtimeMs >= bestT) {
        bestT = st.mtimeMs
        best = f
      }
    }
  } catch (e) {
    return ''
  }
  return best
}

function startDownload(url, title, ctx) {
  const UPLOADS = ctx.UPLOADS
  const DATA = ctx.DATA
  const id = newTaskId()
  const stamp = Date.now()
  const safeTitle = cleanTitle(title)
  // 没传标题时别叫 find-时间戳-video.mp4 —— 用户回头在素材库里认不出这是哪条片子。
  // 交给 yt-dlp 用它自己抓到的视频标题命名（--windows-filenames 会替换非法字符）。
  const prefix =
    !safeTitle || safeTitle === 'video'
      ? 'find-' + stamp + '-%(title).50s'
      : 'find-' + stamp + '-' + safeTitle
  const task = {
    id,
    state: 'running',
    percent: 0,
    speed: '',
    eta: '',
    file: '',
    title: safeTitle,
    src: String(url || ''),
    error: null,
    at: new Date().toISOString(),
    lines: [],
    child: null,
    timer: null,
    prefix,
    matchPrefix: 'find-' + stamp + '-',
  }
  TASKS.set(id, task)
  trimTasks()

  ;(async () => {
    const yt = await ytdlp()
    if (!yt.ok) {
      task.state = 'failed'
      task.error = '这台机器上没找到 yt-dlp：装一个（pip install -U yt-dlp），或者把 yt-dlp.exe 放到项目 bin\\ 下，或者设环境变量 VSX_YTDLP 指向它'
      return
    }

    const outTpl = path.join(UPLOADS, prefix + '.%(ext)s')
    const args = yt.base.concat([
      '--no-playlist',
      '--no-warnings',
      '--newline',
      '--socket-timeout',
      '20',
      '--no-mtime',
      '-f',
      'bv*[height<=1080]+ba/b[height<=1080]/b',
      '--merge-output-format',
      'mp4',
      '--windows-filenames',
      '-o',
      outTpl,
    ])
    const ck = cookieFile(DATA)
    if (ck) args.push('--cookies', ck)
    args.push(String(url))

    let child
    try {
      child = spawn(yt.exe, args, { windowsHide: true, cwd: UPLOADS })
    } catch (e) {
      task.state = 'failed'
      task.error = '起不了 yt-dlp：' + String((e && e.message) || e)
      return
    }
    task.child = child

    const onLine = (raw) => {
      const line = String(raw || '').replace(/\r/g, '').trim()
      if (!line) return
      task.lines.push(line)
      if (task.lines.length > 400) task.lines.splice(0, task.lines.length - 400)

      const pm = line.match(/(\d+\.?\d*)%/)
      if (pm) {
        const v = Number(pm[1])
        if (isFinite(v)) task.percent = Math.max(0, Math.min(100, v))
      }
      // total：从「45.2% of 123.45MiB at ...」这行抽总字节数（只新增，不动上面 percent 解析）
      const tm = line.match(/\bof\s+([\d.]+\s*[KMGT]?i?B)\b/i)
      if (tm) {
        const tb = parseSize(tm[1])
        if (tb > 0) task.total = tb
      }
      const sm = line.match(/at\s+([\d.]+\s*[KMG]i?B\/s)/i)
      if (sm) task.speed = sm[1].replace(/\s+/g, '')
      const em = line.match(/ETA\s+([\d:]+)/i)
      if (em) task.eta = em[1]
      const dm = line.match(/Destination:\s*(.+)$/i)
      if (dm) {
        const f = path.basename(dm[1].trim())
        if (f) task.file = f
      }
      const mm = line.match(/Merging formats into\s+"(.+?)"/i)
      if (mm) {
        const f = path.basename(mm[1].trim())
        if (f) task.file = f
      }
    }

    let buf = ''
    const feed = (d) => {
      buf += d.toString()
      const parts = buf.split(/\r?\n/)
      buf = parts.pop() || ''
      parts.forEach(onLine)
    }
    child.stdout.on('data', feed)
    child.stderr.on('data', feed)

    task.timer = setTimeout(() => {
      task.lines.push('（超过 30 分钟，强制结束）')
      try {
        child.kill()
      } catch (e) {
        /* ignore */
      }
    }, TASK_TIMEOUT)

    child.on('error', (e) => {
      clearTimeout(task.timer)
      task.state = 'failed'
      task.error = 'yt-dlp 起不来：' + String((e && e.message) || e)
    })

    child.on('close', (code) => {
      clearTimeout(task.timer)
      if (buf.trim()) onLine(buf)
      if (task.state === 'failed') return

      // 结束时再扫一遍目录，防止没抓到 Destination。
      // 注意要用 matchPrefix（不含 %(title) 模板）——prefix 里有模板占位符，
      // 拿它去比文件名永远比不上，任务会变成「成功了但找不到文件」。
      const found = latestByPrefix(UPLOADS, task.matchPrefix || prefix)
      if (found) task.file = found

      if (code === 0 && task.file) {
        /* 落盘叫什么是下载阶段的事，任务结束前整理成能看的名字。
         * 改名失败也只是名字难看，不能让任务变失败。 */
        const tidy = adoptName(UPLOADS, task.file)
        if (tidy !== task.file) {
          task.named = tidy
          task.file = tidy
        }
        task.state = 'done'
        task.percent = 100
        task.error = null
        // 落盘已下载记录：重启后同一 url 直接 exists:true，不再重复下
        DONE.set(task.src, { file: task.file, at: new Date().toISOString() })
        saveDone()
      } else if (code === 0 && !task.file) {
        task.state = 'failed'
        task.error = 'yt-dlp 说成功了，但 uploads 里没找到下载下来的文件'
      } else {
        task.state = 'failed'
        task.error = humanError(task.lines)
      }
    })
  })().catch((e) => {
    task.state = 'failed'
    task.error = String((e && e.message) || e)
  })

  return task
}

/* ------------------------------------------------------------- 路由 */
async function route(path0, req, res, body, ctx) {
  const C = ctx || {}
  const UPLOADS = C.UPLOADS || path.join(ROOT, 'uploads')
  const DATA = C.DATA || path.join(ROOT, 'data')
  DATA_DIR = DATA
  const u = new URL(req.url, 'http://x')

  /* GET /api/find/status */
  if (path0 === '/api/find/status') {
    const yt = await ytdlp()
    /* 三个站点都报状态，设置页据此显示「已登录 / 未登录」。
     * logged 只看登录窗导出的那个关键 cookie 在不在。
     */
    const sites = [
      { site: 'bilibili', mark: 'SESSDATA' },
      { site: 'douyin', mark: 'sessionid' },
      { site: 'xiaohongshu', mark: 'web_session' },
    ]
    const cookies = sites.map((s) => {
      const f = cookieFileOf(DATA, s.site)
      const header = cookieHeaderOf(DATA, s.site)
      return {
        site: s.site,
        has: !!f,
        logged: !!header && header.indexOf(s.mark + '=') >= 0,
        file: f ? path.basename(f) : '',
      }
    })
    sendJson(res, 200, {
      ok: true,
      ytdlp: { ok: !!yt.ok, version: yt.version || '', cmd: yt.cmd || '' },
      cookies,
      canLogin: true,
    })
    return
  }

  /* POST /api/find/cookies —— 桌面壳登录完把 cookie 交给引擎存盘
   * 为什么不直接在 Electron 侧写文件：那里要靠 cfg.engineDir 才知道往哪写，
   * 而 engineDir 只在「引擎没启动、让用户选目录」时才存下来。引擎在线时根本不会问，
   * 于是登录成功也导不出 cookie。走接口则永远落在引擎自己的 DATA 目录里。
   */
  if (path0 === '/api/find/cookies') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '这个接口要用 POST' })
      return
    }
    const site = String(body.site || 'bilibili').toLowerCase()
    const list = Array.isArray(body.cookies) ? body.cookies : []
    const marks = { bilibili: 'SESSDATA', douyin: 'sessionid', xiaohongshu: 'web_session' }
    if (!list.length) {
      sendJson(res, 400, { ok: false, error: '没拿到 cookie，登录可能没完成' })
      return
    }
    try {
      const dir = path.join(DATA, 'cookies')
      fs.mkdirSync(dir, { recursive: true })
      const lines = ['# Netscape HTTP Cookie File', '# 由视频剪影解说导出，给 yt-dlp 用']
      let n = 0
      for (const c of list) {
        if (!c || !c.name || !c.domain) continue
        // Netscape 格式：域 子域 路径 是否https 过期 名 值
        lines.push(
          [
            c.domain,
            c.hostOnly ? 'FALSE' : 'TRUE',
            c.path || '/',
            c.secure ? 'TRUE' : 'FALSE',
            Math.floor(c.expirationDate || 0),
            c.name,
            c.value,
          ].join('\t')
        )
        n++
      }
      if (!n) {
        sendJson(res, 400, { ok: false, error: 'cookie 里没有可用的域名，登录可能没完成' })
        return
      }
      fs.writeFileSync(path.join(dir, site + '.txt'), lines.join('\n') + '\n', 'utf8')
      // 换账号后老的缓存 cookie 立刻作废，下一次搜索重新读文件
      BILI_COOKIE = ''
      BILI_COOKIE_AT = 0
      const header = cookieHeaderOf(DATA, site)
      sendJson(res, 200, {
        ok: true,
        site,
        count: n,
        logged: !!marks[site] && header.indexOf(marks[site] + '=') >= 0,
      })
    } catch (e) {
      sendJson(res, 500, { ok: false, error: '存 cookie 失败：' + String((e && e.message) || e) })
    }
    return
  }

  /* POST /api/find/logout —— 退出登录（只删本地 cookie） */
  if (path0 === '/api/find/logout') {
    const site = String((body && body.site) || u.searchParams.get('site') || 'bilibili').toLowerCase()
    try {
      const f = path.join(DATA, 'cookies', site + '.txt')
      if (fs.existsSync(f)) fs.unlinkSync(f)
      BILI_COOKIE = ''
      BILI_COOKIE_AT = 0
      sendJson(res, 200, { ok: true, site })
    } catch (e) {
      sendJson(res, 500, { ok: false, error: '删 cookie 失败：' + String((e && e.message) || e) })
    }
    return
  }

  /* GET /api/find/search?q=&page= */
  if (path0 === '/api/find/search') {
    const q = String(u.searchParams.get('q') || '').trim()
    const page = Number(u.searchParams.get('page') || 1) || 1
    if (!q) {
      sendJson(res, 200, { ok: true, source: 'bilibili', items: [], q: '', page })
      return
    }
    try {
      const items = await biliSearch(q, page)
      sendJson(res, 200, { ok: true, source: 'bilibili', q, page, items })
    } catch (e) {
      sendJson(res, 200, {
        ok: false,
        source: 'bilibili',
        q,
        page,
        items: [],
        error: '搜索失败：' + String((e && e.message) || e),
      })
    }
    return
  }

  /* GET /api/find/cover?u= —— 图床防盗链的绕行 */
  if (path0 === '/api/find/cover') {
    proxyCover(String(u.searchParams.get('u') || ''), res)
    return
  }

  /* POST /api/find/download */
  if (path0 === '/api/find/download') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: '这个接口要用 POST' })
      return
    }
    const url = String((body && body.url) || '').trim()
    if (!/^https?:\/\//i.test(url)) {
      sendJson(res, 400, { ok: false, error: '给一个 http/https 开头的视频链接' })
      return
    }
    // 去重：先查内存（running→dup，done且文件在→exists），再查落盘的 DONE（重启后也能挡重复下载）
    for (const t of TASKS.values()) {
      if (t.src !== url) continue
      if (t.state === 'running') {
        sendJson(res, 200, { ok: true, dup: true, task: publicTask(t) })
        return
      }
      if (t.state === 'done' && t.file && fs.existsSync(path.join(UPLOADS, t.file))) {
        sendJson(res, 200, { ok: true, exists: true, task: publicTask(t) })
        return
      }
      // failed 的历史任务：不挡，允许重开
    }
    // 落盘去重：引擎重启后内存空了，但 data/find-done.json 还在 → 同一个片子不再下一份
    const doneRec = DONE.get(url)
    if (doneRec && doneRec.file && fs.existsSync(path.join(UPLOADS, doneRec.file))) {
      const fake = {
        id: '',
        state: 'done',
        percent: 100,
        file: doneRec.file,
        title: '',
        src: url,
      }
      sendJson(res, 200, { ok: true, exists: true, task: publicTask(fake) })
      return
    }
    const task = startDownload(url, (body && body.title) || '', { UPLOADS, DATA })
    sendJson(res, 200, { ok: true, task: publicTask(task) })
    return
  }

  /* GET /api/find/task?id= */
  if (path0 === '/api/find/task') {
    const id = String(u.searchParams.get('id') || '').trim()
    const t = TASKS.get(id)
    if (!t) {
      sendJson(res, 404, { ok: false, error: '没有这个下载任务（可能服务重启过）' })
      return
    }
    sendJson(res, 200, { ok: true, task: publicTask(t) })
    return
  }

  /* GET /api/find/tasks */
  if (path0 === '/api/find/tasks') {
    const arr = Array.from(TASKS.values()).map(publicTask).reverse()
    sendJson(res, 200, { ok: true, tasks: arr })
    return
  }

  /* GET /api/find/preview?url= —— 前端据此决定弹 iframe（B站）还是 <video>（直连取流） */
  if (path0 === '/api/find/preview') {
    const url = String(u.searchParams.get('url') || '').trim()
    if (!/^https?:\/\//i.test(url)) {
      sendJson(res, 400, { ok: false, error: '给一个 http/https 开头的链接' })
      return
    }
    try {
      const bvid = await extractBvid(url)
      if (bvid) {
        /* 不要再用 player.bilibili.com 的 iframe：大量视频禁止站外播放，
         * 嵌进去只会显示「非常抱歉，本视频可能由于以下原因导致无法正常播放」。
         * 改走本地取流代理用 <video> 播，顺带带上登录 cookie。
         * embedUrl 仍然返回，前端播不动时可以退回 iframe 兜底。
         */
        const embedUrl =
          'https://player.bilibili.com/player.html?bvid=' +
          bvid +
          '&page=1&autoplay=0&danmaku=0&high_quality=1'
        sendJson(res, 200, {
          ok: true,
          kind: 'direct',
          embedUrl,
          streamUrl: '/api/find/stream?url=' + encodeURIComponent(url),
          title: '',
          note: '走本地代理播放',
        })
        return
      }
      // 非 B 站：交给 /stream 取流，这里不验证直链是否真的能拉（别拖慢弹层）
      sendJson(res, 200, {
        ok: true,
        kind: 'direct',
        embedUrl: '',
        streamUrl: '/api/find/stream?url=' + encodeURIComponent(url),
        note: '直连播放',
      })
    } catch (e) {
      sendJson(res, 200, {
        ok: false,
        kind: 'none',
        error: '这个链接没法预览：' + String((e && e.message) || e),
        canDownload: true,
      })
    }
    return
  }

  /* GET /api/find/stream?url= —— 视频流代理，支持 Range/206；B站走iframe不走这里 */
  if (path0 === '/api/find/stream') {
    const url = String(u.searchParams.get('url') || '').trim()
    if (!/^https?:\/\//i.test(url)) {
      sendJson(res, 400, { ok: false, error: '给一个 http/https 开头的链接' })
      return
    }

    /* B站必须走双轨合成：
     * - 单拿 -g 的第一行只有画面没有声音（DASH 音频是另一条流）
     * - iframe 播放器又会被「禁止站外播放」挡掉，就是用户看到的「非常抱歉」
     * 所以合成本地 mp4 再按普通文件给 Range，能看能听也能拖进度。
     */
    if (/bilibili\.com/i.test(url)) {
      try {
        const file = await buildPreviewMp4(url, C.ffmpeg || process.env.FFMPEG || 'ffmpeg')
        serveLocalFile(req, res, file)
      } catch (e) {
        sendJson(res, 502, { ok: false, error: '预览生成失败：' + String((e && e.message) || e) })
      }
      return
    }

    const runOnceStream = async (useDirect) => {
      const d = useDirect ? { ok: true, direct: useDirect } : await getDirect(url)
      if (!d.ok) return { code: 502, error: '取不到可播放地址：' + (d.error || '未知') }
      const direct = d.direct
      const lib = direct.startsWith('https:') ? https : http
      const du = new URL(direct)
      const headers = {
        'User-Agent': UA,
        Referer: refForUrl(url),
      }
      if (req.headers.range) headers.Range = req.headers.range
      // 拉一次上游。resolve 值：'ok'=已 pipe/HEAD 完；'retry'=403/410 要重取一次直链；'done'=出错/超时已回写
      const result = await new Promise((resolve) => {
        const up = lib.get(
          {
            hostname: du.hostname,
            port: du.port || (du.protocol === 'https:' ? 443 : 80),
            path: du.pathname + du.search,
            method: req.method === 'HEAD' ? 'HEAD' : 'GET',
            headers,
            timeout: 20000,
          },
          (upr) => {
            if (upr.statusCode === 403 || upr.statusCode === 410) {
              DIRECT_CACHE.delete(url)
              upr.resume()
              resolve('retry')
              return
            }
            const isHead = req.method === 'HEAD'
            const ctype = (upr.headers['content-type'] || '').toLowerCase()
            const outCtype =
              ctype.startsWith('video/') || ctype.startsWith('audio/') ? upr.headers['content-type'] : 'video/mp4'
            const head = {
              'Content-Type': outCtype,
              'Accept-Ranges': 'bytes',
              'Access-Control-Allow-Origin': '*',
            }
            if (upr.statusCode === 206) {
              // 206 透传；Content-Range 上游没有就按 Range 自己算
              if (upr.headers['content-range']) head['Content-Range'] = upr.headers['content-range']
              else if (req.headers.range) {
                const rm = String(req.headers.range).match(/bytes=(\d+)-(\d*)/i)
                if (rm) {
                  const total = upr.headers['content-length'] ? Number(upr.headers['content-length']) : '*'
                  head['Content-Range'] = 'bytes ' + rm[1] + '-' + (rm[2] || total) + '/' + total
                }
              }
            }
            if (upr.headers['content-length']) head['Content-Length'] = upr.headers['content-length']
            res.writeHead(upr.statusCode || 200, head)
            if (isHead) {
              upr.resume()
              res.end()
              resolve('ok')
            } else {
              upr.pipe(res)
            }
            upr.on('end', () => {
              try {
                res.end()
              } catch (e) {
                /* ignore */
              }
              resolve('ok')
            })
          }
        )
        up.on('timeout', () => {
          up.destroy()
          if (!res.writableEnded) {
            res.writeHead(504)
            res.end('')
          }
          resolve('done')
        })
        up.on('error', (e) => {
          if (!res.writableEnded) {
            res.writeHead(502)
            res.end('')
          }
          resolve()
        })
        // 客户端断开：别把上游连接挂着
        req.on('close', () => {
          try {
            up.destroy()
          } catch (e2) {
            /* ignore */
          }
        })
      })
      // result: 'ok' 已回写；'retry' 是 403/410 需要重取一次直链；'done' 出错/超时已回写
      if (result !== 'retry') return null
      const d2 = await getDirect(url)
      if (d2.ok) {
        // 重取一次再拉，只重试一次避免死循环
        const out2 = await runOnceStream(d2.direct)
        return out2
      }
      return { code: 502, error: '直链已过期，重取也失败：' + (d2.error || '未知') }
    }

    ;(async () => {
      const out = await runOnceStream(null)
      if (out) {
        // out = { code, error }：直链取不到 / 403-410重取也失败
        sendJson(res, out.code, { ok: false, error: out.error })
        return
      }
      // out === null 表示已 pipe/HEAD 完成（或上游出错已回写）
    })()
    return
  }

  sendJson(res, 404, { ok: false, error: '没有这个接口：' + path0 })
}

module.exports = { route, ytdlp }
