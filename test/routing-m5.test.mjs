/* M5 (044-046/049 + 048 口径): stub 自测、契约负向全覆盖、集成级 E2E
   四场景、开关+快照回滚演练。无真机 UI: renderer 只做静态断言, 如实标注。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGateway } from '../gateway.mjs'
import { createUsage } from '../usage.mjs'
import { createRoutingConfig, normalizeRoutingConfig } from '../routing-config.mjs'
import { createSnapshots, defaultFiles } from '../snapshot.mjs'
import { channelClaimSummary, DAY_MS } from '../channel-health.mjs'
import { scoreCandidates } from '../routing.mjs'
import { startChannelStub, callsFor, noCalls } from './channel-stub.mjs'
import { startStubRelay } from './stub-relay.mjs'

const KEY = 'm5-master-key'
const tmp = () => mkdtempSync(join(tmpdir(), 'xiom-m5-'))
const cand = (id, extra = {}) => ({
  id, channel: id.includes(':') ? id.slice(0, id.indexOf(':')) : id.split('/')[0],
  riskTag: 'subscription_login', supportsTools: true, healthState: 'ok', ttfbMs: 300, ...extra,
})
const chat = (model, extra = {}) => ({ model, messages: [{ role: 'user', content: 'hi' }], ...extra })
const TOOLS = [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: {} } } }]

async function setup({ script = {}, candidates = [], routingConfig = null, usage = undefined, gatewayOptions = {} } = {}) {
  const stub = await startChannelStub({ models: candidates.map((c) => c.id), script })
  let enumerated = 0
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + stub.port,
    upstreamKey: () => 'relay-secret',
    getKey: () => '', keys: () => [],
    routingConfig, usage,
    routingCandidates: () => { enumerated += 1; return candidates },
    aliasAttemptTimeoutMs: 600, aliasTotalTimeoutMs: 8000,
    log: () => {}, ...gatewayOptions,
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey(KEY)
  const base = 'http://127.0.0.1:' + gateway.state.port
  const send = (path, body, method = 'POST', headers = {}) => new Promise((resolve, reject) => {
    const payload = body === undefined ? '' : JSON.stringify(body)
    const call = httpRequest(base + path, {
      method,
      headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: 'Bearer ' + KEY, ...headers },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      const done = () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch { /* SSE */ }
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      }
      res.on('end', done)
      res.on('error', done)
    })
    call.on('error', reject)
    call.end(payload)
  })
  return { stub, gateway, send, enumerated: () => enumerated,
    close: async () => { await gateway.stop(); await stub.close() } }
}
const settle = () => new Promise((r) => setTimeout(r, 60))

test('任务卡状态复用 alias 硬过滤并回报健康、路由数和最近成功', async () => {
  const env = await setup({ candidates: [
    cand('provider-a:vision', { supportsVision: true, supportsTools: false, lastOkAt: 1700000000000 }),
    cand('provider-b:text', { supportsVision: false, supportsTools: false, lastOkAt: 1700000001000 }),
  ] })
  try {
    const cards = await env.gateway.taskCardSummary()
    const vision = cards.find((item) => item.alias === 'xiom/vision')
    const coding = cards.find((item) => item.alias === 'xiom/coding')
    assert.equal(vision.routeCount, 1, 'vision card only counts a route with positive vision evidence')
    assert.equal(vision.health, 'healthy')
    assert.equal(vision.lastSuccessAt, 1700000000000)
    assert.equal(coding.routeCount, 0, 'coding card requires tool-capable candidates')
  } finally { await env.close() }
})

/* ---- 044 stub 自测 ------------------------------------------------------- */

