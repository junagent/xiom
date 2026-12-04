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
      endpoint: origin, key: st.key, error: st.error ?? real.error ?? '',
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

  window.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input.url
    const response = await rawFetch(input, init)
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
  window.__xdpool = { plugin, slots, settingsScope }
})()
