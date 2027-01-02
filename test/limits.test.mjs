/* P2 的两道兜底：按渠道限并发（一个慢渠道不许吃满全局槽位）与上下文/max_tokens 兜底
   （超窗提前挡下、max_tokens 夹到剩余、上游的超窗错误翻成人话）。全部走本地假 relay，不联网。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { createGateway } from '../gateway.mjs'
import { startStubRelay } from './stub-relay.mjs'

const MASTER = 'limits-master-key'
const stub = await startStubRelay()
const open = (extra) => createGateway({
  upstreamBase: 'http://127.0.0.1:' + stub.port,
  upstreamKey: () => 'relay-secret',
  getKey: () => '',
  keys: () => [],
  maxConcurrent: 16,
  log: () => {},
  ...extra,
})
/* window 1000：够小，几句话就能撑破，也让 max_tokens 夹取值好断言。 */
const guarded = open({ perChannelConcurrent: 1, channelWaitMs: 250, contextWindow: (model) => (String(model).startsWith('stub:') ? 1000 : 0) })
/* 没有 context.json 的老装机：网关不知道窗口，但仍要能翻译上游的超窗错误。 */
const blind = open({})
await guarded.start({ host: '127.0.0.1', port: 0 })
await blind.start({ host: '127.0.0.1', port: 0 })
guarded.setKey(MASTER)
blind.setKey(MASTER)
guarded.setEnabled(true)
blind.setEnabled(true)
const baseOf = (gw) => 'http://127.0.0.1:' + gw.state.port

test.after(async () => {
  await guarded.stop()
  await blind.stop()
  await stub.close()
})

function send(base, path, body, headers = {}) {
  const payload = JSON.stringify(body)
  const head = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: 'Bearer ' + MASTER, ...headers }
  return new Promise((resolve, reject) => {
    const call = httpRequest(base + path, { method: 'POST', headers: head }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { json = null }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    call.on('error', reject)
    call.write(payload)
    call.end()
  })
}
const chat = (base, model, extra = {}) => send(base, '/v1/chat/completions', { model, stream: false, messages: [{ role: 'user', content: 'hi' }], ...extra })
/* 假 relay 只在流式时才真的慢，所以「占住槽位」必须用流式请求。 */
const slowChat = (base, model) => send(base, '/v1/chat/completions', { model, stream: true, messages: [{ role: 'user', content: 'hi' }] })
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const filler = (n) => 'x'.repeat(n)

test('渠道级并发：同一渠道第二个请求被 429 channel_busy，并给 retry-after', async () => {
  const base = baseOf(guarded)
  const first = slowChat(base, 'stub:slow')
  await sleep(150)
  const second = await slowChat(base, 'stub:slow')
  assert.equal(second.status, 429)
  assert.equal(second.json.error.type, 'channel_busy')
  assert.match(second.json.error.message, /stub/)
  assert.equal(second.headers['retry-after'], '2')
  const done = await first
  assert.equal(done.status, 200, '占着槽位的那一个必须正常完成')
  /* 流式下每个字一帧，正文里留不下连续的「慢慢地回答」，只看它确实逐字回来了。 */
  assert.match(done.text, /"content":"慢"/)
  assert.match(done.text, /"content":"答"/)
})

test('渠道之间互不牵连：慢渠道占满自己槽位时别的渠道照常通过', async () => {
  const base = baseOf(guarded)
  const slow = slowChat(base, 'stub:slow')
  await sleep(150)
  /* 换一个渠道前缀：stub:slow 与 stub:chat 同属 stub 渠道，只有别的渠道才谈得上「不牵连」。 */
  const other = await chat(base, 'other:chat')
  assert.equal(other.status, 200)
  assert.equal(other.json.choices[0].message.content, '契约测试通过')
  assert.equal((await slow).status, 200)
})

test('槽位在请求结束后归还：第三个请求仍能进去', async () => {
  const base = baseOf(guarded)
  assert.equal((await slowChat(base, 'stub:slow')).status, 200)
  assert.equal((await slowChat(base, 'stub:slow')).status, 200)
  assert.equal(guarded.limits().channels.stub ?? 0, 0, '跑完之后不该再有占用')
})