test('044 channel-stub: 状态序列/延迟/usage:null/工具调用/计数负向断言', async () => {
  const stub = await startChannelStub({
    models: ['a:x', 'b:y'],
    script: {
      'a:x': [{ status: 429, headers: { 'retry-after': '7' }, errorCode: 'rate_limited' },
        { content: '', usage: null, toolCalls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{}' } }] }],
      'b:y': { content: '慢', delayMs: 120 },
    },
  })
  const post = (model) => fetch('http://127.0.0.1:' + stub.port + '/v1/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model, messages: [] }),
  })
  try {
    const first = await post('a:x')
    assert.equal(first.status, 429)
    assert.equal(first.headers.get('retry-after'), '7')
    assert.equal((await first.json()).error.code, 'rate_limited')
    const second = await (await post('a:x')).json()
    assert.equal(second.choices[0].finish_reason, 'tool_calls')
    assert.equal(second.choices[0].message.tool_calls[0].function.name, 'read_file')
    assert.equal('usage' in second, false, 'usage:null 必须真的不回 usage')
    const started = Date.now()
    await post('b:y')
    assert.ok(Date.now() - started >= 100, 'delayMs 生效')
    assert.equal(callsFor(stub.state, 'a:x'), 2)
    assert.deepEqual(noCalls(stub.state, ['never:called']), [])
    assert.deepEqual(noCalls(stub.state, ['a:x', 'never:called']), ['a:x'])
    stub.state.resetCalls()
    assert.equal(callsFor(stub.state, 'a:x'), 0)
  } finally { await stub.close() }
})

test('044 stub-relay script: 分块/首块后断流/hang 计数, 默认行为不变', async () => {
  const relay = await startStubRelay({
    script: {
      'stub:scripted': { chunks: ['一', '二', '三'], disconnectAfterChunks: 2, usage: null },
      'stub:hangs': { hang: true },
    },
  })
  try {
    const models = await (await fetch('http://127.0.0.1:' + relay.port + '/v1/models')).json()
    assert.ok(models.data.some((m) => m.id === 'stub:scripted'))
    const text = await new Promise((resolve) => {
      const payload = JSON.stringify({ model: 'stub:scripted', stream: true, messages: [] })
      const call = httpRequest('http://127.0.0.1:' + relay.port + '/v1/chat/completions', {
        method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) },
      }, (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        const done = () => resolve(Buffer.concat(chunks).toString('utf8'))
        res.on('end', done); res.on('error', done); res.on('aborted', done)
      })
      call.on('error', () => resolve(''))
      call.end(payload)
    })
    assert.match(text, /一/)
    assert.doesNotMatch(text, /三/, '第二块后断流, 第三块不该出现')
    assert.equal(relay.state.calls['stub:scripted'], 1)
    assert.equal(relay.state.calls['stub:hangs'] ?? 0, 0)
    const plain = await (await fetch('http://127.0.0.1:' + relay.port + '/v1/chat/completions', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'stub:chat', messages: [] }),
    })).json()
    assert.equal(plain.choices[0].message.content, '契约测试通过', '无 script 模型走旧行为')
  } finally { await relay.close() }
})

