/* M2 第二批 (012/013/014/017/022/023/025 + per-channel 槽): 三协议别名集成测试。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGateway } from '../gateway.mjs'
import { createUsage } from '../usage.mjs'
import { routingDiagnosticsSummary } from '../routing-config.mjs'
import { stickyKeyOf } from '../routing.mjs'
import { startChannelStub } from './channel-stub.mjs'

const KEY = 'm2b-master-key'

async function setup({ script = {}, candidates = [], routingConfig = null, usage = undefined, gatewayOptions = {} } = {}) {
  const stub = await startChannelStub({ models: candidates.map((c) => c.id), script })
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + stub.port,
    upstreamKey: () => 'relay-secret',
    getKey: () => '',
    keys: () => [],
    routingConfig,
    routingCandidates: () => candidates,
    usage,
    aliasAttemptTimeoutMs: 3000,
    aliasTotalTimeoutMs: 10000,
    log: () => {},
    ...gatewayOptions,
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey(KEY)
  const base = 'http://127.0.0.1:' + gateway.state.port
  const send = (path, body, method = 'POST') => new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const call = httpRequest(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: 'Bearer ' + KEY },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* SSE */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
      res.on('error', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8'), json: null }))
    })
    call.on('error', reject)
    call.end(payload)
  })
  return { stub, gateway, send, close: async () => { await gateway.stop(); await stub.close() } }
}

const cand = (id, extra = {}) => ({
  id, channel: id.includes(':') ? id.slice(0, id.indexOf(':')) : '',
  riskTag: 'subscription_login', supportsTools: true, healthState: 'ok', ttfbMs: 300, ...extra,
})
const chat = (model, extra = {}) => ({ model, messages: [{ role: 'user', content: 'hi' }], ...extra })

test('012 Responses 别名非流式/流式: 回填实际模型 + 响应头 + 首块前切换', async () => {
  const env = await setup({
    candidates: [cand('bad:opus-x', { qualityTier: 5 }), cand('good:chat', { qualityTier: 4 })],
    script: { 'bad:opus-x': { status: 500 }, 'good:chat': { content: '次选答复', chunks: ['流', '式答复'] } },
  })
  try {
    const r = await env.send('/v1/responses', { model: 'xiom/coding', input: 'hi' })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.model, 'good:chat')
    assert.equal(r.json.output_text, '次选答复')
    assert.equal(r.headers['x-xiom-selected-model'], 'good:chat')
    assert.ok(r.headers['x-xiom-request-id'])
    assert.equal(r.headers['x-request-id'], r.headers['x-xiom-request-id'])
    const s = await env.send('/v1/responses', { model: 'xiom/coding', input: 'hi', stream: true })
    assert.equal(s.status, 200, s.text)
    assert.match(s.text, /response\.created/)
    assert.match(s.text, /"model":"good:chat"/)
    assert.match(s.text, /流式答复/)
    assert.match(s.text, /response\.completed/)
  } finally { await env.close() }
})

