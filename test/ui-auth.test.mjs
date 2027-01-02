/* 本机 UI 控制面（/xiom/*）的统一闸门。
 * 这里盯的是那次事故的根因：令牌检查写在每个 handler 里，于是 11 个路由漏掉了，
 * 任意网页都能用一条跨站简单 POST 调 POST /xiom/gateway 换掉网关主密钥。
 * 规则搬进 ui-auth.mjs 后由 main.mjs 的 registerRoute 统一套上，本文件同时验证
 * 「闸门本身对」和「main.mjs 里没有绕过闸门的 /xiom/* 注册」。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

import { createUiGuard, installUiGuard, sameSecret, PUBLIC_UI_PATHS } from '../ui-auth.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const TOKEN = 'a'.repeat(32)
const ORIGIN = 'http://127.0.0.1:8325'

/* Node's fetch forbids overriding Host, so HTTP-level tests use node:http directly. */
const request = (port, { method = 'GET', path = '/', headers = {}, body = '' } = {}) => new Promise((resolve, reject) => {
  const r = httpRequest({ host: '127.0.0.1', port, path, method, headers }, (res) => {
    const chunks = []
    res.on('data', (c) => chunks.push(c))
    res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8') }))
  })
  r.on('error', reject)
  if (body !== '') r.write(body)
  r.end()
})

test('sameSecret：只在完全相等时为真，且 accepts 非字符串输入而不抛', () => {
  assert.equal(sameSecret(TOKEN, TOKEN), true)
  assert.equal(sameSecret('a'.repeat(31), TOKEN), false)
  assert.equal(sameSecret('b'.repeat(32), TOKEN), false)
  assert.equal(sameSecret('', TOKEN), false)
  assert.equal(sameSecret(undefined, TOKEN), false)
  assert.equal(sameSecret(TOKEN, ''), false)          // 服务器没有令牌时不放行
  assert.equal(sameSecret(TOKEN, undefined), false)
})

test('闸门：受保护路由不带令牌一律 403，带对令牌才放行', () => {
  const guard = createUiGuard({ token: TOKEN, origin: ORIGIN })
  const req = (headers) => ({ headers: { host: '127.0.0.1:8325', ...headers } })
  const denied = guard.check(req({}), '/xiom/gateway')
  assert.equal(denied.status, 403)
  assert.match(denied.error, /UI token/)
  assert.equal(guard.check(req({ 'x-xiom-ui': 'wrong' }), '/xiom/gateway').status, 403)
  assert.equal(guard.check(req({ 'x-xiom-ui': TOKEN }), '/xiom/gateway'), null)
})

test('闸门：公开路由不要令牌，但 Host / Origin 仍然要过', () => {
  const guard = createUiGuard({ token: TOKEN, origin: ORIGIN })
  assert.deepEqual([...PUBLIC_UI_PATHS].sort(), ['/xiom/about', '/xiom/info'])
  for (const path of PUBLIC_UI_PATHS) {
    assert.equal(guard.check({ headers: { host: '127.0.0.1:8325' } }, path), null, path)
    assert.equal(guard.check({ headers: { host: 'evil.example:8325' } }, path).status, 403, path + ' host')
    assert.equal(guard.check({ headers: { host: '127.0.0.1:8325', origin: 'http://evil.example' } }, path).status, 403, path + ' origin')
  }
  // 公开的是精确路径，不能拿前缀糊弄。
  assert.equal(guard.check({ headers: { host: '127.0.0.1:8325' } }, '/xiom/about/../gateway').status, 403)
})

test('闸门：Host 白名单挡住 DNS 重绑定，Origin 挡住别的网页', () => {
  const guard = createUiGuard({ token: TOKEN, origin: ORIGIN })
  const token = { 'x-xiom-ui': TOKEN }
  // 本机正常访问：127.0.0.1 / localhost / ::1 同一端口。
  for (const host of ['127.0.0.1:8325', 'localhost:8325', '[::1]:8325']) {
    assert.equal(guard.check({ headers: { host, ...token } }, '/xiom/gateway'), null, host)
  }
  // Host 是攻击者域名（DNS 重绑定）或端口不对。
  for (const host of ['evil.example:8325', '127.0.0.1:9999', '127.0.0.1', '']) {
    assert.equal(guard.check({ headers: { host, ...token } }, '/xiom/gateway').status, 403, host)
  }
  assert.equal(guard.check({ headers: { ...token } }, '/xiom/gateway').status, 403, 'missing host')
  // 别的网页的 Origin（含不透明的 'null'）即使带着令牌也拒绝。
  assert.equal(guard.check({ headers: { host: '127.0.0.1:8325', origin: 'http://evil.example', ...token } }, '/xiom/gateway').status, 403)
  assert.equal(guard.check({ headers: { host: '127.0.0.1:8325', origin: 'null', ...token } }, '/xiom/gateway').status, 403)
  // 同源（页面自己）与无 Origin（curl / 本机脚本）放行。
  assert.equal(guard.check({ headers: { host: '127.0.0.1:8325', origin: 'http://127.0.0.1:8325', ...token } }, '/xiom/gateway'), null)
  assert.equal(guard.check({ headers: { host: '127.0.0.1:8325', origin: 'http://localhost:8325', ...token } }, '/xiom/gateway'), null)
})

