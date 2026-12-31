/* XIOM Desktop renderer host.
   Loads the unmodified dsh-xdpool browser bundle through a minimal module
   loader and gives it the two client services it injects (slots, locale),
   plus a writable settings scope backed by the backend's settings route. */
(function () {
  const boot = document.getElementById('boot')
  const fail = (msg) => { boot.className = 'err'; boot.textContent = 'XIOM 启动失败：\n' + msg }
  // XIOM opens on 路由: the chains are what this product is for. A page the user picked
  // themselves wins, so this only seeds the very first launch.
  try {
    if (window.localStorage.getItem('xdpool.tab') === null) window.localStorage.setItem('xdpool.tab', 'routing')
  } catch {}

  const host = window.__xdhost
  const factory = window.__xdhost_registry['dsh-xdpool']
  let plugin
  const req = (name) => {
    if (name === 'react') return host.React
    if (name === 'react/jsx-runtime') return host.JSX
    if (name === 'react-dom') return host.ReactDOM
    throw new Error('module not provided to plugin: ' + name)
  }
  try { plugin = factory(req) } catch (e) { return fail(String(e && e.stack || e)) }

  // ---- locale: zh/en dictionaries registered by the bundle
  const dicts = {}
  const bind = (ns) => (key, params) => {
    const lang = (navigator.language || 'zh').toLowerCase().startsWith('en') ? 'en' : 'zh'
    let text = (dicts[ns] && (dicts[ns][lang][key] ?? dicts[ns].zh[key])) ?? key
    if (params) for (const [k, v] of Object.entries(params)) text = text.split('{' + k + '}').join(String(v))
    return text
  }
  // ---- slots: keep the components the bundle registers
  const slots = {}
  const ctx = {
    effect(fn, label) { try { return fn() } catch (e) { console.warn('[xdpool effect]', label, e) } },
    get(name) { return undefined },
    locale: { register(ns, d) { dicts[ns] = { zh: d.zh, en: d.en }; return () => {} }, bind },
    slots: {
      inject(name, fn) { try { return fn() } catch (e) { console.warn('[xdpool slot]', name, e) } },
      register(options, component) {
        const id = options.id || options.key || options.name
        slots[options.name + ':' + id] = { options, component }
        return () => { delete slots[options.name + ':' + id] }
      },
    },
  }

  // ---- relay endpoint compatibility: the plugin's own gateway page appends
  // '/v1' to 'endpoint' itself, while the 3.0.7 relay reports it already
  // suffixed — which would show /v1/v1. Strip the suffix for the card only.
  const rawFetch = window.fetch.bind(window)
/* The control surface hands out the real gateway key only to the page it served; the token
   comes in through a meta tag that main.mjs fills in on every launch. */
const uiToken = () => (document.querySelector('meta[name="xiom-ui-token"]')?.content ?? '')
const uiHeaders = () => ({ 'x-xiom-ui': uiToken() })
  const withUiToken = (input, init) => {
    let target
    try { target = new URL(typeof input === 'string' ? input : input.url, location.href) } catch { return init }
    if (target.origin !== location.origin || !/^\/xiom(?:\/|$)/.test(target.pathname)) return init
    const headers = new Headers(input && typeof input === 'object' && input.headers ? input.headers : undefined)
    for (const [key, value] of new Headers(init?.headers ?? {}).entries()) headers.set(key, value)
    headers.set('x-xiom-ui', uiToken())
    return { ...(init ?? {}), headers }
  }
  const relayDocument = async (st, realDoc) => {
    // The card renders 'endpoint + /v1', so hand it the origin — XIOM's public gateway owns the
    // port/key the user copies, while the pool relay (private, 127.0.0.1) is what actually shares
    // models. The share list itself must come from the relay document, not be invented here:
    // otherwise every model reads as shared and unticking one saves nothing.
    let real = realDoc
    if (!real) {
      try { real = await (await rawFetch('/plugins/dsh-xdpool/relay')).json() } catch { real = {} }
    }
    const origin = String(st.endpoint ?? '').replace(/\/v1\/?$/, '')
    const candidates = Array.isArray(real.candidates) ? real.candidates : []
    const shared = Array.isArray(real.shared) ? real.shared : candidates.map((c) => c.id)
    return { ...real,
      enabled: st.enabled, listening: st.listening, host: st.host, port: st.port,
      // errorText is XIOM's own sentence ("8326 被 XIOM.exe（PID …）占用，网关改用 8340 —— …") and
      // is preferred: it says what happened and what to change, which the raw errno never does.
      endpoint: origin, key: st.key, error: st.errorText ?? st.error ?? real.error ?? '',
      stats: st.stats ?? real.stats ?? { requests: 0, failed: 0, inputTokens: 0, outputTokens: 0 },
      candidates, shared, modelsMode: real.modelsMode === 'pool' ? 'pool' : 'custom' }
  }
  // ---- first paint: the 网关 card opens on `已共享 0 / 0` and a dead health chip while its
  // relay document is still in flight — numbers that are not wrong so much as not yet known.
  // Prime the whole document once as soon as this script runs and let the card's first read
  // take the warm copy; every later read goes to the backend as before.
  let relayPrime = null
  let relayServed = false
  const freshRelayDoc = async () => relayDocument(await (await rawFetch('/xiom/gateway', { headers: uiHeaders() })).json())
  const primeRelay = () => (relayPrime ??= freshRelayDoc().catch((e) => { relayPrime = null; throw e }))
  void primeRelay().catch(() => {})

  /* 路由链条数的闸门放在这里：链是按整张表保存的
     （POST /plugins/dsh-xdpool/combos/save），插件内部没有「加一条链」的单独动作可拦，
     所以拦截点是这次保存本身 —— 免费版 1 条，第 2 条起弹授权面板。 */
  let chainCap = null
  const chainLimit = async () => {
    if (chainCap !== null) return chainCap
    try {
      const r = await rawFetch('/xiom/license', { headers: uiHeaders() })
      const doc = await r.json()
      const cap = Number(doc?.limits?.chains)
      chainCap = Number.isFinite(cap) ? cap : 1
    } catch { chainCap = 1 }
    return chainCap
  }
  window.__xiomChainCapChanged = () => { chainCap = null }
  const chainBlocked = async (init) => {
    const cap = await chainLimit()
    if (!Number.isFinite(cap) || cap <= 0) return false
    let body = {}
    try { body = JSON.parse(String(init?.body ?? '{}')) } catch { return false }
    const raw = Array.isArray(body) ? body : body?.combos
    if (!Array.isArray(raw) || raw.length <= cap) return false
    try { window.__xiomLicensePanel?.open() } catch {}
    return true
  }

  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    if (/\/plugins\/dsh-xdpool\/combos\/save(\?|$)/.test(url) && (init?.method ?? 'GET').toUpperCase() === 'POST') {
      if (await chainBlocked(init)) {
        return new Response(JSON.stringify({
          error: '免费版保留 1 条路由链。第 2 条起属于 Pro：路由链不限条数与层数（在授权面板里粘贴卡密即可解锁）。',
          needPro: true, feature: 'chain-routes',
        }), { status: 402, headers: { 'content-type': 'application/json' } })
      }
    }
    const response = await rawFetch(input, withUiToken(input, init))
    if (/\/plugins\/dsh-xdpool\/update(\?|$)/.test(url) && response.ok) {
      return new Response(JSON.stringify({ current: XIOM_VERSION, newer: false, checkedAt: new Date().toISOString() }),
        { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (/\/plugins\/dsh-xdpool\/relay(\?|$)/.test(url)) {
      // The card's 网关 page speaks the pool relay's contract. XIOM owns the public port and
      // speaks more of it (/v1/responses), so translate both directions here.
      try {
        if ((init?.method ?? 'GET').toUpperCase() === 'POST') {
          let patch = {}
          try { patch = JSON.parse(String(init?.body ?? '{}')) } catch {}
          // Two backends, one switch: the public port/key/on-off belong to XIOM's gateway,
          // while the model share list belongs to the pool relay behind it.
          const share = {}
          if (Array.isArray(patch.models)) share.models = patch.models
          if (typeof patch.modelsMode === 'string') share.modelsMode = patch.modelsMode
          let realDoc
          if (Object.keys(share).length) {
            const rr = await rawFetch('/plugins/dsh-xdpool/relay', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(share) })
            realDoc = await rr.json()
          }
          const r2 = await rawFetch('/xiom/gateway', { method: 'POST', headers: { 'content-type': 'application/json', ...uiHeaders() }, body: JSON.stringify({
            ...(typeof patch.enabled === 'boolean' ? { enabled: patch.enabled } : {}),
            ...(typeof patch.port === 'number' ? { port: patch.port } : {}),
            ...(typeof patch.host === 'string' && patch.host !== '' ? { host: patch.host } : {}),
            ...(patch.key === '' ? { key: '' } : {}),
          }) })
          const st2 = await r2.json()
          return new Response(JSON.stringify(await relayDocument(st2, realDoc)), { status: r2.status, headers: { 'content-type': 'application/json' } })
        }
        let doc
        if (!relayServed) {
          relayServed = true
          try { doc = await primeRelay() } catch { doc = undefined }
        }
        if (doc === undefined) doc = await freshRelayDoc()
        return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } })
      } catch (e) {
        return new Response(JSON.stringify({ enabled: false, listening: false, host: '127.0.0.1', port: 8326, endpoint: '', key: '', error: String(e?.message ?? e), stats: { requests: 0, failed: 0, inputTokens: 0, outputTokens: 0 }, candidates: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
    }
    return response
  }

  // ---- settings scope: the card reads/writes the plugin's xdpool namespace
  async function readSettings() {
    const r = await fetch('/xiom/settings', { credentials: 'same-origin' })
    return r.json()
  }
  const listeners = new Set()
  let snapshot = { value: {}, writable: true }
  const emit = () => { for (const l of listeners) l() }
  const settingsScope = {
    getSnapshot() { return snapshot },
    subscribe(l) { listeners.add(l); return () => listeners.delete(l) },
    async set(field, value) {
      const r = await fetch('/xiom/settings', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ [field]: value }) })
      if (!r.ok) return false
      snapshot = { value: await r.json(), writable: true }
      emit()
      return true
    },
  }
  readSettings().then((v) => { snapshot = { value: v, writable: true } }).catch(() => {})

  // Product version: one source of truth (package.json). main.mjs substitutes the placeholder
  // when it serves this file, so the rail chip, the text sweeps below and the update popup can
  // never disagree with the installer again.
  const XIOM_VERSION = '__XIOM_VERSION__'

  // Brand: the upstream card says "XD Pool"; XIOM ships it as its own product.
  const BRAND_FROM = /XD Pool(?!\s*·)/g
  const VER_FROM = /^\s*v?3\.0\.7\s*$/g
  const rename = (s) => (typeof s === 'string' ? s.replace(BRAND_FROM, 'XIOM').replace(VER_FROM, XIOM_VERSION) : s)
  const rawBind = bind
  // XIOM's gateway speaks more than Chat Completions, so the card's protocol note is rebound.
  const WIRE = '支持 Chat Completions、Responses 与 Anthropic Messages：/v1/chat/completions、/v1/models、/v1/responses、/v1/messages。Responses 支持 store 与 previous_response_id 续接，并可用 GET /v1/responses/{id} 取回、GET /v1/responses/{id}/input_items 查看历史。/v1/embeddings 已实现，但账号池里的渠道不提供向量接口，会明确返回 501 而不是假成功。推理型渠道若只回了推理内容，会当作正文返回；流式 45 秒无首字节判超时、静默 60 秒断开、非流式 5 分钟上限；GET /v1/models 会标注每个模型的健康状态，可用 ?healthy=1 只看可用模型，连续失败 2 次的模型冷却 10 分钟。顶栏「密钥」可以新建多条密钥（磁盘上只有 sha256，明文只显示一次）、给每条密钥设每分钟请求数与并发上限，并把网关绑到 0.0.0.0 让手机 / 局域网内其他电脑使用。'
  const t = (ns) => { const f = rawBind(ns); return (key, params) => (key === 'gw.wire' ? WIRE : rename(f(key, params))) }
  ctx.locale.bind = t
  // Text nodes rendered by the bundle itself (brand row, titles): patch textContent on insert.
  const NEEDS = /XD Pool(?!\s*·)|^\s*v?3\.0\.7\s*$/
  const patchNode = (n) => { if (n.nodeType === 3 && n.nodeValue && NEEDS.test(n.nodeValue)) { n.nodeValue = rename(n.nodeValue) } else if (n.nodeType === 1) for (const c of n.childNodes) patchNode(c) }

  try { plugin.apply(ctx) } catch (e) { return fail(String(e && e.stack || e)) }

  const section = slots['settings.section:xdpool']
  if (!section) return fail('the plugin did not register its settings page')
  const injected = section.options.inject ? section.options.inject() : {}
  const props = { ...injected, t: t('settings.xdpool'), settingsScope }
  const React = host.React
  const root = host.ReactDOM.createRoot(document.getElementById('root'))
  root.render(React.createElement(section.component, props))
  boot.remove()
  patchNode(document.body)

  // Backend-level health notices (currently: the login-channel index disagreeing with the
  // credential document). They are the one class of problem that is repaired silently, so they
  // get a line of their own instead of only a console warning.
  fetch('/xiom/info').then((r) => r.json()).then((info) => {
    const warnings = Array.isArray(info?.warnings) ? info.warnings : []
    if (warnings.length === 0) return
    try { if (window.sessionStorage.getItem('xiom.warnDismissed') === '1') return } catch {}
    const bar = document.createElement('div')
    bar.id = 'xiom-warn'
    const warnLight = document.documentElement.dataset.xiomTheme === 'light' // xiomWarnTheme
    bar.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:99999;max-width:min(560px,70vw);' +
      (warnLight
        ? 'background:#FBF3DC;border:1px solid #D9C27A;color:#6B5320;border-radius:10px;padding:10px 34px 10px 14px;' +
          'font:13px/1.55 system-ui,sans-serif;box-shadow:0 10px 30px rgba(70,60,20,.22)'
        : 'background:#2a2113;border:1px solid #6b5320;color:#f0d9a8;border-radius:10px;padding:10px 34px 10px 14px;' +
          'font:13px/1.55 system-ui,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.45)')
    const text = document.createElement('div')
    text.textContent = warnings.join(' ')
    const close = document.createElement('button')
    close.type = 'button'
    close.textContent = '×'
    close.setAttribute('aria-label', '关闭提示')
    close.style.cssText = 'position:absolute;right:8px;top:6px;background:none;border:0;font-size:16px;cursor:pointer;line-height:1;color:' + (warnLight ? '#6B5320' : '#f0d9a8')
    close.addEventListener('click', () => { try { window.sessionStorage.setItem('xiom.warnDismissed', '1') } catch {} bar.remove() })
    bar.appendChild(text)
    bar.appendChild(close)
    document.body.appendChild(bar)
  }).catch(() => {})
  const mo = new MutationObserver((ms) => {
    for (const m of ms) {
      if (m.type === 'characterData') patchNode(m.target)
      else for (const n of m.addedNodes) patchNode(n)
    }
  })
  mo.observe(document.body, { childList: true, subtree: true, characterData: true })
  // React may assign textContent/attrs directly without a characterData record on the same node set;
  // a light periodic sweep keeps the brand consistent (cheap: text-only traversal).
  setInterval(() => patchNode(document.body), 1500)
  // ---- custom caption bar: the window has no system title bar any more, so the strip carries
  // the brand and the one piece of state a router must always show — whether the gateway is up.
  const capStatus = document.getElementById('xiom-cap-status')
  const capText = capStatus ? capStatus.lastElementChild : null
  const paintCap = (st) => {
    if (!capStatus || !capText) return
    const on = st?.enabled === true
    capStatus.className = 'cap-status ' + (on ? 'on' : 'off')
    capText.textContent = on
      ? '网关 ' + String(st.host ?? '127.0.0.1') + ':' + String(st.port ?? 8326) + ' · 已开启'
      : '网关已关闭'
  }
  const syncCap = () => fetch('/xiom/gateway', { credentials: 'same-origin' })
    .then((r) => r.json()).then(paintCap).catch(() => {})
  void syncCap()
  setInterval(syncCap, 5000)

  // ---- caption + native window buttons follow the client's theme (护眼绿).
  // The client owns the choice: it keeps it in localStorage['xdpool.theme'] and flips
  // .app[data-theme]. We mirror that onto <html data-xiom-theme> for the strip's CSS and post it
  // to the shell, which repaints the Windows caption buttons. /* xiomCaptionTheme */
  const capTheme = (value) => {
    const theme = value === 'light' ? 'light' : 'dark'
    if (document.documentElement.dataset.xiomTheme !== theme) document.documentElement.dataset.xiomTheme = theme
    fetch('/xiom/caption', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ theme }),
    }).catch(() => {})
  }
  const themeOf = (node) => {
    const attr = node && typeof node.getAttribute === 'function' ? node.getAttribute('data-theme') : null
    if (attr === 'light' || attr === 'dark') return attr
    try {
      const stored = window.localStorage.getItem('xdpool.theme')
      if (stored === 'light' || stored === 'dark') return stored
    } catch {}
    return document.documentElement.dataset.xiomTheme === 'light' ? 'light' : 'dark'
  }
  let capThemeSeen = ''
  const syncTheme = () => {
    const theme = themeOf(document.querySelector('.app'))
    if (theme === capThemeSeen) return
    capThemeSeen = theme
    capTheme(theme)
  }
  syncTheme()
  new MutationObserver(syncTheme).observe(document.body, { subtree: true, attributes: true, attributeFilter: ['data-theme'] })
  setInterval(syncTheme, 2000)

  // ---- C) 配置快照面板：聚合渠道 / 账号索引 / 渠道策略 这三份文档 XIOM 无法重建，池子又会用自身
  // 内存快照整体覆盖它们。壳在后台保存滚动副本，这个面板负责查看、手动备份与一键回滚。面板由壳
  // 自己渲染，不碰 client.js 的 React 树；回滚后需要重启，因为池子同样把内容缓存在内存里。
  const SNAP_REASONS = { boot: '启动', auto: '自动', manual: '手动', quit: '退出', 'pre-restore': '回滚前' }
  const snapLight = () => document.documentElement.dataset.xiomTheme === 'light'
  const snapColors = () => (snapLight()
    ? { bg: '#F9FBF7', fg: '#2D3A25', dim: '#6C7B5F', line: '#DDE7D3', chip: '#EFF4E7', btn: '#FFFFFF', accent: '#416D08', danger: '#A3231B' }
    : { bg: '#0B100F', fg: '#E6E8EC', dim: '#8B939D', line: 'rgba(255,255,255,.10)', chip: '#141B19', btn: '#111716', accent: '#5FD39A', danger: '#FF8A80' })
  const snapWhen = (ts) => { const d = new Date(ts); const p = (n) => (n < 10 ? '0' + n : String(n)); return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) }
  const snapSize = (n) => (n < 1024 ? String(n) + ' B' : (n / 1024).toFixed(1) + ' KB')
  const snapEl = (tag, css, text) => { const n = document.createElement(tag); if (css) n.style.cssText = css; if (text !== undefined) n.textContent = text; return n }
  let snapBox = null
  let snapData = null
  let snapNote = ''
  const snapOnKey = (e) => { if (e.key === 'Escape') snapClose() }
  const snapClose = () => { if (snapBox !== null) { snapBox.remove(); snapBox = null; document.removeEventListener('keydown', snapOnKey) } }
  const snapButton = (label, primary, onClick) => {
    const c = snapColors()
    const b = snapEl('button', 'cursor:pointer;border-radius:7px;padding:3px 9px;font:11.5px/1.5 system-ui,sans-serif;' +
      (primary
        ? 'border:1px solid ' + c.accent + ';background:' + c.accent + ';color:' + (snapLight() ? '#F9FBF7' : '#04140C') + ';font-weight:600'
        : 'border:1px solid ' + c.line + ';background:' + c.btn + ';color:' + c.fg), label)
    b.type = 'button'
    b.addEventListener('click', onClick)
    return b
  }
  const snapRelaunch = () => { fetch('/xiom/relaunch', { method: 'POST', credentials: 'same-origin' }).catch(() => {}) }
  const snapShow = (note) => {
    if (note !== undefined) snapNote = note
    if (snapBox === null) return
    const c = snapColors()
    snapBox.innerHTML = ''
    snapBox.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:442px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'
    const head = snapEl('div', 'display:flex;align-items:center;gap:8px')
    head.appendChild(snapEl('div', 'font:600 13px/1.4 system-ui,sans-serif', '配置快照'))
    head.appendChild(snapEl('div', 'flex:1'))
    head.appendChild(snapButton('立即快照', true, snapCreate))
    const x = snapEl('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭快照面板')
    x.addEventListener('click', snapClose)
    head.appendChild(x)
    snapBox.appendChild(head)
    snapBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 9px',
      '启动、退出、每 2 分钟各存一份（内容未变则跳过），最多保留 ' + String(snapData === null ? 40 : (snapData.keep ?? 40)) + ' 份。'))
    if (snapNote !== '') snapBox.appendChild(snapEl('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + c.line + ';background:' + c.chip + ';color:' + c.fg + ';font:12px/1.55 system-ui,sans-serif', snapNote))
    if (snapNote.indexOf('重启') !== -1 && snapNote.indexOf('正在重启') === -1) {
      const row = snapEl('div', 'display:flex;gap:8px;margin:-3px 0 9px')
      row.appendChild(snapButton('立即重启 XIOM', true, () => { snapShow('正在重启 XIOM…'); snapRelaunch() }))
      snapBox.appendChild(row)
    }
    if (snapData === null) return
    for (const f of (snapData.files ?? [])) {
      const box = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
      const row = snapEl('div', 'display:flex;align-items:center;gap:7px')
      row.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', f.label))
      const chip = f.exists === false ? '文件不存在' : (f.changed ? '有未备份的改动' : '与最新快照一致')
      row.appendChild(snapEl('div', 'margin-left:auto;border-radius:999px;padding:1px 7px;border:1px solid ' + c.line + ';background:' + c.chip + ';font:10.5px/1.7 system-ui,sans-serif;color:' + (f.changed ? c.danger : c.dim), chip))
      box.appendChild(row)
      box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 ui-monospace,Consolas,monospace;word-break:break-all',
        f.path + (f.exists === true ? '  ·  ' + snapSize(f.size) + '  ·  改于 ' + snapWhen(Date.parse(f.mtime)) : '')))
      const mine = (snapData.snapshots ?? []).filter((s) => s.fileId === f.id)
      if (mine.length === 0) box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;padding:2px 0', '还没有快照'))
      for (const s of mine.slice(0, 6)) {
        const r = snapEl('div', 'display:flex;align-items:center;gap:6px;padding:2px 0')
        r.appendChild(snapEl('div', 'font:11.5px/1.6 ui-monospace,Consolas,monospace', snapWhen(s.createdAt)))
        r.appendChild(snapEl('div', 'border-radius:999px;padding:0 6px;background:' + c.chip + ';color:' + c.dim + ';font:10.5px/1.7 system-ui,sans-serif', String(SNAP_REASONS[s.reason] ?? s.reason)))
        r.appendChild(snapEl('div', 'font:10.5px/1.7 system-ui,sans-serif;color:' + (s.absent === true ? c.danger : c.dim), s.absent === true ? '当时不存在' : snapSize(s.size)))
        r.appendChild(snapEl('div', 'flex:1'))
        r.appendChild(snapButton('恢复', false, () => snapRestore(s.id)))
        box.appendChild(r)
      }
      if (mine.length > 6) box.appendChild(snapEl('div', 'font:11px/1.6 system-ui,sans-serif;color:' + c.dim, '另有 ' + String(mine.length - 6) + ' 份更早的（最早 ' + snapWhen(mine[mine.length - 1].createdAt) + '）'))
      snapBox.appendChild(box)
    }
    snapBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:6px;padding-top:7px;color:' + c.dim + ';font:10.5px/1.6 ui-monospace,Consolas,monospace;word-break:break-all', String(snapData.dir ?? '')))
  }
  const snapLoad = (note) => fetch('/xiom/snapshots', { credentials: 'same-origin' })
    .then((r) => r.json())
    .then((d) => { snapData = d; snapShow(note === undefined ? '' : note) })
    .catch((e) => { snapShow('读取快照失败：' + String(e && e.message || e)) })
  const snapCreate = () => {
    snapShow('正在创建快照…')
    fetch('/xiom/snapshots/create', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: '{}' })
      .then((r) => r.json())
      .then((d) => { if (d.ok !== true) return snapShow('创建失败：' + String(d.error ?? '未知错误')); snapData = d; snapShow('已创建 ' + String((d.created ?? []).length) + ' 份快照。') })
      .catch((e) => snapShow('创建失败：' + String(e && e.message || e)))
  }
  const snapRestore = (id) => {
    if (window.confirm('恢复这个快照会用它的内容覆盖当前文件，重启 XIOM 后生效。当前状态会先自动备份一份，可以再回滚回来。继续？') !== true) return
    snapShow('正在恢复…')
    fetch('/xiom/snapshots/restore', { method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: id }) })
      .then((r) => r.json())
      .then((d) => { if (d.ok !== true) return snapShow('恢复失败：' + String(d.error ?? '未知错误')); snapData = d; snapShow('已把「' + String(d.file && d.file.label || '') + '」恢复到 ' + snapWhen(d.restoredFrom && d.restoredFrom.createdAt || Date.now()) + ' 的快照，重启 XIOM 后生效。') })
      .catch((e) => snapShow('恢复失败：' + String(e && e.message || e)))
  }
  const snapOpen = () => {
    if (snapBox !== null) return snapClose()
    if (window.__xiomClosePanels !== undefined) { try { window.__xiomClosePanels() } catch {} }
    snapBox = snapEl('div', '')
    snapBox.id = 'xiom-snap-panel'
    snapNote = '正在读取…'
    snapData = null
    snapShow()
    document.body.appendChild(snapBox)
    document.addEventListener('keydown', snapOnKey)
    snapLoad()
  }
  const snapTrigger = document.getElementById('xiom-snap')
  if (snapTrigger !== null) snapTrigger.addEventListener('click', (e) => { e.preventDefault(); snapOpen() })
  new MutationObserver(() => { if (snapBox !== null) snapShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })
  // ---- D) 网关密钥面板：新建/停用/删除密钥、每密钥限额、局域网共享地址。密钥在磁盘上只有
  // sha256，明文只在新建那一刻出现一次；控制面的请求都要带本次启动的 UI 令牌（uiHeaders）。
  let keyBox = null
  let keyData = null
  let keyNote = ''
  let keySecret = ''
  const keyOnKey = (e) => { if (e.key === 'Escape') keyClose() }
  const keyClose = () => { if (keyBox !== null) { keyBox.remove(); keyBox = null; keySecret = ''; document.removeEventListener('keydown', keyOnKey) } }
  const keyCall = (body) => fetch('/xiom/keys', body === undefined
    ? { method: 'GET', credentials: 'same-origin', headers: uiHeaders() }
    : { method: 'POST', credentials: 'same-origin', headers: Object.assign({ 'content-type': 'application/json' }, uiHeaders()), body: JSON.stringify(body) })
  const keyCount = (n) => String(n === undefined || n === null ? 0 : n)
  const keyLive = (live) => (live === null || live === undefined
    ? '本次启动未使用'
    : '本次启动 ' + keyCount(live.requests) + ' 次 · 失败 ' + keyCount(live.failed) + ' · 并发中 ' + keyCount(live.inFlight) +
      ' · 出 ' + keyCount(live.outputTokens) + ' tokens')
  const keyInput = (value, width) => {
    const n = snapEl('input', 'width:' + width + ';height:23px;padding:0 7px;border-radius:6px;border:1px solid ' + snapColors().line +
      ';background:' + snapColors().btn + ';color:' + snapColors().fg + ';font:11.5px/1.4 system-ui,sans-serif;box-sizing:border-box')
    n.type = 'text'
    n.value = value
    return n
  }
  const keyNoteBox = (text, color) => snapEl('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + (color || snapColors().line) +
    ';background:' + snapColors().chip + ';color:' + snapColors().fg + ';font:12px/1.55 system-ui,sans-serif;word-break:break-all', text)
  const keyShow = (note) => {
    if (note !== undefined) keyNote = note
    if (keyBox === null) return
    const c = snapColors()
    keyBox.innerHTML = ''
    keyBox.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:456px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'
    const head = snapEl('div', 'display:flex;align-items:center;gap:8px')
    head.appendChild(snapEl('div', 'font:600 13px/1.4 system-ui,sans-serif', '网关密钥'))
    head.appendChild(snapEl('div', 'flex:1'))
    head.appendChild(snapButton('新建密钥', true, () => keyMint('', 60, 4)))
    const x = snapEl('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭密钥面板')
    x.addEventListener('click', keyClose)
    head.appendChild(x)
    keyBox.appendChild(head)
    keyBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 9px',
      '密钥在磁盘上只有 sha256，明文只显示一次。主密钥始终有效；每条密钥可单独限流（每分钟请求数与并发数）。'))
    if (keyNote !== '') keyBox.appendChild(keyNoteBox(keyNote))
    if (keySecret !== '') {
      const box = snapEl('div', 'border-radius:8px;padding:8px 9px;margin-bottom:9px;border:1px solid ' + c.accent + ';background:' + c.chip)
      box.appendChild(snapEl('div', 'font:600 11.5px/1.5 system-ui,sans-serif;color:' + c.accent, '新密钥（只显示这一次，关掉面板就再也看不到）'))
      box.appendChild(snapEl('div', 'font:12px/1.6 ui-monospace,Consolas,monospace;word-break:break-all;margin:3px 0 6px', keySecret))
      const row = snapEl('div', 'display:flex;gap:8px')
      row.appendChild(snapButton('复制', true, () => { try { void navigator.clipboard.writeText(keySecret) } catch (e) {} }))
      row.appendChild(snapButton('我已保存', false, () => { keySecret = ''; keyShow('') }))
      box.appendChild(row)
      keyBox.appendChild(box)
    }
    if (keyData === null) return
    const master = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
    const mrow = snapEl('div', 'display:flex;align-items:center;gap:7px')
    mrow.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '主密钥'))
    mrow.appendChild(snapEl('div', 'font:11px/1.6 ui-monospace,Consolas,monospace;color:' + c.dim, String(keyData.masterHint || '')))
    mrow.appendChild(snapEl('div', 'margin-left:auto;border-radius:999px;padding:1px 7px;border:1px solid ' + c.line + ';background:' + c.chip +
      ';font:10.5px/1.7 system-ui,sans-serif;color:' + c.accent, '始终有效'))
    master.appendChild(mrow)
    master.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 system-ui,sans-serif', keyLive(keyData.masterLive)))
    keyBox.appendChild(master)
    const net = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
    net.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '共享地址'))
    net.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 ui-monospace,Consolas,monospace;word-break:break-all', String(keyData.endpoint || '')))
    const lan = keyData.lan || []
    if (lan.length === 0) {
      net.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin-top:2px',
        '当前只监听本机（' + String(keyData.host || '127.0.0.1') + '）。把「网关」页的监听地址改成 0.0.0.0 并保存，手机 / 别的电脑就能用局域网地址访问。'))
    } else {
      for (const url of lan) net.appendChild(snapEl('div', 'color:' + c.fg + ';font:11px/1.5 ui-monospace,Consolas,monospace;word-break:break-all', url))
      const copyAll = snapEl('div', 'display:flex;gap:8px;margin-top:5px')
      copyAll.appendChild(snapButton('复制全部', false, () => { try { void navigator.clipboard.writeText(lan.join(String.fromCharCode(10))) } catch (e) {} }))
      net.appendChild(copyAll)
    }
    keyBox.appendChild(net)
    const lim = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
    const lrow = snapEl('div', 'display:flex;align-items:center;gap:7px')
    lrow.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '全局并发上限'))
    const limInput = keyInput(String(keyData.maxConcurrent ?? 32), '58px')
    lrow.appendChild(limInput)
    lrow.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 system-ui,sans-serif', '当前进行中 ' + keyCount(keyData.inFlight)))
    lrow.appendChild(snapEl('div', 'flex:1'))
    lrow.appendChild(snapButton('保存', false, () => { const v = Number(limInput.value); if (!Number.isFinite(v)) return keyShow('并发上限要填数字。'); keyPost({ action: 'limits', maxConcurrent: v }, '全局并发上限已设为 ' + String(v) + '。') }))
    lim.appendChild(lrow)
    keyBox.appendChild(lim)
    const list = keyData.keys || []
    const wrap = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 2px')
    wrap.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '附加密钥（' + String(list.length) + '）'))
    if (list.length === 0) wrap.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;padding:2px 0',
      '还没有附加密钥。新建一条发给别的设备，主密钥不必外传。'))
    for (const k of list) {
      const box = snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:6px;padding-top:6px')
      const r = snapEl('div', 'display:flex;align-items:center;gap:6px')
      r.appendChild(snapEl('div', 'font:600 12px/1.5 system-ui,sans-serif', String(k.label || '未命名')))
      r.appendChild(snapEl('div', 'font:10.5px/1.7 ui-monospace,Consolas,monospace;color:' + c.dim, String(k.hint || '')))
      r.appendChild(snapEl('div', 'border-radius:999px;padding:0 6px;border:1px solid ' + c.line + ';background:' + c.chip +
        ';font:10.5px/1.7 system-ui,sans-serif;color:' + (k.enabled ? c.accent : c.danger), k.enabled ? '启用' : '已停用'))
      r.appendChild(snapEl('div', 'flex:1'))
      r.appendChild(snapButton(k.enabled ? '停用' : '启用', false, () => keyPost({ action: 'update', id: k.id, enabled: k.enabled !== true }, (k.enabled ? '已停用 ' : '已启用 ') + String(k.label || '') + '。')))
      r.appendChild(snapButton('删除', false, () => {
        if (window.confirm('删除这条密钥？用它的客户端会立刻收到 401，且无法撤销。') !== true) return
        keyPost({ action: 'delete', id: k.id }, '已删除 ' + String(k.label || '') + '。')
      }))
      box.appendChild(r)
      box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 system-ui,sans-serif',
        '限流 每分钟 ' + keyCount(k.rpm) + ' 次 · 并发 ' + keyCount(k.concurrent) + ' · ' + keyLive(k.live)))
      const r2 = snapEl('div', 'display:flex;align-items:center;gap:6px;margin-top:4px')
      const rpmInput = keyInput(String(k.rpm ?? 0), '58px')
      const conInput = keyInput(String(k.concurrent ?? 0), '58px')
      r2.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 system-ui,sans-serif', '每分钟'))
      r2.appendChild(rpmInput)
      r2.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 system-ui,sans-serif', '次 / 并发'))
      r2.appendChild(conInput)
      r2.appendChild(snapEl('div', 'flex:1'))
      r2.appendChild(snapButton('改限额', false, () => keyPost({ action: 'update', id: k.id, rpm: Number(rpmInput.value), concurrent: Number(conInput.value) }, '已更新 ' + String(k.label || '') + ' 的限额。')))
      box.appendChild(r2)
      wrap.appendChild(box)
    }
    keyBox.appendChild(wrap)
    const form = snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:8px;padding-top:8px')
    form.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '新建密钥'))
    const f1 = snapEl('div', 'display:flex;align-items:center;gap:6px;margin-top:5px')
    const labelInput = keyInput('', '150px')
    labelInput.placeholder = '备注（如：客厅笔记本）'
    const rpm2 = keyInput('60', '52px')
    const con2 = keyInput('4', '52px')
    f1.appendChild(labelInput)
    f1.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 system-ui,sans-serif', '每分钟'))
    f1.appendChild(rpm2)
    f1.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 system-ui,sans-serif', '次 / 并发'))
    f1.appendChild(con2)
    f1.appendChild(snapButton('生成', true, () => keyMint(labelInput.value, Number(rpm2.value), Number(con2.value))))
    form.appendChild(f1)
    keyBox.appendChild(form)
  }
  const keyLoad = (note) => keyCall().then((r) => r.json())
    .then((d) => {
      if (d.error !== undefined && d.keys === undefined) { keyData = null; return keyShow('读取失败：' + String(d.error)) }
      keyData = d
      keyShow(note === undefined ? '' : note)
    })
    .catch((e) => keyShow('读取失败：' + String(e && e.message || e)))
  const keyPost = (patch, done) => keyCall(patch).then((r) => r.json())
    .then((d) => {
      if (d.ok !== true) return keyShow('操作失败：' + String(d.error === undefined ? '未知错误' : d.error))
      if (d.keys !== undefined) keyData = d.keys
      keyShow(done)
    })
    .catch((e) => keyShow('操作失败：' + String(e && e.message || e)))
  const keyMint = (label, rpm, concurrent) => {
    keyShow('正在生成…')
    keyCall({ action: 'create', label: label === undefined ? '' : String(label), rpm: rpm, concurrent: concurrent }).then((r) => r.json())
      .then((d) => {
        if (d.ok !== true) return keyShow('生成失败：' + String(d.error === undefined ? '未知错误' : d.error))
        keySecret = String(d.secret === undefined ? '' : d.secret)
        if (d.keys !== undefined) keyData = d.keys
        keyShow('已新建密钥。复制走这条明文，然后就只剩哈希了。')
      })
      .catch((e) => keyShow('生成失败：' + String(e && e.message || e)))
  }
  const keyOpen = () => {
    if (keyBox !== null) return keyClose()
    if (window.__xiomClosePanels !== undefined) { try { window.__xiomClosePanels() } catch {} }
    keyBox = snapEl('div', '')
    keyBox.id = 'xiom-keys-panel'
    keyNote = '正在读取…'
    keyData = null
    keySecret = ''
    keyShow()
    document.body.appendChild(keyBox)
    document.addEventListener('keydown', keyOnKey)
    keyLoad()
  }
  const keyTrigger = document.getElementById('xiom-keys')
  if (keyTrigger !== null) keyTrigger.addEventListener('click', (e) => { e.preventDefault(); keyOpen() })
  new MutationObserver(() => { if (keyBox !== null) keyShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })
  // ---- ① 用量账本面板 ---------------------------------------------------------------
  // 池子的「渠道明细」只保留内存里最近 2000 次调用、重启即清零，回答不了「昨天谁烧了多少」。
  // 壳把每次调用写进 usage-YYYY-MM-DD.jsonl（只有元数据，没有对话正文），这里负责看和导出。
  const usageFmt = (n) => {
    const v = Number(n === undefined || n === null ? 0 : n)
    if (!Number.isFinite(v)) return '0'
    if (Math.abs(v) >= 1000000) return (v / 1000000).toFixed(1) + 'M'
    if (Math.abs(v) >= 1000) return (v / 1000).toFixed(1) + 'k'
    return String(Math.round(v))
  }
  const usageMs = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) || Number(n) <= 0 ? '—' : Math.round(Number(n)) + ' ms')
  /* An empty day has no success rate at all — printing 0.0% would read like a failure. */
  const usagePct = (n) => (n === null || n === undefined || String(n).trim() === '' || !Number.isFinite(Number(n)) ? '—' : Number(n).toFixed(1) + '%')
  const usageBytes = (n) => (Number(n) < 1024 ? String(Number(n) || 0) + ' B' : (Number(n) / 1024).toFixed(1) + ' KB')
  /* Decode rate only exists when a call actually decoded after its first byte. */
  const usageTps = (n) => (n === null || n === undefined || !Number.isFinite(Number(n)) || Number(n) <= 0 ? '—' : Number(n).toFixed(1) + ' tok/s')
  let usageBox = null
  let usageData = null
  let usageNote = ''
  let usageDays = 7
  let usageBy = 'model'
  let usageFilter = ''
  let usageDetail = null
  /* 长列表分批渲染：首屏只建前几十个节点，其余点「显示更多」再追加，避免几百条记录一次撑爆重排。 */
  let usageMore = { breakdown: 14, recent: 12 }
  const usageOnKey = (e) => { if (e.key === 'Escape') usageClose() }
  const usageClose = () => { if (usageBox !== null) { usageBox.remove(); usageBox = null; document.removeEventListener('keydown', usageOnKey) } }
  const usageChip = (text, color) => snapEl('div', 'border-radius:999px;padding:1px 8px;border:1px solid ' + snapColors().line +
    ';background:' + snapColors().chip + ';font:10.5px/1.7 system-ui,sans-serif;color:' + (color || snapColors().dim), text)
  const usageSegment = (label, active, onClick) => {
    const c = snapColors()
    const b = snapEl('button', 'cursor:pointer;border-radius:7px;padding:2px 8px;font:11px/1.6 system-ui,sans-serif;' +
      (active ? 'border:1px solid ' + c.accent + ';background:' + c.accent + ';color:' + (snapLight() ? '#F9FBF7' : '#04140C') + ';font-weight:600'
        : 'border:1px solid ' + c.line + ';background:' + c.btn + ';color:' + c.fg), label)
    b.type = 'button'
    b.addEventListener('click', onClick)
    return b
  }
  const usageTraceDetail = (row, c) => {
    const box = snapEl('div', 'border:1px solid ' + c.line + ';border-radius:9px;padding:9px 11px;margin:4px 0 8px;background:' + c.chip +
      ';font:11.5px/1.65 system-ui,sans-serif;color:' + c.fg)
    const rt = row.routeTrace
    if (!rt) { box.appendChild(snapEl('div', '', '无轨迹（旧版本记录）。新请求会记录选择理由、跳过原因与尝试过程。')); return box }
    const add = (label, value) => {
      if (value === null || value === undefined || value === '') return
      const line = snapEl('div', 'display:flex;gap:8px')
      line.appendChild(snapEl('div', 'flex:0 0 92px;color:' + c.dim, label))
      line.appendChild(snapEl('div', 'flex:1;word-break:break-all', String(value)))
      box.appendChild(line)
    }
    add('requestId', rt.requestId)
    add('选择理由', (rt.alias || '显式模型') + ' → ' + (rt.selectedChannel || '—') + ' / ' + (rt.selectedModel || '—') +
      (rt.score !== null && rt.score !== undefined ? '（评分 ' + rt.score + '）' : '') +
      (rt.degraded ? ' · 已降级' + (rt.degradeReason ? '（' + rt.degradeReason + '）' : '') : ''))
    add('决策说明', rt.routeSummary)
    if (rt.scoreBreakdown) add('评分构成', Object.entries(rt.scoreBreakdown).map(([k, v]) => k + ' ' + (v ?? '—')).join(' · '))
    add('候选数', rt.candidateCount)
    const skipped = Object.entries(rt.skippedReasons || {}).map(([k, v]) => k + '×' + v).join('，')
    add('跳过原因', skipped || '无')
    if ((rt.skipped || []).length) add('跳过明细', rt.skipped.map((x) => x.id + '（' + x.reason + '）').join('；') + (rt.skippedTruncated ? ' …已截断' : ''))
    add('尝试过程', (rt.attempts || []).map((a, i) => (i + 1) + '. ' + a.model + ' → ' + a.status + (a.ok ? ' 成功' : ' ' + a.errorClass) + ' ' + a.ms + 'ms').join('；') || '无')
    add('切换原因', rt.fallbackReason)
    add('错误码', rt.errorCode)
    add('成本', '预估 ' + (rt.estimatedCost ?? '未知') + ' / 实际 ' + (rt.actualCost ?? '未知') + ' ' + (rt.currency || '') +
      (rt.priceSource ? '（' + rt.priceSource + '）' : '') + (rt.costUnknown ? ' · 成本未知' : '') + (rt.overEstimate ? ' · 超预估' : ''))
    add('延迟/token', usageMs(rt.latencyMs) + ' / 首字 ' + usageMs(rt.ttftMs) + ' / 入 ' + (rt.inputTokens ?? '—') + ' 出 ' + (rt.outputTokens ?? '—'))
    const g = rt.guardrail || {}
    add('护栏', '付费fallback ' + (g.allowPaidFallback ? '允许' : '禁止') + ' · 单次上限 ' + (g.maxCostPerRequest ?? '—') +
      ' · 单日上限 ' + (g.maxCostPerDay ?? '—') + ' ' + (g.currency || '') + (g.blocked ? ' · 已拦截（' + (g.blockReason || '') + '）' : ''))
    return box
  }
  const usageShow = (note) => {
    if (note !== undefined) usageNote = note
    if (usageBox === null) return
    const c = snapColors()
    usageBox.innerHTML = ''
    usageBox.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:520px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'
    const head = snapEl('div', 'display:flex;align-items:center;gap:6px')
    head.appendChild(snapEl('div', 'font:600 13px/1.4 system-ui,sans-serif', '用量账本'))
    head.appendChild(snapEl('div', 'flex:1'))
    head.appendChild(usageSegment('7 天', usageDays === 7, () => { usageDays = 7; usageLoad() }))
    head.appendChild(usageSegment('30 天', usageDays === 30, () => { usageDays = 30; usageLoad() }))
    if ((usageData?.keepDays ?? 30) >= 90) head.appendChild(usageSegment('90 天', usageDays === 90, () => { usageDays = 90; usageLoad() }))
    if ((usageData?.keepDays ?? 30) >= 365) head.appendChild(usageSegment('365 天', usageDays === 365, () => { usageDays = 365; usageLoad() }))
    const csv = snapButton('导出 CSV', false, () => {
      fetch('/xiom/usage.csv?days=' + String(usageDays), { credentials: 'same-origin', headers: uiHeaders() })
        .then((r) => r.text())
        .then((body) => {
          const url = URL.createObjectURL(new Blob([body], { type: 'text/csv;charset=utf-8' }))
          const link = document.createElement('a')
          link.href = url
          link.download = 'xiom-usage-' + String(usageDays) + 'd.csv'
          document.body.appendChild(link)
          link.click()
          link.remove()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          usageShow('已导出最近 ' + String(usageDays) + ' 天的用量 CSV。')
        })
        .catch((e) => usageShow('导出失败：' + String(e && e.message || e)))
    })
    head.appendChild(csv)
    head.appendChild(snapButton('导出轨迹', false, () => {
      if (!window.confirm('轨迹导出含渠道与成本，不含 prompt 与密钥。继续导出？')) return
      fetch('/xiom/usage/traces.csv?days=' + String(usageDays), { credentials: 'same-origin', headers: uiHeaders() })
        .then((r) => r.text())
        .then((body) => {
          const url = URL.createObjectURL(new Blob([body], { type: 'text/csv;charset=utf-8' }))
          const link = document.createElement('a')
          link.href = url; link.download = 'xiom-traces-' + String(usageDays) + 'd.csv'
          document.body.appendChild(link); link.click(); link.remove()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          usageShow('已导出路由轨迹 CSV（不含 prompt 与密钥）。')
        })
        .catch((e) => usageShow('轨迹导出失败：' + String(e && e.message || e)))
    }))
    /* 报表按钮（Pro）：CSV 是「原始数据自己算」，报表是「已经算好的那份摘要」。
       免费版点它拿到 402 与购买区 —— 这是它的入口，不是藏起来的功能。 */
    head.appendChild(snapButton('导出报表', false, () => {
      const mark = (window.__xiomLicensePanel !== undefined)
      fetch('/xiom/report?days=' + String(usageDays), { credentials: 'same-origin', headers: uiHeaders() })
        .then((r) => r.json().then((body) => ({ status: r.status, body })))
        .then(({ status, body }) => {
          if (status === 402 || body.needPro === true) {
            if (mark) { try { window.__xiomLicensePanel.open() } catch {} }
            usageShow('用量报表属于 Pro：' + String(body.error || ''))
            return
          }
          if (body.ok !== true) { usageShow('生成报表失败：' + String(body.error || ('HTTP ' + status))); return }
          const url = URL.createObjectURL(new Blob([body.markdown], { type: 'text/markdown;charset=utf-8' }))
          const link = document.createElement('a')
          link.href = url
          link.download = 'xiom-report-' + String(usageDays) + 'd.md'
          document.body.appendChild(link)
          link.click()
          link.remove()
          setTimeout(() => URL.revokeObjectURL(url), 4000)
          usageShow('已导出最近 ' + String(usageDays) + ' 天的用量报表（Markdown）。')
        })
        .catch((e) => usageShow('生成报表失败：' + String(e && e.message || e)))
    }))
    const x = snapEl('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭用量面板')
    x.addEventListener('click', usageClose)
    head.appendChild(x)
    usageBox.appendChild(head)
    usageBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 8px',
      '只记元数据（模型、渠道、密钥、耗时、token），不存对话正文；按天落盘，保留 ' + String(usageData === null ? 30 : (usageData.keepDays ?? 30)) + ' 天。本页是落盘账本；渠道级的区域视图、重试成功率与缓存明细在侧栏「渠道明细」（上游页，仅内存、重启清零）。'))
    if (usageNote !== '') usageBox.appendChild(snapEl('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + c.line +
      ';background:' + c.chip + ';color:' + c.fg + ';font:12px/1.55 system-ui,sans-serif', usageNote))
    if (usageData === null) return
    const totals = usageData.totals || {}
    const chips = snapEl('div', 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:9px')
    chips.appendChild(usageChip('调用 ' + usageFmt(totals.calls)))
    chips.appendChild(usageChip('失败 ' + usageFmt(totals.failed), Number(totals.failed) > 0 ? c.danger : c.dim))
    chips.appendChild(usageChip('成功率 ' + usagePct(totals.okRate), Number(totals.okRate) >= 95 ? c.accent : c.fg))
    chips.appendChild(usageChip('入 ' + usageFmt(totals.inputTokens) + ' / 出 ' + usageFmt(totals.outputTokens) + ' tokens'))
    if (Number(totals.reasoningTokens) > 0) chips.appendChild(usageChip('其中推理 ' + usageFmt(totals.reasoningTokens) + ' tokens', c.accent))
    if (Number(totals.cachedTokens) > 0) chips.appendChild(usageChip('缓存命中 ' + usageFmt(totals.cachedTokens) + ' tokens', c.accent))
    chips.appendChild(usageChip('解码 ' + usageTps(totals.avgTps)))
    chips.appendChild(usageChip('首字节 ' + usageMs(totals.avgTtfbMs)))
    chips.appendChild(usageChip('全程 ' + usageMs(totals.avgMs)))
    usageBox.appendChild(chips)
    const lm = usageData.metrics || {}
    const mchips = snapEl('div', 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:9px')
    mchips.appendChild(usageChip('别名采用率 ' + usagePct(lm.aliasRate)))
    mchips.appendChild(usageChip('fallback 成功率 ' + usagePct(lm.fallbackSuccessRate)))
    mchips.appendChild(usageChip('无候选率 ' + usagePct(lm.noCandidateRate)))
    mchips.appendChild(usageChip('预算拦截 ' + usageFmt(lm.budgetBlocked)))
    mchips.appendChild(usageChip('降级率 ' + usagePct(lm.degradedRate)))
    mchips.appendChild(snapButton('清除本地指标', false, () => {
      fetch('/xiom/usage/clear-metrics', { method: 'POST', credentials: 'same-origin', headers: uiHeaders() })
        .then(() => usageLoad()).catch(() => {})
    }))
    usageBox.appendChild(mchips)
    usageBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:10.5px/1.5 system-ui,sans-serif;margin:-4px 0 8px',
      '本地指标仅本机统计、不上报：' + String(lm.note || '')))
    // 口径切换：同一份账本，按模型 / 按密钥 / 按渠道 / 按接口看。
    const switcher = snapEl('div', 'display:flex;align-items:center;gap:5px;margin-bottom:6px')
    switcher.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', '归因'))
    for (const kind of [['model', '模型'], ['key', '密钥'], ['channel', '渠道'], ['path', '接口']]) {
      switcher.appendChild(usageSegment(kind[1], usageBy === kind[0], () => { usageBy = kind[0]; usageLoad() }))
    }
    usageBox.appendChild(switcher)
    const rows = usageData.breakdown || []
    const table = snapEl('div', 'border-top:1px solid ' + c.line + ';padding-top:4px')
    if (rows.length === 0) table.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;padding:3px 0',
      '这段时间还没有调用。让某个客户端连上网关跑一次就会出现。'))
    for (const row of rows.slice(0, usageMore.breakdown)) {
      const line = snapEl('div', 'display:flex;align-items:center;gap:7px;padding:2px 0')
      const name = snapEl('div', 'font:11.5px/1.6 ui-monospace,Consolas,monospace;max-width:196px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
        String(row.name === '' ? '(未知)' : row.name))
      name.title = String(row.name)
      line.appendChild(name)
      if (row.calls > 0) line.appendChild(usageChip(usageFmt(row.calls) + ' 次'))
      line.appendChild(usageChip(usagePct(row.okRate), Number(row.okRate) >= 95 ? c.accent : (Number(row.okRate) >= 70 ? c.fg : c.danger)))
      line.appendChild(usageChip(usageFmt(row.inputTokens) + '/' + usageFmt(row.outputTokens)))
      if (row.avgTps !== null && row.avgTps !== undefined) line.appendChild(usageChip(usageTps(row.avgTps)))
      line.appendChild(usageChip(usageMs(row.avgTtfbMs)))
      line.appendChild(snapEl('div', 'flex:1'))
      if (row.topError) {
        const badge = snapEl('div', 'font:10.5px/1.6 system-ui,sans-serif;color:' + c.danger + ';max-width:112px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', String(row.topError))
        badge.title = String(row.topError)
        line.appendChild(badge)
      }
      table.appendChild(line)
    }
    if (rows.length > usageMore.breakdown) {
      table.appendChild(snapButton('显示更多（还有 ' + String(rows.length - usageMore.breakdown) + ' 项）', false, () => { usageMore.breakdown += 30; usageShow() }))
    } else if (rows.length > 14) {
      table.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', '已显示全部 ' + String(rows.length) + ' 项（导出的 CSV 里也是全的）'))
    }
    usageBox.appendChild(table)
    const days = usageData.perDay || []
    if (days.length > 0) {
      const dayBox = snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:7px;padding-top:7px')
      dayBox.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif;margin-bottom:3px', '按天'))
      for (const row of days) {
        const line = snapEl('div', 'display:flex;align-items:center;gap:7px;padding:1px 0')
        line.appendChild(snapEl('div', 'font:11.5px/1.6 ui-monospace,Consolas,monospace;color:' + c.dim, String(row.day)))
        line.appendChild(usageChip(usageFmt(row.calls) + ' 次'))
        line.appendChild(usageChip('成功 ' + usagePct(row.okRate), Number(row.okRate) >= 95 ? c.accent : c.fg))
        line.appendChild(usageChip(usageFmt(row.tokens) + ' tokens'))
        line.appendChild(usageChip('首字节 ' + usageMs(row.avgTtfbMs)))
        line.appendChild(snapEl('div', 'flex:1'))
        line.appendChild(snapEl('div', 'font:10.5px/1.7 system-ui,sans-serif;color:' + c.dim, String(row.models) + ' 个模型'))
        dayBox.appendChild(line)
      }
      usageBox.appendChild(dayBox)
    }
    const recent = usageData.recent || []
    const filterBar = snapEl('div', 'display:flex;flex-wrap:wrap;gap:5px;border-top:1px solid ' + c.line + ';margin-top:7px;padding-top:7px')
    filterBar.appendChild(snapEl('div', 'font:600 12px/1.5 system-ui,sans-serif;margin-right:2px', '最近调用'))
    for (const [key, label] of [['', '全部'], ['alias:auto', 'xiom/auto'], ['alias:coding', 'xiom/coding'], ['alias:subscription', 'xiom/subscription'], ['degraded', '已降级'], ['blocked', '已拦截']]) {
      filterBar.appendChild(usageSegment(label, usageFilter === key, () => { usageFilter = key; usageDetail = null; usageLoad() }))
    }
    usageBox.appendChild(filterBar)
    if (recent.length === 0) {
      usageBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;padding:6px 0',
        usageFilter ? '当前筛选下没有记录。换个筛选，或先发一次别名请求产生轨迹。' : '还没有调用记录。发一次请求（显式模型或 xiom/auto 等别名）后，这里会出现逐行轨迹。'))
    } else {
      for (const row of recent.slice(0, usageMore.recent)) {
        const line = snapEl('button', 'display:flex;align-items:center;gap:6px;padding:2px 0;width:100%;text-align:left;cursor:pointer;border:0;background:none;color:' + c.fg)
        line.type = 'button'
        line.appendChild(snapEl('div', 'font:10.5px/1.7 ui-monospace,Consolas,monospace;color:' + c.dim, snapWhen(row.t)))
        const name = snapEl('div', 'font:11px/1.6 ui-monospace,Consolas,monospace;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap',
          String(row.alias ? 'xiom/' + row.alias + ' → ' + (row.selectedModel || row.model) : row.model))
        name.title = String(row.model)
        line.appendChild(name)
        line.appendChild(usageChip(String(row.status), Number(row.status) < 400 ? c.accent : c.danger))
        line.appendChild(usageChip(usageMs(row.ms)))
        if (row.degraded) line.appendChild(usageChip('降级', c.danger))
        if (row.routeTrace?.guardrail?.blocked) line.appendChild(usageChip('拦截', c.danger))
        line.appendChild(snapEl('div', 'flex:1'))
        line.appendChild(snapEl('div', 'font:10.5px/1.7 system-ui,sans-serif;color:' + c.dim, '详情 ›'))
        line.addEventListener('click', () => {
          usageDetail = usageDetail === row ? null : row
          if (usageDetail) fetch('/xiom/usage/trace-viewed', { method: 'POST', credentials: 'same-origin', headers: uiHeaders() }).catch(() => {})
          usageShow()
        })
        usageBox.appendChild(line)
        if (usageDetail === row) usageBox.appendChild(usageTraceDetail(row, c))
      }
      if (recent.length > usageMore.recent) {
        usageBox.appendChild(snapButton('显示更早的调用（还有 ' + String(recent.length - usageMore.recent) + ' 条）', false, () => { usageMore.recent += 40; usageShow() }))
      }
    }
    const stats = usageData.stats || {}
    usageBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:6px;padding-top:7px;color:' + c.dim +
      ';font:10.5px/1.6 ui-monospace,Consolas,monospace;word-break:break-all',
      String(stats.dir || '') + '  ·  ' + String(stats.days || 0) + ' 天  ·  ' + usageBytes(stats.bytes)))
  }
  const usageLoad = (note) => fetch('/xiom/usage?days=' + String(usageDays) + '&by=' + encodeURIComponent(usageBy) +
    (usageFilter.startsWith('alias:') ? '&alias=' + encodeURIComponent(usageFilter.slice(6)) : '') +
    (usageFilter === 'degraded' ? '&degraded=1' : '') + (usageFilter === 'blocked' ? '&blocked=1' : ''), { credentials: 'same-origin', headers: uiHeaders() })
    .then((r) => r.json())
    .then((d) => {
      if (d.ok !== true) { usageData = null; return usageShow('读取失败：' + String(d.error === undefined ? '未知错误' : d.error)) }
      usageData = d
      usageMore = { breakdown: 14, recent: 12 }
      usageShow(note === undefined ? '' : note)
    })
    .catch((e) => usageShow('读取失败：' + String(e && e.message || e)))
  const usageOpen = () => {
    if (usageBox !== null) return usageClose()
    if (window.__xiomClosePanels !== undefined) { try { window.__xiomClosePanels() } catch {} }
    usageBox = snapEl('div', '')
    usageBox.id = 'xiom-usage-panel'
    usageNote = '正在读取…'
    usageData = null
    usageShow()
    document.body.appendChild(usageBox)
    document.addEventListener('keydown', usageOnKey)
    usageLoad()
  }
  const usageTrigger = document.getElementById('xiom-usage')
  if (usageTrigger !== null) usageTrigger.addEventListener('click', (e) => { e.preventDefault(); usageOpen() })
  new MutationObserver(() => { if (usageBox !== null) usageShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })

  // ---- ② 模型能力目录 + ③ 一键体检 ---------------------------------------------------
  // 上游 /v1/models 只给 id/object/created/owned_by，不告诉你哪个能出字、哪个只吐推理、哪个
  // 其实已经死了一周。壳在每次真实调用后记一笔，体检按钮再主动量一遍。
  let modelBox = null
  let modelData = null
  let modelProbe = null
  let modelNote = ''
  let modelQuery = ''
  let modelView = 'tasks'
  let modelShowHidden = false
  /* 登出渠道的模型：默认不显示（它们已不可用），需要时手动展开。 */
  let modelShowOrphans = false
  let modelFocus = false
  /* 模型目录首屏只渲染前 60 行，其余按需追加；筛选词变化时回到首屏。 */
  let modelLimit = 60
  let modelLive = 0
  let modelTimer = null
  const MODEL_TASK_CARDS = [
    { alias: 'xiom/auto', label: '通用问答', desc: '质量、健康、延迟与成本综合选择。' },
    { alias: 'xiom/coding', label: '编程与工具', desc: '工具能力须已验证，过期验证不进工具候选。' },
    { alias: 'xiom/fast', label: '快速响应', desc: '优先近期首 Token 快且健康的路由。' },
    { alias: 'xiom/cheap', label: '低成本', desc: '价格未知的付费路由默认拦截。' },
    { alias: 'xiom/subscription', label: '订阅渠道', desc: '订阅额度不足时不会回退到付费 API。' },
    { alias: 'xiom/free', label: '免费渠道', desc: '只走免费层，不会回退到付费 API。' },
    { alias: 'xiom/vision', label: '看图', desc: '只选择已有图片处理成功证据的具体路由。' },
  ]
  const modelCopy = (id) => {
    const value = String(id ?? '')
    if (value === '') return
    if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') return modelShow('模型名：' + value)
    navigator.clipboard.writeText(value).then(() => modelShow('已复制：' + value)).catch(() => modelShow('模型名：' + value))
  }
  const modelOnKey = (e) => { if (e.key === 'Escape') modelClose() }
  const modelClose = () => {
    if (modelTimer !== null) { clearTimeout(modelTimer); modelTimer = null }
    if (modelBox !== null) { modelBox.remove(); modelBox = null; document.removeEventListener('keydown', modelOnKey) }
  }
  const modelState = (entry) => {
    const now = Date.now()
    if (Number(entry.coolingUntil) > now) return ['冷却中', snapColors().danger]
    if (Number(entry.lastProbeAt) > 0) return entry.lastProbeOk === true ? ['体检可用', snapColors().accent] : ['体检不可用', snapColors().danger]
    if (Number(entry.okCount) > 0) return ['用过', snapColors().fg]
    return ['未测', snapColors().dim]
  }
  const modelShow = (note) => {
    if (note !== undefined) modelNote = note
    if (modelBox === null) return
    const c = snapColors()
    modelBox.innerHTML = ''
    modelBox.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:560px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'
    const running = modelProbe !== null && modelProbe.running === true
    const head = snapEl('div', 'display:flex;align-items:center;gap:6px')
    head.appendChild(snapEl('div', 'font:600 13px/1.4 system-ui,sans-serif', '模型能力目录'))
    head.appendChild(snapEl('div', 'flex:1'))
    head.appendChild(snapButton(running ? '体检中…' : '全量体检', true, () => { if (!running) modelStartProbe() }))
    const x = snapEl('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭模型面板')
    x.addEventListener('click', modelClose)
    head.appendChild(x)
    modelBox.appendChild(head)
    const orphans = modelData === null ? [] : (Array.isArray(modelData.orphanChannels) ? modelData.orphanChannels : [])
    const catalogRows = modelData === null ? 0 : (modelData.models || []).length
    modelBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 8px',
      '目录记录了 ' + String(catalogRows) + ' 个模型；上游此刻列出 ' + String(modelLive) + ' 个（已剔除过期/无账号的渠道）。体检会用一句 ping 把模型量一遍：能出字才算可用，失败的直接进 10 分钟冷却。' +
      (orphans.length === 0 ? '' : '已登出的渠道（' + orphans.join('、') + '）的模型默认不列，可用下面的「含无账号」展开。')))
    if (modelNote !== '') modelBox.appendChild(snapEl('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + c.line +
      ';background:' + c.chip + ';color:' + c.fg + ';font:12px/1.55 system-ui,sans-serif', modelNote))
    if (modelProbe !== null && (modelProbe.running === true || Number(modelProbe.finishedAt) > 0)) {
      const box = snapEl('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + c.line + ';background:' + c.chip)
      const total = Number(modelProbe.total) || 0
      const done = Number(modelProbe.done) || 0
      const pct = total === 0 ? 0 : Math.round((done / total) * 100)
      box.appendChild(snapEl('div', 'font:11.5px/1.6 system-ui,sans-serif', '体检 ' + String(done) + '/' + String(total) +
        ' · 可用 ' + String(modelProbe.ok || 0) + ' · 不可用 ' + String(modelProbe.failed || 0)))
      const bar = snapEl('div', 'height:4px;border-radius:999px;background:' + c.line + ';margin:5px 0 4px;overflow:hidden')
      bar.appendChild(snapEl('div', 'height:4px;width:' + String(pct) + '%;background:' + c.accent))
      box.appendChild(bar)
      if (modelProbe.note) box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', String(modelProbe.note)))
      modelBox.appendChild(box)
    }
    if (modelData === null) return
    const viewTabs = snapEl('div', 'display:flex;gap:6px;margin:7px 0 8px')
    viewTabs.appendChild(usageSegment('任务选择', modelView === 'tasks', () => { modelView = 'tasks'; modelShow() }))
    viewTabs.appendChild(usageSegment('高级 raw ID', modelView === 'raw', () => { modelView = 'raw'; modelShow() }))
    modelBox.appendChild(viewTabs)
    if (modelView === 'tasks') {
      modelBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:0 0 8px',
        '点「复制模型名」后填入客户端的 model 字段。候选可用性仍由当前账号、能力证据与预算护栏决定；不确定的能力不会猜。'))
      const grid = snapEl('div', 'display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:7px')
      for (const task of MODEL_TASK_CARDS) {
        const routeStatus = (modelData.taskCards || []).find((item) => item.alias === task.alias)
        const card = snapEl('div', 'border:1px solid ' + c.line + ';border-radius:9px;padding:8px;background:' + c.chip + ';min-width:0')
        card.appendChild(snapEl('div', 'font:600 12px/1.5 system-ui,sans-serif', task.label))
        card.appendChild(snapEl('div', 'color:' + c.dim + ';font:10.5px/1.5 system-ui,sans-serif;min-height:32px;margin:2px 0 5px', task.desc))
        const healthLabel = routeStatus === undefined ? '状态未知'
          : routeStatus.health === 'healthy' ? '健康' : routeStatus.health === 'degraded' ? '有失败记录'
            : routeStatus.health === 'disabled' ? '已关闭' : routeStatus.health === 'unknown' ? '可用性待验证' : '暂无可用路由'
        const successLabel = Number(routeStatus?.lastSuccessAt) > 0 ? snapWhen(routeStatus.lastSuccessAt) : '未知'
        card.appendChild(snapEl('div', 'color:' + c.dim + ';font:10px/1.5 system-ui,sans-serif;margin:0 0 5px',
          healthLabel + ' · 可用路由 ' + String(routeStatus?.routeCount ?? '—') + ' · 最近成功 ' + successLabel))
        const action = snapButton('复制模型名', false, () => modelCopy(task.alias))
        action.setAttribute('aria-label', '复制 ' + task.alias)
        card.appendChild(action)
        card.appendChild(snapEl('div', 'color:' + c.dim + ';font:10px/1.5 ui-monospace,Consolas,monospace;margin-top:3px', task.alias))
        grid.appendChild(card)
      }
      modelBox.appendChild(grid)
      const quick = (modelData.models || []).filter((entry) => entry.favorite === true || Number(entry.lastOkAt) > 0)
        .sort((a, b) => (b.favorite === true ? 1 : 0) - (a.favorite === true ? 1 : 0) || Number(b.lastOkAt) - Number(a.lastOkAt)).slice(0, 6)
      if (quick.length > 0) {
        const recent = snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:9px;padding-top:7px')
        recent.appendChild(snapEl('div', 'font:600 11px/1.5 system-ui,sans-serif;margin-bottom:4px', '最近成功 / 收藏'))
        const recentRow = snapEl('div', 'display:flex;flex-wrap:wrap;gap:5px')
        for (const entry of quick) recentRow.appendChild(snapButton(String(entry.id), false, () => modelCopy(entry.id)))
        recent.appendChild(recentRow)
        modelBox.appendChild(recent)
      }
      modelBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:8px;padding-top:6px;color:' + c.dim +
        ';font:10px/1.5 ui-monospace,Consolas,monospace;word-break:break-all', String(modelData.file || '')))
      return
    }
    const summary = modelData.summary || {}
    const chips = snapEl('div', 'display:flex;flex-wrap:wrap;gap:6px;margin-bottom:8px')
    chips.appendChild(usageChip('已记录 ' + String(summary.tracked || 0)))
    chips.appendChild(usageChip('收藏 ' + String(summary.favorite || 0), c.accent))
    chips.appendChild(usageChip('隐藏 ' + String(summary.hidden || 0)))
    chips.appendChild(usageChip('支持工具 ' + String(summary.toolsOk || 0)))
    chips.appendChild(usageChip('只推理 ' + String(summary.reasoningOnly || 0)))
    chips.appendChild(usageChip('已体检 ' + String(summary.probed || 0)))
    const orphanRows = modelData === null ? [] : (modelData.models || []).filter((entry) => entry.loggedOut === true)
    if (orphanRows.length > 0) chips.appendChild(usageChip('无账号 ' + String(orphanRows.length), c.dim))
    if (Number(summary.cooling) > 0) chips.appendChild(usageChip('冷却中 ' + String(summary.cooling), c.danger))
    modelBox.appendChild(chips)
    const finder = snapEl('div', 'display:flex;align-items:center;gap:6px;margin-bottom:7px')
    const input = snapEl('input', 'flex:1;height:23px;padding:0 7px;border-radius:6px;border:1px solid ' + c.line +
      ';background:' + c.btn + ';color:' + c.fg + ';font:11.5px/1.4 system-ui,sans-serif;box-sizing:border-box')
    input.type = 'text'
    input.id = 'xiom-model-search'
    input.placeholder = '筛选：模型名 / 别名 / 渠道'
    input.value = modelQuery
    /* Re-rendering rebuilds this input, so the caret is restored below instead of being lost. */
    input.addEventListener('input', () => { modelQuery = input.value; modelFocus = true; modelLimit = 60; modelShow() })
    finder.appendChild(input)
    finder.appendChild(usageSegment(modelShowHidden ? '含隐藏' : '不含隐藏', modelShowHidden, () => { modelShowHidden = !modelShowHidden; modelShow() }))
    if ((modelData.models || []).some((entry) => entry.loggedOut === true)) {
      finder.appendChild(usageSegment(modelShowOrphans ? '含无账号' : '不含无账号', modelShowOrphans, () => { modelShowOrphans = !modelShowOrphans; modelShow() }))
    }
    modelBox.appendChild(finder)
    const needle = modelQuery.trim().toLowerCase()
    let rows = (modelData.models || []).filter((entry) => {
      if (modelShowHidden !== true && entry.hidden === true) return false
      if (modelShowOrphans !== true && entry.loggedOut === true) return false
      if (needle === '') return true
      return String(entry.id).toLowerCase().indexOf(needle) !== -1 || String(entry.alias || '').toLowerCase().indexOf(needle) !== -1 ||
        String(entry.channel || '').toLowerCase().indexOf(needle) !== -1
    })
    rows = rows.sort((a, b) => {
      const fav = (b.favorite === true ? 1 : 0) - (a.favorite === true ? 1 : 0)
      if (fav !== 0) return fav
      const ok = Number(b.okCount) - Number(a.okCount)
      if (ok !== 0) return ok
      return String(a.id) < String(b.id) ? -1 : 1
    })
    const list = snapEl('div', 'border-top:1px solid ' + c.line + ';padding-top:4px')
    if (rows.length === 0) list.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;padding:3px 0',
      '没有匹配的模型。跑一次体检就能把上游的模型都记进来。'))
    const visibleRows = rows.slice(0, modelLimit)
    const groups = new Map()
    for (const entry of visibleRows) {
      const rawId = String(entry.id ?? '')
      const directAlias = rawId.includes('/') && !rawId.includes(':') ? rawId.slice(0, rawId.indexOf('/')) : ''
      const provider = String(entry.channel || (directAlias === '' ? '直连 / 未分组' : '直连 · ' + directAlias))
      if (!groups.has(provider)) groups.set(provider, [])
      groups.get(provider).push(entry)
    }
    for (const [provider, providerRows] of groups) {
      const group = snapEl('details', 'border:1px solid ' + c.line + ';border-radius:8px;margin:4px 0;padding:0 7px')
      const groupHead = snapEl('summary', 'cursor:pointer;padding:4px 0;color:' + c.fg + ';font:600 11.5px/1.5 system-ui,sans-serif',
        provider + ' · ' + String(providerRows.length) + ' 个 route')
      group.appendChild(groupHead)
      for (const entry of providerRows) {
      const box = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:5px 0 3px')
      const line = snapEl('div', 'display:flex;align-items:center;gap:6px')
      const idNode = snapEl('div', 'font:11.5px/1.6 ui-monospace,Consolas,monospace;max-width:230px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap', String(entry.id))
      idNode.title = String(entry.id)
      line.appendChild(idNode)
      line.appendChild(snapButton('复制', false, () => modelCopy(entry.id)))
      if (entry.alias) line.appendChild(usageChip(String(entry.alias), c.accent))
      const state = modelState(entry)
      line.appendChild(usageChip(state[0], state[1]))
      if (entry.supportsTools === true) line.appendChild(usageChip('工具', c.accent))
      if (entry.capabilityEvidence && entry.capabilityEvidence.vision && entry.capabilityEvidence.vision.value === true) line.appendChild(usageChip('看图已验证', c.accent))
      if (entry.capabilityEvidence && entry.capabilityEvidence.jsonSchema && entry.capabilityEvidence.jsonSchema.value === true) line.appendChild(usageChip('JSON Schema 已验证', c.accent))
      if (entry.reasoningOnly === true) line.appendChild(usageChip('只推理', c.fg))
      if (entry.favorite === true) line.appendChild(usageChip('★'))
      if (entry.loggedOut === true) line.appendChild(usageChip('无账号', c.danger))
      if (entry.canonicalId) line.appendChild(usageChip('身份 ' + String(entry.canonicalId), c.accent))
      line.appendChild(snapEl('div', 'flex:1'))
      line.appendChild(snapButton(entry.favorite === true ? '取消收藏' : '收藏', false, () => modelPatch(entry.id, { favorite: entry.favorite !== true })))
      line.appendChild(snapButton(entry.hidden === true ? '取消隐藏' : '隐藏', false, () => modelPatch(entry.id, { hidden: entry.hidden !== true })))
      line.appendChild(snapButton('测', false, () => modelStartProbe([entry.id])))
      box.appendChild(line)
      const facts = []
      if (Number(entry.ttfbMs) > 0) facts.push('延迟 ' + Math.round(Number(entry.ttfbMs)) + ' ms')
      facts.push('成功 ' + String(entry.okCount || 0) + ' / 失败 ' + String(entry.failCount || 0))
      if (Number(entry.lastProbeAt) > 0) facts.push('体检于 ' + snapWhen(entry.lastProbeAt) + '（' + String(entry.lastProbeMs === null ? '—' : entry.lastProbeMs + ' ms') + '）')
      if (entry.lastError) facts.push('最后错误 ' + String(entry.lastError))
      if (entry.canonicalEvidence && entry.canonicalEvidence.level) facts.push('身份依据：' + String(entry.canonicalEvidence.level))
      box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', facts.join('  ·  ')))
      const aliasRow = snapEl('div', 'display:flex;align-items:center;gap:5px;margin-top:3px')
      const aliasInput = snapEl('input', 'width:168px;height:21px;padding:0 6px;border-radius:6px;border:1px solid ' + c.line +
        ';background:' + c.btn + ';color:' + c.fg + ';font:11px/1.5 system-ui,sans-serif;box-sizing:border-box')
      aliasInput.type = 'text'
      aliasInput.placeholder = '别名（留空清除）'
      aliasInput.value = String(entry.alias || '')
      aliasRow.appendChild(aliasInput)
      aliasRow.appendChild(snapButton('存别名', false, () => modelPatch(entry.id, { alias: aliasInput.value })))
      box.appendChild(aliasRow)
      const identityRow = snapEl('div', 'display:flex;align-items:center;gap:5px;margin-top:3px')
      const identityInput = snapEl('input', 'flex:1;height:21px;padding:0 6px;border-radius:6px;border:1px solid ' + c.line +
        ';background:' + c.btn + ';color:' + c.fg + ';font:11px/1.5 ui-monospace,Consolas,monospace;box-sizing:border-box')
      identityInput.type = 'text'
      identityInput.placeholder = '逻辑身份（同模型才填；留空撤销）'
      identityInput.value = String(entry.canonicalId || '')
      identityRow.appendChild(identityInput)
      identityRow.appendChild(snapButton('存身份', false, () => modelPatch(entry.id, { canonicalId: identityInput.value })))
      box.appendChild(identityRow)
      group.appendChild(box)
      }
      list.appendChild(group)
    }
    if (rows.length > modelLimit) {
      list.appendChild(snapButton('显示更多（还有 ' + String(rows.length - modelLimit) + ' 个）', false, () => { modelLimit += 60; modelShow() }))
    } else if (rows.length > 60) {
      list.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;padding:3px 0', '已显示全部 ' + String(rows.length) + ' 个。'))
    }
    modelBox.appendChild(list)
    modelBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:6px;padding-top:7px;color:' + c.dim +
      ';font:10.5px/1.6 ui-monospace,Consolas,monospace;word-break:break-all', String(modelData.file || '')))
    if (modelFocus === true) {
      modelFocus = false
      const again = modelBox.querySelector('#xiom-model-search')
      if (again !== null) { again.focus(); again.setSelectionRange(again.value.length, again.value.length) }
    }
  }
  const modelPoll = () => {
    if (modelBox === null) return
    fetch('/xiom/probe', { credentials: 'same-origin', headers: uiHeaders() })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok !== true) return
        modelProbe = d.job === undefined ? null : d.job
        if (modelProbe !== null && modelProbe.running === true) { modelShow(); modelTimer = setTimeout(modelPoll, 1500); return }
        modelLoad(modelProbe === null ? '' : '体检完成：可用 ' + String(modelProbe.ok) + ' 个，不可用 ' + String(modelProbe.failed) + ' 个。')
      })
      .catch(() => {})
  }
  const modelLoad = (note) => {
    if (modelBox === null) return
    Promise.all([
      fetch('/xiom/models', { credentials: 'same-origin', headers: uiHeaders() }).then((r) => r.json()),
      fetch('/xiom/probe', { credentials: 'same-origin', headers: uiHeaders() }).then((r) => r.json()).catch(() => null),
      fetch('/xiom/gateway/models', { credentials: 'same-origin' }).then((r) => r.json()).catch(() => null),
    ]).then(([models, probe, live]) => {
      if (models.ok !== true) { modelData = null; return modelShow('读取失败：' + String(models.error === undefined ? '未知错误' : models.error)) }
      modelData = models
      if (probe && probe.ok === true) modelProbe = probe.job === undefined ? null : probe.job
      const data = live && Array.isArray(live.data) ? live.data : []
      modelLive = data.length
      modelShow(note === undefined ? '' : note)
    }).catch((e) => modelShow('读取失败：' + String(e && e.message || e)))
  }
  const modelPatch = (id, patch) => {
    const body = Object.assign({ id: id }, patch)
    fetch('/xiom/models', { method: 'POST', credentials: 'same-origin', headers: Object.assign({ 'content-type': 'application/json' }, uiHeaders()), body: JSON.stringify(body) })
      .then((r) => r.json())
      .then((d) => {
        if (d.ok !== true) return modelShow('保存失败：' + String(d.error === undefined ? '未知错误' : d.error))
        modelLoad('已更新 ' + String(id) + '。')
      })
      .catch((e) => modelShow('保存失败：' + String(e && e.message || e)))
  }
  const modelStartProbe = (ids) => {
    modelNote = '正在体检…'
    fetch('/xiom/probe', {
      method: 'POST', credentials: 'same-origin',
      headers: Object.assign({ 'content-type': 'application/json' }, uiHeaders()),
      body: JSON.stringify(ids === undefined ? { timeoutMs: 12000 } : { models: ids, timeoutMs: 15000 }),
    }).then((r) => r.json())
      .then((d) => {
        if (d.ok !== true) return modelShow('体检没能开始：' + String(d.error === undefined ? '未知错误' : d.error))
        modelProbe = d.job === undefined ? null : d.job
        modelShow('体检已开始，跑完会自己刷新。')
        if (modelTimer !== null) clearTimeout(modelTimer)
        modelTimer = setTimeout(modelPoll, 1500)
      })
      .catch((e) => modelShow('体检没能开始：' + String(e && e.message || e)))
  }
  const modelOpen = () => {
    if (modelBox !== null) return modelClose()
    modelBox = snapEl('div', '')
    modelBox.id = 'xiom-models-panel'
    modelNote = '正在读取…'
    modelData = null
    modelProbe = null
    modelLimit = 60
    modelShow()
    document.body.appendChild(modelBox)
    document.addEventListener('keydown', modelOnKey)
    modelLoad()
    /* A probe may already be running from a previous session of the panel. */
    void (async () => {
      try {
        const probe = await (await fetch('/xiom/probe', { credentials: 'same-origin', headers: uiHeaders() })).json()
        if (probe.ok === true && probe.job !== undefined && probe.job.running === true) {
          modelProbe = probe.job
          modelShow()
          modelTimer = setTimeout(modelPoll, 1500)
        }
      } catch (e) {}
    })()
  }
  const modelTrigger = document.getElementById('xiom-models')
  if (modelTrigger !== null) modelTrigger.addEventListener('click', (e) => { e.preventDefault(); modelOpen() })
  new MutationObserver(() => { if (modelBox !== null) modelShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })

  /* ---- 凭据健康（建议 2）：谁过期了、刷新到底有没有续命 ---------------------------------- */
  /* The pool's凭证文件 is read-only for us; this panel exists because the failure is silent: a token
     expires, that channel's models vanish from /v1/models, and nothing anywhere says why. */
  const CRED_LABEL = { ok: '正常', expiring: '即将过期', expired: '已过期', unknown: '无期限' }
  const credSpan = (ms) => {
    if (typeof ms !== 'number' || !isFinite(ms)) return '无期限'
    const hours = Math.round(Math.abs(ms) / 3600000)
    const days = Math.floor(hours / 24)
    const span = days >= 1 ? String(days) + ' 天' : String(Math.max(1, hours)) + ' 小时'
    return ms >= 0 ? span + '后过期' : '已过期 ' + span
  }
  const credWarn = () => (snapLight() ? '#8A5A00' : '#E0B25C')
  const credTint = (state) => (state === 'expired' ? snapColors().danger : state === 'expiring' ? credWarn() : snapColors().dim)
  let credBox = null
  let credData = null
  let credNote = ''
  const credOnKey = (e) => { if (e.key === 'Escape') credClose() }
  const credClose = () => { if (credBox !== null) { credBox.remove(); credBox = null; document.removeEventListener('keydown', credOnKey) } }
  const credShow = (note) => {
    if (note !== undefined) credNote = note
    if (credBox === null) return
    const c = snapColors()
    credBox.textContent = ''
    credBox.style.cssText = 'position:fixed;z-index:2147482000;top:calc(var(--xiom-caption) + 10px);right:14px;width:442px;' +
      'max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;box-sizing:border-box;border-radius:12px;' +
      'border:1px solid ' + c.line + ';background:' + c.bg + ';color:' + c.fg + ';' +
      'box-shadow:0 18px 40px rgba(0,0,0,.35);padding:12px 13px;font:12px/1.55 system-ui,sans-serif'
    const head = snapEl('div', 'display:flex;align-items:center;gap:8px;margin-bottom:2px')
    head.appendChild(snapEl('div', 'font:600 13px/1.5 system-ui,sans-serif', '账号凭据健康'))
    head.appendChild(snapEl('div', 'flex:1'))
    head.appendChild(snapButton('重新读取', false, () => credLoad()))
    const x = snapEl('button', 'cursor:pointer;border:1px solid ' + c.line + ';background:' + c.btn + ';color:' + c.dim + ';border-radius:7px;width:22px;height:22px;font:12px/1 system-ui,sans-serif', '×')
    x.type = 'button'
    x.addEventListener('click', credClose)
    head.appendChild(x)
    credBox.appendChild(head)
    credBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-bottom:7px',
      'XIOM 只读这份凭据文件，不会自己改账号。过期后那个渠道的模型会从 /v1/models 消失；要续命请到「登录通道」重新授权。'))
    if (credNote !== '') {
      credBox.appendChild(snapEl('div', 'border-radius:7px;padding:5px 8px;margin-bottom:7px;background:' + c.chip + ';color:' + c.accent + ';font:11.5px/1.6 system-ui,sans-serif', credNote))
    }
    const data = credData
    if (data === null) {
      credBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;padding:4px 0', '正在读取…'))
      return
    }
    const counts = data.counts ?? { total: 0, ok: 0, expiring: 0, expired: 0, unknown: 0 }
    const chips = snapEl('div', 'display:flex;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:6px')
    const chipOf = (label, value, state) => snapEl('div', 'border-radius:999px;padding:0 7px;background:' + c.chip + ';color:' + (state === null ? c.fg : credTint(state)) + ';font:10.5px/1.8 system-ui,sans-serif', label + ' ' + String(value))
    chips.appendChild(chipOf('账号', counts.total, null))
    chips.appendChild(chipOf('正常', counts.ok, 'ok'))
    if (counts.expiring > 0) chips.appendChild(chipOf('24 小时内过期', counts.expiring, 'expiring'))
    if (counts.expired > 0) chips.appendChild(chipOf('已过期', counts.expired, 'expired'))
    if (counts.unknown > 0) chips.appendChild(chipOf('无期限', counts.unknown, 'unknown'))
    credBox.appendChild(chips)
    const dead = Array.isArray(data.deadProviders) ? data.deadProviders : []
    if (dead.length > 0) {
      credBox.appendChild(snapEl('div', 'color:' + c.danger + ';font:11.5px/1.6 system-ui,sans-serif;margin-bottom:6px',
        '整个渠道无凭据可用：' + dead.join('、') + '（这些渠道的模型已从 /v1/models 摘掉）'))
    }
    if (typeof data.error === 'string' && data.error !== '') {
      credBox.appendChild(snapEl('div', 'color:' + c.danger + ';font:11.5px/1.6 system-ui,sans-serif;margin-bottom:6px', '读不到凭据文件：' + data.error))
    }
    const providers = Array.isArray(data.providers) ? data.providers : []
    for (const p of providers) {
      const box = snapEl('div', 'border-top:1px solid ' + c.line + ';padding-top:7px;margin-top:7px')
      const row = snapEl('div', 'display:flex;align-items:center;gap:7px;margin-bottom:3px')
      row.appendChild(snapEl('div', 'font:600 12px/1.5 system-ui,sans-serif', p.provider === '' ? '(未知渠道)' : p.provider))
      row.appendChild(snapEl('div', 'border-radius:999px;padding:0 6px;background:' + c.chip + ';color:' + (p.state === 'dead' ? c.danger : p.state === 'warn' ? credWarn() : c.dim) + ';font:10.5px/1.7 system-ui,sans-serif',
        p.state === 'dead' ? '全部过期' : p.state === 'warn' ? '有快过期的' : '正常'))
      row.appendChild(snapEl('div', 'flex:1'))
      row.appendChild(snapEl('div', 'color:' + c.dim + ';font:10.5px/1.7 system-ui,sans-serif', String(p.accounts) + ' 个账号'))
      box.appendChild(row)
      for (const a of (data.accounts ?? []).filter((item) => item.provider === p.provider)) {
        const line = snapEl('div', 'display:flex;align-items:center;gap:6px;padding:2px 0')
        line.appendChild(snapEl('div', 'font:11px/1.7 ui-monospace,Consolas,monospace;color:' + (a.state === 'ok' ? c.fg : credTint(a.state)), (a.nickname === '' ? a.id : a.nickname)))
        line.appendChild(snapEl('div', 'border-radius:999px;padding:0 6px;background:' + c.chip + ';color:' + credTint(a.state) + ';font:10.5px/1.7 system-ui,sans-serif', CRED_LABEL[a.state] ?? a.state))
        line.appendChild(snapEl('div', 'color:' + c.dim + ';font:10.5px/1.7 system-ui,sans-serif', credSpan(a.expiresInMs)))
        if (a.expiresAt > 0) line.appendChild(snapEl('div', 'color:' + c.dim + ';font:10.5px/1.7 ui-monospace,Consolas,monospace', snapWhen(a.expiresAt)))
        line.appendChild(snapEl('div', 'flex:1'))
        if (a.refreshable === true) line.appendChild(snapButton('试刷新', a.state !== 'ok', () => credRefresh(a.provider, a.id)))
        box.appendChild(line)
      }
      credBox.appendChild(box)
    }
    if (providers.length === 0) credBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;padding:4px 0', '没有读到账号记录'))
    credBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:7px;padding-top:7px;color:' + c.dim + ';font:10.5px/1.6 ui-monospace,Consolas,monospace;word-break:break-all', String(data.file ?? '')))
  }
  /* These control routes are guarded by the per-launch UI token that main.mjs injects into a
     meta tag — a page served by anyone else cannot read the credential list. */
  const credLoad = () => fetch('/xiom/accounts', { credentials: 'same-origin', headers: uiHeaders() })
    .then((r) => r.json())
    .then((d) => { credData = d; credBadge(d); credShow('') })
    .catch((e) => credShow('读取失败：' + String(e && e.message || e)))
  /* account.refresh answers success whatever happens, so we re-read the expiry and report the
     difference — the honest question is not 'did it say ok' but 'did the date move'. */
  const credRefresh = (provider, accountId) => {
    credShow('正在让上游刷新 ' + provider + '…')
    fetch('/xiom/accounts/refresh', { method: 'POST', credentials: 'same-origin', headers: { ...uiHeaders(), 'content-type': 'application/json' }, body: JSON.stringify({ provider: provider, accountId: accountId }) })
      .then((r) => r.json())
      .then((d) => {
        if (typeof d.accounts === 'object' && d.accounts !== null) credData = d.accounts
        credBadge(credData)
        const moved = d.refreshed === true && d.after !== null && d.after !== undefined ? '（新有效期 ' + snapWhen(d.after.expiresAt) + '）' : ''
        credShow(String(d.note ?? '已请求刷新。') + moved)
      })
      .catch((e) => credShow('刷新失败：' + String(e && e.message || e)))
  }
  const credOpen = () => {
    if (credBox !== null) return credClose()
    credBox = snapEl('div', '')
    credBox.id = 'xiom-creds-panel'
    credNote = ''
    credShow()
    document.body.appendChild(credBox)
    document.addEventListener('keydown', credOnKey)
    credLoad()
  }
  const credBadge = (data) => {
    const badge = document.getElementById('xiom-creds')
    if (badge === null) return
    const counts = data === null || data === undefined ? null : data.counts ?? null
    const loud = counts === null ? 0 : counts.expired + counts.expiring
    badge.hidden = loud === 0
    badge.classList.toggle('warn', loud > 0)
    if (loud === 0) { badge.textContent = '凭据'; return }
    badge.textContent = counts.expired > 0 ? '凭据 ' + String(counts.expired) + ' 过期' : '凭据 ' + String(counts.expiring) + ' 将过期'
  }
  const credPoll = () => fetch('/xiom/accounts', { credentials: 'same-origin', headers: uiHeaders() })
    .then((r) => r.json())
    .then((d) => { credData = d; credBadge(d); if (credBox !== null) credShow() })
    .catch(() => {})
  const credTrigger = document.getElementById('xiom-creds')
  if (credTrigger !== null) credTrigger.addEventListener('click', (e) => { e.preventDefault(); credOpen() })
  credPoll()
  setInterval(credPoll, 60000)
  new MutationObserver(() => { if (credBox !== null) credShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })

  // ---- E) 通用上游面板 ---------------------------------------------------------------
  // 池子只能服务「有账号的人」。这个面板负责另一半：使用者把任意 OpenAI 兼容端点（官方 API、
  // OpenRouter、本地 vLLM / LM Studio）登记进来，网关按「别名/模型」路由。别名只在 XIOM 内部
  // 生效，上游看到的始终是它自己的模型名；密钥在这里只以加密形式落盘（和网关主密钥同规格）。
  let upBox = null
  let upData = null
  let upNote = ''
  let upDraft = null
  let upKeyEdit = null
  const upOnKey = (e) => { if (e.key === 'Escape') upClose() }
  const upClose = () => { if (upBox !== null) { upBox.remove(); upBox = null; document.removeEventListener('keydown', upOnKey) } }
  const upCall = (body) => fetch('/xiom/upstreams', body === undefined
    ? { method: 'GET', credentials: 'same-origin', headers: uiHeaders() }
    : { method: 'POST', credentials: 'same-origin', headers: Object.assign({ 'content-type': 'application/json' }, uiHeaders()), body: JSON.stringify(body) })
  const upField = (label, value, placeholder, onChange, mono) => {
    const c = snapColors()
    const wrap = snapEl('div', 'display:flex;flex-direction:column;gap:2px;flex:1;min-width:0')
    wrap.appendChild(snapEl('div', 'font:10.5px/1.6 system-ui,sans-serif;color:' + c.dim, label))
    const input = snapEl('input', 'height:24px;padding:0 7px;box-sizing:border-box;border-radius:6px;border:1px solid ' + c.line +
      ';background:' + c.btn + ';color:' + c.fg + ';font:' + (mono === true ? '11.5px/1.4 ui-monospace,Consolas,monospace' : '11.5px/1.4 system-ui,sans-serif'))
    input.type = 'text'
    input.value = value
    input.placeholder = placeholder
    input.addEventListener('input', () => onChange(input.value))
    wrap.appendChild(input)
    return wrap
  }
  const upDescribe = (e) => {
    const lc = e.lastCheck ?? null
    if (lc === null) return '还没检查过'
    if (lc.ok === true) return '上次检查 ' + snapWhen(lc.at) + ' 连通' + (lc.ms > 0 ? '（' + String(lc.ms) + 'ms）' : '') + (lc.note !== '' && lc.note !== undefined ? ' · ' + String(lc.note) : '')
    return '上次检查 ' + snapWhen(lc.at) + ' 失败：' + String(lc.error || '原因未知')
  }
  const upShow = (note) => {
    if (note !== undefined) upNote = note
    if (upBox === null) return
    const c = snapColors()
    upBox.innerHTML = ''
    upBox.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:492px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'
    const head = snapEl('div', 'display:flex;align-items:center;gap:8px')
    head.appendChild(snapEl('div', 'font:600 13px/1.4 system-ui,sans-serif', '通用上游'))
    head.appendChild(snapEl('div', 'flex:1'))
    head.appendChild(snapButton(upDraft === null ? '添加' : '取消添加', upDraft === null, () => { upDraft = upDraft === null ? { name: '', alias: '', baseUrl: '', key: '' } : null; upShow('') }))
    const x = snapEl('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭上游面板')
    x.addEventListener('click', upClose)
    head.appendChild(x)
    upBox.appendChild(head)
    upBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 9px',
      '登记任意 OpenAI 兼容端点（官方 API、OpenRouter、本地 vLLM / LM Studio 都行）。登记后按「别名/模型」调用，例如 openai/gpt-4o-mini —— 别名只在 XIOM 内部生效，上游看到的是它自己的模型名。'))
    if (upNote !== '') upBox.appendChild(snapEl('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + c.line + ';background:' + c.chip + ';color:' + c.fg + ';font:12px/1.55 system-ui,sans-serif;word-break:break-all', upNote))
    const sum = upData === null ? null : (upData.summary ?? null)
    if (sum !== null) {
      const live = (upData.upstreams ?? []).filter((e) => e.enabled === true && (e.models ?? []).length > 0)
      upBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin-bottom:8px',
        String(sum.total) + ' 个已登记 · ' + String(live.length) + ' 个可用 · 共 ' + String(sum.models) + ' 个模型'))
    }
    if (upDraft !== null) {
      const form = snapEl('div', 'border:1px solid ' + c.line + ';border-radius:10px;background:' + c.chip + ';padding:9px 10px;margin-bottom:10px;display:flex;flex-direction:column;gap:7px')
      const r1 = snapEl('div', 'display:flex;gap:8px')
      r1.appendChild(upField('名称（随便起）', upDraft.name, '例如 OpenAI 官方', (v) => { upDraft.name = v }))
      r1.appendChild(upField('别名（调用前缀）', upDraft.alias, '例如 openai', (v) => { upDraft.alias = v.toLowerCase() }, true))
      form.appendChild(r1)
      form.appendChild(upField('地址', upDraft.baseUrl, 'https://api.openai.com 或 http://127.0.0.1:1234', (v) => { upDraft.baseUrl = v }, true))
      form.appendChild(upField('密钥（可空：本地模型通常不需要）', upDraft.key, 'sk-…', (v) => { upDraft.key = v }, true))
      const save = snapButton('保存并连接', true, upSave)
      form.appendChild(save)
      upBox.appendChild(form)
    }
    const rows = upData === null ? [] : (upData.upstreams ?? [])
    if (rows.length === 0) {
      upBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';padding:10px 0;color:' + c.dim + ';font:12px/1.6 system-ui,sans-serif',
        '还没有登记任何上游。这不影响账号池 —— 两条路可以同时用：池子的渠道照旧写「渠道:模型」，这里登记的写「别名/模型」。'))
    }
    for (const e of rows) {
      const box = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 6px')
      const row = snapEl('div', 'display:flex;align-items:center;gap:7px')
      row.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', String(e.name)))
      row.appendChild(snapEl('div', 'border-radius:999px;padding:0 7px;border:1px solid ' + c.line + ';background:' + c.chip + ';color:' + c.accent + ';font:10.5px/1.7 ui-monospace,Consolas,monospace', String(e.alias) + '/…'))
      if (e.enabled !== true) row.appendChild(snapEl('div', 'border-radius:999px;padding:0 6px;background:' + c.chip + ';color:' + c.danger + ';font:10.5px/1.7 system-ui,sans-serif', '已停用'))
      if (e.hasKey !== true) row.appendChild(snapEl('div', 'border-radius:999px;padding:0 6px;background:' + c.chip + ';color:' + c.dim + ';font:10.5px/1.7 system-ui,sans-serif', '无密钥'))
      row.appendChild(snapEl('div', 'flex:1'))
      box.appendChild(row)
      box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.5 ui-monospace,Consolas,monospace;word-break:break-all', String(e.baseUrl)))
      const modelList = e.models ?? []
      box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.55 system-ui,sans-serif',
        (modelList.length === 0 ? '没读到模型' : String(modelList.length) + ' 个模型：' + modelList.slice(0, 3).join('、') + (modelList.length > 3 ? ' 等' : '')) + ' · ' + upDescribe(e)))
      const acts = snapEl('div', 'display:flex;gap:6px;margin-top:5px;flex-wrap:wrap')
      acts.appendChild(snapButton('测试', false, () => upAct(e.id, 'test', '正在用 ' + (modelList[0] ?? '第一个模型') + ' 试一次…')))
      acts.appendChild(snapButton('刷新模型', false, () => upAct(e.id, 'refresh', '正在重新读取模型列表…')))
      acts.appendChild(snapButton(e.enabled === true ? '停用' : '启用', false, () => upAct(e.id, 'enabled', '正在改状态…', e.enabled !== true)))
      acts.appendChild(snapButton('改密钥', false, () => { upKeyEdit = { id: e.id, value: '' }; upShow('') }))
      acts.appendChild(snapButton('删除', false, () => upRemove(e)))
      box.appendChild(acts)
      if (upKeyEdit !== null && upKeyEdit.id === e.id) {
        const kr = snapEl('div', 'display:flex;gap:6px;margin-top:6px;align-items:flex-end')
        kr.appendChild(upField('新密钥（留空保存＝清掉密钥）', upKeyEdit.value, 'sk-…', (v) => { upKeyEdit.value = v }, true))
        kr.appendChild(snapButton('保存', true, () => upSaveKey(e.id)))
        box.appendChild(kr)
      }
      upBox.appendChild(box)
    }
    if (upData !== null) upBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:6px;padding-top:7px;color:' + c.dim + ';font:10.5px/1.6 ui-monospace,Consolas,monospace;word-break:break-all', String(upData.file ?? '')))
  }
  const upLoad = (note) => upCall().then((r) => r.json())
    .then((d) => { if (d.ok !== true) return upShow('读取失败：' + String(d.error ?? '未知错误')); upData = d; upShow(note === undefined ? '' : note) })
    .catch((e) => upShow('读取失败：' + String(e && e.message || e)))
  const upSave = () => {
    if (upDraft === null) return
    upShow('正在保存并连接上游…')
    upCall(Object.assign({ action: 'add' }, upDraft)).then((r) => r.json()).then((d) => {
      if (d.ok !== true) return upShow('保存失败：' + String(d.error ?? '未知错误'))
      upData = d
      upDraft = null
      const added = d.upstream ?? null
      const n = added === null ? 0 : (added.models ?? []).length
      const ok = added !== null && added.lastCheck !== null && added.lastCheck !== undefined && added.lastCheck.ok === true
      upShow('已添加「' + String(added === null ? '' : added.name) + '」。' + (ok
        ? ('读到 ' + String(n) + ' 个模型，现在可以用 ' + String(added.alias) + '/模型名 调用。')
        : '但还没连上 —— 看下面那行的原因，改完点「测试」。'))
    }).catch((e) => upShow('保存失败：' + String(e && e.message || e)))
  }
  const upSaveKey = (id) => {
    if (upKeyEdit === null) return
    const value = upKeyEdit.value
    upShow('正在保存密钥…')
    upCall({ action: 'update', id: id, key: value }).then((r) => r.json()).then((d) => {
      if (d.ok !== true) return upShow('保存失败：' + String(d.error ?? '未知错误'))
      upData = d
      upKeyEdit = null
      upShow(value === '' ? '密钥已清掉。' : '密钥已更新（只在磁盘上以加密形式保存）。点「测试」确认能连上。')
    }).catch((e) => upShow('保存失败：' + String(e && e.message || e)))
  }
  const upAct = (id, action, pending, enabled) => {
    upShow(pending)
    const body = { action: action, id: id }
    if (enabled !== undefined) body.enabled = enabled
    upCall(body).then((r) => r.json()).then((d) => {
      if (d.ok !== true) return upShow('操作失败：' + String(d.error ?? '未知错误'))
      upData = d
      const chk = d.check ?? null
      if (chk === null) return upShow(action === 'remove' ? '已删除。' : '已更新。')
      upShow(chk.ok === true
        ? ('连通' + (chk.ms > 0 ? '（' + String(chk.ms) + 'ms）' : '') + (chk.note !== '' && chk.note !== undefined ? '：' + String(chk.note) : '。'))
        : ('没连上：' + String(chk.error || '原因未知')))
    }).catch((e) => upShow('操作失败：' + String(e && e.message || e)))
  }
  const upRemove = (entry) => {
    if (window.confirm('删掉上游「' + String(entry.name) + '」？它下面的模型会立刻从 /v1/models 里消失。') !== true) return
    upAct(entry.id, 'remove', '正在删除…')
  }
  const upOpen = () => {
    if (upBox !== null) return upClose()
    if (window.__xiomClosePanels !== undefined) { try { window.__xiomClosePanels() } catch {} }
    upBox = snapEl('div', '')
    upBox.id = 'xiom-up-panel'
    upNote = '正在读取…'
    upData = null
    upShow()
    document.body.appendChild(upBox)
    document.addEventListener('keydown', upOnKey)
    upLoad('')
  }
  const upTrigger = document.getElementById('xiom-up')
  if (upTrigger !== null) upTrigger.addEventListener('click', (e) => { e.preventDefault(); upOpen() })
  new MutationObserver(() => { if (upBox !== null) upShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })

  // ---- F) 自检面板：装完第一件事 -------------------------------------------------------
  // 八项：模型来源、网关监听、监听端口、调用密钥、账号池连通、通用上游、模型目录、Pro 授权。每项失败都带一个
  // 能直接点过去的按钮 —— 陌生人不该靠猜哪一页能修。
  let checkBox = null
  let checkData = null
  let checkNote = ''
  let routingState = null
  let reportText = null
  let clientsData = null
  let clientsNote = ''
  let clientsOpen = false
  let clientsPreview = ''
  const checkOnKey = (e) => { if (e.key === 'Escape') checkClose() }
  const checkClose = () => { if (checkBox !== null) { checkBox.remove(); checkBox = null; document.removeEventListener('keydown', checkOnKey) } }
  const checkTab = (label) => {
    const shells = Array.from(document.querySelectorAll('nav, aside'))
    const roots = shells.length > 0 ? shells : [document.body]
    const nodes = roots.flatMap((r) => Array.from(r.querySelectorAll('button, a, [role="tab"], [role="button"], li')))
    const exact = nodes.find((n) => (n.textContent || '').trim() === label)
    const target = exact ?? nodes.find((n) => (n.textContent || '').indexOf(label) !== -1)
    if (target === undefined) return false
    target.click()
    return true
  }
  const checkFix = (fix) => {
    if (fix === null || fix === undefined) return
    const kind = String(fix.kind ?? '')
    const label = String(fix.tab ?? '')
    if (kind === 'panel') { checkClose(); return upOpen() }
    const moved = checkTab(label)
    checkClose()
    if (moved !== true) checkOpen('没找到「' + label + '」这一页，请从左侧栏手动打开。')
  }
  const checkDot = (ok, skipped) => 'width:7px;height:7px;border-radius:999px;flex:none;margin-top:6px;background:' + (skipped === true ? snapColors().dim : (ok === true ? snapColors().accent : snapColors().danger))
  /* DX：一键生成 AI 友好排查报告（只读文本），以及主流客户端配置的预览/备份写入。 */
  const checkReport = () => {
    checkNote = '正在生成排查报告…'
    checkShow()
    fetch('/xiom/troubleshoot', { credentials: 'same-origin', headers: uiHeaders() }).then((r) => r.text().then((t) => ({ ok: r.ok, t }))).then((x) => {
      if (x.ok !== true) throw new Error('HTTP ' + String(x.t || '').slice(0, 120))
      reportText = x.t
      checkNote = '排查报告已生成：自检结果、最近熔断事件、脱敏配置摘要。可直接复制发给 AI 或贴进 Issue。'
      checkShow()
    }).catch((e) => { checkNote = '生成排查报告失败：' + String(e && e.message || e); checkShow() })
  }
  const checkCopyReport = () => {
    if (reportText === null) return
    const done = () => { checkNote = '已复制到剪贴板。'; checkShow() }
    const fail = () => { checkNote = '复制不可用：请在下方文本框里全选后复制。'; checkShow() }
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(reportText).then(done).catch(fail); return }
    } catch {}
    fail()
  }
  const clientsLoad = (notice) => {
    clientsNote = '正在读取客户端配置…'
    fetch('/xiom/clients', { credentials: 'same-origin', headers: uiHeaders() }).then((r) => r.json()).then((d) => {
      if (d.ok !== true) throw new Error(String(d.error || '读取失败'))
      clientsData = d.clients
      clientsNote = typeof notice === 'string' ? notice : ''
      checkShow()
    }).catch((e) => { clientsNote = '读取客户端配置失败：' + String(e && e.message || e); checkShow() })
  }
  const clientsApply = (id) => {
    clientsNote = '正在备份并写入…'
    checkShow()
    fetch('/xiom/clients/apply', { method: 'POST', credentials: 'same-origin', headers: Object.assign({ 'content-type': 'application/json' }, uiHeaders()), body: JSON.stringify({ id }) }).then((r) => r.json()).then((d) => {
      if (d.ok !== true) throw new Error(String(d.error || '写入失败'))
      clientsNote = '已写入 ' + d.name + '：' + d.file + (d.backup ? '（原文件备份在 ' + d.backup + '）' : '（新建文件）') + '。重启该客户端后生效。'
      checkShow()
    }).catch((e) => { clientsNote = '写入失败：' + String(e && e.message || e); checkShow() })
  }
  const clientsRevert = (id) => {
    clientsNote = '正在还原…'
    checkShow()
    fetch('/xiom/clients/revert', { method: 'POST', credentials: 'same-origin', headers: Object.assign({ 'content-type': 'application/json' }, uiHeaders()), body: JSON.stringify({ id }) }).then((r) => r.json()).then((d) => {
      if (d.ok !== true) throw new Error(String(d.error || '还原失败'))
      const how = d.mode === 'backup' ? '已从时间戳备份还原' : (d.mode === 'removed' ? '已移除 XIOM 写入的配置，并删除了只剩空壳的配置文件' : '已移除 XIOM 写入的标记块')
      clientsLoad(d.name + '：' + how + '。重启该客户端后生效。')
    }).catch((e) => { clientsNote = '还原失败：' + String(e && e.message || e); checkShow() })
  }
  const checkShow = () => {
    if (checkBox === null) return
    const c = snapColors()
    checkBox.innerHTML = ''
    checkBox.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:466px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'
    const head = snapEl('div', 'display:flex;align-items:center;gap:8px')
    head.appendChild(snapEl('div', 'font:600 13px/1.4 system-ui,sans-serif', '自检'))
    if (checkData !== null) head.appendChild(snapEl('div', 'border-radius:999px;padding:0 7px;border:1px solid ' + c.line + ';background:' + c.chip + ';color:' + (checkData.ok === true ? c.accent : c.danger) + ';font:10.5px/1.7 system-ui,sans-serif', checkData.ok === true ? '全部通过' : '有待处理'))
    head.appendChild(snapEl('div', 'flex:1'))
    head.appendChild(snapButton(routingState === null ? '别名…' : (routingState.features?.intentAliases === false ? '别名已关' : '别名开'), false, checkToggleAliases))
    head.appendChild(snapButton('诊断包', false, checkDiagnostic))
    head.appendChild(snapButton('排查报告', false, checkReport))
    head.appendChild(snapButton(clientsOpen ? '收起客户端' : '客户端配置', false, () => { clientsOpen = !clientsOpen; if (clientsOpen) { clientsPreview = ''; clientsLoad() } else checkShow() }))
    head.appendChild(snapButton('重新检查', true, () => checkLoad('正在检查…')))
    const x = snapEl('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭自检面板')
    x.addEventListener('click', checkClose)
    head.appendChild(x)
    checkBox.appendChild(head)
    checkBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 9px',
      '装完先跑这一遍：模型来源、网关监听、调用密钥、账号池连通、通用上游、模型目录。哪项红就点那项右边的按钮。'))
    if (checkNote !== '') checkBox.appendChild(snapEl('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + c.line + ';background:' + c.chip + ';color:' + c.fg + ';font:12px/1.55 system-ui,sans-serif;word-break:break-word', checkNote))
    if (reportText !== null) {
      const wrap = snapEl('div', 'border:1px solid ' + c.line + ';border-radius:8px;padding:8px;margin-bottom:9px;background:' + c.chip)
      const bar = snapEl('div', 'display:flex;gap:6px;align-items:center;margin-bottom:6px')
      bar.appendChild(snapEl('div', 'flex:1;font:600 12px/1.5 system-ui,sans-serif', 'AI 排查报告（已脱敏）'))
      bar.appendChild(snapButton('复制全文', true, checkCopyReport))
      bar.appendChild(snapButton('收起', false, () => { reportText = null; checkShow() }))
      wrap.appendChild(bar)
      const ta = snapEl('textarea', 'width:100%;height:180px;box-sizing:border-box;resize:vertical;border:1px solid ' + c.line + ';border-radius:6px;padding:6px;background:' + c.bg + ';color:' + c.fg + ';font:11px/1.5 ui-monospace,Consolas,monospace')
      ta.readOnly = true
      ta.value = reportText
      ta.setAttribute('aria-label', 'AI 排查报告')
      wrap.appendChild(ta)
      checkBox.appendChild(wrap)
    }
    if (clientsOpen) {
      const wrap = snapEl('div', 'border:1px solid ' + c.line + ';border-radius:8px;padding:8px;margin-bottom:9px;background:' + c.chip)
      const bar = snapEl('div', 'display:flex;gap:6px;align-items:center;margin-bottom:6px')
      bar.appendChild(snapEl('div', 'flex:1;font:600 12px/1.5 system-ui,sans-serif', '客户端一键配置'))
      bar.appendChild(snapButton('刷新', false, clientsLoad))
      wrap.appendChild(bar)
      wrap.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-bottom:6px', '写入前自动按时间戳备份原配置文件；只合并本工具管理的字段，不动其他设置。'))
      if (clientsNote !== '') wrap.appendChild(snapEl('div', 'font:11.5px/1.55 system-ui,sans-serif;margin-bottom:6px;word-break:break-word', clientsNote))
      for (const cl of (clientsData ?? [])) {
        if (cl.ok !== true) { wrap.appendChild(snapEl('div', 'font:11.5px/1.6 system-ui,sans-serif;padding:4px 0;border-top:1px solid ' + c.line, String(cl.name || cl.id || '') + '：' + String(cl.error || '不可用'))); continue }
        const row = snapEl('div', 'display:flex;gap:6px;align-items:center;padding:5px 0;border-top:1px solid ' + c.line)
        const info = snapEl('div', 'flex:1;min-width:0')
        info.appendChild(snapEl('div', 'font:600 11.5px/1.5 system-ui,sans-serif', cl.name + ' · ' + cl.kind))
        info.appendChild(snapEl('div', 'color:' + c.dim + ';font:10.5px/1.5 system-ui,sans-serif;word-break:break-all', cl.protocol + (cl.file ? ' → ' + cl.file : '') + (cl.detected === true ? ' · 已检测到扩展' : '')))
        row.appendChild(info)
        row.appendChild(snapButton('预览', false, () => { clientsPreview = clientsPreview === cl.id ? '' : cl.id; checkShow() }))
        if (cl.writable === true) {
          row.appendChild(snapButton('备份并写入', true, () => clientsApply(cl.id)))
          row.appendChild(snapButton('还原', false, () => clientsRevert(cl.id)))
        }
        wrap.appendChild(row)
        if (clientsPreview === cl.id) {
          wrap.appendChild(snapEl('pre', 'margin:4px 0 6px;padding:6px;border:1px solid ' + c.line + ';border-radius:6px;background:' + c.bg + ';color:' + c.fg + ';font:10.5px/1.5 ui-monospace,Consolas,monospace;white-space:pre-wrap;word-break:break-all;max-height:150px;overflow:auto', String(cl.content ?? '')))
          if (cl.note) wrap.appendChild(snapEl('div', 'color:' + c.dim + ';font:10.5px/1.5 system-ui,sans-serif;margin-bottom:6px', cl.note))
        }
      }
      if (clientsData === null && clientsNote === '') wrap.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', '正在读取…'))
      checkBox.appendChild(wrap)
    }
    if (checkData !== null) {
      for (const row of (checkData.checks ?? [])) {
        const line = snapEl('div', 'display:flex;gap:8px;border-top:1px solid ' + c.line + ';padding:8px 0 6px')
        line.appendChild(snapEl('div', checkDot(row.ok, row.skipped)))
        const body = snapEl('div', 'flex:1;min-width:0')
        body.appendChild(snapEl('div', 'font:600 12px/1.5 system-ui,sans-serif', String(row.title ?? '')))
        body.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.55 system-ui,sans-serif;word-break:break-word', String(row.detail ?? '')))
        line.appendChild(body)
        if (row.fix !== null && row.fix !== undefined) {
          const btn = snapButton(String(row.fix.label ?? '去处理'), false, () => checkFix(row.fix))
          btn.style.flex = 'none'
          btn.style.alignSelf = 'center'
          line.appendChild(btn)
        }
        checkBox.appendChild(line)
      }
      const sum = checkData.summary ?? null
      if (sum !== null) {
        const up = sum.upstreams ?? null
        checkBox.appendChild(snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:6px;padding-top:7px;color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif',
          '账号 ' + String(sum.accounts ?? 0) + '（有效 ' + String(sum.accountsLive ?? 0) + '）· 上游 ' + String(up === null ? 0 : up.total) + ' 个（模型 ' + String(up === null ? 0 : up.models) + '）· 网关 ' + (sum.gateway === true ? '在监听' : '没在监听') + ' · 密钥 ' + String(sum.keys ?? 0) + ' 个'))
      }
      const rs = checkData.routingStats ?? null
      if (rs !== null && typeof rs === 'object') {
        const box = snapEl('div', 'border-top:1px solid ' + c.line + ';margin-top:7px;padding-top:7px')
        box.appendChild(snapEl('div', 'font:600 11.5px/1.5 system-ui,sans-serif', '意图路由决策（本进程累计 ' + String(rs.total ?? 0) + ' 次）'))
        const pct = (v) => String(Math.round(Number(v ?? 0) * 1000) / 10) + '%'
        const util = rs.utilization ?? {}
        box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', '免费/订阅渠道承接 ' + pct(util.freeOrSubscription) + '（免费 ' + pct(util.free) + ' · 订阅 ' + pct(util.subscription) + ' · 付费 ' + pct(util.paid) + '）'))
        for (const a of (rs.aliases ?? []).slice(0, 8)) {
          const cb = a.costBasis ?? {}
          box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;word-break:break-word',
            String(a.alias ?? '') + ' · ' + String(a.requests ?? 0) + ' 次（免费 ' + String(cb.free ?? 0) + ' · 订阅 ' + String(cb.subscription ?? 0) + ' · 付费 ' + String(cb.paid ?? 0) + ' · 未选 ' + String(cb.none ?? 0) + '）' +
            (Array.isArray(a.models) && a.models.length > 0 ? ' · 命中 ' + a.models.slice(0, 3).map((m) => String(m.model) + '×' + String(m.count)).join('、') : '')))
        }
        const skips = (rs.skipReasons ?? []).slice(0, 6)
        if (skips.length > 0) box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;word-break:break-word', '跳过原因排行：' + skips.map((s) => String(s.reason) + '×' + String(s.count)).join(' · ')))
        else if (rs.total === 0) box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', '还没有 xiom/* 别名请求；发一次请求后这里会出现命中与跳过统计。'))
        checkBox.appendChild(box)
      }
      checkBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-top:5px', '客户端地址：http://127.0.0.1:8326/v1（密钥在「网关」页生成，OpenAI / Responses / Anthropic 三种协议都吃）'))
    }
  }
  /* The person filing the report is the least equipped to collect evidence: one click, one zip on
     the desktop, nothing in it that has to be read before posting (masking is done in the host). */
  const checkDiagnostic = () => {
    checkNote = '正在生成诊断包…'
    checkShow()
    fetch('/xiom/diagnostics', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-xiom-ui': uiToken() },
      body: JSON.stringify({ includeLogs: true }),
    }).then((r) => r.json()).then((d) => {
      if (d.ok !== true) throw new Error(String(d.error || '生成失败'))
      checkNote = '已生成 ' + String(d.entries.length) + ' 个文件（' + String(Math.round(d.bytes / 1024)) + ' KB）：' + String(d.file) + '　包内密钥只留前 4 后 4 位，用户名替换成 <home>；发出去前建议自己解压看一眼。'
      checkShow()
    }).catch((e) => { checkNote = '生成诊断包失败：' + String(e && e.message || e); checkShow() })
  }
  /* 025: 意图别名总开关, 关后别名报错、显式模型照常. */
  const checkToggleAliases = () => {
    const next = routingState?.features?.intentAliases === false
    fetch('/xiom/routing', {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', 'x-xiom-ui': uiToken() },
      body: JSON.stringify({ intentAliases: next }),
    }).then((r) => r.json()).then((d) => {
      if (d.ok !== true) throw new Error(String(d.error || '切换失败'))
      routingState = d.routing
      checkNote = next ? '意图别名已开启（xiom/auto 等可用）。' : '意图别名已关闭：xiom/* 会直接报错，显式模型与旧路由链照常。'
      checkShow()
    }).catch((e) => { checkNote = '切换别名开关失败：' + String(e && e.message || e); checkShow() })
  }
  const checkLoad = (note) => {
    if (note !== undefined) checkNote = note
    checkShow()
    fetch('/xiom/routing', { credentials: 'same-origin' }).then((r) => r.json())
      .then((d) => { if (d.ok === true) routingState = d.routing; checkShow() }).catch(() => {})
    fetch('/xiom/selfcheck', { credentials: 'same-origin', headers: uiHeaders() }).then((r) => r.json())
      .then((d) => { checkData = d; checkNote = ''; checkShow() })
      .catch((e) => { checkNote = '自检失败：' + String(e && e.message || e); checkShow() })
  }
  const checkOpen = (note) => {
    if (checkBox !== null) return checkClose()
    if (window.__xiomClosePanels !== undefined) { try { window.__xiomClosePanels() } catch {} }
    checkBox = snapEl('div', '')
    checkBox.id = 'xiom-check-panel'
    checkData = null
    checkNote = note === undefined ? '正在检查…' : note
    checkShow()
    document.body.appendChild(checkBox)
    document.addEventListener('keydown', checkOnKey)
    checkLoad()
  }
  const checkTrigger = document.getElementById('xiom-check')
  if (checkTrigger !== null) checkTrigger.addEventListener('click', (e) => { e.preventDefault(); checkOpen() })
  new MutationObserver(() => { if (checkBox !== null) checkShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })
  /* First run only: a stranger whose install has neither a logged-in channel nor an upstream gets
     one nudge with the two ways out, instead of an empty model list and no explanation. */
  const xiomFirstRun = () => {
    let welcomed = null
    try { welcomed = window.localStorage.getItem('xiom.welcome') } catch { welcomed = '1' }
    if (welcomed !== null) return
    fetch('/xiom/selfcheck', { credentials: 'same-origin', headers: uiHeaders() }).then((r) => r.json()).then((d) => {
      try { window.localStorage.setItem('xiom.welcome', '1') } catch {}
      const source = (d.checks ?? []).find((row) => row.id === 'source')
      if (source === undefined || source.ok === true) return
      checkOpen('先花一分钟把第 1 项解决：现在既没有登录过的渠道账号，也没有添加通用上游，网关没有模型可转发。两条路选一条 —— 点右边那个按钮，或者顶栏「上游」自己填一个 API 地址。')
    }).catch(() => {})
  }
  setTimeout(xiomFirstRun, 2000)
  /* 顶栏面板互斥：开了这个就把别的关掉。授权面板（license-panel.js）也要参与，
     否则两个浮层会叠在同一角上，谁也点不到。 */
  // ---- M4 意图别名/护栏/渠道风险与健康面板 (034-041) -------------------------
  // 七张任务别名卡片复制模型名、三层护栏、渠道风险标签(文字不只靠颜色)/健康/额度未知、
  // 手动开启确认+审计、验证按钮。额度与重置时间无数据来源, 一律明示未知不估算。
  let aliasBox = null
  let aliasData = null
  let aliasNote = ''
  const aliasOnKey = (e) => { if (e.key === 'Escape') aliasClose() }
  const aliasClose = () => { if (aliasBox !== null) { aliasBox.remove(); aliasBox = null; document.removeEventListener('keydown', aliasOnKey) } }
  const aliasCall = (path, body) => fetch(path, body === undefined
    ? { method: 'GET', credentials: 'same-origin', headers: uiHeaders() }
    : { method: 'POST', credentials: 'same-origin', headers: Object.assign({ 'content-type': 'application/json' }, uiHeaders()), body: JSON.stringify(body) })
  const aliasSection = (c, title) => {
    const box = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:10px 0 4px')
    box.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', title))
    return box
  }
  const aliasCheck = (c, label, checked, onChange) => {
    const wrap = snapEl('label', 'display:inline-flex;align-items:center;gap:5px;cursor:pointer;font:11.5px/1.6 system-ui,sans-serif;color:' + c.fg)
    const input = snapEl('input', '')
    input.type = 'checkbox'
    input.checked = checked === true
    input.setAttribute('aria-label', label)
    input.addEventListener('change', () => onChange(input.checked))
    wrap.appendChild(input)
    wrap.appendChild(snapEl('span', '', label))
    return wrap
  }
  const aliasNum = (c, label, value) => {
    const wrap = snapEl('label', 'display:inline-flex;align-items:center;gap:5px;font:11.5px/1.6 system-ui,sans-serif;color:' + c.dim)
    wrap.appendChild(snapEl('span', '', label))
    const input = snapEl('input', 'width:76px;height:23px;padding:0 7px;border-radius:6px;border:1px solid ' + c.line +
      ';background:' + c.btn + ';color:' + c.fg + ';font:11.5px/1.4 system-ui,sans-serif;box-sizing:border-box')
    input.type = 'number'
    input.min = '0'
    input.step = 'any'
    input.value = value === null || value === undefined ? '' : String(value)
    input.placeholder = '未设'
    input.setAttribute('aria-label', label)
    wrap.appendChild(input)
    return { wrap, read: () => (input.value.trim() === '' ? null : Number(input.value)) }
  }
  const aliasPost = (path, body, done) => aliasCall(path, body).then((r) => r.json())
    .then((d) => {
      if (d.ok !== true) return aliasShow('操作失败：' + String(d.error === undefined ? '未知错误' : d.error))
      aliasLoad(done)
    })
    .catch((e) => aliasShow('操作失败：' + String(e && e.message || e)))
  const aliasShow = (note) => {
    if (note !== undefined) aliasNote = note
    if (aliasBox === null) return
    const c = snapColors()
    aliasBox.innerHTML = ''
    aliasBox.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:540px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'
    const head = snapEl('div', 'display:flex;align-items:center;gap:8px')
    head.appendChild(snapEl('div', 'font:600 13px/1.4 system-ui,sans-serif', '意图别名与护栏'))
    head.appendChild(snapEl('div', 'flex:1'))
    const x = snapEl('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭别名面板')
    x.addEventListener('click', aliasClose)
    head.appendChild(x)
    aliasBox.appendChild(head)
    aliasBox.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 9px',
      '把模型名填成 xiom/coding 这样的虚拟模型，XIOM 按意图选渠道；实际选中模型以响应头与账本为准。' +
      '绝不偷偷花钱：关闭付费 fallback 后，订阅额度用完会直接报错，不会改走付费 API。'))
    if (aliasNote !== '') aliasBox.appendChild(keyNoteBox(aliasNote))
    if (aliasData === null) return
    const st = aliasData.settings
    const channels = aliasData.channels || []
    // 七张任务卡 (041 + vision hard filter)
    const cards = aliasSection(c, '七个任务别名（复制模型名到客户端）')
    for (const card of st.cards || []) {
      const cfg = (st.aliases || {})[card.id] || {}
      const row = snapEl('div', 'display:flex;align-items:center;gap:7px;padding:5px 0;border-top:1px solid ' + c.line)
      const left = snapEl('div', 'flex:1;min-width:0')
      left.appendChild(snapEl('div', 'font:600 12px/1.5 ui-monospace,Consolas,monospace', card.id + ' · ' + card.label))
      left.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.55 system-ui,sans-serif', card.desc))
      row.appendChild(left)
      row.appendChild(aliasCheck(c, '启用', cfg.enabled !== false, (v) => {
        const aliases = {}
        aliases[card.id] = { enabled: v }
        aliasPost('/xiom/routing/settings', { aliases }, card.id + (v ? ' 已启用。' : ' 已停用。'))
      }))
      /* 047 文案/行为核对: 生效付费许可 = 全局 AND 每别名, 只开全局不生效,
         故每别名也要有开关; subscription/free 硬关, 不给假开关。 */
      if (card.id !== 'xiom/subscription' && card.id !== 'xiom/free') {
        row.appendChild(aliasCheck(c, '允许付费', cfg.allowPaidFallback === true, (v) => {
          const aliases = {}
          aliases[card.id] = { allowPaidFallback: v }
          aliasPost('/xiom/routing/settings', { aliases },
            card.id + (v ? ' 已允许付费 fallback（仍需全局开关同时开启）。' : ' 已禁止付费 fallback。'))
        }))
      }
      row.appendChild(snapButton('复制', false, () => {
        try { void navigator.clipboard.writeText(card.id) } catch (e) {}
        aliasShow('已复制 ' + card.id)
      }))
      cards.appendChild(row)
    }
    aliasBox.appendChild(cards)
    // 空状态 (041): 不展示假数据, 给连接入口与示例配置
    if (channels.length === 0) {
      const empty = aliasSection(c, '还没有连接任何渠道')
      empty.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.65 system-ui,sans-serif',
        '先在主界面登录一个渠道账号，或点顶栏「上游」登记一个 OpenAI 兼容端点。连接后这里会显示真实的渠道风险与健康，不展示示例数据。'))
      empty.appendChild(snapEl('div', 'font:11px/1.6 ui-monospace,Consolas,monospace;background:' + c.chip +
        ';border:1px solid ' + c.line + ';border-radius:8px;padding:7px 9px;margin-top:6px;white-space:pre-wrap',
        '示例配置：base_url = http://127.0.0.1:8326/v1\nmodel = xiom/coding'))
      aliasBox.appendChild(empty)
    }
    // 护栏三层 (041): 全局 / 每别名 / 每密钥
    const g = (st.guardrails || {}).global || {}
    const guard = aliasSection(c, '预算护栏（全局）')
    const grow = snapEl('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:10px;margin-top:5px')
    let paidFallback = g.allowPaidFallback === true
    let countSub = g.countSubscriptionAsCost === true
    grow.appendChild(aliasCheck(c, '允许付费 fallback', paidFallback, (v) => { paidFallback = v }))
    grow.appendChild(aliasCheck(c, '订阅按等价成本计入上限', countSub, (v) => { countSub = v }))
    const perReq = aliasNum(c, '单次上限', g.maxCostPerRequest)
    const perDay = aliasNum(c, '单日上限', g.maxCostPerDay)
    grow.appendChild(perReq.wrap)
    grow.appendChild(perDay.wrap)
    const policyWrap = snapEl('label', 'display:inline-flex;align-items:center;gap:5px;font:11.5px/1.6 system-ui,sans-serif;color:' + c.dim)
    policyWrap.appendChild(snapEl('span', '', '价格未知'))
    const policy = snapEl('select', 'height:23px;border-radius:6px;border:1px solid ' + c.line + ';background:' + c.btn + ';color:' + c.fg + ';font:11.5px/1.4 system-ui,sans-serif')
    policy.setAttribute('aria-label', '价格未知策略')
    for (const [v, label] of [['fail_closed', '拦截（fail-closed）'], ['allow', '放行'], ['ask', '询问（当前按拦截）']]) {
      const opt = snapEl('option', '', label)
      opt.value = v
      if ((g.unknownPricePolicy || 'fail_closed') === v) opt.selected = true
      policy.appendChild(opt)
    }
    policyWrap.appendChild(policy)
    grow.appendChild(policyWrap)
    grow.appendChild(snapButton('保存全局护栏', true, () => aliasPost('/xiom/routing/settings', {
      guardrails: { global: { allowPaidFallback: paidFallback, countSubscriptionAsCost: countSub,
        maxCostPerRequest: perReq.read(), maxCostPerDay: perDay.read(), unknownPricePolicy: policy.value } },
    }, '全局护栏已保存，立即生效。')))
    guard.appendChild(grow)
    guard.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-top:4px',
      '币种 ' + String(g.currency || 'CNY') + '；上限留空 = 未设。xiom/subscription 与 xiom/free 永远不落付费渠道，不受此开关影响。'))
    const layerRow = (title, keyLabel, readExisting, build) => {
      const row = snapEl('div', 'display:flex;flex-wrap:wrap;align-items:center;gap:8px;margin-top:7px')
      row.appendChild(snapEl('div', 'font:600 11.5px/1.5 system-ui,sans-serif', title))
      const keyInput = snapEl('input', 'width:130px;height:23px;padding:0 7px;border-radius:6px;border:1px solid ' + c.line +
        ';background:' + c.btn + ';color:' + c.fg + ';font:11.5px/1.4 system-ui,sans-serif;box-sizing:border-box')
      keyInput.type = 'text'
      keyInput.placeholder = keyLabel
      keyInput.setAttribute('aria-label', title + '标识')
      row.appendChild(keyInput)
      const r1 = aliasNum(c, '单次上限', null)
      const r2 = aliasNum(c, '单日上限', null)
      row.appendChild(r1.wrap)
      row.appendChild(r2.wrap)
      row.appendChild(snapButton('保存', false, () => {
        const key = keyInput.value.trim()
        if (key === '') return aliasShow('先填' + keyLabel + '。')
        aliasPost('/xiom/routing/settings', build(key, r1.read(), r2.read()), title + '护栏已保存，立即生效。')
      }))
      const existing = readExisting()
      if (existing !== '') row.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif', existing))
      return row
    }
    guard.appendChild(layerRow('每别名', '如 xiom/coding',
      () => Object.keys((st.guardrails || {}).perAlias || {}).join('、'),
      (key, a, b) => { const perAlias = {}; perAlias[key.startsWith('xiom/') ? key : 'xiom/' + key] = { maxCostPerRequest: a, maxCostPerDay: b }; return { guardrails: { perAlias } } }))
    guard.appendChild(layerRow('每密钥', '密钥标识',
      () => '已设 ' + String(Object.keys((st.guardrails || {}).perKey || {}).length) + ' 条',
      (key, a, b) => { const perKey = {}; perKey[key] = { maxCostPerRequest: a, maxCostPerDay: b }; return { guardrails: { perKey } } }))
    guard.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-top:4px',
      '三层取最严：任一层禁止付费 fallback 即禁止，金额上限取最小值。'))
    const vrow = snapEl('div', 'display:flex;align-items:center;gap:10px;margin-top:7px')
    vrow.appendChild(aliasCheck(c, '每日自动验证一次（默认关，消耗记 verify 账）', st.verify?.autoDaily === true, (v) => {
      aliasPost('/xiom/routing/settings', { verify: { autoDaily: v } }, v ? '已开启每日自动验证。' : '已关闭自动验证，只手动验证。')
    }))
    guard.appendChild(vrow)
    aliasBox.appendChild(guard)
    // 渠道风险与健康 (034/037/038/040)
    if (channels.length > 0) {
      const sec = aliasSection(c, '渠道风险与健康（' + String(channels.length) + '）')
      for (const ch of channels) {
        const box = snapEl('div', 'border-top:1px solid ' + c.line + ';padding:8px 0 4px')
        const row = snapEl('div', 'display:flex;align-items:center;gap:7px;flex-wrap:wrap')
        row.appendChild(snapEl('div', 'font:600 12.5px/1.5 system-ui,sans-serif', ch.channel))
        row.appendChild(usageChip('风险：' + ch.risk.label, ch.risk.autoEligible ? c.accent : c.danger))
        row.appendChild(usageChip('健康：' + ch.health.healthLabel, c.dim))
        row.appendChild(snapEl('div', 'flex:1'))
        row.appendChild(snapButton('验证', false, () => {
          aliasShow('正在验证 ' + ch.channel + '（四级：模型列表/最小请求/工具调用/流式，消耗记 verify 账）…')
          aliasPost('/xiom/routing/verify', { channel: ch.channel }, ch.channel + ' 验证完成。')
        }))
        if (ch.risk.canEnableAuto && !ch.risk.allowAutoOverride) {
          row.appendChild(snapButton('开启自动路由', false, () => {
            aliasCall('/xiom/routing/channel', { channel: ch.channel, allowAutoOverride: true }).then((r) => r.json())
              .then((d) => {
                if (d.needsConfirm === true) {
                  if (window.confirm(String(d.confirmText || '确认开启？')) !== true) return aliasShow('已取消开启，' + ch.channel + ' 仍默认不进自动路由。')
                  return aliasPost('/xiom/routing/channel', { channel: ch.channel, allowAutoOverride: true, confirmed: true },
                    ch.channel + ' 已开启自动路由，审计已记录。')
                }
                if (d.ok !== true) return aliasShow('操作失败：' + String(d.error || '未知错误'))
                aliasLoad('')
              })
              .catch((e) => aliasShow('操作失败：' + String(e && e.message || e)))
          }))
        } else if (ch.risk.allowAutoOverride) {
          row.appendChild(snapButton('关闭自动路由', false, () => aliasPost('/xiom/routing/channel',
            { channel: ch.channel, allowAutoOverride: false }, ch.channel + ' 已关闭自动路由，审计已记录。')))
        }
        box.appendChild(row)
        const caps = Object.values(ch.capabilities || {}).map((v) => v.label + '：' + v.statusLabel).join(' · ')
        box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.65 system-ui,sans-serif',
          ch.risk.note + '；' + ch.risk.defaultNote + '；' + ch.risk.riskCheckedLabel + '。'))
        box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.65 system-ui,sans-serif',
          '成功率 ' + ch.health.successRateLabel + ' · TTFT 中位 ' + ch.health.ttftLabel +
          ' · 最近验证 ' + ch.health.lastVerifiedLabel + '（' + ch.health.freshness.label + '）' +
          (ch.health.verifyMethod.length ? ' · 验证方式 ' + ch.health.verifyMethod.join('/') : '') + '。'))
        box.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.65 system-ui,sans-serif',
          '能力 ' + caps + '。额度余量：未知，重置时间：未知（厂商未提供，不估算）。模型 ' + String(ch.modelCount) + ' 个。'))
        sec.appendChild(box)
      }
      aliasBox.appendChild(sec)
    }
    // 审计 (036)
    const audit = aliasData.audit || []
    const asec = aliasSection(c, '审计记录（标签与自动开关变更，只读）')
    const arow = snapEl('div', 'display:flex;gap:8px;margin:4px 0')
    const download = (path, name) => () => {
      fetch(path, { credentials: 'same-origin', headers: uiHeaders() }).then((r) => r.text()).then((body) => {
        const url = URL.createObjectURL(new Blob([body], { type: 'text/plain;charset=utf-8' }))
        const link = document.createElement('a')
        link.href = url
        link.download = name
        document.body.appendChild(link)
        link.click()
        link.remove()
        setTimeout(() => URL.revokeObjectURL(url), 4000)
      }).catch((e) => aliasShow('导出失败：' + String(e && e.message || e)))
    }
    arow.appendChild(snapButton('导出 CSV', false, download('/xiom/routing/audit.csv', 'xiom-audit.csv')))
    arow.appendChild(snapButton('导出 Markdown', false, download('/xiom/routing/audit.md', 'xiom-audit.md')))
    asec.appendChild(arow)
    if (audit.length === 0) asec.appendChild(snapEl('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif', '还没有审计记录。'))
    for (const e of audit.slice(-20).reverse()) {
      asec.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.65 ui-monospace,Consolas,monospace;word-break:break-all',
        snapWhen(e.at) + ' · ' + e.channel + ' · ' + e.field + '：' + String(e.from) + ' → ' + String(e.to) + '（' + e.actor + '）'))
    }
    aliasBox.appendChild(asec)
    // 安全边界 (043)
    const secLines = aliasData.security?.lines || []
    if (secLines.length > 0) {
      const ssec = aliasSection(c, '安全边界')
      for (const line of secLines) {
        ssec.appendChild(snapEl('div', 'color:' + c.dim + ';font:11px/1.65 system-ui,sans-serif', '· ' + line))
      }
      aliasBox.appendChild(ssec)
    }
  }
  const aliasLoad = (note) => Promise.all([
    aliasCall('/xiom/routing/settings').then((r) => r.json()),
    aliasCall('/xiom/routing/channels').then((r) => r.json()),
    aliasCall('/xiom/routing/audit').then((r) => r.json()),
  ]).then(([s, ch, a]) => {
    if (s.ok !== true) { aliasData = null; return aliasShow('读取失败：' + String(s.error || '未知错误')) }
    aliasData = { settings: s.settings, channels: ch.channels || [], security: ch.security || null, audit: a.audit || [] }
    aliasShow(note === undefined ? '' : note)
  }).catch((e) => aliasShow('读取失败：' + String(e && e.message || e)))
  const aliasOpen = () => {
    if (aliasBox !== null) return aliasClose()
    if (window.__xiomClosePanels !== undefined) { try { window.__xiomClosePanels() } catch {} }
    aliasBox = snapEl('div', '')
    aliasBox.id = 'xiom-alias-panel'
    aliasBox.setAttribute('role', 'dialog')
    aliasBox.setAttribute('aria-label', '意图别名与护栏')
    aliasNote = '正在读取…'
    aliasData = null
    aliasShow()
    document.body.appendChild(aliasBox)
    document.addEventListener('keydown', aliasOnKey)
    const closeBtn = aliasBox.querySelector('button')
    if (closeBtn !== null) closeBtn.focus()
    aliasLoad()
  }
  const aliasTrigger = document.getElementById('xiom-alias')
  if (aliasTrigger !== null) aliasTrigger.addEventListener('click', (e) => { e.preventDefault(); aliasOpen() })
  new MutationObserver(() => { if (aliasBox !== null) aliasShow() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })
  window.__xiomClosePanels = () => {
    try { snapClose() } catch {}
    try { keyClose() } catch {}
    try { upClose() } catch {}
    try { checkClose() } catch {}
    try { aliasClose() } catch {}
    try { if (window.__xiomLicensePanel !== undefined) window.__xiomLicensePanel.close() } catch {}
  }
  window.__xdpool = { plugin, slots, settingsScope }
})()
