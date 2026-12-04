/**
 * 账本（usage.mjs）/ 目录（catalog.mjs）/ 体检 的契约测试。
 *
 * 和前一个文件一样不碰账号池、不联网：假 relay 顶上游，真 gateway 在本机随机端口起。
 * 盯的是我们这一层：一次调用是否落一行账、归因对不对、学到的能力是否跨重启还在。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { request as httpRequest } from 'node:http'
import { createUsage, dayKey } from '../usage.mjs'
import { createCatalog } from '../catalog.mjs'
import { createGateway } from '../gateway.mjs'
import { startStubRelay } from './stub-relay.mjs'

const MASTER_KEY = 'ledger-master-key'
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const temp = () => mkdtempSync(join(tmpdir(), 'xiom-ledger-'))

function send(base, path, { method = 'GET', body, key = MASTER_KEY } = {}) {
  const payload = body === undefined ? null : JSON.stringify(body)
  const head = {}
  if (payload !== null) {
    head['content-type'] = 'application/json'
    head['content-length'] = Buffer.byteLength(payload)
  }
  if (key !== null && key !== '') head.authorization = 'Bearer ' + key
  return new Promise((resolve, reject) => {
    const call = httpRequest(base + path, { method, headers: head }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let parsed = null
        try { parsed = JSON.parse(text) } catch { parsed = null }
        resolve({ status: res.statusCode, text, json: parsed })
      })
    })
    call.on('error', reject)
    if (payload !== null) call.write(payload)
    call.end()
  })
}

test('用量账本：按天落盘、按模型/密钥/渠道归因、导出 CSV、过期修剪', () => {
  const dir = join(temp(), 'usage')
  const usage = createUsage({ dir, keepDays: 30 })
  const at = Date.now()
  usage.record({ t: at, path: '/v1/chat/completions', model: 'stub:chat', keyLabel: '主密钥', status: 200, ms: 120, ttfbMs: 40, inputTokens: 10, outputTokens: 5 })
  usage.record({ t: at, path: '/v1/chat/completions', model: 'stub:chat', keyLabel: '主密钥', status: 200, ms: 200, ttfbMs: 60, inputTokens: 4, outputTokens: 2, stream: true })
  usage.record({ t: at, path: '/v1/chat/completions', model: 'stub:broken', keyLabel: '客厅', status: 502, ms: 300, error: 'upstream answered 400' })

  const today = usage.perDay(1)[0]
  assert.equal(today.day, dayKey(at))
  assert.equal(today.calls, 3)
  assert.equal(today.failed, 1)
  assert.equal(today.tokens, 21)
  assert.equal(today.avgTtfbMs, 50)

  const byModel = usage.breakdown(1, 'model')
  assert.equal(byModel[0].name, 'stub:chat')
  assert.equal(byModel[0].calls, 2)
  assert.equal(byModel.find((row) => row.name === 'stub:broken').topError, 'upstream answered 400')

  assert.equal(usage.breakdown(1, 'key').length, 2)
  assert.deepEqual(usage.breakdown(1, 'channel').map((row) => row.name), ['stub'])
  assert.equal(usage.breakdown(1, 'path')[0].name, '/v1/chat/completions')

  const csv = usage.csv(30).split('\n')
  assert.equal(csv[0], 'day,model,channel,accounts,calls,failed,input_tokens,output_tokens,reasoning_tokens,cached_tokens,avg_tps,avg_ttfb_ms,avg_ms')
  assert.ok(csv.some((line) => line.indexOf('stub:chat') !== -1))

  /* 保留期外的那天文件会被删掉，但账本本身不会因为旧数据而崩。 */
  writeFileSync(join(dir, 'usage-2000-01-01.jsonl'), '{}\n')
  assert.equal(usage.stats().days, 2)
  usage.prune()
  assert.equal(usage.stats().days, 1)
  rmSync(dir, { recursive: true, force: true })
})

