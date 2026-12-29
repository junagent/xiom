import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyUpstreamFailure, retryAfterMs, retryDelayMs } from '../retry-policy.mjs'

test('Retry-After 支持秒数与 HTTP 日期，拒绝畸形值', () => {
  const now = Date.parse('2026-01-01T00:00:00Z')
  assert.equal(retryAfterMs('1.25', now), 1250)
  assert.equal(retryAfterMs('Thu, 01 Jan 2026 00:00:02 GMT', now), 2000)
  assert.equal(retryAfterMs('tomorrow', now), null)
  assert.equal(retryAfterMs('-1', now), null)
})

test('HTTP 可重试服务错误与不可重试认证/格式/额度错误分开', () => {
  for (const status of [408, 429, 500, 502, 503, 504, 529]) {
    const result = classifyUpstreamFailure({ status, responseReceived: true, message: 'temporary failure' })
    assert.equal(result.retryable, true, String(status))
    assert.equal(result.outcomeUnknown, false, String(status))
  }
  for (const status of [400, 401, 403, 404, 413, 422]) {
    assert.equal(classifyUpstreamFailure({ status, responseReceived: true }).retryable, false, String(status))
  }
  assert.equal(classifyUpstreamFailure({ status: 429, responseReceived: true, message: 'insufficient quota' }).class, 'quota_exhausted')
  assert.equal(classifyUpstreamFailure({ status: 400, responseReceived: true, message: 'context length exceeded' }).class, 'context_limit')
})

test('已发送但无响应的请求为 outcome_unknown，禁止自动重放', () => {
  const result = classifyUpstreamFailure({ code: 'ETIMEDOUT', message: 'upstream idle', requestSent: true })
  assert.equal(result.class, 'outcome_unknown')
  assert.equal(result.retryable, false)
  assert.equal(result.maybeCharged, true)
  assert.equal(classifyUpstreamFailure({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED' }).retryable, true)
  const incomplete = classifyUpstreamFailure({ status: 200, responseReceived: true, requestSent: true, message: 'stream aborted before first frame' })
  assert.equal(incomplete.class, 'outcome_unknown')
  assert.equal(incomplete.retryable, false)
})

test('已提交流内容后禁止重试；长 Retry-After 超出预算时不返回自动延迟', () => {
  const result = classifyUpstreamFailure({ status: 503, responseReceived: true, committed: true })
  assert.equal(result.class, 'stream_interrupted')
  assert.equal(result.retryable, false)
  assert.equal(retryDelayMs({ attempt: 2, retryAfter: 500 }), 500)
  assert.equal(retryDelayMs({ attempt: 2, retryAfter: 60000 }), null)
  assert.equal(retryDelayMs({ attempt: 1 }), 500)
})