test('044 场景 429 首块前换号 + attempts 完整落轨迹 (AC-11)', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('busy:opus-x', { qualityTier: 5 }), cand('good:chat', { qualityTier: 4 })],
    script: { 'busy:opus-x': { status: 429, headers: { 'retry-after': '3' } }, 'good:chat': { content: '换号成功' } },
    usage,
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.model, 'good:chat')
    await settle()
    const [row] = usage.recent(5)
    assert.equal(row.routeTrace.attempts.length, 2)
    assert.deepEqual(row.routeTrace.attempts.map((a) => [a.model, a.status, a.ok]),
      [['busy:opus-x', 429, false], ['good:chat', 200, true]])
    assert.equal(row.routeTrace.attempts[0].errorClass, 'rate_limited')
    assert.equal(row.routeTrace.attempts[0].retryable, true)
    assert.equal(row.routeTrace.attempts[0].retryAfterMs, 3000)
    assert.match(row.routeTrace.fallbackReason, /429/)
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('044 场景 上游已接收但超时为 outcome_unknown，不自动重放到次选', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('hang:opus-x', { qualityTier: 5 }), cand('good:chat', { qualityTier: 4 })],
    script: { 'hang:opus-x': { hang: true }, 'good:chat': { content: '超时后答复' } },
    usage,
  })
  try {
    const started = Date.now()
    const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.status, 502, r.text)
    assert.match(r.text, /outcome_unknown/)
    assert.match(r.text, /不会自动重放/)
    assert.ok(Date.now() - started < 4000)
    assert.equal(callsFor(env.stub.state, 'hang:opus-x'), 1)
    assert.deepEqual(noCalls(env.stub.state, ['good:chat']), [])
    await settle()
    const [row] = usage.recent(5)
    assert.equal(row.routeTrace.errorClass, 'outcome_unknown')
    assert.equal(row.routeTrace.outcomeUnknown, true)
    assert.equal(row.routeTrace.attempts[0].retryable, false)
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('044 场景 断流: 首块后断开不切换且轨迹标中断 (AC-10)', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('cut:opus-x', { qualityTier: 5 }), cand('good:chat', { qualityTier: 4 })],
    script: {
      'cut:opus-x': { chunks: ['第一块', '第二块'], disconnectAfterFirst: true },
      'good:chat': { chunks: ['不该出现'] },
    },
    usage,
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/auto', { stream: true }))
    assert.match(r.text, /第一块/)
    assert.doesNotMatch(r.text, /不该出现/)
    assert.deepEqual(noCalls(env.stub.state, ['good:chat']), [])
    await settle()
    const [row] = usage.recent(5)
    assert.equal(row.routeTrace.streamInterrupted, true, '轨迹必须标中断')
    assert.equal(row.routeTrace.attempts.length, 1)
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('044 场景 无 usage: 成功但成本未知明示, 不编造 actualCost', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('openai:gpt-5.5', { channel: 'openai', riskTag: 'official_api', qualityTier: 5 })],
    script: { 'openai:gpt-5.5': { content: '无用量答复', usage: null } },
    routingConfig: {
      guardrails: { global: { allowPaidFallback: true, currency: 'USD' } },
      aliases: { 'xiom/auto': { allowPaidFallback: true } },
    },
    usage,
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.status, 200, r.text)
    assert.equal('usage' in r.json, false)
    await settle()
    const [row] = usage.recent(5)
    assert.equal(row.routeTrace.actualCost, null)
    assert.equal(row.routeTrace.costUnknown, true)
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('044 场景 工具失败: coding 带 tools 只选工具已验证, 上游工具错误不落未验证 (AC-02)', async () => {
  const env = await setup({
    candidates: [
      cand('strong:opus-x', { qualityTier: 5, supportsTools: true }),
      cand('weak:chat', { qualityTier: 4, supportsTools: null }),
      cand('nope:chat', { qualityTier: 4, supportsTools: false }),
    ],
    script: {
      'strong:opus-x': { status: 500, message: 'tool schema rejected upstream' },
      'weak:chat': { content: '不该被调用' },
      'nope:chat': { content: '不该被调用' },
    },
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/coding', { tools: TOOLS }))
    assert.equal(r.status, 502, r.text)
    assert.deepEqual(noCalls(env.stub.state, ['weak:chat', 'nope:chat']), [],
      '工具未验证/不支持者永不因首选失败被补上')
  } finally { await env.close() }
})

/* ---- 045 契约集成补齐 ----------------------------------------------------- */

test('045 三协议别名错误形状: chat/responses OpenAI 信封, messages Anthropic 信封', async () => {
  const env = await setup({ candidates: [], script: {} })
  try {
    for (const [path, body] of [
      ['/v1/chat/completions', chat('xiom/auto')],
      ['/v1/responses', { model: 'xiom/auto', input: 'hi' }],
    ]) {
      const r = await env.send(path, body)
      assert.equal(r.status, 503, path + ' ' + r.text)
      assert.equal(r.json.error.code, 'no_candidate')
      assert.ok(r.json.error.type && r.json.error.requestId)
      assert.match(r.json.error.message, /请|检查|改用/, '错误文案给动作')
      assert.equal(r.headers['x-xiom-request-id'], r.json.error.requestId)
    }
    const m = await env.send('/v1/messages', { model: 'xiom/auto', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(m.status, 503)
    assert.equal(m.json.type, 'error')
    assert.equal(m.json.error.code, 'no_candidate')
    assert.equal(m.json.error.type, 'api_error')
    assert.ok(m.json.error.requestId)
    const bad = await env.send('/v1/responses', { model: 'xiom/nope', input: 'hi' })
    assert.equal(bad.status, 404)
    assert.equal(bad.json.error.code, 'model_not_found')
  } finally { await env.close() }
})

test('045 三协议成功形状 + 实际模型回填 + x-xiom 头默认开 (AC-01/17)', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('sub:chat', { qualityTier: 4 })],
    script: { 'sub:chat': { content: '三协议答复', chunks: ['三协议', '答复'] } },
    usage,
  })
  try {
    const c = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(c.json.object, 'chat.completion')
    assert.equal(c.json.model, 'sub:chat')
    assert.equal(c.headers['x-xiom-alias'], 'xiom/auto')
    assert.equal(c.headers['x-xiom-selected-model'], 'sub:chat')
    assert.equal(c.headers['x-xiom-selected-channel'], 'sub')
    assert.equal(c.headers['x-xiom-degraded'], 'false')
    const r = await env.send('/v1/responses', { model: 'xiom/auto', input: 'hi' })
    assert.equal(r.json.object, 'response')
    assert.equal(r.json.model, 'sub:chat')
    assert.equal(r.json.output_text, '三协议答复')
    const m = await env.send('/v1/messages', { model: 'xiom/auto', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] })
    assert.equal(m.json.type, 'message')
    assert.equal(m.json.role, 'assistant')
    assert.equal(m.json.model, 'sub:chat', 'Anthropic 回填实际模型 (D5)')
    assert.equal(m.json.content[0].type, 'text')
    assert.ok(m.json.usage.input_tokens >= 0 && m.json.usage.output_tokens >= 0)
    assert.ok(['end_turn', 'max_tokens', 'stop_sequence', 'tool_use'].includes(m.json.stop_reason))
    await settle()
    const rows = usage.recent(10).filter((row) => row.routeTrace)
    assert.ok(rows.length >= 3)
    assert.ok(rows.every((row) => row.routeTrace.selectedModel === 'sub:chat'
      && row.routeTrace.selectedChannel === 'sub'), '轨迹记实际渠道/模型')
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('045 /v1/models 与 /health 增量: 别名置顶、聚合无渠道明细/密钥', async () => {
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'sub:chat': { content: 'x' } },
    routingConfig: { channelMeta: { 'secret-chan': { riskTag: 'avoid_auto' } } },
  })
  try {
    const models = await env.send('/v1/models', undefined, 'GET')
    assert.deepEqual(models.json.data.slice(0, 6).map((e) => e.id),
      ['xiom/auto', 'xiom/coding', 'xiom/fast', 'xiom/cheap', 'xiom/subscription', 'xiom/free'])
    assert.ok(models.json.data.slice(0, 6).every((e) => e.owned_by === 'xiom' && e.xiom.virtual === true))
    const health = await env.send('/health', undefined, 'GET')
    assert.equal(health.status, 200)
    assert.equal(health.json.ok, true)
    assert.equal(health.json.models, '/v1/models', '旧字段不变')
    assert.equal(health.json.routing.intentAliasesEnabled, true)
    assert.equal(health.json.routing.aliases['xiom/auto'], true)
    assert.equal(health.json.routing.quota, 'unknown', '额度未知明示 (D2)')
    assert.ok(!JSON.stringify(health.json.routing).includes('secret-chan'))
    assert.ok(!JSON.stringify(health.json).includes(KEY))
  } finally { await env.close() }
})

