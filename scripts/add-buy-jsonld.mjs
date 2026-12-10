/* 给购买页补结构化数据（JSON-LD）。
 *
 * 为什么：介绍页和指南页都有 SoftwareApplication 的 JSON-LD，唯独购买页 —— 唯一带价格、
 * 唯一要被搜索的人点进来的那一页 —— 一条都没有。后果是搜索结果里只显示「购买 XIOM Pro」
 * 一行灰字，不显示 ¥49 起、不显示评分位、不显示 FAQ 折叠。刚把 15 个页面推给 IndexNow，
 * 爬虫来了看到的是没有价格结构的页面，等于白推。
 *
 * 两份都放进去：
 *   Product + Offer[]  → 让搜索引擎知道有四档价格、货币是 CNY、都是可购买状态
 *   FAQPage            → 让页面底部那六问有机会在结果页展开
 *
 * 事实必须与页面正文一致：价格取自 buy/index.html 的 plans 区块（49/399/699/1499），
 * 退款政策取自 FAQ 原文（7 天原路全退）。不要在这里写页面上没有的承诺 —— 结构化数据
 * 造假是会被搜索引擎惩罚的，而且那是骗买家。
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const FILE = path.join(ROOT, 'docs', 'buy', 'index.html')
let t = fs.readFileSync(FILE, 'utf8')

if (t.includes('BUY-JSONLD')) {
  console.log('SKIP: 结构化数据已存在')
  process.exit(0)
}

const SITE = 'https://junagent.github.io/xiom'
const ld = {
  '@context': 'https://schema.org',
  '@graph': [
    {
      '@type': 'Product',
      name: 'XIOM Pro',
      alternateName: 'XIOM 桌面基本地大模型路由 · Pro 授权',
      description:
        'XIOM 是 Windows 上的本地 AI 网关，把本机已登录账号与自备 API Key 汇成一个 OpenAI / Anthropic 兼容端点。' +
        'Pro 解锁团队与规模化能力：路由链条数不限、上游与并发密钥不限、局域网共享、账本长期保留、渠道预热、自动报表、优先支持。' +
        '离线卡密授权，断网可用，验签在本机完成。',
      brand: { '@type': 'Brand', name: 'XIOM' },
      image: [SITE + '/shots/main-dark.png', SITE + '/shots/selfcheck.png'],
      url: SITE + '/buy/',
      category: 'DeveloperApplication',
      offers: [
        {
          '@type': 'Offer',
          name: 'Pro 月付',
          price: '49',
          priceCurrency: 'CNY',
          availability: 'https://schema.org/InStock',
          url: SITE + '/buy/#plans',
          description: '31 天，7 项 Pro 能力，随时停。',
        },
        {
          '@type': 'Offer',
          name: 'Pro 年付',
          price: '399',
          priceCurrency: 'CNY',
          availability: 'https://schema.org/InStock',
          url: SITE + '/buy/#plans',
          description: '366 天，折合 33 元/月，多数人买这个。',
        },
        {
          '@type': 'Offer',
          name: 'Pro 买断',
          price: '699',
          priceCurrency: 'CNY',
          availability: 'https://schema.org/InStock',
          url: SITE + '/buy/#plans',
          description: '终身授权，一次性，含 12 个月更新。',
        },
        {
          '@type': 'Offer',
          name: '团队版',
          price: '1499',
          priceCurrency: 'CNY',
          availability: 'https://schema.org/InStock',
          url: SITE + '/buy/#plans',
          description: '366 天，5 个席位，每台机器各自一张卡，可绑定指定机器。',
        },
      ],
    },
    {
      '@type': 'FAQPage',
      mainEntity: [
        {
          '@type': 'Question',
          name: '买了之后换电脑怎么办？',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '不绑机的卡直接在新机器上粘一次就能用，同一张卡自己的几台机器都能用。绑了机器指纹的卡需要改绑，每个档位每年可免费改绑 2 次。',
          },
        },
        {
          '@type': 'Question',
          name: '断网了还能用吗？会连你们的服务器吗？',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '能。卡密是 Ed25519 签名的字符串，程序里只有公钥，验签全部在本机完成。不联网、不上报、不采集机器信息，也没有可以被关停的授权服务器。',
          },
        },
        {
          '@type': 'Question',
          name: '卡密丢了或者重装了系统？',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '用订单号加下单时留的联系方式在购买页「找回卡密」里取回。授权文件在 %APPDATA%\\XIOM\\xiom\\license.key，备份这个文件也可以。',
          },
        },
        {
          '@type': 'Question',
          name: '不满意能退吗？',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '7 天内原路全额退款，不需要理由，附订单号即可。买错档位也可以直接补差价换。',
          },
        },
        {
          '@type': 'Question',
          name: '免费版和 Pro 差在哪？',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '免费版功能完整、不限期：1 条路由链、3 个上游、3 个并发密钥、30 天账本。Pro 只放宽规模上限，并加上局域网共享、渠道预热、自动报表与优先支持。',
          },
        },
        {
          '@type': 'Question',
          name: '这个软件和上游厂商是什么关系？',
          acceptedAnswer: {
            '@type': 'Answer',
            text: '没有关系。XIOM 是独立软件，不在任何上游项目的官方发行渠道里。账号与 API Key 由使用者自己提供。',
          },
        },
      ],
    },
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'XIOM', item: SITE + '/' },
        { '@type': 'ListItem', position: 2, name: '购买 Pro', item: SITE + '/buy/' },
      ],
    },
  ],
}

const block =
  '<!-- BUY-JSONLD: 价格与 FAQ 的结构化数据，让搜索结果能显示档位而不是一行灰字 -->\n' +
  '<script type="application/ld+json">\n' +
  JSON.stringify(ld, null, 2) +
  '\n</script>\n'

const anchor = '<meta property="og:image" content="https://junagent.github.io/xiom/shots/main-dark.png" />'
const at = t.indexOf(anchor)
if (at < 0) {
  console.error('MISS: 找不到 og:image 锚点')
  process.exit(1)
}
const insertAt = at + anchor.length
const eol = t.includes('\r\n') ? '\r\n' : '\n'
t = t.slice(0, insertAt) + eol + block.split('\n').join(eol) + t.slice(insertAt)
fs.writeFileSync(FILE, t)
console.log('OK: 购买页 ' + t.length + ' 字符')
