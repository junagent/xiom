/**
 * 渠道熔断与非流式看门狗：把「死渠道不让人等」这件事固化成测试。
 *
 * 背景（真实现场）：loomy 的凭据过期 15 天，它的 16 个模型仍出现在 /v1/models 里，
 * 每个请求既不报错也不回字节，旧代码要等满 300s 总超时才放手；而模型级停用是逐个模型
 * 计的，等于让调用方按模型数付出成倍的挂起。这里用一个只有渠道故障的假 relay 固化三件事：
 *   1) 一个渠道在多个模型上硬失败 → 整个渠道路由立刻 503（毫秒级），并带原因与恢复时间；
 *   2) 单个坏模型连败三次不算渠道故障（trae:glm-5.4 就是这种），只停用该模型；
 *   3) 非流式请求不再等到 300s：迟迟没有任何字节 → 504 upstream_slow。
 * 另加两条流式健康记账（此前流式流量对健康表完全不可见）。
 *
 * 环境变量必须在 import gateway.mjs 之前设置：超时常量在模块加载时求值。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startChannelStub, MODELS, callsFor } from './channel-stub.mjs'

process.env.XIOM_GATEWAY_NONSTREAM_MS = '1500'
process.env.XIOM_GATEWAY_CHANNEL_FAILS = '3'
const { createGateway } = await import('../gateway.mjs')
const { createCatalog } = await import('../catalog.mjs')

const KEY = 'channel-master-key'
const stub = await startChannelStub()
/* 一个真的目录：渠道熔断要把受影响模型的冷却写进目录，面板才看得见。 */
const temp = mkdtempSync(join(tmpdir(), 'xiom-channel-'))
const catalog = createCatalog({ file: join(temp, 'catalog.json') })
const gateway = createGateway({
  upstreamBase: 'http://127.0.0.1:' + stub.port,
  upstreamKey: () => 'relay-secret',
  getKey: () => '',
  keys: () => [],
  maxConcurrent: 8,
  catalog,
  log: () => {},
})
await gateway.start({ host: '127.0.0.1', port: 0 })
gateway.setKey(KEY)
const base = 'http://127.0.0.1:' + gateway.state.port

test.after(async () => {
  await gateway.stop()
  await stub.close()
  catalog.close()
  rmSync(temp, { recursive: true, force: true })
})

function send(path, { method = 'GET', body, key = KEY } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body)
  const head = {}
  if (payload !== null) {
    head['content-type'] = 'application/json'
    head['content-length'] = Buffer.byteLength(payload)
  }
  if (key !== null) head.authorization = 'Bearer ' + key
  const startedAt = Date.now()
  return new Promise((resolve, reject) => {
    const call = httpRequest(base + path, { method, headers: head }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { json = null }
        resolve({ status: res.statusCode, text, json, ms: Date.now() - startedAt })
      })
    })
    call.on('error', reject)
    if (payload !== null) call.write(payload)
    call.end()
  })
}

const chat = (model) => send('/v1/chat/completions', { method: 'POST', body: { model, messages: [{ role: 'user', content: 'hi' }] } })
const modelState = async (id) => {
  const list = await send('/v1/models')
  return list.json.data.find((entry) => entry.id === id)?.xiom ?? null
}

test('健康渠道照常回答，并把模型记成 ok', async () => {
  const r = await chat('fine:chat')
  assert.equal(r.status, 200)
  assert.equal(r.json.choices[0].message.content, '好的')
  const xiom = await modelState('fine:chat')
  assert.equal(xiom.state, 'ok')
  assert.equal(xiom.channel, 'fine')
})

test('流式成功也会把模型记成 ok（此前流式流量对健康表完全不可见）', async () => {
  const r = await send('/v1/messages', { method: 'POST', body: { model: 'fine:chat', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] } })
  assert.equal(r.status, 200)
  assert.match(r.text, /event: message_stop/)
  const xiom = await modelState('fine:chat')
  assert.equal(xiom.state, 'ok')
  assert.ok(xiom.lastTtfbMs === null || typeof xiom.lastTtfbMs === 'number')
})

test('一个渠道在两个模型上硬失败后立刻 503，不再逐个模型等超时', async () => {
  const a = await chat('dead:one')
  assert.equal(a.status, 500)
  const b = await chat('dead:one')
  assert.equal(b.status, 500)
  const c = await chat('dead:two')
  assert.equal(c.status, 500)
  /* 三次硬失败跨两个模型 → 渠道关闭。 */
  const closed = await chat('dead:one')
  assert.equal(closed.status, 503)
  assert.equal(closed.json.error.type, 'channel_cooling_down')
  assert.match(closed.json.error.message, /dead channel is out of service/)
  assert.ok(closed.ms < 700, 'a closed channel must answer in milliseconds, took ' + closed.ms + 'ms')
  /* 同一渠道的另一个模型也立刻被拒，不需要自己再撞一次。 */
  const sibling = await chat('dead:two')
  assert.equal(sibling.status, 503)
  assert.equal(sibling.json.error.type, 'channel_cooling_down')
  /* 模型清单与 /health 都要把这件事说出来。 */
  const xiom = await modelState('dead:two')
  assert.equal(xiom.state, 'cooling')
  assert.ok(xiom.channelCoolingForMs > 0)
  const health = await send('/health', { key: null })
  assert.ok(health.json.channels.dead.fails >= 3)
  assert.equal(health.json.channels.dead.models, 2)
  assert.ok(health.json.channels.dead.coolingForMs > 0)
  assert.equal(health.json.channelLimits.failLimit, 3)
  /* 目录里也要冷却：面板读的是磁盘上的目录，不是这个进程的内存。 */
  const parked = catalog.get('dead:two')
  assert.ok(Number(parked.coolingUntil) > Date.now(), 'a closed channel must park its models in the catalogue')
})

