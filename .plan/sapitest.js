// 验证 Node 子进程能否驱动系统语音合成出真 wav
const { spawn } = require('child_process')
const fs = require('fs')

const out = 'C:/Users/Administrator/Desktop/视频剪影解说/voice/sapi_test.wav'
const winOut = out.replace(/\//g, '\\')

const ps = [
  'Add-Type -AssemblyName System.Speech',
  '$s = New-Object System.Speech.Synthesis.SpeechSynthesizer',
  `$s.SetOutputToWaveFile("${winOut}")`,
  '$s.Rate = 0',
  '$s.Volume = 100',
  '$s.SelectVoice("Microsoft Huihui Desktop")',
  '$s.Speak("这是系统语音的测试，能听到就说明配音这条路是通的。")',
  '$s.Dispose()',
  'Write-Output "DONE"',
].join('\n')

const b64 = Buffer.from(ps, 'utf16le').toString('base64')
const ps1 = spawn('powershell', ['-NoProfile', '-NonInteractive', '-EncodedCommand', b64])
let so = ''
let se = ''
ps1.stdout.on('data', (d) => (so += d))
ps1.stderr.on('data', (d) => (se += d))
ps1.on('close', (c) => {
  console.log('exit', c, '| out=', so.trim().slice(0, 80), '| err=', se.trim().slice(0, 200))
  try {
    console.log('wav bytes', fs.statSync(out).size)
  } catch (e) {
    console.log('no wav')
  }
})