test('045 护栏负向: allowPaidFallback=false 时付费 stub 调用 0 (AC-04)', async () => {
  const env = await setup({
    candidates: [cand('paid:opus-x', { riskTag: 'official_api', qualityTier: 5 })],
    script: { 'paid:opus-x': { content: '不该被调用' } },
    routingConfig: { aliases: { 'xiom/auto': { allowPaidFallback: true } } },
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.status, 403, r.text)
    assert.equal(r.json.error.code, 'budget_exceeded')
    assert.deepEqual(noCalls(env.stub.state, ['paid:opus-x']), [])
  } finally { await env.close() }
})

test('045 护栏负向: free 无候选明确失败不落付费/订阅 (AC-06)', async () => {
  const env = await setup({
    candidates: [cand('sub:chat'), cand('paid:opus-x', { riskTag: 'official_api' })],
    script: { 'sub:chat': { content: '不该被调用' }, 'paid:opus-x': { content: '不该被调用' } },
    routingConfig: { guardrails: { global: { allowPaidFallback: true } }, aliases: { 'xiom/free': { allowPaidFallback: true } } },
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/free'))
    assert.equal(r.status, 503)
    assert.equal(r.json.error.code, 'quota_unavailable')
    assert.match(r.json.error.message, /免费/)
    assert.deepEqual(noCalls(env.stub.state, ['sub:chat', 'paid:opus-x']), [])
  } finally { await env.close() }
})

test('045 护栏负向: 价格未知 cheap 过滤 price_unknown 且零调用 (AC-08); 显式放行才可调用', async () => {
  const base = {
    candidates: [cand('paid:unknown-model', { riskTag: 'official_api' })],
    script: { 'paid:unknown-model': { content: '放行后答复' } },
  }
  const env = await setup({ ...base, routingConfig: {
    guardrails: { global: { allowPaidFallback: true, currency: 'USD' } },
    aliases: { 'xiom/cheap': { allowPaidFallback: true } } } })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/cheap'))
    assert.equal(r.status, 403)
    assert.equal(r.json.error.code, 'price_unknown')
    assert.deepEqual(noCalls(env.stub.state, ['paid:unknown-model']), [])
  } finally { await env.close() }
  const allowed = await setup({ ...base, routingConfig: {
    guardrails: { global: { allowPaidFallback: true, currency: 'USD', unknownPricePolicy: 'allow' } },
    aliases: { 'xiom/cheap': { allowPaidFallback: true } } } })
  try {
    const r = await allowed.send('/v1/chat/completions', chat('xiom/cheap'))
    assert.equal(r.status, 200, r.text)
    assert.equal(callsFor(allowed.stub.state, 'paid:unknown-model'), 1)
  } finally { await allowed.close() }
})

