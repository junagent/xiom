import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const app = readFileSync(new URL('../renderer/app.js', import.meta.url), 'utf8')
const main = readFileSync(new URL('../main.mjs', import.meta.url), 'utf8')

test('模型选择器默认显示七张任务卡，高级视图仍可追溯 raw IDs', () => {
  assert.match(app, /let modelView = 'tasks'/)
  const block = app.match(/const MODEL_TASK_CARDS = \[([\s\S]*?)\n  \]/)?.[1] ?? ''
  const aliases = [...block.matchAll(/alias: '(xiom\/[a-z]+)'/g)].map((match) => match[1])
  assert.deepEqual(aliases, [
    'xiom/auto', 'xiom/coding', 'xiom/fast', 'xiom/cheap',
    'xiom/subscription', 'xiom/free', 'xiom/vision',
  ])
  assert.match(app, /高级 raw ID/)
  assert.match(app, /const groups = new Map\(\)/)
  assert.match(app, /const group = snapEl\('details'/)
  assert.match(app, /const groupHead = snapEl\('summary'/)
  assert.match(app, /modelData\.taskCards/)
  assert.match(app, /routeStatus\?\.routeCount/)
  assert.match(app, /routeStatus\?\.lastSuccessAt/)
  assert.match(app, /String\(entry\.id\)/)
  assert.match(app, /snapButton\('复制', false, \(\) => modelCopy\(entry\.id\)\)/)
})

test('canonical identity 只能通过显式输入绑定，local UI API 保存身份旁路而不替换 raw ID', () => {
  assert.match(app, /逻辑身份（同模型才填；留空撤销）/)
  assert.match(app, /modelPatch\(entry\.id, \{ canonicalId: identityInput\.value \}\)/)
  assert.match(main, /catalog\.setIdentity\(id, patch\.canonicalId\)/)
  assert.match(main, /model: catalog\.get\(id\)/)
})
