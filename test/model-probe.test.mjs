/**
 * 模型目录与体检：探测证据归探测，不重复累加实时流量；只有确定的硬失败才立即停用模型。
 *
 * 旧行为：gateway.probe() 先调 markModelOk/Fail（已经写一次 catalog.note），再调
 * catalog.probeResult() 又加一次 okCount/failCount/ttfb；同时体检失败无论原因都 park。
 * 结果是每点一次体检统计翻倍，一次超时就把活模型停十分钟。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createCatalog } from '../catalog.mjs'
const { createGateway, probeFailureParks } = await import('../gateway.mjs')

test('probeResult 只记探测字段，不重复累加实时流量计数', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-probe-cat-'))
  const catalog = createCatalog({ file: join(dir, 'catalog.json') })
  try {
    catalog.note({ model: 'live:one', ok: true, ms: 100 })
    catalog.note({ model: 'live:one', ok: true, ms: 200 })
    assert.equal(catalog.get('live:one').okCount, 2)
    assert.equal(catalog.get('live:one').ttfbMs, 140)
    catalog.probeResult({ model: 'live:one', ok: true, ms: 50 })
    assert.equal(catalog.get('live:one').okCount, 2, 'probe must not add another live success')
    assert.equal(catalog.get('live:one').ttfbMs, 140, 'probe must not smooth ttfb a second time')
    assert.equal(catalog.get('live:one').lastProbeOk, true)
    assert.equal(catalog.get('live:one').lastProbeMs, 50)
    catalog.learn({ model: 'live:one', toolCall: true })
    assert.equal(catalog.get('live:one').supportsTools, true)
    assert.equal(catalog.get('live:one').okCount, 2, 'learn records capability only, never a sample')
  } finally {
    catalog.close()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('体检失败分流：硬失败才 park，超时/坏响应只记失败', async () => {
  assert.equal(probeFailureParks('no answer within 3s'), false)
  assert.equal(probeFailureParks('could not read the answer'), false)
  assert.equal(probeFailureParks('answered with an empty message'), false)
  assert.equal(probeFailureParks('model [x] service info not found'), true)
  assert.equal(probeFailureParks('HTTP 401 unauthorized', 401), true)
  assert.equal(probeFailureParks('rate limited', 429), false)

  const server = createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      let model = ''
      try { model = String(JSON.parse(raw).model ?? '') } catch {}
      if (model === 'temp:one') {
        const payload = JSON.stringify({ error: { message: 'upstream boom' } })
        res.writeHead(500, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }
      if (model === 'hard:one') {
        const payload = JSON.stringify({ error: { error: { message: 'model [hard:one] service info not found' } } })
        res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }
      if (model === 'tools:one' || model === 'think:one') {
        const message = model === 'tools:one'
          ? { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] }
          : { role: 'assistant', reasoning_content: '只在思考里回答' }
        const payload = JSON.stringify({ id: 'typed', object: 'chat.completion', created: 1700000000, model,
          choices: [{ index: 0, message, finish_reason: model === 'tools:one' ? 'tool_calls' : 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
        return res.end(payload)
      }
      const payload = JSON.stringify({ id: 'ok', object: 'chat.completion', created: 1700000000, model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) })
      res.end(payload)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = mkdtempSync(join(tmpdir(), 'xiom-probe-'))
  const catalog = createCatalog({ file: join(dir, 'catalog.json') })
  const gateway = createGateway({ upstreamBase: 'http://127.0.0.1:' + server.address().port, upstreamKey: () => 'k',
    getKey: () => '', keys: () => [], catalog, maxConcurrent: 8, log: () => {} })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey('probe-key')
  try {
    const ok = await gateway.probe({ models: ['ok:one'], timeoutMs: 5000 })
    assert.equal(ok.ok, 1)
    assert.equal(catalog.get('ok:one').okCount, 1, 'a successful probe is one sample, not two')

    const temp = await gateway.probe({ models: ['temp:one'], timeoutMs: 5000 })
    assert.equal(temp.failed, 1)
    const transient = catalog.get('temp:one')
    assert.equal(transient.lastProbeOk, false)
    assert.equal(transient.coolingUntil, 0, 'a transient 500 must not park the model')
    assert.equal(transient.failCount, 1, 'a failed probe is one sample, not two')

    const hard = await gateway.probe({ models: ['hard:one'], timeoutMs: 5000 })
    assert.equal(hard.failed, 1)
    const dead = catalog.get('hard:one')
    assert.ok(dead.coolingUntil > Date.now(), 'a missing-model error must park immediately')
    assert.equal(dead.failCount, 1)

    const base = 'http://127.0.0.1:' + gateway.state.port
    const headers = { 'content-type': 'application/json', authorization: 'Bearer probe-key' }
    const toolReply = await fetch(base + '/v1/chat/completions', { method: 'POST', headers,
      body: JSON.stringify({ model: 'tools:one', messages: [{ role: 'user', content: 'hi' }] }) })
    assert.equal(toolReply.status, 200)
    await toolReply.text()
    const toolEntry = catalog.get('tools:one')
    assert.equal(toolEntry.okCount, 1, 'tool-capable answer is one sample, not two')
    assert.equal(toolEntry.supportsTools, true)

    const thinkReply = await fetch(base + '/v1/responses', { method: 'POST', headers,
      body: JSON.stringify({ model: 'think:one', input: 'hi' }) })
    assert.equal(thinkReply.status, 200)
    await thinkReply.text()
    const thinkEntry = catalog.get('think:one')
    assert.equal(thinkEntry.okCount, 1, 'reasoning-only answer is one sample, not two')
    assert.equal(thinkEntry.reasoningOnly, true)
  } finally {
    await gateway.stop()
    catalog.close()
    await new Promise((resolve) => server.close(resolve))
    rmSync(dir, { recursive: true, force: true })
  }
})