test('用量账本：推理/缓存 token 与解码速率（tok/s）', () => {
  const dir = join(temp(), 'usage')
  const usage = createUsage({ dir, keepDays: 30 })
  const at = Date.now()
  /* 一条足够长的回答：400ms 出首字节、600ms 吐 60 个 token，其中 40 是推理、30 命中缓存。 */
  usage.record({ t: at, path: '/v1/chat/completions', model: 'stub:cached', keyLabel: '主密钥', status: 200, ms: 1000, ttfbMs: 400, inputTokens: 100, outputTokens: 60, reasoningTokens: 40, cachedTokens: 30 })
  /* 40ms 出 12 个 token 不是「三百 tok/s 的神模型」，是测量误差，不能算进解码速率。 */
  usage.record({ t: at, path: '/v1/chat/completions', model: 'stub:chat', keyLabel: '主密钥', status: 200, ms: 40, ttfbMs: 20, inputTokens: 8, outputTokens: 12 })

  const totals = usage.totals(1)
  assert.equal(totals.reasoningTokens, 40)
  assert.equal(totals.cachedTokens, 30)
  assert.equal(totals.avgTps, 100, '解码速率只按「首字节之后、样本足够长」的调用算')
  assert.equal(totals.tokens, 180)

  assert.equal(usage.perDay(1)[0].avgTps, 100)
  const byModel = usage.breakdown(1, 'model')
  assert.equal(byModel.find((row) => row.name === 'stub:cached').avgTps, 100)
  assert.equal(byModel.find((row) => row.name === 'stub:chat').avgTps, null)

  const csv = usage.csv(30).split('\n')
  assert.ok(csv.some((line) => line.indexOf('stub:cached') !== -1 && line.indexOf(',40,30,100,') !== -1), '导出要带上推理/缓存/解码三列')
  rmSync(dir, { recursive: true, force: true })
})

test('模型目录：学习工具/只推理、记别名收藏隐藏、跨重启保留', () => {
  const dir = temp()
  const file = join(dir, 'catalog.json')
  const catalog = createCatalog({ file })
  catalog.note({ model: 'stub:chat', ok: true, ms: 100 })
  catalog.note({ model: 'stub:chat', ok: true, ms: 200 })
  catalog.note({ model: 'stub:tools', ok: true, ms: 50, toolCall: true })
  catalog.note({ model: 'stub:think', ok: true, ms: 80, reasoningOnly: true })
  catalog.note({ model: 'stub:slow', ok: false, error: 'no answer within 12s' })

  assert.equal(catalog.get('stub:chat').okCount, 2)
  assert.equal(catalog.get('stub:chat').ttfbMs, 140)
  assert.equal(catalog.get('stub:tools').supportsTools, true)
  assert.equal(catalog.get('stub:think').reasoningOnly, true)
  assert.equal(catalog.get('stub:slow').lastError, 'no answer within 12s')
  assert.equal(catalog.healthOf('stub:slow').state, 'failing')
  assert.equal(catalog.healthOf('never-seen').state, 'unknown')

  catalog.patch('stub:chat', { alias: '快模型', favorite: true })
  catalog.probeResult({ model: 'stub:chat', ok: true, ms: 90 })
  catalog.flush()

  const again = createCatalog({ file })
  assert.equal(again.get('stub:chat').alias, '快模型')
  assert.equal(again.get('stub:chat').favorite, true)
  assert.equal(again.get('stub:chat').lastProbeOk, true)
  assert.equal(again.summary().tracked, 4)
  again.patch('stub:think', { hidden: true })
  again.close()

  const third = createCatalog({ file })
  assert.equal(third.get('stub:think').hidden, true)
  third.close()
  rmSync(dir, { recursive: true, force: true })
})

