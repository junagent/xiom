/**
 * 无网契约加固测试：公共 SSE 解析、错误归一化、usage 结构化提取、路由轨迹说明、
 * Anthropic 缓存统计映射、客户端一键配置（备份/幂等/拒绝损坏文件）、AI 排查报告脱敏。
 * 全部纯本地：临时目录 + 纯函数，不联网、不读真实用户目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateRawSync } from 'node:zlib'

import { normaliseSseText, sseDataOfFrame, createSseParser } from '../sse.mjs'
import { deepErrorText, upstreamErrorText, usageFromText, routeSummaryOf, routeSummaryHeader, ROUTE_SKIP_REASON_CODES,
  createRoutingStats, recordRoutingDecision, routingStatsSummary } from '../gateway.mjs'
import { SKIP } from '../routing.mjs'
import { createAnthropicTranslator, anthropicErrorTypeOf } from '../gateway-anthropic.mjs'
import { listClients, clientPlan, applyClient, revertClient, backupPathFor, backupStamp, cleanCtx, genericEnv } from '../clients.mjs'
import { troubleshootReport, scrubText, maskDeep, shortenPath, writeBundle, collectLogs, jsonEntry, readmeText } from '../diagnostics.mjs'

const tmpHome = () => mkdtempSync(join(tmpdir(), 'xiom-clients-'))
const KEY = 'xiom-0123456789abcdefghijklmnopqrstuvwxyz'
const CTX = { baseUrl: 'http://127.0.0.1:8326/', apiKey: KEY, model: '' }

/* ---- SSE ------------------------------------------------------------------------------ */
test('SSE：CRLF 与孤立 CR 都归一成 LF', () => {
  assert.equal(normaliseSseText('a\r\nb\rc\n'), 'a\nb\nc\n')
})

test('SSE：多行 data 以换行拼接，注释行与 event/id 字段被忽略', () => {
  const frame = [': keep-alive', 'event: message', 'id: 7', 'data: {"a":1,', 'data:  "b":2}'].join('\n')
  assert.equal(sseDataOfFrame(frame), '{"a":1,\n "b":2}')
  assert.equal(sseDataOfFrame('data: one\ndata: two\n\ndata: tail'), 'one\ntwo\ntail', '空行只分隔事件，不截断同一块的 data 行')
  assert.equal(sseDataOfFrame('event: ping\n: only comment'), '')
  assert.equal(sseDataOfFrame('data'), '')
})

test('SSE：跨块分帧 + CRLF + 截断末帧在 flush 时仍交付', () => {
  const got = []
  const parser = createSseParser((d) => got.push(d))
  parser.push('data: {"n":1}\r\n')
  assert.deepEqual(got, [], '只有一行结束不能触发事件')
  parser.push('\r\ndata: {"n":2}\r\n\r\ndata: {"n":3}')
  assert.deepEqual(got, ['{"n":1}', '{"n":2}'])
  assert.equal(parser.pending, 'data: {"n":3}', '没有收尾空行的帧留在缓冲里')
  parser.flush()
  assert.deepEqual(got, ['{"n":1}', '{"n":2}', '{"n":3}'])
  parser.flush()
  assert.equal(got.length, 3, '重复 flush 不再产出')
})

test('SSE：缓冲超过上限置 overflowed，清空缓冲并停止交付', () => {
  const got = []
  const parser = createSseParser((d) => got.push(d), { maxBuffer: 64 })
  parser.push('data: ' + 'x'.repeat(200))
  assert.equal(parser.overflowed, true)
  assert.equal(parser.pending, '')
  parser.push('data: late\n\n')
  parser.flush()
  assert.deepEqual(got, [])
})

/* ---- 错误归一化 ------------------------------------------------------------------------ */
test('deepErrorText：穿透多层嵌套对象、数组与字符串化 JSON', () => {
  assert.equal(deepErrorText({ error: { error: { message: 'inner boom' } } }), 'inner boom')
  assert.equal(deepErrorText({ errors: [{ detail: { msg: 'array boom' } }] }), 'array boom')
  assert.equal(deepErrorText({ error: JSON.stringify({ error: { message: 'stringified boom' } }) }), 'stringified boom')
  assert.equal(deepErrorText({ code: 500 }), '', '只有数字码没有文字时返回空串')
  assert.equal(deepErrorText(null), '')
})

test('upstreamErrorText：嵌套 JSON 取人话，空体与纯文本各有归宿', () => {
  assert.equal(upstreamErrorText('{"error":{"message":"quota gone"}}'), 'quota gone')
  assert.equal(upstreamErrorText(''), 'the upstream channel returned an empty body')
  assert.equal(upstreamErrorText('plain gateway timeout'), 'plain gateway timeout')
  assert.equal(upstreamErrorText('{"code":4011}'), '{"code":4011}', '没有可读文字时回退到压缩 JSON')
  assert.ok(upstreamErrorText('x'.repeat(1000)).length <= 400)
})

/* ---- usage 提取 ----------------------------------------------------------------------- */
test('usageFromText：嵌套 details 的 cached / reasoning 精确取出', () => {
  const body = '{"id":"x","choices":[{"message":{"content":"hi"}}],"usage":{"prompt_tokens":120,"completion_tokens":30,"prompt_tokens_details":{"cached_tokens":64},"completion_tokens_details":{"reasoning_tokens":12}}}'
  assert.deepEqual(usageFromText(body), { input: 120, output: 30, cached: 64, reasoning: 12 })
})

test('usageFromText：Anthropic 风格 input/output 与 cache_read_input_tokens', () => {
  const body = 'data: {"type":"message_delta","usage":{"input_tokens":10,"output_tokens":5,"cache_read_input_tokens":7}}'
  assert.deepEqual(usageFromText(body), { input: 10, output: 5, cached: 7, reasoning: 0 })
})

test('usageFromText：字符串里的花括号不干扰配平；截断或缺失返回 null', () => {
  const body = '{"usage":{"prompt_tokens":1,"completion_tokens":2,"note":"} not the end {"}}'
  assert.deepEqual(usageFromText(body), { input: 1, output: 2, cached: 0, reasoning: 0 })
  assert.equal(usageFromText('{"usage":{"prompt_tokens":1'), null)
  assert.equal(usageFromText('no usage here'), null)
  assert.equal(usageFromText('{"usage":{"prompt_tokens":1}}'), null, '缺 output 不算完整记录')
})