test('入参超窗：提前挡下并说清是多少 tokens 对多少的窗口', async () => {
  const r = await chat(baseOf(guarded), 'stub:chat', { messages: [{ role: 'user', content: filler(8000) }] })
  assert.equal(r.status, 400)
  assert.match(r.json.error.message, /does not fit the .*context window/i)
  assert.match(r.json.error.message, /1000-token/)
  assert.match(r.json.error.message, /stub:chat/)
})

test('max_tokens 超预算：夹到剩余窗口并打 x-xiom-max-tokens-clamped', async () => {
  const r = await chat(baseOf(guarded), 'stub:chat', { messages: [{ role: 'user', content: filler(1600) }], max_tokens: 4000 })
  assert.equal(r.status, 200)
  const clamped = Number(r.headers['x-xiom-max-tokens-clamped'])
  assert.ok(Number.isFinite(clamped), '必须带上限幅响应头')
  assert.ok(clamped >= 256 && clamped < 1000, '夹到 256..1000 之间，实际 ' + clamped)
})

test('不超窗但也没超预算时不做任何改动', async () => {
  const r = await chat(baseOf(guarded), 'stub:chat', { max_tokens: 100 })
  assert.equal(r.status, 200)
  assert.equal(r.headers['x-xiom-max-tokens-clamped'], undefined)
})

test('Anthropic 入口同样享受超窗兜底，且用 anthropic 信封', async () => {
  const r = await send(baseOf(guarded), '/v1/messages', { model: 'stub:chat', max_tokens: 64, messages: [{ role: 'user', content: filler(8000) }] }, { 'x-api-key': MASTER, 'anthropic-version': '2023-06-01' })
  assert.equal(r.status, 400)
  assert.equal(r.json.type, 'error')
  assert.match(r.json.error.message, /context window/i)
})

test('上游的超窗错误被翻成人话，原文保留', async () => {
  const r = await chat(baseOf(blind), 'stub:toolong')
  assert.equal(r.status, 400)
  assert.match(r.json.error.message, /does not fit the context window/i)
  assert.match(r.json.error.message, /maximum context length is 8192/i, '原文必须留着，否则用户没法判断是谁的锅')
})

test('不认识的错误照原样透传，不被瞎改写', async () => {
  const r = await chat(baseOf(blind), 'stub:missing')
  assert.equal(r.status, 400)
  /* 上游把错误套成两层 JSON，网关只剥一层（原样保留），所以断言正文而不是某个字段。 */
  assert.doesNotMatch(r.text, /context window/i)
  assert.match(r.text, /service info not found/)
})

test('/health 报出每渠道并发、在跑数与窗口来源', async () => {
  /* 详细 /health 现在要持有网关密钥；无密钥只回 { ok: true }。 */
  const auth = { headers: { authorization: 'Bearer ' + MASTER } }
  const answer = await fetch(baseOf(guarded) + '/health', auth).then((r) => r.json())
  assert.equal(answer.channelLimits.perChannel, 1)
  assert.deepEqual(answer.channelLimits.inFlight, {})
  assert.equal(answer.contextWindows, 'configured (context.json)')
  assert.equal(guarded.limits().perChannel, 1)
  const plain = await fetch(baseOf(blind) + '/health', auth).then((r) => r.json())
  assert.equal(plain.contextWindows, 'unknown')
  /* 主机说窗口表不存在时，/health 不许吹成「已配置」。 */
  const honest = open({ contextWindow: () => 1000, contextSource: () => 'none' })
  await honest.start({ host: '127.0.0.1', port: 0 })
  honest.setKey(MASTER)
  const said = await fetch(baseOf(honest) + '/health', auth).then((r) => r.json())
  assert.equal(said.contextWindows, 'unknown')
  await honest.stop()
})

test('perChannel=0 等于关掉这一层（老装机行为不变）', async () => {
  guarded.setLimits({ perChannel: 0 })
  const base = baseOf(guarded)
  const first = slowChat(base, 'stub:slow')
  await sleep(150)
  const second = await slowChat(base, 'stub:slow')
  assert.equal(second.status, 200, '关掉之后第二个也该进得去')
  await first
  assert.equal(guarded.setLimits({ perChannel: 1 }).perChannel, 1)
})