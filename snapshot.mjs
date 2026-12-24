// XIOM configuration snapshots.
//
// Three documents cannot be rebuilt once they are gone: the 聚合渠道 aggregate, the channel-pack
// account index and the per-channel usage strategy. The pool rewrites them from its own in-memory
// snapshot, so a stray plugin write (an import, a save from another window, a repair run) silently
// replaces the user's configuration with something older. This module keeps a rolling timeline of
// exact byte copies plus the metadata needed to tell them apart, and restores one on demand.
//
// It is deliberately plain Node (no electron import) so it can be exercised from a script, and it
// never reads credentials: only these three configuration documents are ever copied.
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'

const sha = (text) => createHash('sha256').update(text, 'utf8').digest('hex')

// The upstream code resolves these paths from two different bases: the aggregate store uses
// process.env.DSH_HOME ?? homedir() while the pack and the usage table use
// $DSH_HOME (default ~/.dsh). Both are listed so a snapshot covers whichever one the running
// process actually writes.
export function defaultFiles(dshHome, home, dataDir) {
  const aggregateHome = join(home, '.xdpool', 'aggregate.json')
  const aggregateDsh = join(dshHome, '.xdpool', 'aggregate.json')
  const files = [
    { id: 'aggregate', label: '聚合渠道', path: aggregateHome },
    { id: 'accounts', label: '账号索引', path: join(dshHome, 'channel-pack', 'state.json') },
    { id: 'usage', label: '渠道策略', path: join(dshHome, '.xdpool', 'channel-usage.json') },
  ]
  if (aggregateDsh !== aggregateHome) files.push({ id: 'aggregate-dsh', label: '聚合渠道（DSH 宿主）', path: aggregateDsh })
  /* XIOM-owned sidecars join the timeline when the data dir is known: routing
     guardrails/risk tags (routing.json) and the learned model catalogue.
     Old snapshot sets simply have no entries for these ids; list/restore of
     the original three is unaffected. */
  if (dataDir) {
    files.push({ id: 'routing', label: '路由护栏', path: join(dataDir, 'routing.json') })
    files.push({ id: 'catalog', label: '模型目录', path: join(dataDir, 'catalog.json') })
  }
  return files
}

