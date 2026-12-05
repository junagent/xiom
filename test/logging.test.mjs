/** The log file is the thing users paste into issues, so the redaction and the rotation are
    tested rather than assumed. */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createLogging } from '../logging.mjs'

const withDir = (fn) => {
  const dir = mkdtempSync(join(tmpdir(), 'xiom-log-'))
  try { return fn(dir) } finally { rmSync(dir, { recursive: true, force: true }) }
}

test('密钥写进日志时只剩前 4 后 4', () => withDir((dir) => {
  const log = createLogging({ dir: () => dir })
  log.registerSecret('xiom-AbCdEfGhIjKlMnOpQrStUvWx')
  log.write('INFO ', ['gateway key configured as xiom-AbCdEfGhIjKlMnOpQrStUvWx'])
  const text = readFileSync(join(dir, 'xiom-' + new Date().toISOString().slice(0, 10) + '.log'), 'utf8')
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

test('对象与 Error 都能变成一行，写不进去也不抛', () => withDir((dir) => {
  const log = createLogging({ dir: () => dir })
  log.write('ERROR', ['boom', new Error('kaput'), { a: 1 }])
  const text = readFileSync(join(dir, 'xiom-' + new Date().toISOString().slice(0, 10) + '.log'), 'utf8')
  assert.ok(text.includes('boom') && text.includes('kaput') && text.includes('"a":1'))
  const broken = createLogging({ dir: () => join(dir, 'nope', 'deeper', '\u0000bad') })
  assert.doesNotThrow(() => broken.write('INFO ', ['x']))
}))
