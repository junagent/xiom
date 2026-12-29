import { readFileSync, writeFileSync } from 'node:fs'

const P = 'C:/Users/16400/xiom/docs/buy/index.html'
let src = readFileSync(P, 'utf8')
const before = src.length

function must(needle, label) {
  if (!src.includes(needle)) { console.log('MISS ' + label); process.exit(1) }
}

/* ---- 1. 顶栏 nav 加「试用」 ---- */
must('<a href="#order">下单</a>', 'nav')
if (!src.includes('<a href="#trial">免费试用</a>')) {
  src = src.replace('<a href="#order">下单</a>', '<a href="#trial">免费试用</a>\n      <a href="#order">下单</a>')
}

/* ---- 2. 在 #order 之前插入试用区 ---- */
const anchor = '  <section id="order">'
must(anchor, 'order-section')
if (!src.includes('id="trial"')) {
  const trialSection = `  <section id="trial">
    <div class="wrap">
      <h2>先白用 14 天</h2>
      <p class="sub">不付钱、不用注册。填一个能联系到你的方式 + 机器指纹，当场拿到 Pro 卡密。</p>
      <div class="box">
        <p style="margin-top:0">付款渠道还没全部开通，所以这里给一条不花钱的路：<strong>14 天 Pro，功能位开 6 项</strong>（局域网共享、上游/密钥/路由链不限、账本保留 10 年、渠道预热）。到期不会自动扣费 —— 这里没有绑任何支付方式，也就没有「忘记取消」这回事。</p>
        <div class="row">
          <div class="field">
            <label>联系方式（邮箱或微信号，续费时好联系你）</label>
            <input id="tContact" type="text" placeholder="you@example.com" autocomplete="off" />
          </div>
          <div class="field">
            <label>机器指纹（必填 —— 试用绑机，防止一台机器反复领）</label>
            <input id="tMachine" type="text" placeholder="16 位十六进制，例如 2cce0248128c08d7" autocomplete="off" />
          </div>
        </div>
        <div class="hint" style="margin-bottom:12px">
          机器指纹在 XIOM 里点顶栏「免费版」胶囊就能看到，「当前状态」那一栏下面。
        </div>
        <div style="display:flex;gap:10px;flex-wrap:wrap">
          <button class="btn btn-primary" id="tGet">领取 14 天试用</button>
          <button class="btn btn-ghost" id="tCopy" style="display:none">复制卡密</button>
        </div>
        <div class="out" id="tOut"></div>
        <textarea id="tCard" readonly style="display:none;margin-top:12px;width:100%;min-height:92px;background:var(--bg-2);border:1px solid var(--line-2);border-radius:9px;color:var(--green);font-family:var(--mono);font-size:12px;padding:10px;line-height:1.5"></textarea>
        <p class="hint" style="margin-top:14px">
          拿到卡密后：打开 XIOM → 点顶栏右上角胶囊 → 粘贴 → 验证 → 激活。同一台机器再点一次会把原来那张卡还给你，不会重复发。
        </p>
      </div>
    </div>
  </section>

${anchor}`
  src = src.replace(anchor, trialSection)
}

/* ---- 3. 脚本：trial 逻辑，插在 lookup 的 addEventListener 之前 ---- */
const jsAnchor = "  document.getElementById('lookup').addEventListener('click', function () {"
must(jsAnchor, 'lookup-bind')

const trialJs = `  /* ---- 试用：不付钱直接发 14 天卡 ---- */
  function trialSay(text, cls) { say(document.getElementById('tOut'), text, cls) }

  document.getElementById('tGet').addEventListener('click', function () {
    var btn = document.getElementById('tGet')
    var card = document.getElementById('tCard')
    var contact = document.getElementById('tContact').value.trim()
    var machine = document.getElementById('tMachine').value.trim()
    if (contact === '') { trialSay('先填一个联系方式 —— 续费时要用它联系你。', 'warn'); return }
    if (machine === '') { trialSay('机器指纹必填。在 XIOM 里点顶栏胶囊就能看到。', 'warn'); return }
    btn.disabled = true
    trialSay('正在发卡…')
    card.style.display = 'none'
    fetch('../order-lookup.json', { cache: 'no-store' })
      .then(function (r) { return r.ok ? r.json() : null })
      .then(function (cfg) {
        var base = cfg && cfg.shopUrl ? String(cfg.shopUrl).replace(/\\/+$/, '') : ''
        if (base === '') {
          trialSay('售卖台地址没读到，稍后刷新再试；也可以走人工通道。', 'warn')
          btn.disabled = false
          return
        }
        return fetch(base + '/api/trial', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ contact: contact, machine: machine }),
        }).then(function (r) { return r.json() }).then(function (j) {
          if (j.ok !== true) {
            trialSay(j.error || '发卡失败，稍后重试。', 'warn')
            btn.disabled = false
            return
          }
          card.value = String(j.card || '')
          card.style.display = 'block'
          document.getElementById('tCopy').style.display = 'inline-block'
          var head = j.already === true ? '这台机器之前领过，这是原来那张卡：' : '发好了，卡密在下面：'
          trialSay(head + ' 有效期到 ' + String(j.expiresAt).slice(0, 10) + '（' + j.days + ' 天）。', 'ok')
          btn.disabled = false
        })
      })
      .catch(function (e) {
        trialSay('连不上售卖台（' + e.message + '）。稍后再试，或者去人工通道。', 'warn')
        btn.disabled = false
      })
  })

  document.getElementById('tCopy').addEventListener('click', function () {
    var t = document.getElementById('tCard')
    t.style.display = 'block'
    t.select()
    try { document.execCommand('copy') } catch (e) {}
    trialSay('卡密已复制。', 'ok')
  })

${jsAnchor}`

src = src.replace(jsAnchor, trialJs)

writeFileSync(P, src, 'utf8')
console.log('OK ' + before + ' -> ' + src.length)