test('网关：每次调用落一行账、把学到的能力写进目录、体检结果也记账', async () => {
  const stub = await startStubRelay()
  const dir = temp()
  const usage = createUsage({ dir: join(dir, 'usage') })
  const catalog = createCatalog({ file: join(dir, 'catalog.json') })
  const gateway = createGateway({
    upstreamBase: 'http://127.0.0.1:' + stub.port,
    upstreamKey: () => 'relay-secret',
    getKey: () => '',
    usage,
    catalog,
    log: () => {},
  })
  await gateway.start({ host: '127.0.0.1', port: 0 })
  gateway.setKey(MASTER_KEY)
  const base = 'http://127.0.0.1:' + gateway.state.port
  try {
    const chat = await send(base, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:chat', messages: [{ role: 'user', content: 'ping' }] } })
    assert.equal(chat.status, 200)
    const tools = await send(base, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:tools', messages: [{ role: 'user', content: 'read it' }] } })
    assert.equal(tools.status, 200)
    await sleep(80)

    const today = usage.perDay(1)[0]
    assert.equal(today.calls, 2)
    assert.ok(today.inputTokens > 0, 'token 用量必须从上游响应里读出来')
    const byModel = usage.breakdown(1, 'model')
    assert.equal(byModel[0].name, 'stub:chat')
    assert.equal(catalog.get('stub:chat').okCount, 1)
    assert.equal(catalog.get('stub:tools').supportsTools, true, '出过工具调用就该被记成支持工具')

    /* 缓存命中与推理 token 藏在 usage 的嵌套对象里，两条链路都要取到：proxy 原样转发的
       /v1/chat/completions，以及我们翻译的 /v1/messages（走 chatOnce 折叠 SSE）。 */
    const cachedChat = await send(base, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:cached', messages: [{ role: 'user', content: 'ping' }] } })
    assert.equal(cachedChat.status, 200)
    const cachedMessage = await send(base, '/v1/messages', { method: 'POST', body: { model: 'stub:cached', max_tokens: 32, messages: [{ role: 'user', content: 'ping' }] } })
    assert.equal(cachedMessage.status, 200)
    await sleep(80)
    const detailRows = usage.recent(20).filter((row) => row.model === 'stub:cached')
    assert.equal(detailRows.length, 2)
    for (const row of detailRows) {
      assert.equal(row.cachedTokens, 4, row.path + ' 必须读出 cached_tokens')
      assert.equal(row.reasoningTokens, 2, row.path + ' 必须读出 reasoning_tokens')
    }

    /* 账号级归因：上游失败时会在错误串里点名 [wjx1640@example.com#aa11bb22]，这是账本唯一能
       拿到的「是哪个登录坏的」信息，必须落到行上、能按账号聚合、也能导出。 */
    const tagged = await send(base, '/v1/chat/completions', { method: 'POST', body: { model: 'stub:tagged', messages: [{ role: 'user', content: 'ping' }] } })
    /* /v1/chat/completions 是原样转发，上游的状态码与文案照实给出（翻译路径 /v1/messages、
       /v1/responses 才把上游 4xx 折成 502）。重要的是这一行的归因，不是状态码。 */
    assert.equal(tagged.status, 400)
    assert.ok(tagged.json.error.message.indexOf('quota exhausted') !== -1)
    await sleep(80)
    const taggedRow = usage.recent(20).find((row) => row.model === 'stub:tagged')
    assert.equal(taggedRow.account, 'wjx1640@example.com#aa11bb22')
    const byAccount = usage.breakdown(1, 'account')
    const taggedBucket = byAccount.find((row) => row.name === 'wjx1640@example.com#aa11bb22')
    assert.equal(taggedBucket.failed, 1)
    assert.equal(byAccount.some((row) => row.name === '(unknown)'), true, '没点名账号的调用归到「未知」而不是丢掉')
    assert.equal(usage.totals(1).accounts[0].name, 'wjx1640@example.com#aa11bb22')
    assert.ok(usage.csv(30).split('\n').some((line) => line.indexOf('wjx1640@example.com#aa11bb22:1') !== -1), 'CSV 要带上账号列')

    /* 收藏 / 别名 / 隐藏 会立刻反映在 /v1/models 上。 */
    catalog.patch('stub:chat', { alias: '快模型', favorite: true })
    catalog.patch('stub:slow', { hidden: true })
    const models = await send(base, '/v1/models')
    assert.equal(models.status, 200)
    const chatRow = models.json.data.find((row) => row.id === 'stub:chat')
    assert.equal(chatRow.xiom.alias, '快模型')
    assert.equal(chatRow.xiom.favorite, true)
    assert.equal(models.json.data.some((row) => row.id === 'stub:slow'), false, '隐藏的模型默认不出现在列表里')
    assert.equal(models.json.xiom.hidden, 1)
    const all = await send(base, '/v1/models?all=1')
    assert.equal(all.json.data.some((row) => row.id === 'stub:slow'), true)

    /* 体检：一句 ping 量一个模型，结果同时进目录。 */
    const probe = await gateway.probe({ models: ['stub:chat', 'stub:tools'], concurrency: 2, timeoutMs: 5000 })
    assert.equal(probe.total, 2)
    assert.equal(probe.ok, 2)
    assert.ok(catalog.get('stub:chat').lastProbeAt > 0)
    assert.equal(catalog.get('stub:chat').lastProbeOk, true)

    /* 体检失败要当场进冷却：这就是「一键体检」的意义——死渠道立刻不再被推荐。 */
    const bad = await gateway.probe({ models: ['stub:missing'], concurrency: 1, timeoutMs: 5000 })
    assert.equal(bad.total, 1)
    assert.equal(bad.failed, 1)
    assert.ok(catalog.cooling().some((entry) => entry.id === 'stub:missing'), '体检失败一次就应当进冷却')
    assert.equal(catalog.get('stub:missing').lastProbeOk, false)
  } finally {
    await gateway.stop()
    await stub.close()
    catalog.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
