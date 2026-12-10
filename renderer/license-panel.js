/* XIOM 授权面板（G 段）
 * ---------------------------------------------------------------------------
 * 顶栏那枚胶囊点开就是这里。它做四件事：
 *   1) 说清当前是什么版 —— 免费版 / Pro（哪个档、还剩几天、是否绑本机）；
 *   2) 粘贴卡密激活：先「验证」再看结果，验过才落盘；
 *   3) 显示 Pro 解锁了哪几位能力，以及免费版仍能做什么（不吓人、不制造缺失感）；
 *   4) 购买入口 —— 四个档位的价格与下单方式。
 *
 * 自带 el / colors / btn 等小助手，不依赖 app.js 的加载顺序；只读 meta 里的 ui token。
 * 它通过 window.__xiomLicensePanel 挂出去，顶栏胶囊 #xiom-lic 点开就是它。
 */
(function () {
  const el = (tag, css, text) => { const n = document.createElement(tag); if (css) n.style.cssText = css; if (text !== undefined) n.textContent = text; return n }
  const light = () => document.documentElement.dataset.xiomTheme === 'light'
  const colors = () => (light()
    ? { bg: '#F9FBF7', fg: '#2D3A25', dim: '#6C7B5F', line: '#DDE7D3', chip: '#EFF4E7', btn: '#FFFFFF', accent: '#416D08', danger: '#A3231B' }
    : { bg: '#0B100F', fg: '#E6E8EC', dim: '#8B939D', line: 'rgba(255,255,255,.10)', chip: '#141B19', btn: '#111716', accent: '#5FD39A', danger: '#FF8A80' })
  const token = () => (document.querySelector('meta[name="xiom-ui-token"]')?.content ?? '')
  const headers = () => ({ 'x-xiom-ui': token() })
  const call = (body) => fetch('/xiom/license', body === undefined
    ? { method: 'GET', credentials: 'same-origin', headers: headers() }
    : { method: 'POST', credentials: 'same-origin', headers: Object.assign({ 'content-type': 'application/json' }, headers()), body: JSON.stringify(body) })

  let box = null
  let data = null
  let note = ''
  let draft = ''
  let trialContact = ''
  let busy = false

  const onKey = (e) => { if (e.key === 'Escape') close() }
  const close = () => { if (box !== null) { box.remove(); box = null; document.removeEventListener('keydown', onKey) } }

  const btn = (label, primary, onClick, disabled) => {
    const c = colors()
    const b = el('button', 'cursor:' + (disabled === true ? 'not-allowed' : 'pointer') + ';border-radius:7px;padding:3px 9px;font:11.5px/1.5 system-ui,sans-serif;' +
      (primary
        ? 'border:1px solid ' + c.accent + ';background:' + c.accent + ';color:' + (light() ? '#F9FBF7' : '#04140C') + ';font-weight:600'
        : 'border:1px solid ' + c.line + ';background:' + c.btn + ';color:' + c.fg) +
      (disabled === true ? ';opacity:.5' : ''), label)
    b.type = 'button'
    if (disabled !== true) b.addEventListener('click', onClick)
    return b
  }

  const copyText = (text) => {
    try {
      if (navigator.clipboard !== undefined) { void navigator.clipboard.writeText(text); return true }
    } catch {}
    try {
      const ta = document.createElement('textarea')
      ta.value = text
      ta.style.cssText = 'position:fixed;left:-9999px'
      document.body.appendChild(ta)
      ta.select()
      const ok = document.execCommand('copy')
      ta.remove()
      return ok
    } catch { return false }
  }

  const reasonText = (reason) => ({
    ok: '授权有效',
    'no-license': '还没有授权：当前是免费版',
    empty: '卡密是空的',
    malformed: '这串不像卡密（应为「内容.签名」两段）',
    'bad-public-key': '内置公钥异常 —— 装的是不是被改过的版本？',
    'bad-signature': '验签失败：这串卡密被改过，或者不是本产品的卡',
    'bad-payload': '卡密内容读不出来',
    version: '卡密版本与当前程序不匹配，请升级 XIOM',
    product: '这张卡属于别的产品',
    'no-expiry': '卡密里没有有效期',
    'not-yet-valid': '卡密还没到生效时间',
    expired: '这张卡已经过期了',
    'machine-mismatch': '这张卡绑的是另一台机器',
    'write-failed': '写不进授权文件（检查目录权限）',
    'read-failed': '读授权文件出错',
  }[String(reason ?? '')] ?? String(reason ?? '未知原因'))

  const money = (n) => '¥' + String(n)

  const render = () => {
    if (box === null) return
    const c = colors()
    box.innerHTML = ''
    box.style.cssText = 'position:fixed;top:calc(var(--xiom-caption) + 10px);right:14px;z-index:2147482000;' +
      'width:470px;max-width:calc(100vw - 28px);max-height:calc(100vh - var(--xiom-caption) - 64px);overflow:auto;' +
      'border:1px solid ' + c.line + ';border-radius:12px;padding:13px 14px 11px;background:' + c.bg + ';color:' + c.fg + ';' +
      'font:12.5px/1.5 system-ui,sans-serif;box-shadow:0 22px 54px rgba(0,0,0,.5);-webkit-app-region:no-drag'

    const head = el('div', 'display:flex;align-items:center;gap:8px')
    head.appendChild(el('div', 'font:600 13px/1.4 system-ui,sans-serif', '授权'))
    const d = data ?? {}
    const isPro = d.ok === true
    head.appendChild(el('div', 'border-radius:999px;padding:0 7px;border:1px solid ' + (isPro ? c.accent : c.line) + ';background:' + c.chip +
      ';color:' + (isPro ? c.accent : c.dim) + ';font:10.5px/1.7 system-ui,sans-serif', isPro ? String(d.planLabel ?? 'Pro') : '免费版'))
    head.appendChild(el('div', 'flex:1'))
    head.appendChild(btn('刷新', false, () => load('正在刷新…')))
    const x = el('button', 'cursor:pointer;border:0;background:none;font-size:16px;line-height:1;padding:0 2px;color:' + c.dim, '×')
    x.type = 'button'
    x.setAttribute('aria-label', '关闭授权面板')
    x.addEventListener('click', close)
    head.appendChild(x)
    box.appendChild(head)

    box.appendChild(el('div', 'color:' + c.dim + ';font:11.5px/1.6 system-ui,sans-serif;margin:3px 0 9px',
      '免费版是完整可用的软件：渠道、上游、密钥、账本、体检、快照全都在。Pro 只多开团队 / 规模化那几位，一台机器给一个组用、不限上游和密钥、账本留更久。'))

    if (note !== '') {
      box.appendChild(el('div', 'border-radius:8px;padding:7px 9px;margin-bottom:9px;border:1px solid ' + c.line +
        ';background:' + c.chip + ';color:' + c.fg + ';font:12px/1.55 system-ui,sans-serif;word-break:break-word', note))
    }

    // ---- 当前状态 ----
    const now = el('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
    now.appendChild(el('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '当前状态'))
    now.appendChild(el('div', 'color:' + (isPro ? c.accent : c.dim) + ';font:11.5px/1.6 system-ui,sans-serif;margin-top:2px',
      reasonText(d.reason)))
    if (isPro) {
      const rows = []
      if (d.id) rows.push('卡号 ' + String(d.id))
      if (d.order) rows.push('订单 ' + String(d.order))
      if (d.email) rows.push('邮箱 ' + String(d.email))
      if (d.lifetime) rows.push('终身授权' + (d.updatesUntil ? '，更新至 ' + String(d.updatesUntil).slice(0, 10) : ''))
      else if (d.expiresAt) rows.push('有效期至 ' + String(d.expiresAt).slice(0, 10) + (d.daysLeft > 0 ? '（还有 ' + String(d.daysLeft) + ' 天）' : '（已到期）'))
      rows.push(d.machineLocked ? '绑定本机' : '不绑机：换机器也能用')
      for (const r of rows) now.appendChild(el('div', 'color:' + c.dim + ';font:11px/1.6 ui-monospace,Consolas,monospace;word-break:break-all', r))
    }
    now.appendChild(el('div', 'color:' + c.dim + ';font:10.5px/1.6 ui-monospace,Consolas,monospace;word-break:break-all;margin-top:3px',
      '本机指纹 ' + String(d.machineId ?? '')))
    box.appendChild(now)

    // EXPIRY-BANNER ---- 快到期时在软件里直接提醒。这是真提醒：不依赖邮件或微信，
    // 打开面板就看见；文案里也从没承诺过会往外发消息。
    if (isPro && !d.lifetime) {
      const left = Number(d.daysLeft) || 0
      if (left > 0 && left <= 7) {
        const rush = left <= 3
        const w = el('div', 'border-radius:9px;padding:8px 10px;margin:8px 0 0;border:1px solid ' + (rush ? c.danger : c.line) +
          ';background:' + c.chip + ';color:' + c.fg + ';font:11.5px/1.6 system-ui,sans-serif')
        w.appendChild(el('div', 'font:600 11.5px/1.6 system-ui,sans-serif;color:' + (rush ? c.danger : c.accent),
          rush ? ('还有 ' + left + ' 天就到期了') : ('还有 ' + left + ' 天到期')))
        w.appendChild(el('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-top:2px',
          '到期不扣费，只退回免费版上限：局域网共享、不限上游/密钥/链、10 年账本会关掉。现在续一张，天数接着走。'))
        const br = el('div', 'display:flex;gap:7px;margin-top:6px')
        br.appendChild(btn('去续费', true, () => {
          try { window.open('https://junagent.github.io/xiom/buy/', '_blank') } catch (e) { /* 主进程 openExternal 兜 */ }
        }))
        w.appendChild(br)
        box.appendChild(w)
      }
    }

    // ---- 已解锁 / 未解锁 ----
    const feats = Array.isArray(d.features) ? d.features : []
    const labels = d.featureLabels ?? {}
    const all = Object.keys(labels)
    const featBox = el('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
    featBox.appendChild(el('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '能力清单'))
    for (const f of all) {
      const on = feats.indexOf(f) !== -1
      const r = el('div', 'display:flex;gap:7px;align-items:flex-start;padding:2px 0')
      r.appendChild(el('div', 'flex:none;margin-top:5px;width:7px;height:7px;border-radius:999px;background:' + (on ? c.accent : c.line)))
      r.appendChild(el('div', 'font:11.5px/1.6 system-ui,sans-serif;color:' + (on ? c.fg : c.dim), String(labels[f] ?? f)))
      featBox.appendChild(r)
    }
    box.appendChild(featBox)

    // ---- 额度：把「免费版到哪儿为止」摆成具体的数字 ----
    /* 数字全部来自后端 licenseBody().limits（0 = 不限），面板不自己推规则 —— 否则后端
       改上限、面板还写着旧数字，用户会以为自己在看授权状态，其实在看过期文案。 */
    const limits = d.limits ?? {}
    const rowsOf = [
      { key: 'chains', name: '路由链条数', free: '1 条' },
      { key: 'upstreams', name: '自建上游数', free: '3 个' },
      { key: 'keys', name: '附加密钥数', free: '3 条' },
      { key: 'ledgerDays', name: '账本保留窗口', free: '30 天' },
    ]
    const limBox = el('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
    limBox.appendChild(el('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '额度'))
    for (const row of rowsOf) {
      const cap = Number(limits[row.key])
      const unlimited = !Number.isFinite(cap) || cap <= 0
      const line = el('div', 'display:flex;gap:8px;align-items:baseline;padding:2px 0')
      line.appendChild(el('div', 'flex:none;min-width:88px;font:11.5px/1.6 system-ui,sans-serif;color:' + c.dim, row.name))
      line.appendChild(el('div', 'font:600 11.5px/1.6 system-ui,sans-serif;color:' + (unlimited ? c.accent : c.fg),
        unlimited ? '不限' : String(cap) + (row.key === 'ledgerDays' ? ' 天' : ' 条')))
      if (!unlimited) line.appendChild(el('div', 'color:' + c.dim + ';font:10.5px/1.6 system-ui,sans-serif', '免费版 ' + row.free))
      else if (row.key === 'ledgerDays') line.appendChild(el('div', 'color:' + c.dim + ';font:10.5px/1.6 system-ui,sans-serif', '每天自动存一份报表到 reports/'))
      limBox.appendChild(line)
    }
    /* 预热：能跑才给按钮；不能跑就说清这是 Pro 的活，而不是画个灰按钮让人点不动。 */
    const warm = d.poolWarm ?? null
    if (limits.poolWarm === true) {
      const when = Number(warm?.at) > 0 ? new Date(Number(warm.at)).toLocaleString('zh-CN') : '还没跑过'
      limBox.appendChild(el('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-top:4px',
        '渠道预热：' + String(warm?.note ?? '未运行') + '（' + when + '）'))
      const wrow = el('div', 'display:flex;gap:7px;margin-top:5px')
      wrow.appendChild(btn('现在预热一次', false, () => warmNow(), busy))
      limBox.appendChild(wrow)
    } else {
      limBox.appendChild(el('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin-top:4px',
        '渠道预热：属于 Pro（启动即测活、每 30 分钟补一次，把过期 / 没余额的渠道提前标死）'))
    }
    box.appendChild(limBox)

    // ---- 激活 ----
    const act = el('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
    act.appendChild(el('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '粘贴卡密激活'))
    act.appendChild(el('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin:2px 0 5px',
      '买到的是一串字符（形如 eyJ… . 签名）。粘贴进来点「验证」可以先看能不能用在这台机器上，再点「激活」写入。'))
    const input = el('textarea', 'width:100%;box-sizing:border-box;height:64px;resize:vertical;padding:6px 7px;border-radius:7px;border:1px solid ' + c.line +
      ';background:' + c.btn + ';color:' + c.fg + ';font:11px/1.5 ui-monospace,Consolas,monospace;word-break:break-all')
    input.value = draft
    input.placeholder = '把卡密整串粘在这里'
    input.addEventListener('input', () => { draft = input.value })
    act.appendChild(input)
    const row = el('div', 'display:flex;gap:7px;margin-top:6px')
    row.appendChild(btn('验证', false, () => verify(), busy || draft.trim() === ''))
    row.appendChild(btn('激活', true, () => activate(), busy || draft.trim() === ''))
    if (isPro) row.appendChild(btn('注销本机授权', false, () => deactivate()))
    act.appendChild(row)
    box.appendChild(act)

    // ---- 先白用 14 天（只在非 Pro 时给）----
    if (!isPro) {
      const t = el('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
      t.appendChild(el('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '先白用 14 天'))
      t.appendChild(el('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif;margin:2px 0 6px',
        '不花钱、不绑支付方式、到期不扣费。开 6 项 Pro 能力（只差「优先支持」），同一台机器只能领一次。'))
      const ti = el('input', 'width:100%;box-sizing:border-box;padding:6px 7px;border-radius:7px;border:1px solid ' + c.line +
        ';background:' + c.btn + ';color:' + c.fg + ';font:11.5px/1.5 system-ui,sans-serif')
      ti.value = trialContact
      ti.placeholder = '邮箱或微信号（续费时好联系你）'
      ti.addEventListener('input', () => { trialContact = ti.value })
      t.appendChild(ti)
      const tr = el('div', 'display:flex;gap:7px;margin-top:6px;align-items:center')
      tr.appendChild(btn('领取 14 天试用', true, () => claimTrial(), busy))
      tr.appendChild(el('div', 'color:' + c.dim + ';font:10.5px/1.6 system-ui,sans-serif;flex:1',
        '领到即生效，不用复制卡密。'))
      t.appendChild(tr)
      box.appendChild(t)
    }

    // ---- 购买 ----
    const offers = Array.isArray(d.offers) ? d.offers : []
    if (offers.length > 0) {
      const buy = el('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 4px')
      buy.appendChild(el('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '购买'))
      for (const o of offers) {
        const r = el('div', 'display:flex;align-items:center;gap:8px;padding:4px 0')
        r.appendChild(el('div', 'font:12px/1.5 system-ui,sans-serif;min-width:76px', String(o.label)))
        r.appendChild(el('div', 'font:600 12px/1.5 system-ui,sans-serif;color:' + (o.best === true ? c.accent : c.fg), money(o.price)))
        r.appendChild(el('div', 'color:' + c.dim + ';font:10.5px/1.6 system-ui,sans-serif;flex:1', '／' + String(o.unit) + ' · ' + String(o.note)))
        buy.appendChild(r)
      }
      const go = el('div', 'display:flex;gap:7px;align-items:center;margin-top:7px')
      go.appendChild(btn('打开购买页', true, () => {
        try { window.open('https://junagent.github.io/xiom/buy/', '_blank') } catch (e) { /* 由主进程 openExternal 兜 */ }
      }))
      go.appendChild(el('div', 'color:' + c.dim + ';font:10.5px/1.6 system-ui,sans-serif;flex:1',
        '自助下单、找回卡密都在那一页。付款后把卡密粘贴到上面即可。'))
      buy.appendChild(go)
      box.appendChild(buy)
    }

    // ---- 触发的闸门记录：让用户知道刚才那一下为什么没成 ----
    const gates = Array.isArray(d.gateNotes) ? d.gateNotes : []
    if (gates.length > 0) {
      const g = el('div', 'border-top:1px solid ' + c.line + ';padding:9px 0 2px')
      g.appendChild(el('div', 'font:600 12.5px/1.5 system-ui,sans-serif', '最近被 Pro 挡住的操作'))
      for (const n of gates.slice(-4)) {
        g.appendChild(el('div', 'color:' + c.dim + ';font:11px/1.6 system-ui,sans-serif',
          '· ' + String(n.what ?? '') + (n.feature !== undefined ? '（' + String(labels[n.feature] ?? n.feature) + '）' : '')))
      }
      g.appendChild(el('div', 'color:' + c.dim + ';font:10.5px/1.6 system-ui,sans-serif;margin-top:3px',
        '这些开关在免费版里不会弄坏任何东西 —— 它们只是没被打开。'))
      box.appendChild(g)
    }

    if (d.file !== null && d.file !== undefined) {
      box.appendChild(el('div', 'border-top:1px solid ' + c.line + ';margin-top:6px;padding-top:7px;color:' + c.dim +
        ';font:10.5px/1.6 ui-monospace,Consolas,monospace;word-break:break-all', String(d.file)))
    }
  }

  const load = (text) => {
    if (text !== undefined) { note = text; render() }
    call().then((r) => r.json())
      .then((d) => { data = d; note = ''; render(); syncChip() })
      .catch((e) => { note = '读取授权失败：' + String((e && e.message) || e); render() })
  }

  const verify = () => {
    if (busy || draft.trim() === '') return
    busy = true
    note = '正在验证…'
    render()
    call({ action: 'verify', token: draft }).then((r) => r.json()).then((d) => {
      busy = false
      note = d.ok === true
        ? ('这张卡可用：' + String(d.planLabel ?? '') + (d.lifetime ? '，终身授权' : (d.daysLeft > 0 ? '，还有 ' + String(d.daysLeft) + ' 天' : '')) + '。点「激活」写入本机。')
        : ('这张卡不能用：' + reasonText(d.reason))
      render()
    }).catch((e) => { busy = false; note = '验证失败：' + String((e && e.message) || e); render() })
  }

  const activate = () => {
    if (busy || draft.trim() === '') return
    busy = true
    note = '正在激活…'
    render()
    call({ action: 'activate', token: draft }).then((r) => r.json()).then((d) => {
      busy = false
      data = d
      if (d.ok === true) {
        note = '已激活：' + String(d.planLabel ?? 'Pro') + (d.lifetime ? '，终身授权' : (d.expiresAt ? '，有效期至 ' + String(d.expiresAt).slice(0, 10) : '')) + '。'
        draft = ''
        /* app.js 缓了一份「能建几条链」，激活后必须让它重新问一次 —— 否则刚买的人还要重启
           才能建第 2 条链，那是最伤人的一种「买了没用」。 */
        try { window.__xiomChainCapChanged?.() } catch {}
      } else note = '激活失败：' + reasonText(d.reason)
      render()
      syncChip()
    }).catch((e) => { busy = false; note = '激活失败：' + String((e && e.message) || e); render() })
  }

  /* 手动预热：只有拿到 pool-warm 的授权才有这个按钮；后端也会再挡一次（402）。
     这里不等它跑完就刷新 —— 预热是背景活，界面先显示「正在预热」，结果由下次读取带回来。 */
  /* 领试用：填个联系方式就行，卡由售卖台签、面板就地激活。
   * 失败只改提示文字 —— 试用领不到不该让人以为整个软件坏了。 */
  const claimTrial = () => {
    if (busy) return
    const who = trialContact.trim()
    if (who === '') { note = '先填一个邮箱或微信号，续费时好联系你'; render(); return }
    busy = true
    note = '正在领试用卡…'
    render()
    call({ action: 'trial', contact: who })
      .then((r) => r.json())
      .then((d) => {
        busy = false
        if (d.ok === true) {
          data = { ...(data ?? {}), ...d }
          const days = Number(d.days) || 0
          const until = String(d.expiresAt ?? '').slice(0, 10)
          note = (d.already === true ? '这台机器之前领过，已用原来那张卡激活。' : '试用已开通。')
            + (days > 0 ? '有效期 ' + days + ' 天' : '') + (until !== '' ? '（到 ' + until + '）' : '')
          syncChip()
        } else {
          data = { ...(data ?? {}), ...d }
          note = String(d.error ?? '领取失败，稍后再试')
        }
        render()
      })
      .catch((e) => { busy = false; note = '领取失败：' + String((e && e.message) || e); render() })
  }

  const warmNow = () => {
    if (busy) return
    busy = true
    note = '正在预热渠道…（后台跑，几十秒后回来看结果）'
    render()
    fetch('/xiom/warm', { method: 'POST', credentials: 'same-origin', headers: headers() })
      .then((r) => r.json())
      .then((d) => {
        busy = false
        data = { ...(data ?? {}), poolWarm: d.poolWarm ?? data?.poolWarm ?? null }
        note = d.needPro === true
          ? '渠道预热属于 Pro。'
          : ('预热完成：' + String(d?.poolWarm?.note ?? '已提交'))
        render()
      })
      .catch((e) => { busy = false; note = '预热失败：' + String((e && e.message) || e); render() })
  }

  const deactivate = () => {
    if (window.confirm('注销本机的授权文件？之后回到免费版，已解锁的 Pro 开关会关掉，其他功能不受影响。') !== true) return
    busy = true
    note = '正在注销…'
    render()
    call({ action: 'deactivate' }).then((r) => r.json()).then((d) => {
      busy = false
      data = d
      note = '已注销，现在是免费版。想恢复就把原来的卡密再粘一次。'
      try { window.__xiomChainCapChanged?.() } catch {}
      render()
      syncChip()
    }).catch((e) => { busy = false; note = '注销失败：' + String((e && e.message) || e); render() })
  }

  /* 顶栏胶囊：免费版写「免费版」，Pro 写剩余天数（不足 14 天变警示色）。 */
  const syncChip = () => {
    const chip = document.getElementById('xiom-lic')
    if (chip === null) return
    const d = data
    if (d === null || d.ok !== true) {
      chip.textContent = '免费版'
      chip.className = ''
      chip.title = '免费版：现有功能全部可用。点这里看 Pro 多了什么'
      return
    }
    const days = Number(d.daysLeft) || 0
    // 试用档位别写成「Pro」—— 否则试用用户会以为自己白拿了永久 Pro，到期那天才是真掉预期。
    const trial = d.plan === 'trial'
    const head = trial ? '试用' : 'Pro'
    chip.textContent = d.lifetime ? 'Pro · 终身' : (days > 0 ? (head + ' · 还有 ' + days + ' 天') : (head + ' 已到期'))
    chip.className = (d.lifetime || days > 14) && !trial ? 'pro' : ''
    chip.title = String(d.planLabel ?? 'Pro') + (d.lifetime ? '，终身授权' + (d.updatesUntil ? '，更新至 ' + String(d.updatesUntil).slice(0, 10) : '') : (d.expiresAt ? '，有效期至 ' + String(d.expiresAt).slice(0, 10) : '')) + (trial ? '。到期后自动退回免费版，不会扣费' : '') + (!d.lifetime && days <= 7 ? '。快到期了，点开看续费' : '') + '。点这里管理授权'
  }

  const open = () => {
    if (box !== null) return close()
    if (window.__xiomClosePanels !== undefined) { try { window.__xiomClosePanels() } catch {} }
    box = el('div', '')
    box.id = 'xiom-lic-panel'
    note = '正在读取…'
    data = null
    render()
    document.body.appendChild(box)
    document.addEventListener('keydown', onKey)
    load('')
  }

  window.__xiomLicensePanel = { open, close, syncChip, refresh: () => load('') }
  const trigger = document.getElementById('xiom-lic')
  if (trigger !== null) {
    trigger.addEventListener('click', (e) => { e.preventDefault(); open() })
    // 启动时静默拉一次，让胶囊显示真实档位（不打开面板）。
    call().then((r) => r.json()).then((d) => { data = d; syncChip() }).catch(() => {})
  }
  new MutationObserver(() => { if (box !== null) render() }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-xiom-theme'] })
})()
