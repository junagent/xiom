/* M4 (034-043): 风险 UI 数据、确认审计、验证分级、健康、过期降级、验证成本、
   别名设置、/health 增量、诊断脱敏。额度一律未知, 不估算冒充 (D2)。 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, request as httpRequest } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ALIAS_CARDS, auditToCsv, auditToMarkdown, autoEnableConfirmText, channelView,
  computeChannelHealth, healthRoutingSummary, median, riskTagView, securityPosture,
  verificationFreshness, verifyDecision, DAY_MS,
} from '../channel-health.mjs'
import { createRoutingConfig, routingDiagnosticsSummary, effectiveGuardrails } from '../routing-config.mjs'
import { filterCandidates, scoreCandidates } from '../routing.mjs'
import { createGateway } from '../gateway.mjs'
import { createCatalog } from '../catalog.mjs'
import { createUsage } from '../usage.mjs'
import { jsonEntry, maskDeep, readmeText } from '../diagnostics.mjs'

const tmp = () => mkdtempSync(join(tmpdir(), 'xiom-m4-'))
const NOW = 1766400000000

test('034 风险标签: 中文标签+核实日期+默认不进 auto 注明, 不只靠颜色', () => {
  const avoid = riskTagView({ riskTag: 'avoid_auto', riskCheckedAt: NOW - DAY_MS }, NOW)
  assert.equal(avoid.label, '不建议自动路由')
  assert.equal(avoid.autoEligible, false)
  assert.match(avoid.defaultNote, /默认不进 xiom\/auto/)
  assert.match(avoid.riskCheckedLabel, /^核实于 \d{4}-\d{2}-\d{2}$/)
  assert.equal(avoid.canEnableAuto, true)
  const manual = riskTagView({ riskTag: 'manual_only', allowAutoOverride: true }, NOW)
  assert.equal(manual.label, '仅手动指定')
  assert.equal(manual.autoEligible, false, 'manual_only 永不自动')
  assert.equal(manual.canEnableAuto, false, 'manual_only 不提供开启')
  const unknown = riskTagView({}, NOW)
  assert.equal(unknown.label, '条款未确认')
  assert.equal(unknown.riskCheckedLabel, '核实日期未知', '无日期明示未知不编造')
  const officialNoBasis = riskTagView({ riskTag: 'official_api' }, NOW)
  assert.equal(officialNoBasis.riskTag, 'terms_unverified', '无依据不得标 official_api')
})

test('035/036 手动开启确认文案 + 审计写入与导出, 不含密钥/prompt', () => {
  const dir = tmp()
  try {
    const cfg = createRoutingConfig({ dataDir: dir })
    cfg.setChannelMeta('risky', { riskTag: 'avoid_auto', riskBasis: '内部依据原文', riskCheckedAt: NOW }, { now: NOW })
    assert.match(autoEnableConfirmText('risky', 'avoid_auto'), /账号受限.*xiom\/auto.*审计/)
    cfg.setChannelMeta('risky', { allowAutoOverride: true }, { now: NOW + 1000 })
    cfg.setChannelMeta('risky', { allowAutoOverride: false }, { now: NOW + 2000 })
    const audit = cfg.auditLog()
    assert.deepEqual(audit.map((e) => [e.field, e.from, e.to]), [
      ['riskTag', 'terms_unverified', 'avoid_auto'],
      ['allowAutoOverride', false, true],
      ['allowAutoOverride', true, false],
    ])
    const csv = auditToCsv(audit)
    assert.match(csv, /at_iso,channel,field,from,to,actor/)
    assert.match(csv, /risky,allowAutoOverride,false,true,user/)
    assert.match(auditToMarkdown(audit), /# XIOM 渠道风险审计记录/)
    for (const out of [csv, auditToMarkdown(audit)]) {
      assert.ok(!out.includes('内部依据原文'), '导出不带 riskBasis 原文')
    }
    /* manual_only 开启在配置层被强制关, 审计不产生开启记录 */
    cfg.setChannelMeta('locked', { riskTag: 'manual_only', allowAutoOverride: true }, { now: NOW })
    assert.equal(cfg.channelMetaOf('locked').allowAutoOverride, false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('038 健康统计: 样本不足不伪造百分比、TTFT 中位、五态、额度未知', () => {
  const rows = (n, ok, ttfb) => Array.from({ length: n }, (_, i) => ({
    t: NOW - i * 3600000, status: i < ok ? 200 : 500, ttfbMs: ttfb + i * 10, purpose: '',
  }))
  const few = computeChannelHealth({ rows: rows(3, 3, 100), meta: {}, now: NOW })
  assert.equal(few.successRate7d, null)
  assert.match(few.successRateLabel, /样本不足（近 7 天 3 次/)
  assert.equal(few.ttftP50Ms, 110)
  const many = computeChannelHealth({
    rows: [...rows(10, 9, 200), { t: NOW, status: 200, ttfbMs: 9999, purpose: 'verify' }],
    meta: { lastVerifiedAt: NOW - DAY_MS, verifyMethod: ['minimal_request'] }, now: NOW,
  })
  assert.equal(many.successRate7d, 0.9, 'verify 行不进真实成功率')
  assert.equal(many.verifyCalls7d, 1)
  assert.equal(many.healthLevel, 'healthy')
  assert.deepEqual(many.verifyMethod, ['minimal_request'])
  assert.equal(many.quota.known, false)
  assert.equal(many.quota.resetAt, null)
  assert.match(many.quota.resetLabel, /未知/)
  assert.equal(computeChannelHealth({ rows: [], meta: {}, now: NOW }).healthLevel, 'unknown')
  assert.equal(computeChannelHealth({ rows: rows(10, 5, 100), meta: {}, now: NOW }).healthLevel, 'degraded')
  assert.equal(computeChannelHealth({ rows: [], meta: {}, coolingUntil: NOW + 1000, now: NOW }).healthLevel, 'cooldown')
  assert.equal(computeChannelHealth({ rows: [], meta: {}, circuitOpen: true, now: NOW }).healthLevel, 'circuit_open')
  assert.equal(median([300, 100, 200]), 200)
  assert.equal(median([]), null)
  const view = channelView({ channel: 'sub', meta: { riskTag: 'subscription_login' }, rows: [], models: ['sub:a'], now: NOW })
  assert.equal(view.health.quota.remainingLabel, '未知', '订阅额度明示未知, 不用账本推算')
  assert.equal(view.capabilities.tool_call.statusLabel, '未验证', '未验证与验证失败区分')
})

test('039 验证过期: 7/30 天边界、coding 工具候选排除、评分降权', () => {
  assert.equal(verificationFreshness(null, NOW).state, 'never')
  assert.equal(verificationFreshness(NOW - 7 * DAY_MS, NOW).state, 'fresh', '恰 7 天未过期')
  assert.equal(verificationFreshness(NOW - 7 * DAY_MS - 1, NOW).state, 'expired')
  assert.equal(verificationFreshness(NOW - 30 * DAY_MS, NOW).state, 'expired', '恰 30 天未 stale')
  assert.equal(verificationFreshness(NOW - 30 * DAY_MS - 1, NOW).state, 'stale')
  const cand = (id, lastVerifiedAt) => ({
    id, channel: 'c', riskTag: 'subscription_login', supportsTools: true, lastVerifiedAt,
  })
  const { kept, skipped } = filterCandidates(
    [cand('c:fresh', NOW - DAY_MS), cand('c:stale', NOW - 31 * DAY_MS)],
    { alias: 'coding', needsTools: true, now: NOW, guardrails: {} })
  assert.deepEqual(kept.map((c) => c.id), ['c:fresh'])
  assert.equal(skipped[0].reason, 'verification_expired')
  /* 非 coding 或无工具需求时 stale 仍可进候选 (显式指定更不受影响) */
  assert.equal(filterCandidates([cand('c:stale', NOW - 31 * DAY_MS)],
    { alias: 'auto', needsTools: true, now: NOW, guardrails: {} }).kept.length, 1)
  const scored = scoreCandidates([
    { id: 'a:x', healthState: 'ok', ttfbMs: 300, lastVerifiedAt: NOW - DAY_MS },
    { id: 'b:x', healthState: 'ok', ttfbMs: 300, lastVerifiedAt: NOW - 8 * DAY_MS },
  ], { alias: 'auto', now: NOW })
  assert.equal(scored[0].id, 'a:x', '过期者降权排后')
  assert.equal(scored[1].verificationExpired, true)
  assert.ok(scored[1].breakdown.health < scored[0].breakdown.health)
})

test('040 验证成本控制: 手动随时、自动默认关且每日至多一次', () => {
  assert.equal(verifyDecision({ trigger: 'manual', now: NOW }).allowed, true)
  assert.equal(verifyDecision({ trigger: 'auto', autoDaily: false, now: NOW }).allowed, false)
  assert.equal(verifyDecision({ trigger: 'auto', autoDaily: true, lastAutoVerifyAt: NOW - 3600000, now: NOW }).allowed, false)
  assert.equal(verifyDecision({ trigger: 'auto', autoDaily: true, lastAutoVerifyAt: NOW - DAY_MS, now: NOW }).allowed, true)
  assert.equal(verifyDecision({ trigger: 'auto', autoDaily: true, lastAutoVerifyAt: null, now: NOW }).allowed, true)
})

test('041 别名任务卡七张 + 三层护栏取最严', () => {
  assert.deepEqual(ALIAS_CARDS.map((c) => c.id),
    ['xiom/auto', 'xiom/coding', 'xiom/fast', 'xiom/cheap', 'xiom/subscription', 'xiom/free', 'xiom/vision'])
  const eff = effectiveGuardrails({
    guardrails: {
      global: { allowPaidFallback: true, maxCostPerRequest: 5, maxCostPerDay: 50 },
      perAlias: { 'xiom/coding': { maxCostPerRequest: 2 } },
      perKey: { k1: { allowPaidFallback: false, maxCostPerDay: 10 } },
    },
    aliases: { 'xiom/coding': { allowPaidFallback: true } },
  }, { alias: 'coding', keyId: 'k1' })
  assert.equal(eff.allowPaidFallback, false, '任一层关即关')
  assert.equal(eff.maxCostPerRequest, 2)
  assert.equal(eff.maxCostPerDay, 10)
})

test('042/043 health 聚合不带渠道明细 + 安全文案三类密钥分开写', () => {
  const summary = healthRoutingSummary({
    doc: {
      features: { intentAliases: true },
      aliases: { 'xiom/auto': { enabled: true }, 'xiom/free': { enabled: false } },
      guardrails: { global: { allowPaidFallback: false, unknownPricePolicy: 'fail_closed' } },
      channelMeta: {
        'secret-channel-name': { riskTag: 'subscription_login', lastVerifiedAt: NOW },
        risky: { riskTag: 'avoid_auto' },
      },
    },
    channels: ['secret-channel-name', 'risky'],
    now: NOW,
  })
  assert.equal(summary.aliasesAvailable, 1)
  assert.equal(summary.defaultSafeCandidates, 1)
  assert.equal(summary.lastVerifiedAt, NOW)
  assert.equal(summary.quota, 'unknown')
  assert.ok(!JSON.stringify(summary).includes('secret-channel-name'), '聚合不暴露渠道名')
  const posture = securityPosture({ host: '127.0.0.1', port: 8326, sealAvailable: false })
  assert.equal(posture.listen.loopbackOnly, true)
  const text = posture.lines.join('\n')
  assert.match(text, /127\.0\.0\.1:8326/)
  assert.match(text, /safeStorage 不可用.*明文/)
  assert.match(text, /直连上游密钥.*拒绝保存/)
  assert.match(text, /附加密钥.*sha256/)
  assert.match(text, /未签名/)
  assert.match(securityPosture({ host: '0.0.0.0', port: 8326 }).lines[0], /局域网/)
  /* 诊断摘要带审计与开关, 不带 riskBasis/密钥; maskDeep 兜底 */
  const diag = routingDiagnosticsSummary({
    channelMeta: { a: { riskTag: 'avoid_auto', riskBasis: '依据原文', allowAutoOverride: true } },
    audit: [{ at: NOW, channel: 'a', field: 'allowAutoOverride', from: false, to: true, actor: 'user' }],
  })
  assert.equal(diag.audit.length, 1)
  assert.ok(!JSON.stringify(diag).includes('依据原文'))
  const masked = jsonEntry('x.json', { apiKey: 'sk-abcdefgh12345678', prompt: 'hi', nested: { token: 'tok-123456789' } })
  assert.ok(!masked.text.includes('sk-abcdefgh12345678'))
  assert.ok(!masked.text.includes('tok-123456789'))
  assert.equal(maskDeep({ key: 'abcdefgh1234' }).key.includes('••••'), true)
  assert.match(readmeText(), /security\.json/)
})

test('034/041 renderer: 别名面板入口、额度未知、确认流程、空状态', () => {
  const app = readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8')
  const html = readFileSync(new URL('../renderer/index.html', import.meta.url), 'utf8')
  assert.match(html, /id="xiom-alias"/)
  assert.match(app, /xiom-alias-panel/)
  assert.match(app, /额度余量：未知，重置时间：未知/)
  assert.match(app, /needsConfirm/)
  assert.match(app, /还没有连接任何渠道/)
  assert.match(app, /aria-label.*关闭别名面板|关闭别名面板/)
})

/* 037/040 集成: 四级验证对 stub 上游, verify 记账, 能力落 channelMeta。 */
async function gradedSetup() {
  const server = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/v1/models') {
      const body = JSON.stringify({ object: 'list', data: [{ id: 'good:chat' }, { id: 'text:chat' }] })
      res.writeHead(200, { 'content-type': 'application/json' })
      return res.end(body)
    }
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = JSON.parse(raw || '{}')
      const model = String(body.model ?? '')
      if (body.stream === true) {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'pong' } }] }) + '\n\n')
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      const wantsTool = Array.isArray(body.tools) && body.tools.length > 0
      const message = wantsTool && model.startsWith('good:')
        ? { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'xiom_ping', arguments: '{}' } }] }
        : { role: 'assistant', content: 'pong' }
      const payload = JSON.stringify({ choices: [{ message, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(payload)
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const dir = tmp()
  const catalog = createCatalog({ file: join(dir, 'catalog.json') })
  const usage = createUsage({ dir: join(dir, 'usage') })
  const routingConfig = createRoutingConfig({ dataDir: dir })
  routingConfig.setChannelMeta('good', { riskTag: 'subscription_login' })
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + server.address().port,
    upstreamKey: () => 'relay-secret',
    getKey: () => '', keys: () => [],
    catalog, usage, routingConfig, log: () => {},
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey('m4-key')
  return { server, dir, catalog, usage, routingConfig, gateway,
    close: async () => { await gateway.stop(); catalog.close(); server.close(); rmSync(dir, { recursive: true, force: true }) } }
}

test('037/040 分级验证: 四级结果、能力落盘、verify 记账不偷耗', async () => {
  const env = await gradedSetup()
  try {
    const result = await env.gateway.probe({
      models: ['good:chat', 'text:chat'],
      levels: ['model_list', 'minimal_request', 'tool_call', 'streaming'],
      concurrency: 2, timeoutMs: 5000,
    })
    const good = result.results.find((r) => r.model === 'good:chat')
    const text = result.results.find((r) => r.model === 'text:chat')
    assert.equal(good.ok, true)
    assert.deepEqual(Object.values(good.levels).map((l) => l.status),
      ['verified', 'verified', 'verified', 'verified'])
    assert.equal(text.levels.tool_call.status, 'failed', '只回文本 = 工具验证失败, 与未验证区分')
    assert.equal(text.levels.minimal_request.status, 'verified')
    assert.equal(text.ok, false)
    const meta = env.routingConfig.channelMetaOf('good')
    assert.equal(meta.capabilities.toolCall.status, 'verified')
    assert.ok(meta.lastVerifiedAt > 0)
    assert.deepEqual(meta.verifyMethod, ['model_list', 'minimal_request', 'tool_call', 'streaming'])
    assert.equal(env.catalog.get('good:chat').supportsTools, true)
    assert.equal(env.catalog.get('text:chat').supportsTools, false)
    const verifyRows = env.usage.rowsInWindow(1).filter((r) => r.purpose === 'verify')
    assert.equal(verifyRows.length, 6, '每模型 3 个真实验证请求记账 (model_list 不耗 token)')
    assert.ok(verifyRows.every((r) => r.inputTokens === 3 || r.path.endsWith('streaming')))
    assert.ok(verifyRows.every((r) => !JSON.stringify(r).includes('relay-secret')), '账本无密钥')
    /* 默认 probe 仍是旧体检行为: 只跑 minimal_request */
    const legacy = await env.gateway.probe({ models: ['good:chat'], timeoutMs: 5000 })
    assert.deepEqual(legacy.levels, ['minimal_request'])
    assert.equal(legacy.ok, 1)
  } finally { await env.close() }
})

test('042 /health 旧字段不变 + routing 聚合增量, 无渠道明细/密钥', async () => {
  const env = await gradedSetup()
  try {
    env.catalog.note({ model: 'good:chat', ok: true, ms: 100 })
    const body = await new Promise((resolve, reject) => {
      const call = httpRequest('http://127.0.0.1:' + env.gateway.state.port + '/health', (res) => {
        const chunks = []
        res.on('data', (c) => chunks.push(c))
        res.on('end', () => resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))))
      })
      call.on('error', reject)
      call.end()
    })
    assert.equal(body.ok, true)
    assert.equal(body.models, '/v1/models')
    assert.ok(body.timeouts && body.channels !== undefined && body.listen, '旧字段保留')
    assert.equal(body.routing.aliasesAvailable, 7)
    assert.equal(body.routing.defaultSafeCandidates, 1)
    assert.equal(body.routing.guardrails.unknownPricePolicy, 'fail_closed')
    assert.equal(body.routing.quota, 'unknown')
    assert.ok(!JSON.stringify(body.routing).includes('good'), 'routing 聚合不带渠道名')
    assert.ok(!JSON.stringify(body).includes('m4-key'), 'health 不带密钥')
  } finally { await env.close() }
})