/* ---- 路由轨迹说明 ---------------------------------------------------------------------- */
test('routeSummaryOf：中文说明写出选中渠道、跳过原因计数与尝试次数', () => {
  const text = routeSummaryOf({
    alias: 'coding', selectedModel: 'chan:model-a', selectedChannel: 'chan', score: 0.91234, candidateCount: 6,
    skipped: [{ reason: 'cooling' }, { reason: 'cooling' }, { reason: 'over_budget' }, { reason: 'paid_fallback_disabled' }, { reason: 'price_unknown' }],
    attempts: [{ ok: false, status: 429 }, { ok: true, status: 200 }], degraded: true, degradeReason: 'primary cooling',
  })
  assert.match(text, /别名 xiom\/coding 选中 chan:model-a/u)
  assert.match(text, /渠道 chan，得分 0\.91/u)
  assert.match(text, /候选 6 个，跳过 5 个/u)
  assert.match(text, /冷却中×2/u)
  assert.match(text, /超出预算×1/u)
  assert.match(text, /付费兜底关闭×1/u)
  assert.match(text, /价格未知×1/u)
  assert.match(text, /尝试 2 次，成功 1 次/u)
  assert.match(text, /已降级（primary cooling）/u)
})

test('routeSummaryOf：没选中时给出错误码的人话；流中断单独标出', () => {
  const text = routeSummaryOf({ alias: 'free', errorCode: 'all_cooling_down', skipped: [{ reason: 'cooling' }, { reason: 'cooling' }], candidateCount: 2, attempts: [{ ok: false, status: 503, errorClass: 'upstream' }], streamInterrupted: true })
  assert.match(text, /未选中任何渠道：全部渠道冷却中（all_cooling_down）/u)
  assert.match(text, /最后状态 503 upstream/u)
  assert.match(text, /流中途中断/u)
  assert.equal(routeSummaryOf(null), '候选 0 个')
})

test('routeSummaryHeader：纯 ASCII，跳过原因按码计数，错误码入头', () => {
  const head = routeSummaryHeader({
    alias: 'auto', selectedModel: 'chan:模型/甲', selectedChannel: 'chan', score: 0.5, candidateCount: 3,
    skipped: [{ reason: 'cooling' }, { reason: 'over_budget' }, { reason: 'over_budget' }], attempts: [{}], errorCode: 'budget_exceeded',
  })
  assert.match(head, /^alias=xiom\/auto; selected=chan:__\/_; channel=chan; score=0\.50; candidates=3; /u)
  assert.match(head, /skipped=cooling:1,over_budget:2; attempts=1; degraded=false; error=budget_exceeded$/u)
  assert.equal(/[^\x20-\x7e]/.test(head), false, '响应头只能是可见 ASCII')
  assert.ok(head.length <= 400)
})

