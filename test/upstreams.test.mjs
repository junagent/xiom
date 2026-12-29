import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUpstreams, normaliseBase } from '../upstreams.mjs'

/* A stand-in for any OpenAI-compatible endpoint: /v1/models lists two models, /v1/chat/completions
   echoes the model it was asked for, so we can prove the alias was stripped before forwarding. */
const startMock = async ({ onModels = null } = {}) => {
  const seen = []
  const server = createServer((req, res) => {
    if (req.url.startsWith('/v1/models')) {
      if (typeof onModels === 'function') return onModels(req, res)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-small' }, { id: 'mock-large' }] }))
      return
    }
    if (req.url.startsWith('/v1/chat/completions')) {
      let body = ''
      req.on('data', (c) => { body += c })
      req.on('end', () => {
        const parsed = JSON.parse(body === '' ? '{}' : body)
        seen.push({ model: parsed.model, auth: req.headers.authorization ?? '' })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong:' + parsed.model } }] }))
      })
      return
    }
    res.writeHead(404)
    res.end('{}')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return { port, seen, close: () => new Promise((r) => server.close(r)) }
}

const makeStore = (file) => createUpstreams({
  file,
  seal: (plain) => Buffer.from(plain, 'utf8').toString('base64'),
  unseal: (b64) => Buffer.from(b64, 'base64').toString('utf8'),
  log: () => {},
})

test('地址规范化：去尾斜杠与 /v1，拒绝非 http(s)', () => {
  assert.equal(normaliseBase('https://api.openai.com/v1/'), 'https://api.openai.com')
  assert.equal(normaliseBase('  http://127.0.0.1:1234/v1  '), 'http://127.0.0.1:1234')
  assert.equal(normaliseBase('http://host:8080/proxy'), 'http://host:8080/proxy')
  assert.equal(normaliseBase('ftp://host'), '')
  assert.equal(normaliseBase('not a url'), '')
  assert.equal(normaliseBase(''), '')
})

test('登记：自动读模型、密钥只以密文落盘、别名可解析', async () => {
  const mock = await startMock()
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  const file = join(dir, 'upstreams.json')
  try {
    const store = makeStore(file)
    const entry = await store.add({ name: 'Mock', alias: 'mock', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', key: 'sk-secret' })
    assert.equal(entry.alias, 'mock')
    assert.deepEqual(entry.models, ['mock-small', 'mock-large'])
    assert.equal(entry.hasKey, true)
    assert.equal(entry.lastCheck.ok, true)
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(doc.upstreams.length, 1)
    assert.ok(String(doc.upstreams[0].keyEnc).startsWith('dpapi:v1:'))
    assert.ok(!JSON.stringify(doc).includes('sk-secret'), '密钥明文不能落盘')
    assert.deepEqual(store.resolve('mock/mock-large'), { base: 'http://127.0.0.1:' + mock.port, key: 'sk-secret', model: 'mock-large', alias: 'mock', id: entry.id })
    assert.equal(store.resolve('mock'), null)
    assert.equal(store.resolve('trae:deepseek-v4'), null)
    assert.equal(store.models()[0].id, 'mock/mock-small')
    assert.deepEqual(store.summary(), { total: 1, usable: 1, models: 2 })
  } finally { await mock.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('校验：重复别名、非法别名、非法地址都拒绝且不留下半行', async () => {
  const mock = await startMock()
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  const file = join(dir, 'upstreams.json')
  try {
    const store = makeStore(file)
    await store.add({ alias: 'mock', baseUrl: 'http://127.0.0.1:' + mock.port })
    await assert.rejects(() => store.add({ alias: 'mock', baseUrl: 'http://127.0.0.1:' + mock.port }), /已经用过/)
    await assert.rejects(() => store.add({ alias: 'Bad Alias', baseUrl: 'http://127.0.0.1:' + mock.port }), /别名只能用/)
    await assert.rejects(() => store.add({ alias: 'ok', baseUrl: 'ftp://x' }), /http/)
    assert.equal(store.list().length, 1)
  } finally { await mock.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('连不上也要保住这一行：错误写进 lastCheck，模型列表为空', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  const file = join(dir, 'upstreams.json')
  try {
    const store = makeStore(file)
    const entry = await store.add({ alias: 'dead', baseUrl: 'http://127.0.0.1:1' })
    assert.equal(entry.lastCheck.ok, false)
    assert.ok(String(entry.lastCheck.error).length > 0)
    assert.deepEqual(entry.models, [])
    assert.equal(store.summary().usable, 0)
    const check = await store.check(entry.id)
    assert.equal(check.check.ok, false)
    /* 连不上时不许抛异常：否则面板只会弹「操作失败」，而不是把原因写进这一行 */
    const refreshed = await store.refresh(entry.id)
    assert.equal(refreshed.check.ok, false)
    assert.ok(String(refreshed.check.error).length > 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('停用后不再解析；删除后模型从目录里消失', async () => {
  const mock = await startMock()
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  const file = join(dir, 'upstreams.json')
  try {
    const store = makeStore(file)
    const entry = await store.add({ alias: 'mock', baseUrl: 'http://127.0.0.1:' + mock.port })
    store.setEnabled(entry.id, false)
    assert.equal(store.resolve('mock/mock-small'), null)
    assert.equal(store.models().length, 0)
    store.setEnabled(entry.id, true)
    assert.equal(store.models().length, 2)
    store.remove(entry.id)
    assert.equal(store.list().length, 0)
    assert.deepEqual(store.summary(), { total: 0, usable: 0, models: 0 })
  } finally { await mock.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('跨重启保留：新实例从磁盘读回别名、模型与密钥', async () => {
  const mock = await startMock()
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  const file = join(dir, 'upstreams.json')
  try {
    const first = makeStore(file)
    await first.add({ alias: 'mock', baseUrl: 'http://127.0.0.1:' + mock.port, key: 'sk-1' })
    const second = makeStore(file)
    const list = second.list()
    assert.equal(list.length, 1)
    assert.equal(list[0].models.length, 2)
    assert.equal(list[0].hasKey, true)
    assert.equal(second.resolve('mock/mock-small').key, 'sk-1')
  } finally { await mock.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('定时刷新只动「从端点读回来的」清单，手填的模型名一个不动', async () => {
  const mock = await startMock()
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  const file = join(dir, 'upstreams.json')
  try {
    const store = makeStore(file)
    const discovered = await store.add({ name: 'Discovered', alias: 'auto1', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1' })
    const manual = await store.add({ name: 'Manual', alias: 'hand', baseUrl: 'http://127.0.0.1:' + mock.port + '/v1', models: ['hand-picked-model'] })
    assert.equal(discovered.modelsSource, 'discovered')
    assert.equal(manual.modelsSource, 'manual')
    assert.equal(manual.lastCheck === null || manual.lastCheck.at === undefined, false)
    const before = await store.refreshStale({ maxAgeMs: 0 })
    assert.equal(before.checked, 1, '只有自动读回来的那一条该重读')
    const after = store.list()
    assert.deepEqual(after.find((u) => u.alias === 'auto1').models, ['mock-small', 'mock-large'])
    assert.deepEqual(after.find((u) => u.alias === 'hand').models, ['hand-picked-model'], '手填清单不能被端点覆盖')
    /* 刚刷过再叫一次，不到期就不做任何请求。 */
    const second = await store.refreshStale({ maxAgeMs: 10 * 60 * 1000 })
    assert.equal(second.checked, 0)
    /* 用户手动点「刷新模型」等于同意跟随端点。 */
    await store.refresh(manual.id)
    assert.deepEqual(store.list().find((u) => u.alias === 'hand').models, ['mock-small', 'mock-large'])
    assert.equal(store.list().find((u) => u.alias === 'hand').modelsSource, 'discovered')
  } finally {
    await mock.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('模型发现跟随同源游标分页，合并所有页并保留鉴权头', async () => {
  const requests = []
  const mock = await startMock({ onModels: (req, res) => {
    requests.push({ url: req.url, auth: req.headers.authorization ?? '' })
    const after = new URL(req.url, 'http://mock').searchParams.get('after')
    const payload = after === null
      ? { data: [{ id: 'page-one' }], has_more: true, last_id: 'page-one' }
      : { data: [{ id: 'page-two' }], has_more: false, last_id: 'page-two' }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify(payload))
  } })
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  try {
    const store = makeStore(join(dir, 'upstreams.json'))
    const entry = await store.add({ alias: 'pages', baseUrl: 'http://127.0.0.1:' + mock.port, key: 'page-key' })
    assert.deepEqual(entry.models, ['page-one', 'page-two'])
    assert.equal(requests.length, 2)
    assert.equal(requests[1].url, '/v1/models?after=page-one')
    assert.deepEqual(requests.map((row) => row.auth), ['Bearer page-key', 'Bearer page-key'])
  } finally { await mock.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('空模型响应标为发现失败但保留 last-known-good 清单', async () => {
  let empty = false
  const mock = await startMock({ onModels: (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: empty ? [] : [{ id: 'known-model' }] }))
  } })
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  try {
    const store = makeStore(join(dir, 'upstreams.json'))
    const entry = await store.add({ alias: 'stable', baseUrl: 'http://127.0.0.1:' + mock.port })
    assert.deepEqual(entry.models, ['known-model'])
    empty = true
    const refreshed = await store.refresh(entry.id)
    assert.equal(refreshed.check.ok, false)
    assert.match(refreshed.check.error, /保留上次模型列表/)
    assert.deepEqual(refreshed.upstream.models, ['known-model'])
    assert.equal(refreshed.upstream.modelsSource, 'discovered')
  } finally { await mock.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('手动刷新与 stale sweep 同上游并发时共用一次请求', async () => {
  let calls = 0
  const mock = await startMock({ onModels: (_req, res) => {
    calls += 1
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'single-flight' }] }))
    }, 30)
  } })
  const dir = mkdtempSync(join(tmpdir(), 'xiom-up-'))
  try {
    const store = makeStore(join(dir, 'upstreams.json'))
    const entry = await store.add({ alias: 'flight', baseUrl: 'http://127.0.0.1:' + mock.port })
    calls = 0
    const manual = store.refresh(entry.id)
    const stale = store.refreshStale({ maxAgeMs: 0 })
    const [refreshed, summary] = await Promise.all([manual, stale])
    assert.equal(refreshed.check.ok, true)
    assert.equal(summary.checked, 1)
    assert.equal(calls, 1)
  } finally { await mock.close(); rmSync(dir, { recursive: true, force: true }) }
})
