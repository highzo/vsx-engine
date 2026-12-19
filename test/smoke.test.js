'use strict';
/* 视频剪影解说引擎离线冒烟测试：真起一次 server.js，验证 /api/health。
 * 不合成视频、不下载素材、不需要 ffmpeg —— 那些是集成测试，CI 只守启动底线。 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');
const { spawn } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');

function freePort() {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.on('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const p = probe.address().port;
      probe.close(() => resolve(p));
    });
  });
}

function getJson(port, pathname) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: pathname }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(body) }); }
        catch (e) { reject(new Error('bad JSON: ' + body.slice(0, 120))); }
      });
    });
    req.on('error', reject);
    req.setTimeout(5000, () => req.destroy(new Error('request timeout')));
  });
}

async function waitForHealth(port, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    try { return await getJson(port, '/api/health'); }
    catch (e) { last = e; await new Promise((r) => setTimeout(r, 200)); }
  }
  throw new Error('health endpoint never came up: ' + (last && last.message));
}

test('package declares the websocket runtime', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.dependencies && pkg.dependencies.ws, 'ws dependency must be declared');
});

test('engine starts and /api/health responds', async () => {
  const port = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
    cwd: ROOT,
    env: Object.assign({}, process.env, { PORT: String(port), VSX_HOST: '127.0.0.1' }),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d.toString(); });
  child.stderr.on('data', (d) => { logs += d.toString(); });

  try {
    const r = await waitForHealth(port, 20000);
    assert.equal(r.status, 200);
    assert.equal(r.json.ok, true, 'health must report ok; logs: ' + logs.slice(-500));
    assert.equal(typeof r.json.version, 'string');
    assert.ok(r.json.version.length > 0, 'version must not be empty');
    assert.equal(r.json.port, port, 'health must report the bound port');
  } finally {
    child.kill('SIGTERM');
    // 给进程一点时间退出，避免冒烟测试留下孤儿进程占端口。
    await new Promise((r) => setTimeout(r, 100));
  }
});
