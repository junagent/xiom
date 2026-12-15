/** Keeping the pool relay on the port XIOM owns.
 *
 *  The relay is a listener inside the pool plugin, and its settings live in the pool's own
 *  document (`~/.xdpool/aggregate.json`). `relaySettingsOf` there falls back to 8326 the moment
 *  the saved port is missing — and 8326 is the very number XIOM's gateway publishes. So one
 *  write that carries the number the 网关 card displays back into the relay document is enough
 *  to make the relay bind the gateway's port, fail with EADDRINUSE, and stop listening
 *  altogether. Nothing reports that: `sync()` records a bind error and returns; the gateway's
 *  upstream keeps pointing at a port that is no longer anyone's.
 *
 *  Measured 2026-12-11 22:45: boot had put the relay on 8332 (8331 was still held by the previous
 *  process), a later save wrote 8326, and the result was 自检「账号池连通」= 连不上池子中继：
 *  connect ECONNREFUSED 127.0.0.1:8332 with every channel call failing the same way, until the
 *  app was restarted. The relay is not something the user is supposed to re-plumb by hand.
 *
 *  Policy vs plumbing: this module answers "is the relay the one XIOM wants, and what do I do if
 *  it is not"; main.mjs supplies the three real effects (read the document, ask the pool to
 *  listen, find a free port). That split is why the interesting cases — moved, switched off,
 *  port genuinely taken by a third party — can be tested without a gateway, a pool or a clock.
 */

/** What the pool says about the relay, judged against the port XIOM owns.
 *
 *  `listening` alone is not enough to be happy: a relay that answers on a port the gateway was
 *  not told about is just as broken as one that is down, and a relay that is switched off is a
 *  state the user may have chosen deliberately — so the answer says which of the three it is.
 */
export function relayVerdict(doc, wanted) {
  const wantedPort = Number(wanted)
  if (doc === null || typeof doc !== 'object' || Array.isArray(doc)) return { ok: false, why: '中继文档读不出来' }
  if (doc.enabled !== true) return { ok: false, why: '中继被关掉了' }
  const endpoint = typeof doc.endpoint === 'string' ? doc.endpoint : ''
  if (doc.listening === false || endpoint === '') {
    const reason = typeof doc.error === 'string' && doc.error !== '' ? '：' + doc.error : ''
    return { ok: false, why: '中继没在监听' + reason }
  }
  const port = Number(doc.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) return { ok: false, why: '中继报告的端口是「' + String(doc.port) + '」' }
  if (Number.isInteger(wantedPort) && wantedPort > 0 && port !== wantedPort) {
    return { ok: false, why: '中继跑在 ' + port + '，不是 XIOM 要的 ' + wantedPort }
  }
  return { ok: true, why: '', port }
}

/** The fields the gateway needs from a relay document, defaulted rather than dereferenced. */
function relayFieldsOf(doc) {
  const key = typeof doc?.key === 'string' ? doc.key : ''
  const port = Number(doc?.port)
  const endpoint = typeof doc?.endpoint === 'string' ? doc.endpoint : ''
  return {
    key,
    port: Number.isInteger(port) && port > 0 ? port : 0,
    endpoint,
  }
}

/**
 * Make the pool relay listen where XIOM expects it, once.
 *
 * Four inputs, all injected so this is testable:
 *   - `read()`      — the pool's relay document;
 *   - `enable(port)`— ask the pool to listen on exactly that port (throws when it cannot);
 *   - `findPort()`  — first free port at or after a number, skipping ports already spoken for;
 *   - `avoid`       — ports that must never be chosen (XIOM's own gateway, above all).
 *
 * The order matters and is the whole point: re-assert the port XIOM owns FIRST, because the
 * usual cause is a stale number in a shared document, not a genuine conflict. Only when the pool
 * refuses that port does it move — and the caller's gateway follows it through its upstream
 * getter, so a move is a repair, not a second outage.
 */
export async function ensureRelay(options) {
  const { read, enable, findPort = null, wanted, avoid = [], note = () => {} } = options
  const wantedPort = Number(wanted)
  if (!Number.isInteger(wantedPort) || wantedPort < 1 || wantedPort > 65535) {
    return { ok: false, repaired: false, moved: false, port: 0, key: '', endpoint: '', error: '没有可用来重新绑定的端口' }
  }
  if (typeof enable !== 'function') {
    return { ok: false, repaired: false, moved: false, port: 0, key: '', endpoint: '', error: '这个版本没有中继控制接口' }
  }

  let doc = null
  let readError = ''
  try { doc = await read() } catch (e) { readError = String(e?.message ?? e) }
  const verdict = relayVerdict(doc, wantedPort)
  if (verdict.ok) return { ok: true, repaired: false, moved: false, port: verdict.port, ...relayFieldsOf(doc), error: '' }

  note('中继守护：' + verdict.why + '，重新绑到 ' + wantedPort + (readError === '' ? '' : '（读文档失败：' + readError + '）'))

  const attempt = async (port) => {
    try {
      const next = await enable(port)
      const checked = relayVerdict(next, port)
      if (checked.ok) return { ok: true, port, doc: next, why: '' }
      return { ok: false, port, why: checked.why }
    } catch (e) {
      return { ok: false, port, why: String(e?.message ?? e) }
    }
  }

  const first = await attempt(wantedPort)
  if (first.ok) return { ok: true, repaired: true, moved: false, port: wantedPort, ...relayFieldsOf(first.doc), error: '' }

  /* Somebody else holds the port XIOM wanted. Moving the relay is still a repair as long as the
     gateway follows it — which it does, because its upstream base is read per request. */
  if (typeof findPort === 'function') {
    let alt = null
    try { alt = await findPort(wantedPort + 1, { span: 20, skip: [wantedPort, ...avoid.filter((p) => Number.isInteger(p) && p > 0)] }) }
    catch { alt = null }
    if (Number.isInteger(alt) && alt > 0 && alt !== wantedPort) {
      const second = await attempt(alt)
      if (second.ok) {
        note('中继守护：' + wantedPort + ' 被占用（' + first.why + '），中继改到 ' + alt + '，网关跟着改')
        return { ok: true, repaired: true, moved: true, port: alt, ...relayFieldsOf(second.doc), error: '' }
      }
      return { ok: false, repaired: false, moved: false, port: 0, key: '', endpoint: '',
        error: wantedPort + '：' + first.why + '；' + alt + '：' + second.why }
    }
  }
  return { ok: false, repaired: false, moved: false, port: 0, key: '', endpoint: '',
    error: wantedPort + '：' + first.why }
}

/**
 * How long to wait before trying again after a failed repair.
 *
 * A relay that cannot bind is not going to start liking the idea a second later, and a timer that
 * retries every 20 seconds would fill a log nobody reads with the same line. Five minutes is
 * short enough that fixing the cause (closing the squatting program) shows up while the user is
 * still looking at the screen.
 */
export const RELAY_RETRY_MS = 5 * 60 * 1000
