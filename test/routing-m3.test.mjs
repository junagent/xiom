/* M3 (026-033): routeTrace 落账本、脱敏、保留、筛选、导出、本地指标。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGateway } from '../gateway.mjs'
import { createUsage, dayKey, scrubLedgerText, shapeRouteTrace } from '../usage.mjs'
import { startChannelStub } from './channel-stub.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'xiom-m3-'))
const trace = (extra = {}) => ({
  requestId: 'req_abc', timestamp: Date.now(), alias: 'xiom/auto',
  selectedChannel: 'sub', selectedModel: 'sub:chat', candidateCount: 3,
  skipped: [{ id: 'x:y', channel: 'x', reason: 'cooling' }],
  attempts: [{ model: 'a:one', channel: 'a', status: 500, ok: false, ms: 10, error: 'raw secret' },
    { model: 'sub:chat', channel: 'sub', status: 200, ok: true, ms: 20 }],
  fallbackReason: 'attempt_1_http_500', estimatedCost: 0.01, actualCost: 0.008,
  currency: 'CNY', priceSource: 'builtin', costBasis: 'paid',
  latencyMs: 30, ttftMs: 12, inputTokens: 4, outputTokens: 2,
  degraded: true, degradeReason: 'below_top_quality_tier',
  score: 88, scoreBreakdown: { quality: 80, health: 90, latency: 70, cost: 60, quota: 50, affinity: 50 },
  guardrail: { allowPaidFallback: false, maxCostPerRequest: 1, currency: 'CNY', blocked: false },
  prompt: '绝不能落盘', messages: [{ role: 'user', content: 'secret' }], apiKey: 'sk-abcdefgh12345678',
  ...extra,
})

test('026/027 routeTrace 落盘白名单: 无 prompt/密钥/完整 keyId, 大小有上限', () => {
  const dir = tmp()
  try {
    const usage = createUsage({ dir })
    const row = usage.record({
      model: 'xiom/auto', alias: 'auto', selectedModel: 'sub:chat', channel: 'sub',
      keyId: 'full-key-id-123456', status: 200, ms: 30, requestId: 'req_abc',
      error: 'upstream sk-abcdefgh12345678 Bearer abcdefgh1234 prompt-leak',
      routeTrace: trace({ skipped: Array.from({ length: 40 }, (_, i) => ({ id: 'm' + i, reason: 'cooling' })) }),
    })
    assert.equal(row.routeTrace.alias, 'xiom/auto')
    assert.equal(row.routeTrace.skipped.length, 20)
    assert.equal(row.routeTrace.skippedTruncated, true)
    assert.equal(row.routeTrace.skippedReasons.cooling, 40)
    assert.equal(row.routeTrace.attempts[0].errorClass, 'http_500')
    assert.match(row.keyId, /^kh_[0-9a-f]{12}$/)
    const raw = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.jsonl'))), 'utf8')
    for (const bad of ['绝不能落盘', 'sk-abcdefgh', 'full-key-id', 'raw secret', 'prompt-leak'.slice(0, 6) + '-leak' === 'prompt-leak' ? 'Bearer abcdefgh' : 'x']) {
      assert.ok(!raw.includes(bad), '账本不应含 ' + bad)
    }
    assert.equal(shapeRouteTrace(null), null)
    assert.ok(!scrubLedgerText('api_key=xyz123456').includes('xyz123456'))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('026 旧 JSONL 行兼容: 无 routeTrace 可读, 旧 keyId 读取时哈希', () => {
  const dir = tmp()
  try {
    const day = dayKey()
    writeFileSync(join(dir, 'usage-' + day + '.jsonl'),
      JSON.stringify({ t: Date.now(), model: 'old:model', channel: 'old', keyId: 'legacy-key', status: 200, ms: 5 }) + '\n')
    const usage = createUsage({ dir })
    const [row] = usage.recent(5)
    assert.equal(row.model, 'old:model')
    assert.equal(row.routeTrace, null)
    assert.match(row.keyId, /^kh_/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('030/031/033 筛选、轨迹导出与本地指标', () => {
  const dir = tmp()
  try {
    const usage = createUsage({ dir })
    usage.record({ model: 'xiom/auto', alias: 'auto', channel: 'sub', status: 200, degraded: true, routeTrace: trace() })
    usage.record({ model: 'xiom/cheap', alias: 'cheap', channel: 'paid', status: 403,
      routeTrace: trace({ alias: 'xiom/cheap', degraded: false, errorCode: 'budget_exceeded', guardrail: { blocked: true, blockReason: 'budget_exceeded' } }) })
    usage.record({ model: 'plain:model', channel: 'plain', status: 200 })
    assert.equal(usage.recent(10, Date.now(), { alias: 'auto' }).length, 1)
    assert.equal(usage.recent(10, Date.now(), { channel: 'paid' }).length, 1)
    assert.equal(usage.recent(10, Date.now(), { degraded: true }).length, 1)
    assert.equal(usage.recent(10, Date.now(), { blocked: true }).length, 1)
    const csv = usage.traceCsv(30)
    assert.match(csv, /request_id,alias,selected_channel/)
    assert.match(csv, /cooling:1/)
    assert.match(csv, /budget_exceeded/)
    assert.ok(!csv.includes('绝不能落盘'))
    usage.noteTraceView(); usage.noteTraceView()
    const m = usage.metrics(30)
    assert.equal(m.aliasCalls, 2)
    assert.equal(m.fallbackCalls, 2)
    assert.equal(m.budgetBlocked, 1)
    assert.equal(m.traceViews, 2)
    assert.match(usage.report(7), /路由轨迹/)
    usage.clearLocalMetrics()
    assert.equal(usage.metrics(30).traceViews, 0)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('032 保留期清理边界: 30 天免费窗口删旧留新', () => {
  const dir = tmp()
  try {
    const usage = createUsage({ dir, keepDays: 30 })
    const now = Date.now()
    usage.record({ t: now - 40 * 86400000, model: 'old:model', status: 200 })
    usage.record({ t: now - 29 * 86400000, model: 'edge:model', status: 200 })
    usage.record({ t: now, model: 'new:model', status: 200 })
    assert.equal(usage.prune(now), 1)
    assert.deepEqual(usage.recent(10, now).map((r) => r.model).sort(), ['edge:model', 'new:model'])
    usage.setKeepDays(180)
    assert.equal(usage.keepDays, 180)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('026/028 网关别名请求轨迹落账 + x-xiom 头', async () => {
  const dir = tmp()
  const stub = await startChannelStub({ models: ['sub:chat'], script: { 'sub:chat': { content: '好' } } })
  const usage = createUsage({ dir })
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + stub.port, upstreamKey: () => 'relay-secret',
    getKey: () => '', keys: () => [], usage,
    routingCandidates: () => [{ id: 'sub:chat', channel: 'sub', riskTag: 'subscription_login', supportsTools: true, healthState: 'ok', ttfbMs: 100 }],
    log: () => {},
  })
  try {
    await gateway.start({ host: '127.0.0.1', port: 0 })
    gateway.setKey('m3-key')
    const payload = JSON.stringify({ model: 'xiom/auto', messages: [{ role: 'user', content: 'hi secret prompt' }] })
    const res = await new Promise((resolve, reject) => {
      const call = httpRequest('http://127.0.0.1:' + gateway.state.port + '/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload), authorization: 'Bearer m3-key' },
      }, (r) => { const c = []; r.on('data', (x) => c.push(x)); r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, text: Buffer.concat(c).toString() })) })
      call.on('error', reject); call.end(payload)
    })
    assert.equal(res.status, 200)
    assert.equal(res.headers['x-xiom-selected-model'], 'sub:chat')
    assert.ok(res.headers['x-xiom-request-id'])
    await new Promise((r) => setTimeout(r, 50))
    const [row] = usage.recent(5)
    assert.equal(row.routeTrace.alias, 'xiom/auto')
    assert.equal(row.routeTrace.selectedModel, 'sub:chat')
    assert.equal(row.routeTrace.attempts.length, 1)
    assert.ok(row.routeTrace.guardrail)
    assert.equal(row.requestId, row.routeTrace.requestId)
    const raw = readFileSync(join(dir, readdirSync(dir).find((f) => f.endsWith('.jsonl'))), 'utf8')
    assert.ok(!raw.includes('secret prompt'))
  } finally {
    await gateway.stop(); await stub.close(); rmSync(dir, { recursive: true, force: true })
  }
})
