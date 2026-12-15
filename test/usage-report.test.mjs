/* 账本的两件「卖点」必须能被测出来：
 *   1) 保留窗口可变 —— 否则「Pro 保留更久」只是一句话，prune 照旧按 30 天删；
 *   2) 报表能生成 —— 否则「自动报表」是空承诺。
 * 全部走临时目录，不碰真实账本。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createUsage, dayKey } from '../usage.mjs'

const workDir = () => mkdtempSync(join(tmpdir(), 'xiom-usage-'))

test('保留窗口默认 30 天，setKeepDays 立刻改变 prune 的判据', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    assert.equal(usage.keepDays, 30)
    /* 造三个老文件：100 天前、40 天前、今天。 */
    const now = Date.now()
    for (const back of [100, 40, 0]) {
      writeFileSync(join(dir, 'usage-' + dayKey(now - back * 86400000) + '.jsonl'), '')
    }
    /* 免费版窗口：100 天和 40 天前的都该被删，今天留着。 */
    assert.equal(usage.prune(now), 2)
    assert.equal(usage.daysAvailable().length, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('Pro 把窗口放宽后，老账本不再被删（这是「保留更久」的实质）', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    const now = Date.now()
    for (const back of [100, 40, 0]) {
      writeFileSync(join(dir, 'usage-' + dayKey(now - back * 86400000) + '.jsonl'), '')
    }
    /* 先按 Pro 放开到十年，再 prune：一个都不该掉。 */
    usage.setKeepDays(3650)
    assert.equal(usage.keepDays, 3650)
    assert.equal(usage.prune(now), 0)
    assert.equal(usage.daysAvailable().length, 3)
    /* 收回免费版窗口后再 prune，老的两个才走。 */
    usage.setKeepDays(30)
    assert.equal(usage.prune(now), 2)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('setKeepDays 对荒谬输入不抛，且夹在合理范围内', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    assert.equal(usage.setKeepDays(-5), 1)
    assert.equal(usage.setKeepDays(0), 1)
    assert.equal(usage.setKeepDays('abc'), 30)
    assert.equal(usage.setKeepDays(9999999), 3650)
    assert.equal(usage.setKeepDays(undefined), 30)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('报表：空账本也给得出结论，不抛异常', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    const md = usage.report(7)
    assert.equal(typeof md, 'string')
    assert.match(md, /# XIOM 用量报表 · 最近 7 天/)
    assert.match(md, /这个窗口里没有调用记录/)
    assert.match(md, /## 总览/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('报表：真实记录进去后，总览、按模型、按渠道、按天四段都在且数字对得上', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    const now = Date.now()
    usage.record({ t: now, model: 'trae:glm-5.3-flashx', status: 200, ms: 900, ttfbMs: 300, inputTokens: 100, outputTokens: 50 })
    usage.record({ t: now, model: 'trae:glm-5.3-flashx', status: 200, ms: 1100, ttfbMs: 400, inputTokens: 200, outputTokens: 80 })
    usage.record({ t: now, model: 'loomy:deepseek-v4-flash-1017', status: 429, ms: 200, ttfbMs: 100 })
    const md = usage.report(7, now)
    assert.match(md, /\| 调用次数 \| 3 \|/)
    assert.match(md, /\| 失败次数 \| 1 \|/)
    /* 两个成功一个失败 → 66.7% */
    assert.match(md, /\| 成功率 \| 66\.7% \|/)
    assert.match(md, /## 按模型/)
    assert.match(md, /## 按渠道/)
    assert.match(md, /## 按天/)
    assert.match(md, /trae/)
    assert.match(md, /loomy/)
    /* 渠道是从模型前缀切出来的，不是模型名本身。 */
    assert.equal(md.includes('| trae:glm-5.3-flashx | 2 |'), true)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('报表只读：生成十次也不往目录里多写一个文件', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    usage.record({ t: Date.now(), model: 'a', status: 200 })
    const before = readdirSync(dir).length
    for (let i = 0; i < 10; i += 1) usage.report(7)
    assert.equal(readdirSync(dir).length, before)
    assert.equal(existsSync(join(dir, 'reports')), false)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('超过 90 天的窗口不被悄悄截断', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    const now = Date.now()
    const day = 86400000
    usage.record({ t: now - 120 * day, model: 'old:model', status: 200, ms: 100, outputTokens: 5 })
    usage.record({ t: now, model: 'new:model', status: 200, ms: 100, outputTokens: 5 })
    assert.equal(usage.totals(365, now).calls, 2, '365-day totals must include the 120-day-old row')
    assert.equal(usage.perDay(365, now).length, 365)
    const md = usage.report(365, now)
    assert.match(md, /最近 365 天/u)
    assert.match(md, /\| 调用次数 \| 2 \|/u)
    assert.match(usage.csv(365, now), /old:model/u)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('prune 正好保留 N 个自然日（含今天）', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir, keepDays: 1 })
    const now = Date.now()
    writeFileSync(join(dir, 'usage-' + dayKey(now - 86400000) + '.jsonl'), '')
    writeFileSync(join(dir, 'usage-' + dayKey(now) + '.jsonl'), '')
    assert.equal(usage.prune(now), 1)
    assert.deepEqual(usage.daysAvailable(), [dayKey(now)])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('recent 跨过三天空窗仍返回最近调用，并按时间倒序', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    const now = Date.now()
    const day = 86400000
    usage.record({ t: now - 10 * day, model: 'old:ten', status: 200, ms: 20 })
    usage.record({ t: now - 5 * day, model: 'old:five', status: 200, ms: 20 })
    const recent = usage.recent(10, now)
    assert.deepEqual(recent.map((row) => row.model), ['old:five', 'old:ten'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('CSV 的渠道列用账本里记下的别名，不把通用上游写成空', () => {
  const dir = workDir()
  try {
    const usage = createUsage({ dir })
    usage.record({ t: Date.now(), model: 'myalias/kmodel', channel: 'myalias', status: 200, ms: 100 })
    const line = usage.csv(1).split('\n').find((row) => row.includes('myalias/kmodel'))
    assert.ok(line !== undefined)
    assert.ok(line.includes(',myalias,'), 'channel column should be myalias: ' + line)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
