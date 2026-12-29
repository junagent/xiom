/* M2 第一批 (011/015/016/018/019/020/021/024): 别名 attempt 循环集成测试。
   假上游用 channel-stub 的 script 扩展: 可编程状态序列 + 调用计数负向断言。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGateway } from '../gateway.mjs'
import { scoreCandidates, planAliasCandidates } from '../routing.mjs'
import { createUpstreams } from '../upstreams.mjs'
import { startChannelStub } from './channel-stub.mjs'

const KEY = 'm2-master-key'

async function setup({ script = {}, candidates = [], routingConfig = null } = {}) {
  const stub = await startChannelStub({ models: candidates.map((c) => c.id), script })
  let enumerated = 0
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + stub.port,
    upstreamKey: () => 'relay-secret',
    getKey: () => '',
    keys: () => [],
    routingConfig,
    routingCandidates: () => { enumerated += 1; return candidates },
    aliasAttemptTimeoutMs: 3000,
    aliasTotalTimeoutMs: 10000,
    log: () => {},
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey(KEY)
  const base = 'http://127.0.0.1:' + gateway.state.port
  const send = (body) => new Promise((resolve, reject) => {
    const payload = JSON.stringify(body)
    const call = httpRequest(base + '/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: 'Bearer ' + KEY },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* SSE */ }
        resolve({ status: res.statusCode, text, json })
      })
      res.on('error', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), json: null }))
    })
    call.on('error', reject)
    call.end(payload)
  })
  return {
    stub, gateway, send,
    enumerated: () => enumerated,
    close: async () => { await gateway.stop(); await stub.close() },
  }
}

const cand = (id, extra = {}) => ({
  id, channel: id.includes(':') ? id.slice(0, id.indexOf(':')) : '',
  riskTag: 'subscription_login', supportsTools: true, healthState: 'ok', ttfbMs: 300, ...extra,
})
const chat = (model, extra = {}) => ({ model, messages: [{ role: 'user', content: 'hi' }], ...extra })

test('015/016 软评分: coding 重质量、cheap 重成本、额度未知中性', () => {
  const pool = [
    { id: 'a:opus-x', qualityTier: 5, supportsTools: true, healthState: 'ok', ttfbMs: 900, estimatedCost: 1, costBasis: 'paid' },
    { id: 'b:mini-x', qualityTier: 2, supportsTools: true, healthState: 'ok', ttfbMs: 200, estimatedCost: 0.01, costBasis: 'paid' },
  ]
  assert.equal(scoreCandidates(pool, { alias: 'coding' })[0].id, 'a:opus-x')
  assert.equal(scoreCandidates(pool, { alias: 'cheap' })[0].id, 'b:mini-x')
  const [top] = scoreCandidates(pool, { alias: 'auto' })
  assert.equal(top.quotaUnknown, true)
  assert.equal(top.breakdown.quota, 50)
  assert.ok(top.score > 0 && top.score <= 100)
  const plan = planAliasCandidates(
    [{ id: 'a:opus-x', riskTag: 'official_api', qualityTier: 5 }, { id: 'b:mini-x', riskTag: 'official_api', qualityTier: 1 }],
    { alias: 'coding', guardrails: { allowPaidFallback: true }, aliasConfig: { allowDowngrade: true, downgradeMinTier: 3 } })
  assert.deepEqual(plan.ranked.map((c) => c.id), ['a:opus-x'])
  assert.equal(plan.skipped[0].reason, 'below_downgrade_floor')
})

test('011 别名非流式: 选候选并回填实际模型', async () => {
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'sub:chat': { content: '别名答复' } },
  })
  try {
    const r = await env.send(chat('xiom/auto'))
    assert.equal(r.status, 200)
    assert.equal(r.json.choices[0].message.content, '别名答复')
    assert.equal(r.json.model, 'sub:chat')
    assert.equal(env.stub.state.calls['sub:chat'], 1)
  } finally { await env.close() }
})

test('018 首选 500 切次选成功', async () => {
  const env = await setup({
    candidates: [cand('bad:opus-x', { qualityTier: 5 }), cand('good:chat', { qualityTier: 4 })],
    script: { 'bad:opus-x': { status: 500 }, 'good:chat': { content: '次选答复' } },
  })
  try {
    const r = await env.send(chat('xiom/coding'))
    assert.equal(r.status, 200)
    assert.equal(r.json.choices[0].message.content, '次选答复')
    assert.equal(env.stub.state.calls['bad:opus-x'], 1)
    assert.equal(env.stub.state.calls['good:chat'], 1)
  } finally { await env.close() }
})

test('020/021 subscription 付费 fallback 硬关: 付费 stub 调用 0', async () => {
  const paid = cand('paid:opus-x', { riskTag: 'official_api', qualityTier: 5 })
  const env = await setup({
    candidates: [cand('sub:chat', { qualityTier: 4 }), paid],
    script: { 'sub:chat': { status: 500 }, 'paid:opus-x': { content: '不该被调用' } },
    routingConfig: { guardrails: { global: { allowPaidFallback: true } }, aliases: { 'xiom/subscription': { allowPaidFallback: true } } },
  })
  try {
    const r = await env.send(chat('xiom/subscription'))
    assert.equal(r.status, 502)
    assert.equal(env.stub.state.calls['paid:opus-x'] ?? 0, 0)
  } finally { await env.close() }
})

