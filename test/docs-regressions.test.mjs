import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DOCS = join(ROOT, 'docs')
const GUIDE_ROOT = join(DOCS, 'guide')
const packageJson = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

function guidePages() {
  return [
    join(GUIDE_ROOT, 'index.html'),
    ...readdirSync(GUIDE_ROOT, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(GUIDE_ROOT, entry.name, 'index.html'))
  ]
}

function localTarget(fromFile, href) {
  if (/^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu.test(href)) return null
  const pathPart = href.split(/[?#]/u, 1)[0]
  if (!pathPart) return null
  const target = resolve(dirname(fromFile), pathPart)
  if (existsSync(target) && statSync(target).isDirectory()) return join(target, 'index.html')
  return target
}

function linksIn(html) {
  return [...html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>/giu)].map((match) => match[1])
}

function labelledLinks(html, label) {
  const links = []
  for (const match of html.matchAll(/<a\b[^>]*\bhref="([^"]+)"[^>]*>([\s\S]*?)<\/a>/giu)) {
    const text = match[2].replace(/<[^>]+>/gu, '').replace(/\s+/gu, '').trim()
    if (text === label) links.push(match[1])
  }
  return links
}

test('所有 guide 页面链接可解析，且介绍/指南导航指向正确首页', () => {
  const failures = []
  for (const file of guidePages()) {
    const html = readFileSync(file, 'utf8')
    for (const href of linksIn(html)) {
      const target = localTarget(file, href)
      if (target && !existsSync(target)) failures.push(`${file}: ${href} -> ${target}`)
    }

    const isGuideIndex = file === join(GUIDE_ROOT, 'index.html')
    const expectedIntro = isGuideIndex ? '../index.html' : '../../index.html'
    const expectedGuide = isGuideIndex ? './' : '../'
    assert.deepEqual(labelledLinks(html, '介绍'), [expectedIntro, expectedIntro], `${file} 的介绍链接层级错误`)
    assert.deepEqual(labelledLinks(html, '指南'), [expectedGuide, expectedGuide], `${file} 的指南链接层级错误`)
  }
  assert.deepEqual(failures, [], '存在无法解析的本地文档链接')
})

test('文档首页 JSON-LD softwareVersion 与 package.json 一致', () => {
  const html = readFileSync(join(DOCS, 'index.html'), 'utf8')
  const match = html.match(/<script\s+type="application\/ld\+json">([\s\S]*?)<\/script>/iu)
  assert.ok(match, 'docs/index.html 缺少 JSON-LD')
  const jsonLd = JSON.parse(match[1])
  assert.equal(jsonLd.softwareVersion, packageJson.version)
})
