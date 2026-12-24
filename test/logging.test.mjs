/** The log file is the thing users paste into issues, so the redaction and the rotation are
    tested rather than assumed. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createLogging, localDay, localStamp } from '../logging.mjs'

const withDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-log-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('密钥写进日志时只剩前 4 后 4', () => withDir((dir) => {
  const log = createLogging({ dir: () => dir })
  log.registerSecret('xiom-AbCdEfGhIjKlMnOpQrStUvWx')
  log.write('INFO ', ['gateway key configured as xiom-AbCdEfGhIjKlMnOpQrStUvWx'])
  const text = readFileSync(join(dir, 'xiom-' + localDay() + '.log'), 'utf8')
  assert.ok(text.includes('INFO '), '日志行带着级别')
  assert.ok(!text.includes('xiom-AbCdEfGhIjKlMnOpQrStUvWx'), '明文密钥不许出现')
  assert.ok(text.includes('xiom••••UvWx'), '只留首尾各四位')
}))

test('太短的串不当密钥，避免把正常文本打码', () => withDir((dir) => {
  const log = createLogging({ dir: () => dir })
  log.registerSecret('abc')
  assert.equal(log.redact('abc def'), 'abc def')
}))

test('日志按天分文件，只留最近 7 天', () => withDir((dir) => {
  const log = createLogging({ dir: () => dir })
  for (let day = 1; day <= 9; day += 1) writeFileSync(join(dir, 'xiom-2020-01-0' + day + '.log'), 'old\n')
  writeFileSync(join(dir, 'notes.txt'), 'not a log')
  log.write('INFO ', ['hello'])
  const names = readdirSync(dir).filter((n) => n.startsWith('xiom-')).sort()
  assert.equal(names.length, 7, '7 天 + 今天那份之外的老文件该被清掉')
  assert.ok(names.includes('notes.txt') === false)
  assert.ok(readFileSync(join(dir, names[names.length - 1]), 'utf8').includes('hello'))
}))

test('超长日志行被截断，不把整段上游错误写进文件', () => withDir((dir) => {
  const log = createLogging({ dir: () => dir })
  log.write('ERROR', ['body', 'x'.repeat(50000)])
  const text = readFileSync(join(dir, 'xiom-' + localDay() + '.log'), 'utf8')
  const line = text.split('\n').find((row) => row.includes('body')) ?? ''
  assert.ok(line.length < 8300, 'one line stays under the cap: ' + line.length)
  assert.ok(line.includes('已截断'))
  assert.ok(text.includes('body'), 'the beginning is kept')
}))

test('对象与 Error 都能变成一行，写不进去也不抛', () => withDir((dir) => {
  const log = createLogging({ dir: () => dir })
  log.write('ERROR', ['boom', new Error('kaput'), { a: 1 }])
  const text = readFileSync(join(dir, 'xiom-' + localDay() + '.log'), 'utf8')
  assert.ok(text.includes('boom') && text.includes('kaput') && text.includes('"a":1'))
  const broken = createLogging({ dir: () => join(dir, 'nope', 'deeper', '\u0000bad') })
  assert.doesNotThrow(() => broken.write('INFO ', ['x']))
}))

test('日志时间用本地时间，凌晨的条目不会落到昨天', () => {
  /* 2020-01-02 03:04:05 local. Built from local parts on purpose: the bug was that the file name
     came from toISOString(), so a 01:00 crash in Shanghai was filed as 17:00 of the previous day. */
  const at = new Date(2020, 0, 2, 3, 4, 5)
  assert.equal(localDay(at), '2020-01-02')
  assert.equal(localStamp(at), '2020-01-02 03:04:05')
  assert.equal(localDay(new Date(2020, 11, 31, 23, 59, 59)), '2020-12-31', '跨年也是本地日期')
})
