/**
 * 账本脱敏：上游错误里的换行与控制字符不能穿进面板/CSV，密钥形状与邮箱继续被抹掉。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { scrubLedgerText, shapeRouteTrace } from '../usage.mjs'

test('账本脱敏：换行与控制字符被摊平成空格', () => {
  const out = scrubLedgerText('HTTP 500\r\n<html>\n[xiom] 伪装日志\u0007')
  assert.equal(out, 'HTTP 500 <html> [xiom] 伪装日志')
  assert.ok(!/[\u0000-\u001F]/.test(out))
})

test('账本脱敏：密钥与邮箱仍然被抹掉，长度仍受限', () => {
  assert.equal(scrubLedgerText('bad key sk-abcdefgh12345678 for a@b.com'), 'bad key [redacted] for [account]')
  assert.equal(scrubLedgerText('mail a@b.com', 200, { keepEmail: true }), 'mail a@b.com')
  assert.equal(scrubLedgerText('word '.repeat(100), 20).length, 20)
})

test('轨迹白名单：只留已知字段，尝试与跳过列表有上限', () => {
  const trace = shapeRouteTrace({
    alias: 'xiom/auto', selectedChannel: 'buddy',
    skipped: Array.from({ length: 30 }, (_, i) => ({ id: 'm' + i, reason: 'cooling' })),
    attempts: Array.from({ length: 9 }, (_, i) => ({ model: 'm' + i, status: 200, ok: true })),
    prompt: 'should be dropped',
    messages: [{ role: 'user', content: 'secret' }],
  })
  assert.equal(trace.skipped.length, 20)
  assert.equal(trace.skippedTruncated, true)
  assert.equal(trace.attempts.length, 5)
  assert.equal('prompt' in trace, false)
  assert.equal('messages' in trace, false)
})

test('轨迹白名单保留安全重试诊断且继续丢弃请求内容', () => {
  const trace = shapeRouteTrace({
    errorClass: 'outcome_unknown', outcomeUnknown: true,
    attempts: [{ model: 'one:chat', status: 504, ok: false, errorClass: 'outcome_unknown',
      retryable: false, outcomeUnknown: true, retryAfterMs: 1250, error: 'private request body' }],
    prompt: 'private request body',
  })
  assert.equal(trace.errorClass, 'outcome_unknown')
  assert.equal(trace.outcomeUnknown, true)
  assert.deepEqual(trace.attempts[0], {
    model: 'one:chat', channel: '', status: 504, ok: false, ms: 0,
    errorClass: 'outcome_unknown', retryable: false, outcomeUnknown: true, retryAfterMs: 1250,
  })
  assert.equal('prompt' in trace, false)
})

test('账本脱敏：长模型名不会被当成密钥抹掉，长密钥形状仍然抹', () => {
  assert.equal(scrubLedgerText('model deepseek-v4.1-flash-1214-super-long-name failed'), 'model deepseek-v4.1-flash-1214-super-long-name failed')
  assert.equal(scrubLedgerText('key AbCdEf0123456789AbCdEf0123456789'), 'key [redacted]')
  assert.equal(scrubLedgerText('id meta-llama-3.3-70b-instruct-0123456789abcdef'), 'id meta-llama-3.3-70b-instruct-0123456789abcdef')
})
