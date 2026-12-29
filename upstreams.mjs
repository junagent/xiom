/** XIOM — 通用上游（直连）注册表。
 *
 * 到 P1 之前 XIOM 只有一个上游：池子自己的 OpenAI 兼容中继。开源版要能被"没有池子账号"的人
 * 用起来，所以这里允许用户登记任意 OpenAI 兼容端点（官方 API、OpenRouter、自建 vLLM、LM Studio
 * 等），由网关按模型别名前缀路由。它们与池子并存：池子的模型照旧用 `渠道:模型`，直连上游的
 * 模型写成 `别名/模型`（例如 `openai/gpt-4o-mini`）。
 *
 * 密钥落盘的规矩和网关主密钥一致：只用宿主注入的 seal()（safeStorage/DPAPI）加密后存
 * `dpapi:v1:<base64>`，明文只在内存里；读不出来的密文视为没有密钥，不静默降级成明文。
 * 纯 Node，不 import electron —— 宿主把加解密与日志注入进来，这样它可以被单测。
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs'
import { dirname } from 'node:path'
import { createHash } from 'node:crypto'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'

const ENC_PREFIX = 'dpapi:v1:'
const ALIAS_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const VERSION = 1

const text = (value, max = 300) => (typeof value === 'string' ? value.trim().slice(0, max) : '')

/** Trim a user-typed endpoint into a base we can append `/v1/...` to. */
export function normaliseBase(raw) {
  const value = text(raw, 400).replace(/\s+/g, '')
  if (value === '') return ''
  let url = null
  try { url = new URL(value) } catch { return '' }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  let path = url.pathname.replace(/\/+$/, '')
  path = path.replace(/\/v1$/i, '')
  return url.origin + path
}

const idOf = (seed) => 'u_' + createHash('sha256').update(String(seed)).digest('hex').slice(0, 10)

