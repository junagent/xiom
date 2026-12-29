import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import vm from 'node:vm'

const source = readFileSync(join(import.meta.dirname, '..', 'main.mjs'), 'utf8')
const renderer = readFileSync(join(import.meta.dirname, '..', 'renderer', 'app.js'), 'utf8')

function handlerFor(path) {
  const marker = `path: '${path}'`
  const start = source.indexOf(marker)
  assert.notEqual(start, -1, `route ${path} must be registered`)
  const end = source.indexOf("\n  ws.register({", start + marker.length)
  return source.slice(start, end === -1 ? source.length : end)
}

test('UI token 校验：缺失和错误 token 拒绝，正确 token 放行', () => {
  const match = /const UI_TOKEN = [\s\S]*?\nconst uiTokenOk = \(req\) => \{[\s\S]*?\n\}/.exec(source)
  assert.ok(match, 'main.mjs must keep a small pure uiTokenOk function')
  const code = match[0].replace(/const UI_TOKEN = [^\n]+/, "const UI_TOKEN = 'expected-token'") + '\nuiTokenOk'
  const uiTokenOk = vm.runInNewContext(code, {})
  assert.equal(uiTokenOk({ headers: {} }), false)
  assert.equal(uiTokenOk({ headers: { 'x-xiom-ui': 'wrong-token' } }), false)
  assert.equal(uiTokenOk({ headers: { 'x-xiom-ui': 'expected-token' } }), true)
  assert.equal(uiTokenOk({ headers: { 'x-xiom-ui': ' expected-token ' } }), false)
})

test('敏感控制路由均在处理逻辑前挂 UI token guard', () => {
  const routes = [
    '/xiom/snapshots',
    '/xiom/snapshots/create',
    '/xiom/snapshots/restore',
    '/xiom/relaunch',
    '/xiom/settings',
    '/xiom/caption',
    '/xiom/routing',
    '/xiom/gateway',
    '/xiom/gateway/models',
  ]
  for (const path of routes) {
    const handler = handlerFor(path)
    const guard = handler.indexOf('if (!uiTokenOk(req))')
    assert.ok(guard >= 0, `${path} must validate the UI token`)
    const firstWork = Math.min(...['if (req.method', 'if (snapshots === null)', 'const chunks', 'try {'].map((needle) => {
      const at = handler.indexOf(needle)
      return at < 0 ? Number.MAX_SAFE_INTEGER : at
    }))
    assert.ok(guard < firstWork, `${path} must reject before route processing`)
  }
})

test('renderer 只给同源 /xiom/* 请求补发 launch token', () => {
  assert.match(renderer, /target\.origin !== location\.origin \|\| !\/\^\\\/xiom/)
  assert.match(renderer, /headers\.set\('x-xiom-ui', uiToken\(\)\)/)
  assert.match(renderer, /rawFetch\(input, withUiToken\(input, init\)\)/)
  assert.doesNotMatch(source, /source\.replace\(marker, secured\)/)
})

test('明确保留的匿名只读接口不暴露敏感数据', () => {
  assert.match(source, /deliberate anonymous read-only exception[\s\S]{0,220}no settings, account data, gateway key/i)
  assert.match(source, /Deliberate anonymous read-only exception[\s\S]{0,220}always masked/i)
})