test('045 护栏负向: avoid_auto/manual_only/terms_unverified 默认永不选中 (AC-13)', async () => {
  for (const riskTag of ['avoid_auto', 'manual_only', 'terms_unverified']) {
    const env = await setup({
      candidates: [cand('risky:opus-x', { riskTag, qualityTier: 5 })],
      script: { 'risky:opus-x': { content: '不该被调用' } },
      routingConfig: { guardrails: { global: { allowPaidFallback: true } }, aliases: { 'xiom/auto': { allowPaidFallback: true } } },
    })
    try {
      const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
      assert.equal(r.status, 503, riskTag)
      assert.equal(r.json.error.code, 'risk_excluded', riskTag)
      assert.deepEqual(noCalls(env.stub.state, ['risky:opus-x']), [], riskTag)
    } finally { await env.close() }
  }
})

test('045 护栏负向: 单次上限 403 上游 0 调用 (AC-07) + 无候选 503 含原因/动作/requestId (AC-09)', async () => {
  const env = await setup({
    candidates: [cand('openai:gpt-5.5', { channel: 'openai', riskTag: 'official_api' })],
    script: { 'openai:gpt-5.5': { content: '不该被调用' } },
    routingConfig: {
      guardrails: { global: { allowPaidFallback: true, currency: 'USD', maxCostPerRequest: 0.0000001 } },
      aliases: { 'xiom/auto': { allowPaidFallback: true } } },
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.status, 403)
    assert.equal(r.json.error.code, 'budget_exceeded')
    assert.match(r.json.error.message, /未产生费用/)
    assert.deepEqual(noCalls(env.stub.state, ['openai:gpt-5.5']), [])
  } finally { await env.close() }
  const empty = await setup({ candidates: [cand('sub:x', { hidden: true })], script: {} })
  try {
    const r = await empty.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.status, 503)
    assert.equal(r.json.error.code, 'no_candidate')
    assert.match(r.json.error.message, /hidden/, '含跳过原因')
    assert.match(r.json.error.message, /请检查|改用/, '含下一步动作')
    assert.ok(r.json.error.requestId)
  } finally { await empty.close() }
})

test('045 fast 选低 TTFT 健康候选, 无样本不伪造快 (AC-03)', () => {
  const scored = scoreCandidates([
    { id: 'slow:opus-x', qualityTier: 5, healthState: 'ok', ttfbMs: 4000, supportsTools: true },
    { id: 'quick:chat', qualityTier: 3, healthState: 'ok', ttfbMs: 120, supportsTools: true },
    { id: 'unknown:chat', qualityTier: 3, healthState: 'ok', supportsTools: true },
  ], { alias: 'fast' })
  assert.equal(scored[0].id, 'quick:chat')
  assert.equal(scored.find((c) => c.id === 'unknown:chat').sampleInsufficient, true)
})