export function createUpstreams(options = {}) {
  const file = String(options.file ?? '')
  const seal = typeof options.seal === 'function' ? options.seal : () => ''
  const unseal = typeof options.unseal === 'function' ? options.unseal : () => ''
  const log = typeof options.log === 'function' ? options.log : () => {}
  /* id -> plaintext key. Decrypted once at load; never written anywhere except through seal(). */
  const secrets = new Map()
  let doc = { version: VERSION, upstreams: [] }

  const load = () => {
    secrets.clear()
    if (file === '' || !existsSync(file)) { doc = { version: VERSION, upstreams: [] }; return doc }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8'))
      const list = Array.isArray(parsed?.upstreams) ? parsed.upstreams : []
      doc = {
        version: VERSION,
        upstreams: list
          .filter((u) => typeof u?.id === 'string' && u.id !== '')
          .map((u) => ({
            id: u.id,
            name: text(u.name, 60) || u.id,
            alias: text(u.alias, 40).toLowerCase(),
            baseUrl: normaliseBase(u.baseUrl),
            keyEnc: typeof u.keyEnc === 'string' ? u.keyEnc : '',
            models: Array.isArray(u.models) ? u.models.map((m) => text(m, 200)).filter((m) => m !== '') : [],
            /* 'manual' = the user typed the model names; 'discovered' = read from the endpoint.
               Only discovered lists are auto-refreshed, so a hand-typed list is never wiped.
               Rows written before this field existed default to 'manual' (the safe side). */
            modelsSource: u.modelsSource === 'discovered' ? 'discovered' : 'manual',
            enabled: u.enabled !== false,
            createdAt: Number(u.createdAt) || 0,
            lastCheck: u.lastCheck && typeof u.lastCheck === 'object' ? u.lastCheck : null,
          })),
      }
      for (const entry of doc.upstreams) {
        if (entry.keyEnc.startsWith(ENC_PREFIX)) {
          try { secrets.set(entry.id, unseal(entry.keyEnc.slice(ENC_PREFIX.length))) }
          catch (e) { log('上游 ' + entry.alias + ' 的密钥无法解密：' + String(e?.message ?? e)) }
        }
      }
    } catch (e) {
      log('上游配置读取失败，按空表处理：' + String(e?.message ?? e))
      doc = { version: VERSION, upstreams: [] }
    }
    return doc
  }

  const save = () => {
    if (file === '') return
    mkdirSync(dirname(file), { recursive: true })
    const tmp = file + '.tmp'
    writeFileSync(tmp, JSON.stringify(doc, null, 2))
    /* Windows holds a file for a moment (indexer, antivirus, another reader) and the rename then
       throws EPERM/EBUSY. Retrying briefly turns "保存失败" into "保存慢了一秒". */
    const pause = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms) } catch { /* not on this thread */ } }
    let last = null
    for (let attempt = 0; attempt < 6; attempt++) {
      try { renameSync(tmp, file); return } catch (e) {
        last = e
        if (e?.code !== 'EPERM' && e?.code !== 'EBUSY' && e?.code !== 'EACCES') break
        pause(100)
      }
    }
    throw new Error('配置文件写入失败（可能被杀软或另一个程序占用）：' + String(last?.code ?? last?.message ?? last))
  }

  const keyOf = (entry) => secrets.get(entry.id) ?? ''
  const wrapKey = (plain) => {
    if (plain === '') return ''
    const enc = seal(plain)
    if (typeof enc !== 'string' || enc === '') {
      /* Refusing to store is the honest failure: a plaintext key on disk is exactly what the
         gateway key migration removed. The caller reports it instead of leaking it. */
      throw new Error('这个系统上无法加密保存密钥（safeStorage 不可用）')
    }
    return ENC_PREFIX + enc
  }

  const find = (id) => doc.upstreams.find((u) => u.id === id) ?? null
  const byAlias = (alias) => doc.upstreams.find((u) => u.alias === alias) ?? null

  /** What the UI may see: never the key itself, only whether one is stored. */
  const view = (entry) => ({
    id: entry.id,
    name: entry.name,
    alias: entry.alias,
    baseUrl: entry.baseUrl,
    enabled: entry.enabled,
    models: entry.models.slice(),
    modelsSource: entry.modelsSource,
    hasKey: keyOf(entry) !== '',
    createdAt: entry.createdAt,
    lastCheck: entry.lastCheck,
  })

  const list = () => doc.upstreams.map(view)

  /** alias/model -> { base, key, model, alias } ; null when the model is not ours to route. */
  const resolve = (model) => {
    if (typeof model !== 'string' || model === '') return null
    const cut = model.indexOf('/')
    if (cut <= 0) return null
    const alias = model.slice(0, cut).toLowerCase()
    if (alias === 'xiom') return null /* reserved for intent aliases (011) */
    const entry = byAlias(alias)
    if (entry === null || !entry.enabled || entry.baseUrl === '') return null
    const real = model.slice(cut + 1)
    if (real === '') return null
    return { base: entry.baseUrl, key: keyOf(entry), model: real, alias: entry.alias, id: entry.id }
  }

  /** Every model the direct upstreams advertise, in /v1/models shape. */
  const models = () => {
    const out = []
    for (const entry of doc.upstreams) {
      if (!entry.enabled || entry.baseUrl === '') continue
      for (const model of entry.models) {
        out.push({
          id: entry.alias + '/' + model,
          object: 'model',
          created: Math.floor(entry.createdAt / 1000) || 0,
          owned_by: entry.alias,
          xiom_direct: { upstream: entry.id, name: entry.name, model },
        })
      }
    }
    return out
  }

  /* A model list or one ping reply is kilobytes. An endpoint that answers with a 500 MB file used
     to be buffered whole into this process; stop at a sane ceiling and say so. */
  const MAX_REPLY_BYTES = 2 * 1024 * 1024
  const call = (method, url, headers, body, timeoutMs = 15000) => new Promise((resolve) => {
    let target = null
    try { target = new URL(url) } catch { resolve({ code: 0, text: '', error: '地址无效' }); return }
    const lib = target.protocol === 'https:' ? httpsRequest : httpRequest
    const started = Date.now()
    let settled = false
    const finish = (result) => { if (settled) return; settled = true; resolve({ ...result, ms: Date.now() - started }) }
    let req = null
    try {
      req = lib({ hostname: target.hostname, port: target.port, path: target.pathname + target.search, method, headers }, (res) => {
        const chunks = []
        let size = 0
        res.on('data', (c) => {
          if (settled) return
          size += c.length
          if (size > MAX_REPLY_BYTES) {
            finish({ code: 0, text: '', error: '响应过大（超过 2 MiB）' })
            try { res.destroy() } catch { /* already gone */ }
            return
          }
          chunks.push(c)
        })
        res.on('end', () => finish({ code: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8'), error: '' }))
        res.on('aborted', () => finish({ code: 0, text: '', error: '响应中断' }))
        res.on('error', (e) => finish({ code: 0, text: '', error: String(e?.message ?? e) }))
        res.on('close', () => { if (!res.complete) finish({ code: 0, text: '', error: '响应中断' }) })
      })
    } catch (e) { finish({ code: 0, text: '', error: String(e?.message ?? e) }); return }
    req.setTimeout(timeoutMs, () => {
      finish({ code: 0, text: '', error: '超时 ' + Math.round(timeoutMs / 1000) + 's' })
      try { req.destroy() } catch {}
    })
    req.on('error', (e) => finish({ code: 0, text: '', error: String(e?.message ?? e) }))
    if (typeof body === 'string' && body !== '') req.end(body)
    else req.end()
  })

  const headersFor = (key) => {
    const headers = { accept: 'application/json' }
    if (key !== '') headers.authorization = 'Bearer ' + key
    return headers
  }

  /** Ask the endpoint what it serves. Returns the id list (does not persist). */
  const discover = async (id) => {
    const entry = find(id)
    if (entry === null) throw new Error('没有这个上游')
    const key = keyOf(entry)
    const endpoint = new URL(entry.baseUrl + '/v1/models')
    let next = new URL(endpoint)
    let totalMs = 0
    let pages = 0
    const ids = new Set()
    const seen = new Set()
    while (true) {
      if (seen.has(next.href)) throw new Error('模型列表分页游标重复，停止读取以避免死循环')
      seen.add(next.href)
      const answer = await call('GET', next.href, headersFor(key))
      totalMs += answer.ms
      if (answer.code === 0) throw new Error(answer.error || '连不上')
      if (answer.code >= 400) {
        let detail = ''
        try { detail = String(JSON.parse(answer.text)?.error?.message ?? '').slice(0, 160) } catch {}
        throw new Error('HTTP ' + answer.code + (detail === '' ? '' : '：' + detail))
      }
      let parsed = null
      try { parsed = JSON.parse(answer.text) } catch { throw new Error('返回的不是 JSON') }
      const remoteError = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.message
      if (typeof remoteError === 'string' && remoteError !== '') throw new Error(text(remoteError, 160))
      const rows = Array.isArray(parsed?.data) ? parsed.data : (Array.isArray(parsed) ? parsed : [])
      for (const row of rows) {
        const model = text(typeof row === 'string' ? row : row?.id, 200)
        if (model !== '') ids.add(model)
      }

      const pageMeta = parsed?.pagination ?? parsed?.meta?.pagination ?? parsed?.meta ?? {}
      const nextUrl = [parsed?.next_url, parsed?.next_page_url, pageMeta?.next_url, pageMeta?.next_page_url]
        .find((value) => typeof value === 'string' && value !== '')
      const nextPageToken = parsed?.next_page_token ?? pageMeta?.next_page_token
      const nextCursor = parsed?.next_cursor ?? parsed?.nextCursor ?? pageMeta?.next_cursor ?? pageMeta?.nextCursor
      const nextValue = parsed?.next ?? pageMeta?.next
      const currentPage = Number(parsed?.current_page ?? parsed?.page ?? pageMeta?.current_page ?? pageMeta?.page)
      const totalPages = Number(parsed?.total_pages ?? pageMeta?.total_pages)
      const hasMore = parsed?.has_more === true || parsed?.hasMore === true || pageMeta?.has_more === true
        || pageMeta?.hasMore === true || (Number.isFinite(currentPage) && Number.isFinite(totalPages) && currentPage < totalPages)
        || typeof nextUrl === 'string' || typeof nextPageToken === 'string' || typeof nextCursor === 'string'
        || typeof nextValue === 'string'
      if (!hasMore) break
      pages += 1
      if (pages >= 100) throw new Error('模型列表超过 100 页，停止读取并保留现有目录')
      if (typeof nextUrl === 'string') {
        const proposed = new URL(nextUrl, endpoint)
        if (proposed.origin !== endpoint.origin || proposed.pathname !== endpoint.pathname) {
          throw new Error('模型列表分页地址必须与当前端点同源且路径一致')
        }
        next = proposed
      } else {
        next = new URL(endpoint)
        if (typeof nextPageToken === 'string' && nextPageToken !== '') next.searchParams.set('page_token', nextPageToken)
        else if (typeof nextCursor === 'string' && nextCursor !== '') next.searchParams.set('cursor', nextCursor)
        else if (typeof nextValue === 'string' && nextValue !== '') next.searchParams.set('after', nextValue)
        else if (parsed?.last_id || pageMeta?.last_id || rows.length > 0) {
          next.searchParams.set('after', text(parsed?.last_id ?? pageMeta?.last_id ?? rows.at(-1)?.id, 200))
        } else if (Number.isFinite(currentPage) && Number.isFinite(totalPages) && currentPage < totalPages) {
          next.searchParams.set('page', String(currentPage + 1))
        } else throw new Error('模型列表声明还有下一页，但没有可用分页游标')
      }
    }
    return { models: [...ids], ms: totalMs }
  }

  const test = async (id) => {
    const entry = find(id)
    if (entry === null) throw new Error('没有这个上游')
    const key = keyOf(entry)
    const model = entry.models[0] ?? ''
    if (model === '') {
      /* An unreachable endpoint is a normal answer here, not an exception: report it so the caller can
         write the reason into lastCheck and show it on the row. */
      try {
        const found = await discover(id)
        if (found.models.length === 0) return { ok: false, ms: found.ms, models: 0, sample: '', error: '端点没有列出任何模型' }
        return { ok: true, ms: found.ms, models: found.models.length, sample: '', note: '已连上，读取到 ' + found.models.length + ' 个模型' }
      } catch (e) {
        return { ok: false, ms: 0, models: 0, sample: '', error: String(e?.message ?? e) }
      }
    }
    const payload = JSON.stringify({ model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false })
    const headers = { ...headersFor(key), 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(payload)) }
    const answer = await call('POST', entry.baseUrl + '/v1/chat/completions', headers, payload, 30000)
    if (answer.code === 0) return { ok: false, ms: answer.ms, models: entry.models.length, sample: '', error: answer.error || '连不上' }
    if (answer.code >= 400) {
      let detail = ''
      try { detail = String(JSON.parse(answer.text)?.error?.message ?? '').slice(0, 160) } catch {}
      return { ok: false, ms: answer.ms, models: entry.models.length, sample: '', error: 'HTTP ' + answer.code + (detail === '' ? '' : '：' + detail) }
    }
    /* Some compatible gateways always answer SSE even when stream:false was requested. Read
       both shapes; a body that is neither (an HTML error page, a truncated reply) is a failure. */
    const rawText = String(answer.text ?? '')
    if (rawText.trimStart().startsWith('data:')) {
      let saw = false
      let sample = ''
      for (const line of rawText.split('\n')) {
        const row = line.trim()
        if (!row.startsWith('data:')) continue
        const data = row.slice(5).trim()
        if (data === '[DONE]') break
        let event = null
        try { event = JSON.parse(data) } catch { continue }
        saw = true
        const remoteError = typeof event?.error === 'string' ? event.error : event?.error?.message
        if (typeof remoteError === 'string' && remoteError !== '') {
          return { ok: false, ms: answer.ms, models: entry.models.length, sample: '', error: text(remoteError, 160) }
        }
        const delta = event?.choices?.[0]?.delta
        if (typeof delta?.content === 'string') sample += delta.content
        if (typeof delta?.reasoning_content === 'string') sample += delta.reasoning_content
      }
      if (!saw) return { ok: false, ms: answer.ms, models: entry.models.length, sample: '', error: '回答不是可读的 JSON 或 SSE' }
      return { ok: true, ms: answer.ms, models: entry.models.length, sample: text(sample, 60), note: '连通，' + model + ' 已应答' }
    }
    let parsed = null
    try { parsed = JSON.parse(rawText) } catch {
      return { ok: false, ms: answer.ms, models: entry.models.length, sample: '', error: '回答不是可读的 JSON 或 SSE' }
    }
    /* Plenty of compatible gateways answer HTTP 200 with {error:{message}} for a bad key or a
       missing model. Treating that as a successful ping paints a green row that cannot answer. */
    const remoteError = typeof parsed?.error === 'string' ? parsed.error : parsed?.error?.message
    if (typeof remoteError === 'string' && remoteError !== '') {
      return { ok: false, ms: answer.ms, models: entry.models.length, sample: '', error: text(remoteError, 160) }
    }
    const message = parsed?.choices?.[0]?.message
    if (message === undefined || message === null) {
      return { ok: false, ms: answer.ms, models: entry.models.length, sample: '', error: '回答缺少 choices[0].message' }
    }
    const sample = text(typeof message.content === 'string' ? message.content : '', 60)
    return { ok: true, ms: answer.ms, models: entry.models.length, sample, note: '连通，' + model + ' 已应答' }
  }

  const stamp = (entry, result) => {
    entry.lastCheck = { at: Date.now(), ok: result?.ok === true, ms: Number(result?.ms) || 0, error: text(result?.error, 200), note: text(result?.note, 200) }
  }

  /* ALIAS-FIELDS ---- 接受 OpenAI 习惯的字段名。
     起因：有人按 OpenAI 的写法传 { apiKey, label }，我们只认 key/alias，
     未知字段被静默丢掉 —— 返回 200、hasKey:false、0 个模型，看起来配好了其实没有。
     那种「成功了但没生效」比报错难查十倍，所以在入口就把同义字段接上。 */
  const keyFrom = (o) => text(o.key ?? o.apiKey ?? o.api_key ?? o.token, 400)
  const aliasFrom = (o) => text(o.alias ?? o.label ?? o.id ?? '', 40).toLowerCase()

  const add = async (input = {}) => {
    const baseUrl = normaliseBase(input.baseUrl ?? input.baseURL ?? input.base_url)
    if (baseUrl === '') throw new Error('填一个 http(s):// 开头的地址')
    const alias = aliasFrom(input)
    if (alias === 'xiom') throw new Error('别名 xiom 已保留给意图别名 xiom/auto 等，不能注册为直连上游')
    if (!ALIAS_RE.test(alias)) throw new Error('别名只能用 a-z 0-9 - _，以字母或数字开头，最长 32（收到的是「' + alias + '」）')
    if (byAlias(alias) !== null) throw new Error('别名 ' + alias + ' 已经用过')
    const name = text(input.name, 60) || alias
    const key = keyFrom(input)
    const entry = {
      id: idOf(alias + '|' + Date.now() + '|' + Math.random()), name, alias, baseUrl,
      keyEnc: key === '' ? '' : wrapKey(key), models: [], modelsSource: 'manual', enabled: true, createdAt: Date.now(), lastCheck: null,
    }
    if (key !== '') secrets.set(entry.id, key)
    const supplied = Array.isArray(input.models) ? input.models : text(input.models, 2000).split(/[\n,]/)
    entry.models = [...new Set(supplied.map((m) => text(m, 200)).filter((m) => m !== ''))]
    if (entry.models.length > 0) entry.modelsSource = 'manual'
    doc.upstreams.push(entry)
    try {
      if (entry.models.length === 0) {
        const found = await discover(entry.id)
        entry.models = found.models
        entry.modelsSource = 'discovered'
        if (found.models.length === 0) stamp(entry, { ok: false, error: '端点没有列出任何模型' })
        else stamp(entry, { ok: true, ms: found.ms, note: '已连通，读取到 ' + found.models.length + ' 个模型' })
      } else {
        const checked = await test(entry.id)
        stamp(entry, checked)
      }
    } catch (e) {
      /* A wrong key or a typo'd host must not lose the row: the user fixes it in place. */
      stamp(entry, { ok: false, error: String(e?.message ?? e) })
    }
    save()
    return view(entry)
  }

  const update = async (id, patch = {}) => {
    const entry = find(id)
    if (entry === null) throw new Error('没有这个上游')
    /* Validate every field on a candidate first. Previously a bad alias/baseUrl threw after
       earlier fields had already been mutated in memory, so the rejected change lingered and
       was written by the next unrelated save. */
    const next = { ...entry }
    if (patch.name !== undefined) next.name = text(patch.name, 60) || next.name
    if (patch.alias !== undefined || patch.label !== undefined) {
      const alias = aliasFrom(patch)
      if (alias === 'xiom') throw new Error('别名 xiom 已保留给意图别名 xiom/auto 等，不能注册为直连上游')
      if (!ALIAS_RE.test(alias)) throw new Error('别名只能用 a-z 0-9 - _，以字母或数字开头，最长 32（收到的是「' + alias + '」）')
      const other = byAlias(alias)
      if (other !== null && other.id !== entry.id) throw new Error('别名 ' + alias + ' 已经用过')
      next.alias = alias
    }
    /* 改地址也认 OpenAI 习惯的 baseURL：add() 早就认了，update() 不认就是同一类静默失败 ——
       传 baseURL 的人会拿到 200 和一句没变的旧地址。 */
    if (patch.baseUrl !== undefined || patch.baseURL !== undefined || patch.base_url !== undefined) {
      const baseUrl = normaliseBase(patch.baseUrl ?? patch.baseURL ?? patch.base_url)
      if (baseUrl === '') throw new Error('填一个 http(s):// 开头的地址')
      next.baseUrl = baseUrl
    }
    if (patch.enabled !== undefined) next.enabled = patch.enabled !== false
    const newKey = keyFrom(patch)
    let secretAction = ''
    if (newKey !== '') {
      next.keyEnc = wrapKey(newKey)
      secretAction = 'set'
    }
    if (patch.clearKey === true) { next.keyEnc = ''; secretAction = 'clear' }
    if (patch.models !== undefined) {
      const list = Array.isArray(patch.models) ? patch.models : text(patch.models, 2000).split(/[\n,]/)
      next.models = [...new Set(list.map((m) => text(m, 200)).filter((m) => m !== ''))]
      next.modelsSource = 'manual'
    }
    Object.assign(entry, next)
    if (secretAction === 'set') secrets.set(entry.id, newKey)
    else if (secretAction === 'clear') secrets.delete(entry.id)
    save()
    return view(entry)
  }

  const remove = (id) => {
    const before = doc.upstreams.length
    doc.upstreams = doc.upstreams.filter((u) => u.id !== id)
    secrets.delete(id)
    if (doc.upstreams.length === before) throw new Error('没有这个上游')
    save()
    return true
  }

  const setEnabled = (id, on) => update(id, { enabled: on !== false })

  /** Refresh the model list from the endpoint and merge concurrent requests for this upstream. */
  const refreshJobs = new Map()
  const refresh = (id) => {
    if (refreshJobs.has(id)) return refreshJobs.get(id)
    const job = (async () => {
      const entry = find(id)
      if (entry === null) throw new Error('没有这个上游')
      try {
        const found = await discover(id)
        if (found.models.length === 0) {
          /* An empty or transiently incomplete discovery is not evidence that every known model
             disappeared. Keep last-known-good IDs; only an explicit successful list replaces them. */
          stamp(entry, { ok: false, ms: found.ms, error: '端点没有列出任何模型；已保留上次模型列表' })
        } else {
          entry.models = found.models
          /* A manual refresh is the user asking for the endpoint's list, so from now on this row
             follows the endpoint on the timer too. */
          entry.modelsSource = 'discovered'
          stamp(entry, { ok: true, ms: found.ms, note: '读取到 ' + found.models.length + ' 个模型' })
        }
        save()
        return { upstream: view(entry), check: entry.lastCheck }
      } catch (e) {
        /* Same rule as test(): record the failure, keep the row, never blow up the whole request. */
        stamp(entry, { ok: false, error: String(e?.message ?? e) })
        save()
        return { upstream: view(entry), check: entry.lastCheck }
      }
    })().finally(() => { refreshJobs.delete(id) })
    refreshJobs.set(id, job)
    return job
  }

  const check = async (id) => {
    const entry = find(id)
    if (entry === null) throw new Error('没有这个上游')
    const result = await test(id)
    stamp(entry, result)
    save()
    return { upstream: view(entry), check: entry.lastCheck, detail: result }
  }

  /* In-flight guard: the boot timer and a panel open can both ask at once. */
  let staleRun = null
  /**
   * Re-read the model list of every discovered upstream whose list is older than maxAgeMs.
   *
   *  A hand-typed list (modelsSource === 'manual') is never touched here — the user wrote those
   *  names on purpose. A discovered list follows the endpoint (and, for an endpoint that is a
   *  pool or gateway, follows the account pool's current channels). Failure keeps the old list
   *  and records lastCheck, exactly like refresh().
   */
  const refreshStale = async ({ maxAgeMs = 10 * 60 * 1000, now = Date.now() } = {}) => {
    if (staleRun !== null) return staleRun
    const due = doc.upstreams.filter((entry) => entry.enabled && entry.baseUrl !== ''
      && entry.modelsSource === 'discovered'
      && (entry.lastCheck === null || !(Number(entry.lastCheck?.at) > 0) || now - Number(entry.lastCheck.at) >= maxAgeMs))
    if (due.length === 0) return { checked: 0, failed: 0 }
    staleRun = (async () => {
      let failed = 0
      for (const entry of due) {
        const answer = await refresh(entry.id)
        if (answer?.check?.ok !== true) failed += 1
      }
      return { checked: due.length, failed }
    })().finally(() => { staleRun = null })
    return staleRun
  }

  /** A one-line summary for the self-check panel and the tray. */
  const summary = () => {
    const total = doc.upstreams.length
    const usable = doc.upstreams.filter((u) => u.enabled && u.baseUrl !== '' && u.models.length > 0).length
    return { total, usable, models: models().length }
  }

  load()
  return { file, load, list, view: (id) => { const e = find(id); return e === null ? null : view(e) }, add, update, remove, setEnabled, refresh, refreshStale, check, discover, resolve, models, summary }
}