test('单个坏模型连败三次不算渠道故障，只停用那个模型', async () => {
  const first = await chat('bad:only')
  assert.equal(first.status, 500)
  const second = await chat('bad:only')
  assert.equal(second.status, 500)
  /* MODEL_FAIL_LIMIT=2：第三次起模型级 503，渠道仍然开着。 */
  const third = await chat('bad:only')
  assert.equal(third.status, 503)
  assert.equal(third.json.error.type, 'model_cooling_down')
  const health = await send('/health', { key: null })
  assert.equal(health.json.channels.bad.coolingForMs, 0, 'one model failing must not close the channel')
  assert.equal(health.json.channels.bad.models, 1)
})

test('非流式请求不再等到 300s：一个字节都不回就 504', async () => {
  const r = await chat('hang:one')
  assert.equal(r.status, 504)
  assert.equal(r.json.error.type, 'upstream_slow')
  assert.match(r.json.error.message, /sent nothing in 2s/)
  assert.ok(r.ms < 6000, 'watchdog should fire near its deadline, waited ' + r.ms + 'ms')
  const xiom = await modelState('hang:one')
  assert.notEqual(xiom.state, 'unknown')
  assert.ok(xiom.failures >= 1)
})

test('流式双次失败进入模型冷却（此前只有一次性调用才记账）', async () => {
  const r = await send('/v1/messages', { method: 'POST', body: { model: 'sdead:one', max_tokens: 16, stream: true, messages: [{ role: 'user', content: 'hi' }] } })
  assert.equal(r.status, 200)
  assert.match(r.text, /event: error/)
  const xiom = await modelState('sdead:one')
  assert.equal(xiom.state, 'cooling')
})

test('上游端点级拒绝（access_rejected / 4011）当次就停整条渠道，并从 /v1/models 摘掉', async () => {
  const first = await chat('reject:one')
  assert.ok(first.status >= 400, 'a refused endpoint is an error, got ' + first.status)
  /* 一次就够：不再等第二个模型各撞一次。 */
  const sibling = await chat('reject:two')
  assert.equal(sibling.status, 503)
  assert.equal(sibling.json.error.type, 'channel_cooling_down')
  assert.ok(sibling.ms < 700, 'a parked channel must answer in milliseconds, took ' + sibling.ms + 'ms')
  const list = await send('/v1/models')
  const ids = list.json.data.map((entry) => entry.id)
  assert.ok(!ids.includes('reject:one'), 'a refused endpoint must not be advertised')
  assert.ok(!ids.includes('reject:two'))
  assert.deepEqual(list.json.xiom.rejectedProviders, ['reject'])
  assert.equal(list.json.xiom.rejected, 2)
  /* ?all=1 仍然看得到这两行，并带着原因，方便排查「模型怎么不见了」。 */
  const all = await send('/v1/models?all=1')
  const row = all.json.data.find((entry) => entry.id === 'reject:one')
  assert.equal(row.xiom.rejected, true)
})

test('瞬时 5xx 自动重发一次，调用方拿到答案而不是错误', async () => {
  const before = callsFor(stub.state, 'flaky:one')
  const r = await chat('flaky:one')
  assert.equal(r.status, 200)
  assert.equal(r.json.choices[0].message.content, '好的')
  assert.equal(callsFor(stub.state, 'flaky:one') - before, 2, 'one transient 502 must be retried exactly once')
  const xiom = await modelState('flaky:one')
  assert.equal(xiom.state, 'ok', 'a retried success must not leave the model marked failing')
})

test('流式请求遇到瞬时 5xx 也重发一次，首帧照常到达', async () => {
  const before = callsFor(stub.state, 'sflaky:one')
  const r = await send('/v1/chat/completions', { method: 'POST', body: { model: 'sflaky:one', stream: true, messages: [{ role: 'user', content: 'hi' }] } })
  assert.equal(r.status, 200)
  assert.match(r.text, /data: /)
  assert.match(r.text, /好的/)
  assert.equal(callsFor(stub.state, 'sflaky:one') - before, 2)
})

test('/v1/models 只列渠道真正能服务的模型（?healthy=1）', async () => {
  catalog.setIdentity('fine:chat', 'vendor/fine-chat')
  catalog.setIdentity('dead:one', 'vendor/fine-chat')
  /* ?all=1 才是完整名单：默认视图已把过期凭据与端点被拒的渠道摘掉。 */
  const all = await send('/v1/models?all=1')
  assert.equal(all.json.data.length, MODELS.length + 7) /* +7 意图别名 (014 + vision) */
  assert.equal(typeof all.json.xiom.channels.dead.coolingForMs, 'number')
  const healthy = await send('/v1/models?healthy=1')
  const ids = healthy.json.data.map((entry) => entry.id)
  assert.ok(!ids.includes('dead:one'), 'a closed channel must not appear in the healthy list')
  assert.ok(ids.includes('fine:chat'))
  const fine = healthy.json.data.find((entry) => entry.id === 'fine:chat')
  assert.equal(fine.canonical_id, 'vendor/fine-chat')
  assert.deepEqual(fine.legacy_ids.sort(), ['dead:one', 'fine:chat'])
  assert.equal(fine.route_count, 2)
})