test('045 账本轨迹齐全且无 prompt/密钥 (AC-12)', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'sub:chat': { content: '好' } },
    usage,
  })
  try {
    const secretPrompt = '绝密提示词-do-not-log'
    const r = await env.send('/v1/chat/completions',
      { model: 'xiom/auto', messages: [{ role: 'user', content: secretPrompt }] })
    assert.equal(r.status, 200)
    await settle()
    const [row] = usage.recent(5)
    const rt = row.routeTrace
    for (const field of ['requestId', 'alias', 'selectedChannel', 'selectedModel',
      'candidateCount', 'attempts', 'guardrail', 'scoreBreakdown']) {
      assert.ok(field in rt, '轨迹缺 ' + field)
    }
    const raw = JSON.stringify(row)
    assert.ok(!raw.includes(secretPrompt))
    assert.ok(!raw.includes(KEY) && !raw.includes('relay-secret'))
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ---- 046 E2E 四场景 (集成级 + renderer 静态断言, 无真机 UI) -------------- */

test('046 E2E-1 新用户填 xiom/coding 首请求: models 可见→带 tools 成功→轨迹可查', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('sub:opus-x', { qualityTier: 5 })],
    script: { 'sub:opus-x': { content: '', toolCalls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.txt"}' } }] } },
    usage,
  })
  try {
    const models = await env.send('/v1/models', undefined, 'GET')
    assert.ok(models.json.data.some((e) => e.id === 'xiom/coding'), '新用户在模型表能看到别名')
    const r = await env.send('/v1/chat/completions', chat('xiom/coding', { tools: TOOLS }))
    assert.equal(r.status, 200, r.text)
    assert.equal(r.json.model, 'sub:opus-x')
    assert.equal(r.json.choices[0].message.tool_calls[0].function.name, 'read_file')
    await settle()
    const [row] = usage.recent(5, Date.now(), { alias: 'coding' })
    assert.equal(row.routeTrace.selectedModel, 'sub:opus-x')
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('046 E2E-2 预算拦截: 超单次上限当场 403, 付费零调用, 文案说清未花钱', async () => {
  const env = await setup({
    candidates: [cand('openai:gpt-5.5', { channel: 'openai', riskTag: 'official_api', qualityTier: 5 })],
    script: { 'openai:gpt-5.5': { content: '不该被调用' } },
    routingConfig: {
      guardrails: { global: { allowPaidFallback: true, currency: 'USD', maxCostPerRequest: 0.0000001 } },
      aliases: { 'xiom/coding': { allowPaidFallback: true } } },
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/coding', { tools: TOOLS }))
    assert.equal(r.status, 403)
    assert.match(r.json.error.message, /未产生费用/)
    assert.match(r.json.error.message, /调整|subscription/, '给下一步动作')
    assert.deepEqual(noCalls(env.stub.state, ['openai:gpt-5.5']), [])
  } finally { await env.close() }
})

test('046 E2E-3 风险渠道默认排除: 高质量 avoid_auto 不抢订阅候选, 手动开启才进且审计可查 (AC-13/14)', async () => {
  const dir = tmp()
  const cfg = createRoutingConfig({ dataDir: dir })
  cfg.setChannelMeta('risky', { riskTag: 'avoid_auto', riskBasis: '条款风险', riskCheckedAt: Date.now() })
  const candidates = [
    cand('risky:opus-x', { riskTag: 'avoid_auto', qualityTier: 5 }),
    cand('sub:chat', { qualityTier: 3 }),
  ]
  const script = { 'risky:opus-x': { content: '风险答复' }, 'sub:chat': { content: '订阅答复' } }
  const env = await setup({ candidates, script, routingConfig: cfg })
  try {
    const r = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(r.json.model, 'sub:chat', '默认排除风险渠道, 不因质量高被选中')
    assert.deepEqual(noCalls(env.stub.state, ['risky:opus-x']), [])
  } finally { await env.close() }
  cfg.setChannelMeta('risky', { allowAutoOverride: true })
  const audit = cfg.auditLog()
  assert.ok(audit.some((e) => e.channel === 'risky' && e.field === 'allowAutoOverride' && e.to === true),
    '手动开启审计可查')
  const reopened = createRoutingConfig({ dataDir: dir })
  assert.equal(reopened.channelMetaOf('risky').allowAutoOverride, true, '开启状态落盘可恢复')
  assert.ok(reopened.auditLog().length >= 2)
  rmSync(dir, { recursive: true, force: true })
})

test('046 E2E-4 轨迹查看: 账本筛选/导出 + renderer 静态断言 (非真机 UI)', async () => {
  const dir = tmp()
  const usage = createUsage({ dir })
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'sub:chat': { content: '好' } },
    usage,
  })
  try {
    await env.send('/v1/chat/completions', chat('xiom/auto'))
    await settle()
    assert.equal(usage.recent(10, Date.now(), { alias: 'auto' }).length, 1)
    assert.match(usage.traceCsv(30), /xiom\/auto/)
    usage.noteTraceView()
    assert.equal(usage.metrics(30).traceViews, 1)
    const appJs = readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8')
    for (const needle of ['routeTrace', '导出轨迹', '意图别名与护栏', 'xiom/coding', '额度未知', '仍需全局开关同时开启', '询问（当前按拦截）']) {
      assert.ok(appJs.includes(needle), 'renderer 缺 ' + needle)
    }
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

/* ---- 048 宣称口径 --------------------------------------------------------- */

test('048 宣称口径: 只宣称近7天验证数注日期, 收录/中文分开, 标签变更入说明, 未签名明示', () => {
  const now = Date.now()
  const summary = channelClaimSummary({
    now, catalogued: 77, chineseCoverage: 12,
    doc: {
      channelMeta: {
        fresh: { riskTag: 'subscription_login', lastVerifiedAt: now - DAY_MS },
        edge: { riskTag: 'free_tier', lastVerifiedAt: now - 7 * DAY_MS },
        stale: { riskTag: 'official_api', riskBasis: 'x', lastVerifiedAt: now - 8 * DAY_MS },
        never: { riskTag: 'terms_unverified' },
      },
      audit: [{ at: now, channel: 'stale', field: 'riskTag', from: 'terms_unverified', to: 'official_api', actor: 'user' }],
    },
  })
  assert.equal(summary.verifiedWithin7d, 2, '过期/未验证不进宣称数')
  assert.match(summary.verifiedClaim, /最近 7 天验证通过 2 个渠道（截至 \d{4}-\d{2}-\d{2}）/)
  assert.match(summary.cataloguedClaim, /收录 77 家（收录不等于已验证可用）/)
  assert.match(summary.chineseClaim, /中文覆盖单列/)
  assert.equal(summary.labelChanges.length, 1)
  assert.match(summary.unsignedClaim, /未签名/)
  assert.ok(!JSON.stringify(summary).includes('免费 Token'))
})

/* ---- 049 开关 + 快照回滚演练 ---------------------------------------------- */

test('049 演练: 开关关闭走旧路径(显式照常/别名报错), 重开恢复别名', async () => {
  const dir = tmp()
  const cfg = createRoutingConfig({ dataDir: dir })
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'sub:chat': { content: '显式答复' } },
    routingConfig: cfg,
  })
  try {
    const on = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(on.status, 200)
    cfg.update({ features: { intentAliases: false } })
    const alias = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(alias.status, 503)
    assert.equal(alias.json.error.code, 'alias_disabled')
    const before = callsFor(env.stub.state, 'sub:chat')
    const explicit = await env.send('/v1/chat/completions', chat('sub:chat'))
    assert.equal(explicit.status, 200, '开关关后显式模型旧路径照常')
    assert.equal(callsFor(env.stub.state, 'sub:chat'), before + 1)
    const models = await env.send('/v1/models', undefined, 'GET')
    assert.equal(models.json.data.some((e) => e.id.startsWith('xiom/')), false)
    cfg.update({ features: { intentAliases: true } })
    const back = await env.send('/v1/chat/completions', chat('xiom/auto'))
    assert.equal(back.status, 200, '重开后别名恢复')
  } finally { await env.close(); rmSync(dir, { recursive: true, force: true }) }
})