/* ---- Anthropic 缓存统计 ---------------------------------------------------------------- */
test('Anthropic 响应映射：prompt_tokens_details.cached_tokens 与 reasoning-only 正文', () => {
  const translator = createAnthropicTranslator({})
  const out = translator.responseFromChat({
    choices: [{ message: { role: 'assistant', content: '', reasoning_content: '先算再答：42' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 200, completion_tokens: 50, prompt_tokens_details: { cached_tokens: 128 }, completion_tokens_details: { reasoning_tokens: 20 } },
  }, { model: 'claude-sonnet-4' }, 'msg_1', 'chan:model-a')
  assert.equal(out.usage.input_tokens, 200)
  assert.equal(out.usage.output_tokens, 50)
  assert.equal(out.usage.cache_read_input_tokens, 128)
  assert.equal(out.usage.cache_creation_input_tokens, 0)
  assert.deepEqual(out.content, [{ type: 'text', text: '先算再答：42' }])
  assert.equal(out.stop_reason, 'end_turn')
})

test('Anthropic 响应映射：Anthropic 原生 usage 字段与 cache_creation 原样透传', () => {
  const translator = createAnthropicTranslator({})
  const out = translator.responseFromChat({
    choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { input_tokens: 11, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 9 },
  }, { model: 'claude-sonnet-4' }, 'msg_2')
  assert.deepEqual(out.usage, { input_tokens: 11, output_tokens: 3, cache_read_input_tokens: 4, cache_creation_input_tokens: 9 })
})

/* ---- 客户端一键配置 -------------------------------------------------------------------- */
test('客户端清单：编码代理与对话客户端都在，只有声明可写的才带配置文件', () => {
  const list = listClients()
  for (const id of ['claude-code', 'codex', 'aider', 'opencode', 'cline', 'continue', 'cursor', 'cherry-studio', 'open-webui']) {
    assert.ok(list.some((c) => c.id === id), 'missing client ' + id)
  }
  const home = tmpHome()
  try {
    const cline = clientPlan('cline', CTX, { home })
    assert.equal(cline.ok, true)
    assert.equal(cline.writable, false)
    assert.equal(cline.file, null)
    assert.match(cline.content, /Base URL: http:\/\/127\.0\.0\.1:8326\/v1/u)
    assert.match(cline.content, /API Key: xiom-0123456789abcdefghijklmnopqrstuvwxyz/u)
    assert.equal(applyClient('cline', CTX, { home }).ok, false, '不可写的客户端拒绝 apply')
    assert.equal(clientPlan('nope', CTX, { home }).ok, false)
    assert.equal(applyClient('nope', CTX, { home }).ok, false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('claude-code：合并写入保留原有 env 与其他设置，写入前按时间戳备份原文件', () => {
  const home = tmpHome()
  try {
    const file = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    const original = JSON.stringify({ theme: 'dark', env: { FOO: 'bar', ANTHROPIC_BASE_URL: 'http://old' } }, null, 2) + '\n'
    writeFileSync(file, original)
    const when = new Date(2026, 11, 31, 9, 8, 7)
    const first = applyClient('claude-code', CTX, { home, now: when })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.backup, file + '.xiom-backup-20261231-090807')
    assert.equal(readFileSync(first.backup, 'utf8'), original, '备份必须是写入前的原样字节')
    const merged = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(merged.theme, 'dark')
    assert.equal(merged.env.FOO, 'bar')
    assert.equal(merged.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8326')
    assert.equal(merged.env.ANTHROPIC_AUTH_TOKEN, KEY)
    assert.equal('ANTHROPIC_MODEL' in merged.env, false, '没指定模型时不写 ANTHROPIC_MODEL')
    const firstText = readFileSync(file, 'utf8')
    const second = applyClient('claude-code', CTX, { home, now: when })
    assert.equal(second.ok, true)
    assert.equal(second.unchanged, true, '内容一致时跳过写入')
    assert.equal(second.backup, null, '已接管的文件不再生成新备份，否则最新备份也带着 XIOM 配置')
    assert.equal(readFileSync(file, 'utf8'), firstText, '重复执行幂等')
    assert.deepEqual(readdirSync(join(home, '.claude')).filter((n) => n.includes('.xiom-backup-')), [first.backup.split(/[\\/]/).pop()], '只有一份原文件备份')
    assert.equal(readFileSync(first.backup, 'utf8'), original, '第一份备份不被后续写入动到')
    const rotated = applyClient('claude-code', { ...CTX, apiKey: 'xiom-rotated-key-000000000000000000' }, { home, now: when })
    assert.equal(rotated.ok, true)
    assert.equal(rotated.backup, null, '轮换密钥仍是接管状态，不覆盖原文件备份')
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).env.ANTHROPIC_AUTH_TOKEN, 'xiom-rotated-key-000000000000000000')
    assert.equal(readFileSync(first.backup, 'utf8'), original)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('claude-code：现有文件不是合法 JSON 时拒绝写入，原文件不动也不留备份', () => {
  const home = tmpHome()
  try {
    const file = join(home, '.claude', 'settings.json')
    mkdirSync(join(home, '.claude'), { recursive: true })
    writeFileSync(file, '{ broken json')
    const r = applyClient('claude-code', CTX, { home })
    assert.equal(r.ok, false)
    assert.match(r.error, /不是合法 JSON/u)
    assert.equal(readFileSync(file, 'utf8'), '{ broken json')
    assert.deepEqual(readdirSync(join(home, '.claude')), ['settings.json'])
    const plan = clientPlan('claude-code', CTX, { home })
    assert.equal(plan.ok, false, '预览阶段同样要报错')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('写入防线：空密钥、换行注入、缺失 id 一律拒绝', () => {
  const home = tmpHome()
  try {
    const noKey = applyClient('claude-code', { baseUrl: 'http://127.0.0.1:8326', apiKey: '' }, { home })
    assert.equal(noKey.ok, false)
    assert.match(noKey.error, /密钥为空/u)
    const inject = applyClient('claude-code', { baseUrl: 'http://127.0.0.1:8326', apiKey: 'a\nmalicious' }, { home })
    assert.equal(inject.ok, false)
    assert.match(inject.error, /换行/u)
    assert.equal(applyClient(undefined, CTX, { home }).ok, false)
    assert.equal(existsSync(join(home, '.claude', 'settings.json')), false, '拒绝的写入不能留下文件')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('codex：标记块前置在顶层、清掉冲突键、重复写入只有一段', () => {
  const home = tmpHome()
  try {
    const file = join(home, '.codex', 'config.toml')
    mkdirSync(join(home, '.codex'), { recursive: true })
    writeFileSync(file, ['model_provider = "openai"', 'model = "gpt-5"', '', '[model_providers.xiom]', 'base_url = "http://wrong"', '', '[profiles.fast]', 'model = "o4-mini"'].join('\n') + '\n')
    const r = applyClient('codex', { ...CTX, model: 'xiom/coding' }, { home })
    assert.equal(r.ok, true, JSON.stringify(r))
    const text = readFileSync(file, 'utf8')
    assert.ok(text.startsWith('# >>> xiom gateway >>>\n'), '标记块必须在文件最前面，顶层键才属于顶层')
    assert.equal((text.match(/# >>> xiom gateway >>>/g) ?? []).length, 1)
    assert.equal((text.match(/^model_provider\s*=/gm) ?? []).length, 1, '旧的顶层 model_provider 必须被清掉，否则 TOML 重复键')
    assert.equal((text.match(/^\[model_providers\.xiom\]/gm) ?? []).length, 1)
    assert.match(text, /model = "xiom\/coding"/u)
    assert.match(text, /base_url = "http:\/\/127\.0\.0\.1:8326\/v1"/u)
    assert.match(text, /\[profiles\.fast\]\nmodel = "o4-mini"/u, '用户自己的表原样保留')
    const again = applyClient('codex', { ...CTX, model: 'xiom/coding' }, { home })
    assert.equal(again.ok, true)
    assert.equal(again.unchanged, true)
    assert.equal(again.backup, null, '重复写入不再备份已含标记块的文件')
    assert.equal(readFileSync(file, 'utf8'), text, '第二次写入与第一次字节一致')
    assert.equal(readFileSync(r.backup, 'utf8').includes('model_provider = "xiom"'), false, '第一份备份是用户原文件')
    const reverted = revertClient('codex', CTX, { home })
    assert.equal(reverted.ok, true, JSON.stringify(reverted))
    assert.equal(reverted.mode, 'backup')
    assert.match(readFileSync(file, 'utf8'), /^model_provider = "openai"/u)
    assert.equal(readFileSync(file, 'utf8').includes('xiom gateway'), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('aider：YAML 标记块带 openai/ 前缀模型，旧同名字段被替换且幂等', () => {
  const home = tmpHome()
  try {
    const file = join(home, '.aider.conf.yml')
    writeFileSync(file, ['openai-api-base: http://old/v1', 'openai-api-key: sk-old', 'auto-commits: false', 'model: gpt-4o', 'repo:', '  model: nested-untouched'].join('\n') + '\n')
    const ctx = { ...CTX, model: 'xiom/fast' }
    const r = applyClient('aider', ctx, { home })
    assert.equal(r.ok, true, JSON.stringify(r))
    const text = readFileSync(file, 'utf8')
    assert.equal((text.match(/^openai-api-base:/gm) ?? []).length, 1)
    assert.equal((text.match(/^openai-api-key:/gm) ?? []).length, 1)
    assert.equal((text.match(/^model:/gm) ?? []).length, 1)
    assert.match(text, /openai-api-base: http:\/\/127\.0\.0\.1:8326\/v1/u)
    assert.match(text, /model: openai\/xiom\/fast/u)
    assert.match(text, /auto-commits: false/u)
    assert.match(text, /repo:\n  model: nested-untouched/u, '缩进在别的映射下的 model: 不属于顶层键，必须保留')
    assert.equal(applyClient('aider', ctx, { home }).ok, true)
    assert.equal(readFileSync(file, 'utf8'), text)
    assert.deepEqual(readdirSync(home).filter((n) => n.includes('.xiom-tmp-')), [], '原子写入的临时文件不得残留')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('备份命名与上下文归一：时间戳稳定、同秒冲突加序号、地址去尾斜杠', () => {
  const when = new Date(2026, 0, 2, 3, 4, 5)
  assert.equal(backupStamp(when), '20260102-030405')
  const taken = new Set(['C:\\x.conf.xiom-backup-20260102-030405'])
  assert.equal(backupPathFor('C:\\x.conf', when, (p) => taken.has(p)), 'C:\\x.conf.xiom-backup-20260102-030405-1')
  assert.equal(backupPathFor('C:\\x.conf', when, () => false), 'C:\\x.conf.xiom-backup-20260102-030405')
  assert.deepEqual(cleanCtx(CTX), { baseUrl: 'http://127.0.0.1:8326', apiKey: KEY, model: '' })
  assert.equal(genericEnv(CTX).OPENAI_BASE_URL, 'http://127.0.0.1:8326/v1')
  assert.equal(genericEnv(CTX).ANTHROPIC_BASE_URL, 'http://127.0.0.1:8326')
})

/* ---- AI 排查报告 ----------------------------------------------------------------------- */
test('troubleshootReport：八项自检、熔断事件、配置摘要齐全且全部脱敏', () => {
  const report = troubleshootReport({
    version: '1.4.7', at: Date.UTC(2026, 11, 31, 1, 2, 3),
    checks: [
      { id: 'source', title: '模型来源', ok: true, skipped: false, detail: '账号池 3 个账号' },
      { id: 'pool', title: '账号池连通', ok: true, skipped: true, detail: '跳过：没有使用账号池' },
      { id: 'key', title: '调用密钥', ok: false, skipped: false, detail: '没有任何可用的网关密钥' },
    ],
    breakerEvents: [
      { at: Date.UTC(2026, 11, 31, 1, 0, 0), kind: 'channel', channel: 'loomy', model: 'loomy:spark', reason: 'token expired key xiom-0123456789abcdefghijklmnopqrstuvwxyz', cooldownMs: 600000 },
      { at: Date.UTC(2026, 11, 31, 0, 59, 0), kind: 'model', channel: 'trae', model: 'trae:glm', reason: 'upstream 502', cooldownMs: 120000 },
    ],
    config: {
      ports: { ui: 8325, gateway: 8326, relay: 8331 },
      gateway: { enabled: true, host: '127.0.0.1', key: KEY, apiKey: KEY, token: 'tok-abcdefghijklmnop' },
      note: '日志在 C:\\Users\\alice\\AppData\\Roaming\\XIOM 下',
      routing: { guardrails: { global: { maxCostPerDay: 5, currency: 'CNY' } } },
    },
  })
  assert.match(report, /^# XIOM 排查报告\n版本 1\.4\.7 · 生成于 2026-12-31T01:02:03\.000Z/u)
  assert.match(report, /## 自检（3 项，异常 1 项）/u)
  assert.match(report, /1\. \[正常\] 模型来源：账号池 3 个账号/u)
  assert.match(report, /2\. \[跳过\] 账号池连通：跳过：没有使用账号池/u)
  assert.match(report, /3\. \[异常\] 调用密钥：没有任何可用的网关密钥/u)
  assert.match(report, /## 最近熔断事件（2 条）/u)
  assert.match(report, /渠道 loomy 熔断，冷却 600 秒；原因：token •••• key ••••/u, 'token/key 后跟的长串一律掩码（宁可过宽）')
  assert.match(report, /模型 trae:glm 熔断，冷却 120 秒；原因：upstream 502/u)
  assert.match(report, /"maxCostPerDay": 5/u)
  assert.equal(report.includes(KEY), false, '网关密钥明文不得出现')
  assert.equal(report.includes('xiom-0123456789abcdefghijklmnopqrstuvwxyz'), false)
  assert.equal(report.includes('tok-abcdefghijklmnop'), false, 'token 字段必须被掩码')
  assert.equal(report.includes('alice'), false, '本机用户名路径替换为 <home>')
  assert.match(report, /<home>/u)
  assert.equal(/\b(key|token)\s+[A-Za-z0-9_\-]{6,}/i.test(report.replace(/token ••••/g, '')), false)
})

test('troubleshootReport：空输入也能出报告；熔断原因里的凭据形状同样被抹掉', () => {
  const empty = troubleshootReport()
  assert.match(empty, /## 自检（0 项，异常 0 项）/u)
  assert.match(empty, /（还没有跑过自检）/u)
  assert.match(empty, /（没有熔断事件）/u)
  assert.match(empty, /## 配置摘要（已脱敏）\n\{\}/u)
  const report = troubleshootReport({ breakerEvents: [{ at: 1, kind: 'channel', channel: 'c', model: 'c:m', reason: 'Bearer abcdefghijklmnop1234567890 rejected', cooldownMs: 0 }] })
  assert.equal(report.includes('abcdefghijklmnop1234567890'), false)
  assert.match(report, /Bearer ••••/u)
})

test('脱敏原语：scrubText / maskDeep / shortenPath 覆盖多种密钥形状与 Windows 用户路径', () => {
  assert.equal(scrubText('key MfOsgFqwerty12345678'), 'key ••••')
  assert.equal(scrubText('Authorization: Bearer sk-abcdefghijklmnop'), 'Authorization: Bearer ••••')
  assert.equal(scrubText('using xiom-abcdefghijklmnopqrstuvwx now'), 'using xiom-•••• now')
  assert.equal(shortenPath('C:\\Users\\bob\\.xiom\\logs\\main.log'), '<home>\\.xiom\\logs\\main.log')
  const masked = maskDeep({ apiKey: 'sk-1234567890abcdef', nested: { token: 'abcdefghijklmnop', plain: 'visible' } })
  assert.equal(masked.apiKey, 'sk-1••••cdef')
  assert.equal(masked.nested.token, 'abcd••••mnop')
  assert.equal(masked.nested.plain, 'visible')
})

/* ---- OpenCode 与 Codex 可写配置 --------------------------------------------------------- */
test('opencode：provider.xiom 合并写入、顶层 model 指向它、备份原文件且幂等', () => {
  const home = tmpHome()
  try {
    const file = join(home, '.config', 'opencode', 'opencode.json')
    mkdirSync(join(home, '.config', 'opencode'), { recursive: true })
    const original = JSON.stringify({ $schema: 'https://opencode.ai/config.json', theme: 'tokyonight', provider: { other: { npm: 'x' }, xiom: { options: { apiKey: 'old' }, models: { 'keep-me': { name: 'keep' } } } }, model: 'other/old' }, null, 2) + '\n'
    writeFileSync(file, original)
    const when = new Date(2026, 11, 31, 9, 8, 7)
    const plan = clientPlan('opencode', CTX, { home })
    assert.equal(plan.ok, true)
    assert.equal(plan.writable, true)
    assert.equal(plan.file, file)
    assert.equal(plan.exists, true)
    const first = applyClient('opencode', CTX, { home, now: when })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.backup, file + '.xiom-backup-20261231-090807')
    assert.equal(readFileSync(first.backup, 'utf8'), original, '备份是写入前的原样字节')
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(doc.$schema, 'https://opencode.ai/config.json')
    assert.equal(doc.theme, 'tokyonight')
    assert.deepEqual(doc.provider.other, { npm: 'x' }, '其他 provider 原样保留')
    assert.equal(doc.provider.xiom.npm, '@ai-sdk/openai-compatible')
    assert.equal(doc.provider.xiom.name, 'XIOM')
    assert.equal(doc.provider.xiom.options.baseURL, 'http://127.0.0.1:8326/v1')
    assert.equal(doc.provider.xiom.options.apiKey, KEY)
    assert.deepEqual(doc.provider.xiom.models.auto, { name: 'auto' })
    assert.deepEqual(doc.provider.xiom.models['keep-me'], { name: 'keep' }, '用户自己加进 xiom 的模型不丢')
    assert.equal(doc.model, 'xiom/auto')
  assert.equal('xiom/auto' in doc.provider.xiom.models, false, '模型键不重复 provider 前缀')
    const text = readFileSync(file, 'utf8')
    const second = applyClient('opencode', CTX, { home, now: when })
    assert.equal(second.ok, true)
    assert.equal(second.unchanged, true)
    assert.equal(second.backup, null, '已接管的 OpenCode 配置不重复备份')
    assert.equal(readFileSync(file, 'utf8'), text, '重复执行幂等')
    assert.equal(readdirSync(join(home, '.config', 'opencode')).filter((n) => n.includes('.xiom-backup-')).length, 1)
    const reverted = revertClient('opencode', CTX, { home })
    assert.equal(reverted.ok, true, JSON.stringify(reverted))
    assert.equal(reverted.mode, 'backup')
    assert.equal(readFileSync(file, 'utf8'), original, '还原回到写入前原样字节')
    assert.equal(readFileSync(first.backup, 'utf8'), original)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('opencode：自定义模型写入 models 与顶层 model；损坏 JSON 拒绝写入且不留备份', () => {
  const home = tmpHome()
  try {
    const file = join(home, '.config', 'opencode', 'opencode.json')
    const created = applyClient('opencode', { ...CTX, model: 'gpt-x' }, { home, now: new Date(2026, 0, 2, 3, 4, 5) })
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(created.backup, null, '新建文件没有备份')
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(doc.model, 'xiom/gpt-x')
    assert.deepEqual(doc.provider.xiom.models['gpt-x'], { name: 'gpt-x' })
    assert.equal('xiom/auto' in doc.provider.xiom.models, false, '没写默认别名以外的模型')
    writeFileSync(file, '{ not json')
    const before = readdirSync(join(home, '.config', 'opencode')).sort()
    const rejected = applyClient('opencode', CTX, { home, now: new Date(2026, 0, 2, 3, 4, 5) })
    assert.equal(rejected.ok, false)
    assert.match(rejected.error, /不是合法 JSON/u)
    assert.equal(readFileSync(file, 'utf8'), '{ not json', '原文件不动')
    assert.deepEqual(readdirSync(join(home, '.config', 'opencode')).sort(), before, '不留备份也不留临时文件')
    assert.equal(clientPlan('opencode', CTX, { home }).ok, false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('opencode：新建文件只含 XIOM 配置时一键还原直接删除', () => {
  const home = tmpHome()
  try {
    const file = join(home, '.config', 'opencode', 'opencode.json')
    const created = applyClient('opencode', CTX, { home, now: new Date(2026, 0, 2, 3, 4, 5) })
    assert.equal(created.ok, true, JSON.stringify(created))
    assert.equal(created.backup, null)
    const reverted = revertClient('opencode', CTX, { home })
    assert.equal(reverted.ok, true, JSON.stringify(reverted))
    assert.equal(reverted.mode, 'removed')
    assert.equal(existsSync(file), false, '只剩 XIOM 字段的新建文件不留下空 JSON 壳')
    assert.equal(revertClient('opencode', CTX, { home }).ok, false, '再次还原明确报告没有可还原内容')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('codex：可写目标是 config.toml，预览提示环境变量 XIOM_API_KEY', () => {
  const home = tmpHome()
  try {
    const plan = clientPlan('codex', CTX, { home })
    assert.equal(plan.ok, true)
    assert.equal(plan.file, join(home, '.codex', 'config.toml'))
    assert.match(plan.content, /\[model_providers\.xiom\]/u)
    assert.match(plan.content, /base_url = "http:\/\/127\.0\.0\.1:8326\/v1"/u)
    assert.match(plan.note, /XIOM_API_KEY/u)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

/* ---- Continue / Cline / 一键还原 ---------------------------------------------- */

test('Continue 新建 config.yaml：写入标记块列表项，重复写入幂等，还原删除新建文件', () => {
  const home = tmpHome()
  try {
    const plan = clientPlan('continue', CTX, { home })
    assert.equal(plan.ok, true)
    assert.equal(plan.writable, true)
    assert.ok(plan.file.endsWith(join('.continue', 'config.yaml')), plan.file)
    const first = applyClient('continue', CTX, { home })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.backup, null)
    const text = readFileSync(first.file, 'utf8')
    assert.match(text, /^models:\n  # >>> xiom gateway >>>/u)
    const m = text.match(/- name: XIOM\n\s+provider: openai\n\s+model: ("[^"]*")\n\s+apiBase: ("[^"]*")\n\s+apiKey: ("[^"]*")/u)
    assert.ok(m, text)
    assert.equal(JSON.parse(m[2]), 'http://127.0.0.1:8326/v1')
    assert.equal(JSON.parse(m[3]), KEY)
    assert.equal(JSON.parse(m[1]), 'xiom/auto')
    const second = applyClient('continue', CTX, { home })
    assert.equal(second.unchanged, true)
    assert.equal(second.backup, null)
    assert.equal(readFileSync(first.file, 'utf8'), text, '重复执行幂等')
    const reverted = revertClient('continue', CTX, { home })
    assert.equal(reverted.ok, true, JSON.stringify(reverted))
    assert.equal(reverted.mode, 'removed')
    assert.equal(existsSync(first.file), false, '新建文件还原后直接移除')
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Continue 已有 config.yaml：保留用户模型与其他顶层键，还原恢复原文件字节', () => {
  const home = tmpHome()
  try {
    const dir = join(home, '.continue')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'config.yaml')
    const original = 'name: my-assistant\nmodels:\n  - name: local\n    provider: openai\n    model: qwen\ncontext:\n  - provider: file\n'
    writeFileSync(file, original, 'utf8')
    const first = applyClient('continue', { ...CTX, model: 'xiom/coding' }, { home })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.ok(first.backup !== null && existsSync(first.backup))
    const text = readFileSync(file, 'utf8')
    assert.ok(text.includes('  - name: local\n    provider: openai\n    model: qwen'), '用户模型原样保留')
    assert.ok(text.includes('- name: XIOM'), '追加 XIOM 条目')
    assert.ok(text.indexOf('# >>> xiom gateway >>>') < text.indexOf('context:'), '插入在 models 段内、下一个顶层键之前')
    assert.ok(text.includes('context:\n  - provider: file'), '后续顶层键保留')
    assert.equal(text.match(/- name: XIOM/gu).length, 1)
    const second = applyClient('continue', { ...CTX, model: 'xiom/coding' }, { home })
    assert.equal(second.unchanged, true)
    assert.equal(second.backup, null)
    assert.equal(readFileSync(file, 'utf8'), text)
    const reverted = revertClient('continue', CTX, { home })
    assert.equal(reverted.ok, true, JSON.stringify(reverted))
    assert.equal(reverted.mode, 'backup')
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Continue 已有 config.json：按扩展名走 JSON 合并，重复写入不重复追加', () => {
  const home = tmpHome()
  try {
    const dir = join(home, '.continue')
    mkdirSync(dir, { recursive: true })
    const file = join(dir, 'config.json')
    const original = JSON.stringify({ models: [{ title: 'Local', provider: 'openai', model: 'qwen' }], theme: 'dark' }, null, 2) + '\n'
    writeFileSync(file, original, 'utf8')
    const plan = clientPlan('continue', CTX, { home })
    assert.ok(plan.file.endsWith('config.json'))
    const first = applyClient('continue', CTX, { home })
    assert.equal(first.ok, true, JSON.stringify(first))
    const doc = JSON.parse(readFileSync(file, 'utf8'))
    assert.equal(doc.theme, 'dark')
    assert.equal(doc.models.length, 2)
    assert.equal(doc.models[0].title, 'Local')
    assert.equal(doc.models[1].xiomGateway, true)
    assert.equal(doc.models[1].apiBase, 'http://127.0.0.1:8326/v1')
    assert.equal(doc.models[1].apiKey, KEY)
    const second = applyClient('continue', CTX, { home })
    assert.equal(second.unchanged, true)
    assert.equal(second.backup, null)
    assert.equal(JSON.parse(readFileSync(file, 'utf8')).models.length, 2)
    const reverted = revertClient('continue', CTX, { home })
    assert.equal(reverted.mode, 'backup')
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Continue 双文件并存优先 config.yaml；行内数组拒绝写入且不留临时文件', () => {
  const home = tmpHome()
  try {
    const dir = join(home, '.continue')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'config.yaml'), 'name: mine\n', 'utf8')
    writeFileSync(join(dir, 'config.json'), '{}\n', 'utf8')
    assert.ok(clientPlan('continue', CTX, { home }).file.endsWith('config.yaml'))
    const inlineHome = tmpHome()
    try {
      const inlineDir = join(inlineHome, '.continue')
      mkdirSync(inlineDir, { recursive: true })
      const inlineFile = join(inlineDir, 'config.yaml')
      const original = 'models: [a, b]\nother: 1\n'
      writeFileSync(inlineFile, original, 'utf8')
      const res = applyClient('continue', CTX, { home: inlineHome })
      assert.equal(res.ok, false)
      assert.match(res.error, /行内数组/u)
      assert.equal(readFileSync(inlineFile, 'utf8'), original, '拒绝写入时原文件未动')
      assert.deepEqual(readdirSync(inlineDir), ['config.yaml'], '不留备份或临时文件')
    } finally { rmSync(inlineHome, { recursive: true, force: true }) }
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('Cline / Roo Code：只读模板并按编辑器扩展目录给出本机检测状态', () => {
  const home = tmpHome()
  const clean = tmpHome()
  try {
    mkdirSync(join(home, '.vscode', 'extensions', 'saoudrizwan.claude-dev-3.48.0'), { recursive: true })
    const hit = clientPlan('cline', CTX, { home })
    assert.equal(hit.ok, true)
    assert.equal(hit.writable, false)
    assert.equal(hit.detected, true)
    assert.match(hit.note, /检测到本机已安装 Cline/u)
    assert.match(hit.content, /Cline \/ Roo Code/u)
    assert.equal(applyClient('cline', CTX, { home }).ok, false)
    assert.equal(revertClient('cline', CTX, { home }).ok, false)
    const miss = clientPlan('cline', CTX, { home: clean })
    assert.equal(miss.detected, false)
    assert.match(miss.note, /未检测到/u)
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(clean, { recursive: true, force: true }) }
})

test('一键还原：新建 Claude Code 配置被删除，带 XIOM 标记的脏备份被跳过', () => {
  const home = tmpHome()
  try {
    const first = applyClient('claude-code', CTX, { home })
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.backup, null)
    const file = first.file
    const dirtyBackup = join(home, '.claude', 'settings.json.xiom-backup-99991231-235959-999')
    writeFileSync(dirtyBackup, readFileSync(file, 'utf8'), 'utf8')
    const reverted = revertClient('claude-code', CTX, { home })
    assert.equal(reverted.ok, true, JSON.stringify(reverted))
    assert.equal(reverted.mode, 'removed', '脏备份不能当成用户原文件恢复')
    assert.equal(existsSync(file), false)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

test('一键还原：未知客户端、只读客户端、无配置文件都返回明确错误', () => {
  const home = tmpHome()
  try {
    assert.equal(revertClient('nope', CTX, { home }).ok, false)
    const ro = revertClient('cursor', CTX, { home })
    assert.equal(ro.ok, false)
    assert.match(ro.error, /只读模板，没有可还原的配置文件/u)
    const none = revertClient('codex', CTX, { home })
    assert.equal(none.ok, false)
    assert.match(none.error, /没有找到可还原的配置文件/u)
  } finally { rmSync(home, { recursive: true, force: true }) }
})

/* ---- Anthropic 流式错误归一化 ------------------------------------------------ */

test('anthropicErrorTypeOf：429→rate_limit_error、503/529→overloaded_error、其余 api_error', () => {
  assert.equal(anthropicErrorTypeOf(429), 'rate_limit_error')
  assert.equal(anthropicErrorTypeOf('429'), 'rate_limit_error')
  assert.equal(anthropicErrorTypeOf(503), 'overloaded_error')
  assert.equal(anthropicErrorTypeOf(529), 'overloaded_error')
  assert.equal(anthropicErrorTypeOf(400), 'invalid_request_error')
  assert.equal(anthropicErrorTypeOf(401), 'authentication_error')
  assert.equal(anthropicErrorTypeOf(500), 'api_error')
  assert.equal(anthropicErrorTypeOf(undefined), 'api_error')
})

test('Anthropic 流式错误帧保留上游 429 类型与请求号；重复 settle 不追加帧', () => {
  const translator = createAnthropicTranslator({
    anthropicError() {}, json() {}, chatOnce() {},
    chatStream(chat, onEvent, onDone, onError) {
      const err = Object.assign(new Error('slow down'), { xiomStatus: 429 })
      onError(err)
      onError(err)
      onDone()
      onEvent({ choices: [{ delta: { content: 'late frame after close' } }] })
    },
    dualTool: (x) => x, mergeFragment: (a, b) => b, anthropicThinkingEffort: () => null,
    state: { stats: { failed: 0 } },
    executeAlias: async () => ({ ok: false, status: 503, message: 'x' }),
    resolveIntentAlias: () => null, aliasError() {}, setAliasHeaders() {},
  })
  const chunks = []
  let ended = false
  const res = { xiomRequestId: 'req-429', writeHead() {}, write(s) { chunks.push(s); return true }, end() { ended = true } }
  const body = { model: 'stub:chat', messages: [{ role: 'user', content: 'hi' }], stream: true, max_tokens: 64 }
  translator.streamFromChat(res, { model: 'stub:chat', messages: [{ role: 'user', content: 'hi' }], stream: true }, body, 'msg_test')
  const text = chunks.join('')
  assert.match(text, /^event: message_start\n/u)
  const line = text.split('\n').find((l) => l.startsWith('data: ') && l.includes('"type":"error"'))
  assert.ok(line, text)
  const payload = JSON.parse(line.slice(6))
  assert.equal(payload.error.type, 'rate_limit_error')
  assert.equal(payload.error.code, 'upstream_error')
  assert.equal(payload.error.message, 'slow down')
  assert.equal(payload.error.requestId, 'req-429')
  assert.equal(ended, true)
  assert.equal(text.match(/"type":"error"/gu).length, 1, '重复 fail 只发一帧错误')
  assert.equal(text.includes('message_stop'), false, '错误收尾后迟到的 finish 不再写 message_stop')
  assert.equal(text.includes('late frame after close'), false, '错误收尾后迟到的事件被丢弃')
  assert.equal(chunks.filter((c) => c.includes('event: error')).length, 1)
})

/* ---- 意图路由决策统计 ---------------------------------------------------------- */

test('路由决策统计：按别名/成本类型/跳过原因聚合，利用率与最近记录有界', () => {
  const empty = routingStatsSummary(createRoutingStats())
  assert.equal(empty.total, 0)
  assert.equal(empty.utilization.freeOrSubscription, 0)
  assert.deepEqual(empty.aliases, [])
  const stats = createRoutingStats()
  recordRoutingDecision(stats, { alias: '', selectedModel: 'm', selectedChannel: 'c' }, 1)
  assert.equal(stats.total, 0, '显式模型请求不计入意图路由统计')
  recordRoutingDecision(stats, { alias: 'fast', selectedModel: 'm-fast', selectedChannel: 'chan-a', costBasis: 'free', skipped: [{ reason: 'cooling' }, { reason: 'over_budget' }, { reason: 'cooling' }] }, 100)
  recordRoutingDecision(stats, { alias: 'auto', selectedModel: 'm-paid', selectedChannel: 'chan-b', costBasis: 'paid', skipped: ['paid_fallback_disabled'] }, 200)
  recordRoutingDecision(stats, { alias: 'fast', selectedModel: 'm-sub', selectedChannel: 'chan-a', costBasis: 'subscription' }, 300)
  recordRoutingDecision(stats, { alias: 'free', costBasis: 'none', errorCode: 'no_candidate', skipped: [{ reason: 'cooling' }, { reason: 'unknown' }] }, 400)
  const s = routingStatsSummary(stats)
  assert.equal(s.total, 4)
  assert.deepEqual(s.aliases.map((a) => [a.alias, a.requests]), [['xiom/fast', 2], ['xiom/auto', 1], ['xiom/free', 1]])
  const fast = s.aliases[0]
  assert.deepEqual(fast.models, [{ model: 'm-fast', count: 1 }, { model: 'm-sub', count: 1 }])
  assert.deepEqual(fast.channels, [{ channel: 'chan-a', count: 2 }])
  assert.deepEqual(fast.costBasis, { free: 1, subscription: 1, paid: 0, unknown: 0, none: 0 })
  assert.equal(s.aliases[1].costBasis.paid, 1)
  assert.deepEqual(s.aliases[1].errors, [])
  assert.deepEqual(s.aliases[2].errors, [{ code: 'no_candidate', count: 1 }])
  assert.deepEqual(s.skipReasons, [{ reason: 'cooling', count: 3 }, { reason: 'over_budget', count: 1 }, { reason: 'paid_fallback_disabled', count: 1 }, { reason: 'unknown', count: 1 }])
  assert.equal(s.costBasis.free, 1)
  assert.equal(s.costBasis.subscription, 1)
  assert.equal(s.costBasis.paid, 1)
  assert.equal(s.costBasis.none, 1)
  assert.equal(s.utilization.free, 0.25)
  assert.equal(s.utilization.subscription, 0.25)
  assert.equal(s.utilization.freeOrSubscription, 0.5)
  assert.equal(s.utilization.paid, 0.25)
  assert.equal(s.recent.length, 4)
  assert.equal(s.recent[0].alias, 'xiom/free', '最近记录倒序')
  assert.deepEqual(s.recent[0].skipped, ['cooling', 'unknown'])
  for (let i = 0; i < 25; i += 1) recordRoutingDecision(stats, { alias: 'cheap', selectedModel: 'm', costBasis: 'free' }, 1000 + i)
  const capped = routingStatsSummary(stats)
  assert.equal(capped.total, 29)
  assert.equal(capped.recent.length, 20, '最近记录上限 20 条')
  assert.equal(capped.recent[0].at, 1024)
  assert.equal(routingStatsSummary(null).total, 0)
})

/* ---- 诊断包真实 zip ---------------------------------------------------------------- */
const unzip = (buf) => {
  let eocd = -1
  for (let i = buf.length - 22; i >= 0; i -= 1) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  assert.ok(eocd >= 0, 'zip 必须带 EOCD')
  const count = buf.readUInt16LE(eocd + 10)
  let ptr = buf.readUInt32LE(eocd + 16)
  const files = new Map()
  for (let i = 0; i < count; i += 1) {
    assert.equal(buf.readUInt32LE(ptr), 0x02014b50, '中央目录签名')
    const method = buf.readUInt16LE(ptr + 10)
    const compSize = buf.readUInt32LE(ptr + 20)
    const nameLen = buf.readUInt16LE(ptr + 28)
    const extraLen = buf.readUInt16LE(ptr + 30)
    const commentLen = buf.readUInt16LE(ptr + 32)
    const local = buf.readUInt32LE(ptr + 42)
    const name = buf.subarray(ptr + 46, ptr + 46 + nameLen).toString('utf8')
    assert.equal(buf.readUInt32LE(local), 0x04034b50, '本地头签名 ' + name)
    const start = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28)
    const body = buf.subarray(start, start + compSize)
    files.set(name, method === 8 ? inflateRawSync(body) : Buffer.from(body))
    ptr += 46 + nameLen + extraLen + commentLen
  }
  return files
}

test('诊断包：真实 zip 内存解压后，每个文件都不含明文密钥片段或宿主用户目录', () => {
  const root = mkdtempSync(join(tmpdir(), 'xiom-bundle-'))
  try {
    const SECRET = 'xiom-0123456789abcdefghijklmnopqrstuvwxyz'
    const BEARER = 'tok_live_ABCDEFGHIJKLMNOPQRSTUVWX'
    const logDir = join(root, 'logs')
    mkdirSync(logDir)
    writeFileSync(join(logDir, 'main-20261231.log'), [
      '2026-12-31 10:00:00 key ' + SECRET,
      'Authorization: Bearer ' + BEARER,
      'config at C:\\Users\\alice\\AppData\\Roaming\\XIOM\\settings.json',
      'home C:/Users/alice/.xiom',
    ].join('\n') + '\n')
    const entries = [
      jsonEntry('manifest.json', { product: 'XIOM', version: '1.4.7' }, { mask: false }),
      { name: 'README.txt', text: readmeText('20261231-100000') },
      jsonEntry('settings.json', { gatewayKey: SECRET, note: 'Bearer ' + BEARER, theme: 'dark', dir: 'C:\\Users\\alice\\AppData\\Roaming\\XIOM' }),
      jsonEntry('health.json', { error: 'upstream said key ' + SECRET + ' from C:\\Users\\alice' }),
      ...collectLogs(logDir),
    ]
    const file = join(root, 'XIOM-诊断-20261231-100000.zip')
    const written = writeBundle(file, entries, {
      when: new Date(2026, 11, 31, 10, 0, 0),
      troubleshoot: {
        version: '1.4.7', at: Date.UTC(2026, 11, 31, 2, 0, 0),
        checks: [{ id: 'key', title: '调用密钥', ok: true, skipped: false, detail: '已设置 ' + SECRET }],
        breakerEvents: [{ at: Date.UTC(2026, 11, 31, 1, 59, 0), kind: 'channel', channel: 'loomy', model: 'loomy:spark', reason: 'token expired key ' + SECRET + ' at C:\\Users\\alice\\.xiom', cooldownMs: 600000 }],
        config: { ports: { ui: 8325, gateway: 8326 }, gateway: { apiKey: SECRET, note: 'Bearer ' + BEARER, dir: 'C:\\Users\\alice' } },
      },
    })
    const bytes = readFileSync(file)
    assert.equal(bytes.length, written.bytes)
    const files = unzip(bytes)
    assert.deepEqual([...files.keys()], ['manifest.json', 'README.txt', 'settings.json', 'health.json', 'logs/main-20261231.log', 'troubleshoot.md'], 'troubleshoot.md 位于 zip 根目录')
    assert.equal(written.entries.some((e) => e.name === 'troubleshoot.md'), true, '返回清单也列出内嵌报告')
    for (const [name, body] of files) {
      const text = body.toString('utf8')
      assert.equal(text.includes('0123456789abcdefghij'), false, name + ' 不得包含明文密钥片段')
      assert.equal(text.includes('tok_live_ABCDEFGH'), false, name + ' 不得包含 Bearer 令牌片段')
      assert.equal(text.includes('alice'), false, name + ' 不得包含宿主用户名')
      assert.equal(/[A-Za-z]:[\\/]+Users[\\/]/i.test(text), false, name + ' 不得包含本机用户目录路径')
    }
    const report = files.get('troubleshoot.md').toString('utf8')
    assert.match(report, /^# XIOM 排查报告\n/u)
    assert.match(report, /## 自检（1 项，异常 0 项）/u)
    assert.match(report, /## 最近熔断事件（1 条）/u)
    assert.match(report, /<home>/u)
    assert.match(report, /key ••••/u)
    const manifest = JSON.parse(files.get('manifest.json').toString('utf8'))
    assert.equal(manifest.product, 'XIOM')
  } finally { rmSync(root, { recursive: true, force: true }) }
})

test('writeBundle：调用方已放入 troubleshoot.md 时不重复生成', () => {
  const root = mkdtempSync(join(tmpdir(), 'xiom-bundle-'))
  try {
    const file = join(root, 'x.zip')
    const written = writeBundle(file, [{ name: 'README.txt', text: 'hi' }, { name: 'troubleshoot.md', text: '# 自带报告\n' }], { when: new Date(2026, 0, 1) })
    assert.deepEqual(written.entries.map((e) => e.name), ['README.txt', 'troubleshoot.md'])
    const files = unzip(readFileSync(file))
    assert.equal(files.get('troubleshoot.md').toString('utf8'), '# 自带报告\n')
    const auto = writeBundle(join(root, 'y.zip'), [{ name: 'README.txt', text: 'hi' }], { when: new Date(2026, 0, 1) })
    assert.deepEqual(auto.entries.map((e) => e.name), ['README.txt', 'troubleshoot.md'])
    assert.match(unzip(readFileSync(join(root, 'y.zip'))).get('troubleshoot.md').toString('utf8'), /^# XIOM 排查报告/u)
  } finally { rmSync(root, { recursive: true, force: true }) }
})

/* ---- 路由摘要原因码契约 ------------------------------------------------------------- */
test('路由摘要原因码：routing.SKIP、ROUTE_SKIP_REASON_CODES 与 INTENT-ROUTING.md 表三方一致', () => {
  const codes = [...ROUTE_SKIP_REASON_CODES]
  assert.equal(new Set(codes).size, codes.length, '原因码不得重复')
  const fromRouting = Object.values(SKIP)
  for (const code of fromRouting) assert.ok(codes.includes(code), 'ROUTE_SKIP_REASON_CODES 缺 ' + code)
  assert.equal(codes.length, fromRouting.length + 1, '除 routing.SKIP 外只允许 unknown 兜底码')
  assert.ok(codes.includes('unknown'))
  for (const code of codes) assert.match(code, /^[a-z][a-z0-9_]*$/, code + ' 必须是 ASCII 小写下划线，才能原样进响应头')
  const doc = readFileSync(new URL('../INTENT-ROUTING.md', import.meta.url), 'utf8')
  const section = doc.split('## 响应头 `x-xiom-route-summary` 与跳过原因码')[1]?.split('\n## ')[0] ?? ''
  assert.ok(section.length > 0, '文档必须包含响应头契约章节')
  const documented = [...section.matchAll(/^\| `([a-z_]+)` \|/gm)].map((m) => m[1])
  assert.equal(new Set(documented).size, documented.length, '文档表不得重复')
  assert.deepEqual([...documented].sort(), [...codes].sort(), '文档表与代码枚举必须一致')
  const header = routeSummaryHeader({ alias: 'free', candidateCount: 5, skipped: [{ reason: 'cooling' }, { reason: 'cooling' }, { reason: 'over_budget' }, { reason: 'paid_fallback_disabled' }, { reason: '' }], attempts: [], degraded: false, errorCode: 'all_cooling_down' })
  const skipped = /skipped=([^;]*)/.exec(header)[1]
  for (const pair of skipped.split(',')) {
    const code = pair.split(':')[0]
    assert.ok(codes.includes(code), '响应头里出现了未登记的原因码 ' + code)
    assert.match(pair.split(':')[1], /^[1-9][0-9]*$/u)
  }
  assert.match(header, /skipped=cooling:2,over_budget:1,paid_fallback_disabled:1,unknown:1/u)
  assert.match(header, /error=all_cooling_down/u)
})
