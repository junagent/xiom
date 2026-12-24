#!/usr/bin/env node
/**
 * 打包前闸门：上游 bundle 里不能留下交流群 / 点 Star / 侧栏入口 / 侧栏品牌块。
 *
 * 这些入口来自 node_modules/dsh-xdpool/lib/client.js，由 predist 里那批 patch 脚本移除。
 * 从前它们是「构建时顺手删掉」，一旦有人绕过 predist 直接跑 electron-builder（或者某个
 * patch 因为路径写死而静默失败），装好的 exe 里就又会冒出「点 Star」「交流群」和一个多余
 * 的 XIOM 品牌块 —— 开发模式完全看不出来。
 *
 * 这里在打包前把它们当成硬条件检查：命中任何一条就退出码 1，构建直接失败。
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const LIB = join(ROOT, 'node_modules', 'dsh-xdpool', 'lib')
const CLIENT = join(LIB, 'client.js')

if (!existsSync(CLIENT)) {
  console.error('[clean-check] client.js not found — run npm install first')
  process.exit(1)
}

const src = readFileSync(CLIENT, 'utf8')
const problems = []
const must = [
  ['交流群', /交流群/u],
  ['点 Star', /点\s*Star|shell\.star\b/u],
  ['侧栏入口', /侧栏入口|row\.sidebarRow/u],
  ['侧栏品牌块', /className: "rail-brand"|const brand = \(/u],
  ['群二维码常量', /COMMUNITY_QR_(WECHAT|QQ)/u],
  ['群弹窗', /data-pop-trigger": "group"|pop !== "group"/u],
]
for (const [name, re] of must) if (re.test(src)) problems.push(name)

/* 二维码图片也要真的不在包里。 */
try {
  for (const name of readdirSync(join(ROOT, 'node_modules', 'dsh-xdpool', 'assets'))) {
    if (/^community-qr-.*\.(jpe?g|png|webp|svg)$/iu.test(name)) problems.push('二维码图片 ' + name)
  }
} catch { /* 没有 assets 目录就是干净的 */ }

if (problems.length > 0) {
  console.error('[clean-check] 打包会带上这些本该移除的入口：' + problems.join('、'))
  console.error('[clean-check] 先跑 npm run strip（predist 会自动跑），再打包。')
  process.exit(1)
}
console.log('[clean-check] ok: 无交流群 / Star / 侧栏入口 / 侧栏品牌块')