test('049 演练: 快照回滚恢复别名/护栏/风险标签, 回滚不删轨迹 (AC-18)', async () => {
  const dir = tmp()
  const dataDir = join(dir, 'data')
  const cfg = createRoutingConfig({ dataDir })
  cfg.update({
    aliases: { 'xiom/coding': { allowPaidFallback: true, maxCostPerRequest: 2 } },
    guardrails: { global: { allowPaidFallback: true, currency: 'USD', maxCostPerDay: 5 } },
  })
  cfg.setChannelMeta('risky', { riskTag: 'avoid_auto', riskBasis: '演练依据' })
  const usage = createUsage({ dir: join(dir, 'usage') })
  usage.record({ model: 'xiom/auto', alias: 'auto', channel: 'sub', status: 200,
    routeTrace: { requestId: 'req_drill', alias: 'xiom/auto', selectedChannel: 'sub', selectedModel: 'sub:chat', attempts: [] } })
  const snaps = createSnapshots({ files: defaultFiles(dir, dataDir), dir: join(dir, 'snaps') })
  const taken = snaps.create('manual')
  const routingSnap = taken.find((s) => s.fileId === 'routing')
  assert.ok(routingSnap, 'routing.json 进快照集')
  /* 改坏: 关别名、放开上限、改标签 */
  cfg.update({ features: { intentAliases: false },
    guardrails: { global: { allowPaidFallback: true, currency: 'USD', maxCostPerDay: 999 } } })
  cfg.setChannelMeta('risky', { riskTag: 'free_tier' })
  assert.equal(cfg.get().features.intentAliases, false)
  const restored = snaps.restore(routingSnap.id)
  assert.ok(restored.preSnapshot, '回滚前自动留 pre-restore, 回滚本身可撤销')
  const after = createRoutingConfig({ dataDir })
  assert.equal(after.get().features.intentAliases, true, '别名开关恢复')
  assert.equal(after.get().guardrails.global.maxCostPerDay, 5, '护栏恢复')
  assert.equal(after.get().aliases['xiom/coding'].maxCostPerRequest, 2, '别名护栏恢复')
  assert.equal(after.channelMetaOf('risky').riskTag, 'avoid_auto', '风险标签恢复')
  assert.equal(usage.recent(5).length, 1, '回滚不删轨迹账本')
  assert.equal(usage.recent(5)[0].routeTrace.requestId, 'req_drill')
  rmSync(dir, { recursive: true, force: true })
})