test('013 Anthropic 别名: 实际模型回填, 成功/失败均 Anthropic 形状', async () => {
  const env = await setup({
    candidates: [cand('sub:chat', { qualityTier: 4 })],
    script: { 'sub:chat': { content: '订阅答复', chunks: ['订', '阅答复'] } },
  })
  try {
    const r = await env.send('/v1/messages', { model: 'xiom/auto', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.type, 'message')
    assert.equal(r.json.model, 'sub:chat')
    assert.equal(r.json.content[0].text, '订阅答复')
    const s = await env.send('/v1/messages', { model: 'xiom/auto', max_tokens: 64, stream: true, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(s.status, 200, s.text)
    assert.match(s.text, /event: message_start/)
    assert.match(s.text, /"model":"sub:chat"/)
    assert.match(s.text, /阅答复/)
    const bad = await env.send('/v1/messages', { model: 'xiom/nope', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(bad.status, 404)
    assert.equal(bad.json.type, 'error')
    assert.equal(bad.json.error.code, 'model_not_found')
    assert.ok(bad.json.error.requestId)
  } finally { await env.close() }
})

test('014 /v1/models 七别名置顶 owned_by=xiom, 开关关则不列', async () => {
  const env = await setup({ candidates: [cand('sub:chat')], script: { 'sub:chat': { content: 'x' } } })
  try {
    const r = await env.send('/v1/models', undefined, 'GET')
    assert.equal(r.status, 200)
    assert.deepEqual(r.json.data.slice(0, 7).map((e) => e.id),
      ['xiom/auto', 'xiom/coding', 'xiom/fast', 'xiom/cheap', 'xiom/subscription', 'xiom/free', 'xiom/vision'])
    assert.equal(r.json.data[0].owned_by, 'xiom')
    assert.equal(r.json.data[0].xiom.virtual, true)
    assert.match(r.json.data[0].description, /虚拟模型/)
    assert.equal(r.json.xiom.aliases, 7)
  } finally { await env.close() }
  const off = await setup({
    candidates: [cand('sub:chat')], script: { 'sub:chat': { content: 'x' } },
    routingConfig: { features: { intentAliases: false } },
  })
  try {
    const r = await off.send('/v1/models', undefined, 'GET')
    assert.equal(r.json.data.some((e) => e.id.startsWith('xiom/')), false)
  } finally { await off.close() }
})

test('017 粘性: 同 user 复用上次成功候选, 无标识不粘性, previous_response_id 粘性', async () => {
  assert.equal(stickyKeyOf({ keyId: 'k', alias: 'auto' }), null)
  assert.ok(stickyKeyOf({ keyId: 'k', alias: 'auto', user: 'u1' }))
  const mk = () => setup({
    candidates: [cand('b:opus-x', { qualityTier: 5 }), cand('a:chat', { qualityTier: 4 })],
    script: { 'b:opus-x': [{ status: 500 }, { content: 'B答复' }], 'a:chat': { content: 'A答复' } },
  })
  const env = await mk()
  try {
    const first = await env.send('/v1/chat/completions', chat('xiom/auto', { user: 'u1' }))
    assert.equal(first.json.model, 'a:chat')
    const second = await env.send('/v1/chat/completions', chat('xiom/auto', { user: 'u1' }))
    assert.equal(second.json.model, 'a:chat', '粘性应直达 A')
    assert.equal(env.stub.state.calls['b:opus-x'], 1)
    const other = await env.send('/v1/chat/completions', chat('xiom/auto', { user: 'u2' }))
    assert.equal(other.json.model, 'b:opus-x', '不同会话不粘 A')
  } finally { await env.close() }
  const anon = await mk()
  try {
    await anon.send('/v1/chat/completions', chat('xiom/auto'))
    const second = await anon.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(second.json.model, 'b:opus-x', '无标识不粘性')
  } finally { await anon.close() }
  const resp = await mk()
  try {
    const first = await resp.send('/v1/responses', { model: 'xiom/auto', input: 'hi' })
    assert.equal(first.json.model, 'a:chat')
    const second = await resp.send('/v1/responses', { model: 'xiom/auto', input: 'again', previous_response_id: first.json.id })
    assert.equal(second.json.model, 'a:chat')
    assert.equal(resp.stub.state.calls['b:opus-x'], 1)
  } finally { await resp.close() }
})

test('022 单日累计上限: 第二次调用前拦截, 上游零新增调用, 文案给已用金额', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-m2b-usage-'))
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('openai:gpt-5.5', { channel: 'openai', riskTag: 'official_api', qualityTier: 5 })],
    script: { 'openai:gpt-5.5': { content: '付费答复', usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 } } },
    routingConfig: {
      guardrails: { global: { allowPaidFallback: true, currency: 'USD', maxCostPerDay: 0.0002 } },
      aliases: { 'xiom/auto': { allowPaidFallback: true } },
    },
    usage,
  })
  try {
    const first = await env.send('/v1/chat/completions', chat('xiom/auto', { max_tokens: 2 }))
    assert.equal(first.status, 200, first.text)
    assert.equal(env.stub.state.calls['openai:gpt-5.5'], 1)
    await new Promise((r) => setTimeout(r, 30))
    const spent = usage.costToday({ currency: 'USD' })
    assert.ok(spent.total > 0, '账本应记 actualCost: ' + JSON.stringify(spent))
    const second = await env.send('/v1/chat/completions', chat('xiom/auto', { max_tokens: 2 }))
    assert.equal(second.status, 403, second.text)
    assert.equal(second.json.error.code, 'budget_exceeded')
    assert.match(second.json.error.message, /未产生费用|已拦截/)
    assert.equal(env.stub.state.calls['openai:gpt-5.5'], 1, '超限后上游零新增调用')
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('023 六错误码: 状态/code/中文文案/requestId 两形状', async () => {
  const cases = [
    { name: 'no_candidate', status: 503, candidates: [], script: {}, body: chat('xiom/auto') },
    { name: 'quota_unavailable', status: 503, candidates: [cand('paid:x', { riskTag: 'official_api' })], script: {}, body: chat('xiom/subscription') },
    { name: 'risk_excluded', status: 503, candidates: [cand('risky:x', { riskTag: 'avoid_auto' })], script: {}, body: chat('xiom/auto') },
    { name: 'all_cooling_down', status: 503, candidates: [cand('sub:x', { coolingUntil: Date.now() + 60000 })], script: {}, body: chat('xiom/auto') },
    { name: 'price_unknown', status: 403, candidates: [cand('paid:unknown-model', { riskTag: 'official_api' })], script: {}, body: chat('xiom/cheap'),
      routingConfig: { guardrails: { global: { allowPaidFallback: true, currency: 'USD' } }, aliases: { 'xiom/cheap': { allowPaidFallback: true } } } },
    { name: 'budget_exceeded', status: 403, candidates: [cand('openai:gpt-5.5', { channel: 'openai', riskTag: 'official_api' })], script: {}, body: chat('xiom/auto'),
      routingConfig: { guardrails: { global: { allowPaidFallback: true, currency: 'USD', maxCostPerRequest: 0.0000001 } }, aliases: { 'xiom/auto': { allowPaidFallback: true } } } },
  ]
  for (const c of cases) {
    const env = await setup(c)
    try {
      const r = await env.send('/v1/chat/completions', c.body)
      assert.equal(r.status, c.status, c.name + ': ' + r.text)
      assert.equal(r.json.error.code, c.name)
      assert.ok(r.json.error.type)
      assert.ok(r.json.error.requestId)
      assert.equal(r.headers['x-xiom-request-id'], r.json.error.requestId)
      assert.match(r.json.error.message, /[\u4e00-\u9fff]/)
      assert.match(r.json.error.message, /requestId/)
    } finally { await env.close() }
  }
  const env = await setup({ candidates: [cand('paid:x', { riskTag: 'official_api' })], script: {} })
  try {
    const r = await env.send('/v1/messages', { model: 'xiom/subscription', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(r.status, 503)
    assert.equal(r.json.type, 'error')
    assert.equal(r.json.error.code, 'quota_unavailable')
    assert.equal(r.json.error.type, 'api_error')
    assert.ok(r.json.error.requestId)
    assert.equal(env.stub.state.calls['paid:x'] ?? 0, 0)
  } finally { await env.close() }
})

test('025 开关关闭: 别名报错不静默改道, 显式模型照常; 诊断摘要无密钥/prompt', async () => {
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'sub:chat': { content: '显式答复' } },
    routingConfig: { features: { intentAliases: false } },
  })
  try {
    const alias = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(alias.status, 503)
    assert.equal(alias.json.error.code, 'alias_disabled')
    assert.equal(env.stub.state.calls['sub:chat'] ?? 0, 0)
    const explicit = await env.send('/v1/chat/completions', chat('sub:chat'))
    assert.equal(explicit.status, 200)
    assert.equal(explicit.json.choices[0].message.content, '显式答复')
  } finally { await env.close() }
  const summary = routingDiagnosticsSummary({
    features: { intentAliases: false },
    guardrails: { global: { allowPaidFallback: true }, perKey: { 'key-secret-id': { maxCostPerDay: 1 } } },
    channelMeta: { ch: { riskTag: 'official_api', riskBasis: 'prompt secret basis', apiKey: 'sk-secret' } },
    prices: [{ channel: 'x', model: 'y', inputPer1M: 1, outputPer1M: 2 }],
  })
  const text = JSON.stringify(summary)
  assert.equal(summary.features.intentAliases, false)
  assert.equal(summary.guardrails.perKeyCount, 1)
  assert.doesNotMatch(text, /sk-secret|prompt secret|key-secret-id/)
})

test('attempt 逐候选占 per-channel 槽: 同渠道忙则换候选', async () => {
  const env = await setup({
    candidates: [cand('sub:opus-x', { qualityTier: 5 }), cand('other:chat', { qualityTier: 4 })],
    script: {
      'sub:opus-x': { content: '慢答复', delayMs: 350 },
      'other:chat': { content: '次选答复' },
    },
    gatewayOptions: { perChannelConcurrent: 1, channelWaitMs: 50 },
  })
  try {
    const [a, b] = await Promise.all([
      env.send('/v1/chat/completions', chat('xiom/auto')),
      env.send('/v1/chat/completions', chat('xiom/auto')),
    ])
    assert.equal(a.status, 200, a.text)
    assert.equal(b.status, 200, b.text)
    const models = [a.json.model, b.json.model].sort()
    assert.deepEqual(models, ['other:chat', 'sub:opus-x'])
    assert.equal(env.stub.state.calls['sub:opus-x'], 1)
    assert.equal(env.stub.state.calls['other:chat'], 1)
  } finally { await env.close() }
})

test('023 响应头开关关: 无 x-xiom-selected-*, x-request-id 仍在', async () => {
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'sub:chat': { content: '答复' } },
    routingConfig: { features: { responseHeaders: false } },
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.status, 200)
    assert.equal(r.headers['x-xiom-selected-model'], undefined)
    assert.ok(r.headers['x-request-id'])
  } finally { await env.close() }
})
