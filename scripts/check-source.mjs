#!/usr/bin/env node
/**
 * 源码门禁：不需要额外依赖，也不联网。
 *
 * 1. 每个 .mjs 都能被 Node 解析（`node --check`）—— 打错一个括号不该等到装完才发现。
 * 2. `build.files` 里写死的每个文件都真的存在 —— 1.4.0 就是因为漏了一个 .mjs，
 *    装完才报 ERR_MODULE_NOT_FOUND。
 * 3. 文档里的版本号与 package.json 一致 —— 文档过期和代码出错一样让人不信任。
 *
 * 用法：node scripts/check-source.mjs（npm run lint）
 */
import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { join, dirname, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const problems = []

function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === 'release' || name === 'out' || name.startsWith('.')) continue
    const full = join(dir, name)
    const stat = statSync(full)
    if (stat.isDirectory()) walk(full, out)
    else if (name.endsWith('.mjs')) out.push(full)
  }
  return out
}

/* 1. 语法 */
const files = walk(root)
for (const file of files) {
  const check = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' })
  if (check.status !== 0) problems.push(relative(root, file) + ' 语法错误：' + (check.stderr || '').trim().split('\n')[0])
}

/* 2. 打包清单 */
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
for (const entry of pkg.build?.files ?? []) {
  if (entry.startsWith('!') || entry.includes('*')) continue
  if (!existsSync(join(root, entry))) problems.push('package.json build.files 指向不存在的文件：' + entry)
}
for (const entry of pkg.build?.extraResources ?? []) {
  if (entry.from !== undefined && !existsSync(join(root, entry.from))) problems.push('build.extraResources 指向不存在的路径：' + entry.from)
}

/* 3. 文档版本号 */
const docPath = join(root, 'XIOM-功能与边界.md')
if (existsSync(docPath)) {
  const doc = readFileSync(docPath, 'utf8')
  const stated = /^版本\s+([0-9][^\s·]*)/m.exec(doc)?.[1]
  if (stated !== pkg.version) problems.push('XIOM-功能与边界.md 写的是版本 ' + (stated ?? '(未找到)') + '，package.json 是 ' + pkg.version)
  for (const name of doc.matchAll(/XIOM(?:-Portable)?[- ](?:Setup )?([0-9][0-9.]+)\.exe/g)) {
    if (name[1] !== pkg.version) problems.push('XIOM-功能与边界.md 里出现旧版本安装包名 ' + name[0])
  }
}

if (problems.length > 0) {
  for (const problem of problems) console.error('✖ ' + problem)
  console.error('\n' + problems.length + ' 个问题。')
  process.exit(1)
}
console.log('✔ 源码门禁通过：' + files.length + ' 个 .mjs 可解析，打包清单与文档版本一致。')