test('049/AC-18 旧配置迁移: 无 routing.json/旧字段回默认且不丢未知字段', () => {
  const fresh = normalizeRoutingConfig(null)
  assert.equal(fresh.features.intentAliases, true)
  assert.equal(fresh.guardrails.global.allowPaidFallback, false, '付费 fallback 默认关')
  assert.equal(fresh.aliases['xiom/subscription'].allowPaidFallback, false)
  const legacy = normalizeRoutingConfig({ futureField: { keep: true }, aliases: { enabled: false } })
  assert.deepEqual(legacy.futureField, { keep: true })
  assert.equal(legacy.features.intentAliases, false, '旧 aliases.enabled 迁移为开关')
  const dir = tmp()
  try {
    writeFileSync(join(dir, 'routing.json'), '{broken json')
    const cfg = createRoutingConfig({ dataDir: dir })
    assert.equal(cfg.get().features.intentAliases, true, '损坏配置回默认不崩')
    assert.ok(existsSync(join(dir, 'routing.json.broken')), '损坏原文保留')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('045 显式模型不回归: 不枚举候选、不带别名头语义 (AC-16)', async () => {
  const env = await setup({
    candidates: [cand('sub:chat')],
    script: { 'fine:chat': { content: '显式答复' } },
  })
  try {
    const r = await env.send('/v1/chat/completions', chat('fine:chat'))
    assert.equal(r.status, 200)
    assert.equal(r.json.choices[0].message.content, '显式答复')
    assert.equal(env.enumerated(), 0)
    assert.equal(r.headers['x-xiom-alias'], undefined)
  } finally { await env.close() }
})
