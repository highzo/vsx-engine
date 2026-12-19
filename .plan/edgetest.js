// 单独验证 edge-tts 的 websocket 协议能不能出真音频
const WebSocket = require('C:/Users/Administrator/Desktop/视频剪影解说/node_modules/ws')
const crypto = require('crypto')
const fs = require('fs')

const TRUSTED = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'

function secMsGec() {
  const WIN_EPOCH = 11644473600n
  let ticks = BigInt(Math.floor(Date.now() / 1000)) + WIN_EPOCH
  ticks = (ticks * 10000000n) / 1n // 秒 → 100ns
  const interval = 300n * 10000000n // 5 分钟
  ticks = ticks - (ticks % interval)
  const s = ticks.toString() + TRUSTED
  return crypto.createHash('sha256').update(s, 'ascii').digest('hex').toUpperCase()
}

function uuid() {
  return crypto.randomUUID().replace(/-/g, '')
}

const text = '这是在线音色的测试，能听到就说明能用。'
const voice = 'zh-CN-XiaoxiaoNeural'
const connId = uuid()
const url =
  'wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1' +
  `?TrustedClientToken=${TRUSTED}&Sec-MS-GEC=${secMsGec()}&Sec-MS-GEC-Version=1-130.0.2849.68&ConnectionId=${connId}`

const ws = new WebSocket(url, {
  headers: {
    Pragma: 'no-cache',
    'Cache-Control': 'no-cache',
    Origin: 'chrome-extension://jdiccldimpdaibmpdkjnbmckianbfold',
    'Accept-Encoding': 'gzip, deflate, br',
    'Accept-Language': 'en-US,en;q=0.9',
    'User-Agent':
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36 Edg/130.0.0.0',
  },
})

const chunks = []
let done = false

const timer = setTimeout(() => {
  if (!done) {
    console.log('TIMEOUT, chunks=', chunks.length)
    process.exit(1)
  }
}, 25000)

ws.on('open', () => {
  const ts = new Date().toUTCString()
  ws.send(
    `X-Timestamp:${ts}\r\nContent-Type:application/json; charset=utf-8\r\nPath:speech.config\r\n\r\n` +
      JSON.stringify({
        context: {
          synthesis: {
            audio: {
              metadataoptions: { sentenceBoundaryEnabled: 'false', wordBoundaryEnabled: 'false' },
              outputFormat: 'audio-24khz-48kbitrate-mono-mp3',
            },
          },
        },
      })
  )
  const ssml =
    `<speak version='1.0' xmlns='http://www.w3.org/2001/10/synthesis' xml:lang='zh-CN'>` +
    `<voice name='${voice}'><prosody pitch='+0Hz' rate='+0%' volume='+0%'>${text}</prosody></voice></speak>`
  ws.send(
    `X-RequestId:${uuid()}\r\nContent-Type:application/ssml+xml\r\nX-Timestamp:${ts}\r\nPath:ssml\r\n\r\n${ssml}`
  )
})

ws.on('message', (data, isBinary) => {
  if (isBinary) {
    const buf = Buffer.from(data)
    const headerLen = buf.readUInt16BE(0)
    const header = buf.slice(2, 2 + headerLen).toString('utf8')
    if (header.includes('Path:audio')) chunks.push(buf.slice(2 + headerLen))
  } else {
    const s = data.toString()
    if (s.includes('Path:turn.end')) {
      done = true
      clearTimeout(timer)
      const mp3 = Buffer.concat(chunks)
      fs.writeFileSync('C:/Users/Administrator/Desktop/视频剪影解说/voice/edge_test.mp3', mp3)
      console.log('OK bytes=', mp3.length)
      ws.close()
      process.exit(0)
    }
  }
})

ws.on('error', (e) => {
  console.log('WS ERROR', String(e && e.message))
  process.exit(1)
})
ws.on('close', (code, reason) => {
  if (!done) console.log('CLOSED', code, String(reason || ''))
})
