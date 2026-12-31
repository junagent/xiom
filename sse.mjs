/**
 * 公共 SSE 事件解析：CRLF/CR 归一、多行 data: 按规范以 \n 拼接、注释行与
 * 截断帧容忍。gateway.mjs 的流式折叠与别名事件收集、非流式 SSE 消费共用这一份规则。
 */
export function normaliseSseText(text) {
  return String(text ?? '').replace(/\r\n?/g, '\n')
}

/** 取一个完整事件块的 data 负载；多行 data: 以换行连接，无 data 行返回 ''。 */
export function sseDataOfFrame(frame) {
  const parts = []
  for (const line of String(frame ?? '').split('\n')) {
    if (line === '' || line.startsWith(':')) continue
    const cut = line.indexOf(':')
    const field = cut < 0 ? line : line.slice(0, cut)
    if (field !== 'data') continue
    let value = cut < 0 ? '' : line.slice(cut + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    parts.push(value)
  }
  return parts.join('\n')
}

/**
 * 增量解析器：push() 喂原始文本（可跨块、可带 CRLF），每凑齐一个以空行结尾的事件块
 * 就回调一次 data 负载。flush() 处理流结束时没有收尾空行的最后一帧——上游截断时
 * 这一帧往往仍是完整 JSON，丢掉它等于把已经到达的答案扔掉。
 */
export function createSseParser(onData, options = {}) {
  const maxBuffer = Number(options.maxBuffer ?? 8 * 1024 * 1024)
  let buffer = ''
  let overflowed = false
  const emit = (frame) => {
    const data = sseDataOfFrame(frame)
    if (data !== '') onData(data)
  }
  return {
    push(raw) {
      if (overflowed) return
      buffer = normaliseSseText(buffer + String(raw ?? ''))
      if (buffer.length > maxBuffer) { overflowed = true; buffer = ''; return }
      for (;;) {
        const cut = buffer.indexOf('\n\n')
        if (cut < 0) break
        const frame = buffer.slice(0, cut)
        buffer = buffer.slice(cut + 2)
        emit(frame)
      }
    },
    flush() {
      if (overflowed) return
      const rest = buffer.trim()
      buffer = ''
      if (rest !== '') emit(normaliseSseText(rest))
    },
    get pending() { return buffer },
    get overflowed() { return overflowed },
  }
}
