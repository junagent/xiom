/**
 * 工具调用的碎片拼装 —— 单独一个模块。
 *
 * gateway.mjs 与 gateway-anthropic.mjs 都要用同一套规则；塞进任一边都会被另一边反向 import
 * 回来，而这两个文件分别 2000 / 300 行，多一条循环依赖就是下一次改不动的开始。
 */

/**
 * Merge one streamed fragment into an accumulating string.
 *
 * xdpoolToolNameFrames — the channel adapters do not agree on delta framing: the TRAE adapter
 * repeats the whole tool name in every tool_call frame (name, arguments, then the rest), so a
 * naive += produces "read_fileread_fileread_file" and every follow-up round then asks for a tool
 * that does not exist. A chunk that equals or extends what we already hold is therefore read as
 * a cumulative value; anything else is a genuine fragment.
 */
export function mergeFragment(accumulated, chunk) {
  if (typeof chunk !== 'string' || chunk === '') return accumulated
  if (chunk === accumulated) return accumulated
  if (accumulated !== '' && chunk.length > accumulated.length && chunk.startsWith(accumulated)) return chunk
  return accumulated + chunk
}

/**
 * 一帧一帧地认出「这是第几个工具调用」，再谈拼字符串。
 *
 * xdpoolParallelToolCalls — 中转站并不都遵守 OpenAI 的 index 语义：trae 与 minimax 的中转在
 * 同一个请求里的每个并行调用上都盖 index:0，能区分它们的只有 id。只按 index 归并，两个调用
 * 会合成一个：name 拼成 "get_weatherget_timeget_time"、arguments 拼成 '{"city":"北京"}{"city":"北京"}'，
 * 客户端于是拿到一个名字不存在、参数不是合法 JSON 的调用，报的就是「工具无法使用」。
 *
 * 规则同时兼容两种上游：
 *  - 有 id 且见过 → 就是那个调用；
 *  - 有 id 没见过、而这个 index 上已坐着一个带别的 id 的调用 → 开新调用（该 index 现在归新调用）；
 *  - 没有 id → 只能按 index 认，认到的那个继续拼（标准 OpenAI 只在首帧带 id，正是这种形状）。
 *
 * 唯一的盲区是「既复用 index:0 又从不发 id」的中转：那种帧没有任何信息可以区分，只能拼在一起。
 */
export function createToolCallTracker() {
  const slots = []
  const byId = new Map()
  const byIndex = new Map()

  const resolve = (frame) => {
    const id = typeof frame?.id === 'string' ? frame.id : ''
    const index = typeof frame?.index === 'number' ? frame.index : 0
    if (id !== '') {
      const seen = byId.get(id)
      if (seen !== undefined) return { slot: seen, isNew: false }
    }
    const sitting = byIndex.get(index)
    if (sitting !== undefined && (id === '' || sitting.id === '' || sitting.id === id)) {
      if (id !== '' && sitting.id === '') {
        sitting.id = id
        byId.set(id, sitting)
      }
      return { slot: sitting, isNew: false }
    }
    const slot = { id, index: slots.length, name: '', arguments: '' }
    slots.push(slot)
    byIndex.set(index, slot)
    if (id !== '') byId.set(id, slot)
    return { slot, isNew: true }
  }

  /**
   * 吃掉一帧 tool_call 增量。`fresh` 是这一帧真正新增的参数文本（累积式上游会被压成增量，
   * 重复整段参数的上游不会重复吐出），`isNew` 表示这是该调用的第一次现身。
   */
  const absorb = (frame) => {
    const { slot, isNew } = resolve(frame)
    if (typeof frame?.function?.name === 'string' && frame.function.name !== '') {
      slot.name = mergeFragment(slot.name, frame.function.name)
    }
    let fresh = ''
    const chunk = frame?.function?.arguments
    if (typeof chunk === 'string' && chunk !== '') {
      const merged = mergeFragment(slot.arguments, chunk)
      fresh = merged.slice(slot.arguments.length)
      slot.arguments = merged
    }
    return { slot, fresh, isNew }
  }

  return { absorb, slots }
}