export function createSnapshots({ files, dir, keep = 40 }) {
  const dirOf = (fileId) => join(dir, fileId)
  const idOf = (id) => {
    const raw = String(id === undefined || id === null ? '' : id)
    const cut = raw.indexOf('/')
    if (cut <= 0) throw new Error('bad snapshot id')
    const fileId = raw.slice(0, cut)
    const name = raw.slice(cut + 1)
    if (name.length === 0 || !name.endsWith('.json') || name.indexOf('..') !== -1 || /[\\/]/.test(name)) {
      throw new Error('bad snapshot id')
    }
    const file = files.find((f) => f.id === fileId)
    if (file === undefined) throw new Error('unknown snapshot target: ' + fileId)
    return { file, fileId, name }
  }
  const readEnvelope = (fileId, name) => {
    try { return JSON.parse(readFileSync(join(dirOf(fileId), name), 'utf8')) } catch { return null }
  }
  /* listFor 的元数据按文件缓存（键含 mtimeMs+size）：envelope 是一次写入不再修改的文件，
     而 main 每 2 分钟的 auto 快照、status() 与面板刷新都要 listFor 全部目标 —— 实测 113 个
     文件全量 parse 要 106ms，每 120 秒在主进程同步付一次。statSync 兜住外部篡改/重写
     （mtime 或 size 变了就重读），restore 仍走 readEnvelope 实时读正文，不受缓存影响。 */
  const metaCache = new Map()
  const rowOf = (e, fileId, name) => ({ id: fileId + '/' + name, fileId, label: e.label, path: e.path, reason: e.reason, createdAt: e.createdAt, size: e.size, sha256: e.sha256, absent: e.absent === true })
  const metaOf = (fileId, name) => {
    const p = join(dirOf(fileId), name)
    let st
    try { st = statSync(p) } catch { metaCache.delete(p); return null }
    const hit = metaCache.get(p)
    if (hit !== undefined && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.row
    const e = readEnvelope(fileId, name)
    if (e === null) { metaCache.delete(p); return null }
    const row = rowOf(e, fileId, name)
    metaCache.set(p, { mtimeMs: st.mtimeMs, size: st.size, row })
    return row
  }
  function currentOf(file) {
    try {
      const st = statSync(file.path)
      const text = readFileSync(file.path, 'utf8')
      return { exists: true, size: st.size, mtime: st.mtime.toISOString(), text, sha256: sha(text) }
    } catch { return { exists: false, size: 0, mtime: null, text: null, sha256: null } }
  }
  function listFor(fileId) {
    let names = []
    try { names = readdirSync(dirOf(fileId)) } catch { return [] }
    const seen = new Set()
    const out = []
    for (const name of names) {
      if (!name.endsWith('.json')) continue
      const p = join(dirOf(fileId), name)
      seen.add(p)
      const row = metaOf(fileId, name)
      if (row !== null) out.push(row)
    }
    for (const key of metaCache.keys()) {
      if (key.startsWith(dirOf(fileId) + sep) && !seen.has(key)) metaCache.delete(key)
    }
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }
  function list() {
    const out = []
    for (const f of files) for (const s of listFor(f.id)) out.push(s)
    return out.sort((a, b) => b.createdAt - a.createdAt)
  }
  function prune() {
    for (const f of files) {
      let names = []
      try { names = readdirSync(dirOf(f.id)).filter((n) => n.endsWith('.json')).sort() } catch { continue }
      while (names.length > keep) {
        const old = names.shift()
        try { rmSync(join(dirOf(f.id), old), { force: true }) } catch {}
      }
    }
  }
  // 'auto' and 'boot' are skipped when nothing changed; a manual snapshot is always taken, so the
  // user can pin the current state even when it matches the previous copy.
  function takeOne(file, reason) {
    const cur = currentOf(file)
    const prev = listFor(file.id)[0]
    if (prev !== undefined && reason !== 'manual' && reason !== 'pre-restore') {
      const unchanged = cur.exists === false ? prev.absent === true : prev.absent === false && prev.sha256 === cur.sha256
      if (unchanged) return null
    }
    const createdAt = Date.now()
    const tag = cur.exists ? cur.sha256.slice(0, 8) : 'absent'
    const name = String(createdAt) + '-' + reason + '-' + tag + '.json'
    const envelope = { fileId: file.id, label: file.label, path: file.path, reason, createdAt, size: cur.size, mtime: cur.mtime, sha256: cur.sha256, absent: !cur.exists, content: cur.text }
    mkdirSync(dirOf(file.id), { recursive: true })
    writeFileSync(join(dirOf(file.id), name), JSON.stringify(envelope), 'utf8')
    return { id: file.id + '/' + name, fileId: file.id, label: file.label, path: file.path, reason, createdAt, size: cur.size, sha256: cur.sha256, absent: !cur.exists }
  }
  function create(reason = 'auto') {
    const created = []
    for (const f of files) {
      try { const s = takeOne(f, reason); if (s !== null) created.push(s) } catch (e) { console.warn('[xiom] snapshot failed for ' + f.id, e && e.message) }
    }
    if (created.length > 0) { try { prune() } catch {} }
    return created
  }
  function status() {
    return files.map((f) => {
      const cur = currentOf(f)
      const prev = listFor(f.id)[0]
      let changed = cur.exists
      if (prev !== undefined) changed = cur.exists === false ? prev.absent === false : prev.absent === true || prev.sha256 !== cur.sha256
      return { id: f.id, label: f.label, path: f.path, exists: cur.exists, size: cur.size, mtime: cur.mtime, sha256: cur.sha256, changed }
    })
  }
  function restore(id) {
    const { file, fileId, name } = idOf(id)
    const envelope = readEnvelope(fileId, name)
    if (envelope === null) throw new Error('snapshot not found: ' + id)
    if (envelope.fileId !== fileId) throw new Error('snapshot target mismatch: ' + id)
    if (envelope.absent !== true) {
      /* Verify before overwriting a live config with whatever happens to be on disk. A
         truncated/garbled snapshot must fail here, not become the next boot's settings. */
      if (typeof envelope.content !== 'string' || typeof envelope.sha256 !== 'string' || sha(envelope.content) !== envelope.sha256) {
        throw new Error('snapshot is corrupt (checksum mismatch): ' + id)
      }
    }
    // Always keep the state we are about to overwrite, so a restore is itself undoable.
    const pre = takeOne(file, 'pre-restore')
    if (envelope.absent === true) {
      try { rmSync(file.path, { force: true }) } catch {}
    } else {
      mkdirSync(dirname(file.path), { recursive: true })
      const tmp = file.path + '.xiom-restore-tmp'
      writeFileSync(tmp, envelope.content, 'utf8')
      /* The pool or an indexer can hold the live document for a moment; retry instead of
         reporting a failed restore that actually left a temp file behind. */
      for (let attempt = 0; ; attempt++) {
        try { renameSync(tmp, file.path); break } catch (e) {
          if (attempt >= 5) { try { rmSync(tmp, { force: true }) } catch {} throw e }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)
        }
      }
    }
    return {
      file: { id: file.id, label: file.label, path: file.path },
      restoredFrom: { id: fileId + '/' + name, createdAt: envelope.createdAt, reason: envelope.reason, size: envelope.size, absent: envelope.absent === true },
      preSnapshot: pre === null ? null : pre.id,
    }
  }
  function remove(id) {
    /* Validate the target the same way restore does. Previously a crafted id such as
       "../upstreams.json" passed the name check and rmSync'd a sibling of the snapshot dir. */
    const { fileId, name } = idOf(id)
    rmSync(join(dirOf(fileId), name), { force: true })
    return { id }
  }
  mkdirSync(dir, { recursive: true })
  return { dir, keep, files, list, status, create, restore, remove, prune, auto: () => create('auto') }
}
