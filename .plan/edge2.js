const WebSocket = require('C:/Users/Administrator/Desktop/视频剪影解说/node_modules/ws')
const crypto = require('crypto')
const TRUSTED = '6A5AA1D4EAFF4E9FB37E23D68491D6F4'
function gec(){let t=BigInt(Math.floor(Date.now()/1000))+11644473600n;t*=10000000n;const iv=3000000000n;t-=t%iv;return crypto.createHash('sha256').update(String(t)+TRUSTED,'ascii').digest('hex').toUpperCase()}
const base='wss://speech.platform.bing.com/consumer/speech/synthesize/readaloud/edge/v1'
const variants=[
  ['gec-v132', `${base}?TrustedClientToken=${TRUSTED}&Sec-MS-GEC=${gec()}&Sec-MS-GEC-Version=1-132.0.2957.127`],
  ['gec-only', `${base}?TrustedClientToken=${TRUSTED}&Sec-MS-GEC=${gec()}`],
  ['no-gec',   `${base}?TrustedClientToken=${TRUSTED}`],
]
async function tryOne(name,url){
  return new Promise((res)=>{
    const ws=new WebSocket(url,{headers:{Pragma:'no-cache','Cache-Control':'no-cache','User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36 Edg/132.0.0.0'}})
    const t=setTimeout(()=>{console.log(name,'TIMEOUT');try{ws.close()}catch(e){};res()},9000)
    ws.on('open',()=>{console.log(name,'OPEN');clearTimeout(t);try{ws.close()}catch(e){};res()})
    ws.on('error',(e)=>{console.log(name,'ERR',String(e.message).slice(0,80));clearTimeout(t);res()})
  })
}
;(async()=>{for(const [n,u] of variants){await tryOne(n,u)}})()
