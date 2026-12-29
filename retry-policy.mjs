const textOf = (value) => String(value ?? '').replace(/[\u0000-\u001F\u007F-\u009F]+/g, ' ').trim().slice(0, 500)

/** Parse Retry-After (delta seconds or HTTP date) into a bounded, non-negative millisecond delay. */
export function retryAfterMs(value, now = Date.now()) {
  if (value === undefined || value === null || String(value).trim() === '') return null
  const raw = String(value).trim()
  if (/^[+-]\d+(?:\.\d+)?$/.test(raw)) return null
  if (/^\d+(?:\.\d+)?$/.test(raw)) return Math.max(0, Math.ceil(Number(raw) * 1000))
  const at = Date.parse(raw)
  return Number.isFinite(at) ? Math.max(0, at - now) : null
}

/**
 * Classify an upstream failure without guessing that a request with an unknown outcome is safe to
 * replay. A received retryable HTTP response is distinct from a timeout after the request body was
 * sent: the latter may already have been accepted or billed.
 */
export function classifyUpstreamFailure({
  status = 0,
  code = '',
  message = '',
  retryAfter: retryAfterValue = null,
  responseReceived = false,
  requestSent = false,
  committed = false,
  clientCancelled = false,
  now = Date.now(),
} = {}) {
  const httpStatus = Number(status)
  const hasStatus = Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599
  const received = responseReceived === true || hasStatus
  const errorCode = String(code ?? '').toUpperCase()
  const detail = textOf(message)
  const lower = (errorCode + ' ' + detail).toLowerCase()
  const retryAfter = typeof retryAfterValue === 'number' && Number.isFinite(retryAfterValue)
    ? Math.max(0, retryAfterValue) : retryAfterMs(retryAfterValue, now)
  const base = { status: hasStatus ? httpStatus : null, retryAfterMs: retryAfter, message: detail }

  if (clientCancelled || /client disconnected|aborted by client/i.test(detail)) {
    return { ...base, class: 'client_cancelled', retryable: false, outcomeUnknown: false, maybeCharged: false, action: 'none' }
  }
  if (committed) {
    return { ...base, class: 'stream_interrupted', retryable: false, outcomeUnknown: true, maybeCharged: true, action: 'show_request_id_and_retry_manually' }
  }
  if (received && httpStatus === 429 && /(quota|insufficient|billing|credit|spend|payment|usage.?limit|not enough|余额|额度|欠费)/i.test(lower)) {
    return { ...base, class: 'quota_exhausted', retryable: false, outcomeUnknown: false, maybeCharged: false, action: 'check_quota_or_billing' }
  }
  if (received && (httpStatus === 401 || httpStatus === 403)) {
    return { ...base, class: httpStatus === 401 ? 'authentication' : 'permission', retryable: false, outcomeUnknown: false, maybeCharged: false, action: 'check_credentials_or_access' }
  }
  if (received && httpStatus === 404) {
    return { ...base, class: 'model_not_found', retryable: false, outcomeUnknown: false, maybeCharged: false, action: 'check_model_id_or_provider_access' }
  }
  if (received && (httpStatus === 400 || httpStatus === 413 || httpStatus === 422)) {
    const context = /(context|token).{0,40}(length|window|limit|exceed|too long)|maximum context|上下文|令牌.{0,12}(上限|超出)/i.test(lower)
    return { ...base, class: context ? 'context_limit' : 'invalid_request', retryable: false, outcomeUnknown: false, maybeCharged: false, action: context ? 'shorten_input_or_output_limit' : 'fix_request' }
  }
  if (received && httpStatus === 429) {
    return { ...base, class: 'rate_limited', retryable: true, outcomeUnknown: false, maybeCharged: false, action: 'wait_retry_after_or_use_another_route' }
  }
  if (received && (httpStatus === 408 || httpStatus === 425 || httpStatus === 500 || httpStatus === 502 || httpStatus === 503 || httpStatus === 504 || httpStatus === 529)) {
    return { ...base, class: httpStatus === 408 || httpStatus === 504 ? 'upstream_timeout' : 'service_overload', retryable: true, outcomeUnknown: false, maybeCharged: httpStatus >= 500, action: 'retry_or_use_another_route' }
  }
  if (received && httpStatus >= 200 && httpStatus < 300 && requestSent) {
    return { ...base, class: 'outcome_unknown', retryable: false, outcomeUnknown: true, maybeCharged: true, action: 'show_request_id_and_retry_manually' }
  }
  if (!received && requestSent) {
    return { ...base, class: 'outcome_unknown', retryable: false, outcomeUnknown: true, maybeCharged: true, action: 'show_request_id_and_retry_manually' }
  }
  if (!received && /(ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang up|connect)/i.test(errorCode + ' ' + detail)) {
    return { ...base, class: 'connection_error', retryable: true, outcomeUnknown: false, maybeCharged: false, action: 'check_endpoint_or_retry' }
  }
  return { ...base, class: 'upstream_error', retryable: false, outcomeUnknown: false, maybeCharged: false, action: 'inspect_error_details' }
}

/** Return a finite delay, or null when retrying would exceed the caller's retry budget. */
export function retryDelayMs({ attempt = 0, retryAfter = null, baseMs = 250, maxMs = 2000, maxRetryAfterMs = 30000 } = {}) {
  const requested = typeof retryAfter === 'number' && Number.isFinite(retryAfter) ? Math.max(0, retryAfter) : null
  if (requested !== null) return requested <= maxRetryAfterMs ? requested : null
  const exponent = Math.max(0, Math.min(8, Math.trunc(Number(attempt) || 0)))
  return Math.min(maxMs, Math.max(0, baseMs) * (2 ** exponent))
}
