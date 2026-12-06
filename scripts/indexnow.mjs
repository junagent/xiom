/* 把所有页面主动推给搜索引擎（IndexNow 协议，Bing / Yandex / Seznam / Naver 共用）。
 *
 * 为什么需要这个：站点 15 个页面全是静态文件，没有外链、没有 sitemap 提交、
 * 没人搜过它。等着爬虫自己发现 = 等一个不会来的东西。
 * IndexNow 是唯一不需要账号、不需要验证、直接 POST 就能通知的索引通道。
 *
 * 用法：node scripts/indexnow.mjs [--dry]
 * key 文件必须已放在 docs/ 根（跟页面同目录），否则会被判定 keyLocation 不合法。
 */
import fs from 'node:fs'
import path from 'node:path'

const ROOT = path.resolve(import.meta.dirname, '..')
const DOCS = path.join(ROOT, 'docs')
const HOST = 'junagent.github.io'
const PREFIX = '/xiom'

/* key 文件名就是 key 本身：IndexNow 要求 <key>.txt 且内容等于 key。 */
function findKey() {
  for (const f of fs.readdirSync(DOCS)) {
    if (!/^[0-9a-f]{32}\.txt$/i.test(f)) continue
    const key = f.replace(/\.txt$/i, '')
    const body = fs.readFileSync(path.join(DOCS, f), 'utf8').trim()
    if (body === key) return key
  }
  return ''
}

/* 从 sitemap 拿全部 URL，避免「又漏了哪个新页面」。 */
function urls() {
  const sm = fs.readFileSync(path.join(DOCS, 'sitemap.xml'), 'utf8')
  return [...sm.matchAll(/<loc>([^<]+)<\/loc>/g)].map((m) => m[1].trim())
}

const key = findKey()
if (key === '') {
  console.error('没找到合法的 IndexNow key 文件（docs/<32位hex>.txt，内容等于文件名）')
  process.exit(1)
}
const list = urls()
console.log('key = ' + key)
console.log('urls = ' + list.length)

if (process.argv.includes('--dry')) {
  for (const u of list) console.log('  ' + u)
  process.exit(0)
}

const body = {
  host: HOST,
  key,
  keyLocation: 'https://' + HOST + PREFIX + '/' + key + '.txt',
  urlList: list,
}

/* 多个端点各推一次：任一家接受即算通知到，全失败才算失败。 */
const ENDPOINTS = [
  'https://api.indexnow.org/indexnow',
  'https://www.bing.com/indexnow',
  'https://yandex.com/indexnow',
  'https://search.seznam.cz/indexnow',
]
let ok = 0
for (const ep of ENDPOINTS) {
  try {
    const r = await fetch(ep, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(20000),
    })
    const txt = (await r.text()).slice(0, 180).replace(/\s+/g, ' ')
    console.log((r.ok ? '[ok] ' : '[!] ') + ep + ' -> ' + r.status + (txt ? ' ' + txt : ''))
    if (r.ok) ok += 1
  } catch (e) {
    console.log('[!] ' + ep + ' -> ' + String(e?.message ?? e))
  }
}
console.log(ok > 0 ? ('已提交 ' + list.length + ' 个 URL，' + ok + '/' + ENDPOINTS.length + ' 个端点接受') : '全部端点都没接受')
process.exit(ok > 0 ? 0 : 1)