test('021 subscription 无候选: 503 quota_unavailable, 付费调用 0', async () => {
  const env = await setup({
    candidates: [cand('paid:opus-x', { riskTag: 'official_api' })],
    script: { 'paid:opus-x': { content: '不该被调用' } },
  })
  try {
    const r = await env.send(chat('xiom/subscription'))
    assert.equal(r.status, 503)
    assert.equal(r.json.error.code, 'quota_unavailable')
    assert.equal(env.stub.state.calls['paid:opus-x'] ?? 0, 0)
  } finally { await env.close() }
})

test('019 流式首块前失败切换次选', async () => {
  const env = await setup({
    candidates: [cand('bad:opus-x', { qualityTier: 5 }), cand('good:chat', { qualityTier: 4 })],
    script: { 'bad:opus-x': { status: 500 }, 'good:chat': { chunks: ['流', '式', '答复'] } },
  })
  try {
    const r = await env.send(chat('xiom/auto', { stream: true }))
    assert.equal(r.status, 200)
    assert.match(r.text, /流/)
    assert.match(r.text, /答复/)
    assert.equal(env.stub.state.calls['good:chat'], 1)
  } finally { await env.close() }
})

test('019 流式首块后断开不切换', async () => {
  const env = await setup({
    candidates: [cand('bad:opus-x', { qualityTier: 5 }), cand('good:chat', { qualityTier: 4 })],
    script: {
      'bad:opus-x': { chunks: ['第一块', '第二块'], disconnectAfterFirst: true },
      'good:chat': { chunks: ['不该出现'] },
    },
  })
  try {
    const r = await env.send(chat('xiom/auto', { stream: true }))
    assert.match(r.text, /第一块/)
    assert.doesNotMatch(r.text, /不该出现/)
    assert.equal(env.stub.state.calls['good:chat'] ?? 0, 0)
  } finally { await env.close() }
})

test('020 预算上限拦截: 调用前 fail-closed, 付费调用 0', async () => {
  const env = await setup({
    candidates: [cand('openai:gpt-5.5', { channel: 'openai', riskTag: 'official_api' })],
    script: { 'openai:gpt-5.5': { content: '不该被调用' } },
    routingConfig: {
      guardrails: { global: { allowPaidFallback: true, currency: 'USD', maxCostPerRequest: 0.0000001 } },
      aliases: { 'xiom/auto': { allowPaidFallback: true } },
    },
  })
  try {
    const r = await env.send(chat('xiom/auto'))
    assert.equal(r.status, 403)
    assert.equal(r.json.error.code, 'budget_exceeded')
    assert.equal(env.stub.state.calls['openai:gpt-5.5'] ?? 0, 0)
  } finally { await env.close() }
})

test('024 显式模型走旧路径, 不枚举候选; 未知 xiom/* 404', async () => {
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'fine:chat': { content: '显式答复' } },
  })
  try {
    const r = await env.send(chat('fine:chat'))
    assert.equal(r.status, 200)
    assert.equal(r.json.choices[0].message.content, '显式答复')
    assert.equal(env.enumerated(), 0)
    const bad = await env.send(chat('xiom/nope'))
    assert.equal(bad.status, 404)
    assert.equal(bad.json.error.code, 'model_not_found')
  } finally { await env.close() }
})

test('011 禁止注册 xiom 直连别名', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-m2-'))
  try {
    const store = createUpstreams({
      file: join(dir, 'upstreams.json'),
      seal: (s) => Buffer.from(s).toString('base64'),
      unseal: (s) => Buffer.from(s, 'base64').toString(),
      log: () => {},
    })
    await assert.rejects(() => store.add({ alias: 'xiom', baseUrl: 'http://127.0.0.1:9' }), /保留/)
    assert.equal(store.resolve('xiom/auto'), null)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('011 七别名各一请求均可解析，vision 只命中已验证 route', async () => {
  const env = await setup({
    candidates: [
      cand('sub:chat', { qualityTier: 4 }),
      cand('free:chat', { riskTag: 'free_tier', qualityTier: 3 }),
      cand('openai:gpt-5.5', { channel: 'openai', riskTag: 'official_api', qualityTier: 5 }),
      cand('vision:chat', { supportsVision: true, qualityTier: 3 }),
    ],
    script: {
      'sub:chat': { content: '订阅答复' },
      'free:chat': { content: '免费答复' },
      'openai:gpt-5.5': { content: '付费答复' },
      'vision:chat': { content: '看图答复' },
    },
    routingConfig: {
      guardrails: { global: { allowPaidFallback: true, currency: 'USD' } },
      aliases: { 'xiom/auto': { allowPaidFallback: true }, 'xiom/coding': { allowPaidFallback: true },
        'xiom/fast': { allowPaidFallback: true }, 'xiom/cheap': { allowPaidFallback: true } },
    },
  })
  try {
    for (const alias of ['auto', 'coding', 'fast', 'cheap', 'subscription', 'free', 'vision']) {
      const r = await env.send(chat('xiom/' + alias))
      assert.equal(r.status, 200, alias + ': ' + r.text)
      assert.ok(r.json.choices[0].message.content.endsWith('答复'), alias)
    }
    assert.ok((env.stub.state.calls['free:chat'] ?? 0) >= 1)
  } finally { await env.close() }
})