test('HTTP 层：一条跨站简单 POST（text/plain、无令牌）拿到 403，控制面不会被执行', async () => {
  let guard = null
  let ran = 0
  const server = createServer((req, res) => {
    const path = new URL(req.url ?? '/', 'http://x').pathname
    const denied = guard.check(req, path)
    if (denied !== null) { res.writeHead(denied.status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: denied.error })); return }
    ran += 1
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"ok":true}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  guard = createUiGuard({ token: TOKEN, origin: 'http://127.0.0.1:' + port })
  try {
    // 攻击者页面的简单请求：body 是合法 JSON，但 content-type 是 text/plain，没有 x-xiom-ui。
    const attack = await request(port, {
      method: 'POST', path: '/xiom/gateway',
      headers: { host: '127.0.0.1:' + port, origin: 'http://evil.example', 'content-type': 'text/plain' },
      body: JSON.stringify({ key: 'attacker-key' }),
    })
    assert.equal(attack.status, 403)
    assert.equal(JSON.parse(attack.text).error, 'unexpected Origin')
    assert.equal(ran, 0, 'handler must not run for the attack request')

    // 没有 Origin、也没有令牌（curl 式探测）同样进不去。
    const probe = await request(port, { method: 'POST', path: '/xiom/gateway', headers: { host: '127.0.0.1:' + port }, body: '{}' })
    assert.equal(probe.status, 403)
    assert.equal(ran, 0)

    // 页面自己的请求（同源 + 令牌）正常通过。
    const ok = await request(port, {
      method: 'POST', path: '/xiom/gateway',
      headers: { host: '127.0.0.1:' + port, origin: 'http://127.0.0.1:' + port, 'x-xiom-ui': TOKEN, 'content-type': 'application/json' },
      body: '{}',
    })
    assert.equal(ok.status, 200)
    assert.equal(ran, 1)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test('installUiGuard：只拦 /xiom/*，其余路由原样注册，且新路由自动受保护', () => {
  const guard = createUiGuard({ token: TOKEN, origin: ORIGIN })
  const table = new Map()
  const ws = { register(route) { table.set(route.path, route); return () => table.delete(route.path) } }
  installUiGuard(ws, guard)

  // 静态资源不走闸门：没有令牌、Host 也不在白名单里，仍直接交给 handler。
  let staticHits = 0
  ws.register({ kind: 'exact', path: '/app.js', handler: () => { staticHits += 1 } })
  assert.equal(table.get('/app.js').handler({ headers: { host: 'evil.example' } }, {}), undefined)
  assert.equal(staticHits, 1)

  // 任何 /xiom/* 路由（包含以后新加的）都被套上闸门。
  let ran = 0
  ws.register({ kind: 'exact', path: '/xiom/future-route', handler: () => { ran += 1; return 'handled' } })
  const call = (headers) => {
    const res = { statusCode: 200, headers: {}, body: '', setHeader(k, v) { this.headers[k] = v }, end(b) { this.body = b ?? '' } }
    const out = table.get('/xiom/future-route').handler({ headers }, res)
    return { out, res }
  }
  const denied = call({ host: '127.0.0.1:8325' })
  assert.equal(denied.res.statusCode, 403)
  assert.match(JSON.parse(denied.res.body).error, /UI token/)
  assert.equal(ran, 0)
  const ok = call({ host: '127.0.0.1:8325', 'x-xiom-ui': TOKEN })
  assert.equal(ok.out, 'handled')
  assert.equal(ran, 1)
})

test('main.mjs 在第一个 ws.register 之前装好闸门，且审查过的 /xiom/* 路由都还经由 ws.register', () => {
  const source = readFileSync(join(ROOT, 'main.mjs'), 'utf8')
  const installed = source.indexOf('installUiGuard(ws, createUiGuard(')
  const firstRoute = source.indexOf('ws.register(')
  assert.ok(installed > 0, 'main.mjs must call installUiGuard(ws, createUiGuard(...))')
  assert.ok(firstRoute > installed, 'installUiGuard must run before the first ws.register(...)')
  /* 闸门包住的是 ws.register 本身，所以经过 ws.register 的每条路由都受保护；这里只确认路由没有
     改走 registerFallback / registerUpgrade 这类不经 ws.register 的出口。 */
  assert.equal(/registerFallback\(|registerUpgrade\(/.test(source), false, 'a route outside ws.register would skip the ui-auth gate')
  const total = (source.match(/path: '\/xiom\//g) ?? []).length
  assert.ok(total >= 24, 'expected at least the 24 reviewed routes, saw ' + total)
})

test('renderer 里每个受保护的 /xiom 请求都带了 UI 令牌', () => {
  const source = readFileSync(join(ROOT, 'renderer', 'app.js'), 'utf8')
  const lines = source.split('\n')
  const misses = []
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/fetch\('\/xiom\/([^'?]+)/)
    if (m === null) continue
    const path = '/xiom/' + m[1]
    if (PUBLIC_UI_PATHS.includes(path)) continue
    // 调用可能跨两行（fetch('/xiom/caption', {\n  headers: ... }），窗口内查令牌头。
    const window = lines.slice(i, i + 4).join('\n')
    if (!/uiHeaders\(\)|'x-xiom-ui'/.test(window)) misses.push((i + 1) + ': ' + lines[i].trim())
  }
  assert.deepEqual(misses, [], 'fetches missing uiHeaders():\n' + misses.join('\n'))
})
