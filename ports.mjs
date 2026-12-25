/** Loopback port bookkeeping, as a module.
 *
 *  XIOM publishes three ports (the UI, the gateway every client was told about, and a private
 *  relay behind both) and the pool underneath has a fourth — and the pool's own default relay
 *  port is 8326, the number XIOM's gateway publishes. So "may I listen here" and "who is holding
 *  it" are not incidental questions: until 1.1.5 a busy port produced one warn line in a log
 *  nobody reads and a gateway that answered nothing, with the pool relay sitting on its port.
 *  Windows answers both questions through netstat/tasklist/wmic; everything here is small enough
 *  to be tested with those commands faked out, which is why it is not inline in main.mjs.
 */
import { createServer } from 'node:net'
import { execFileSync } from 'node:child_process'

const WINDOWS = process.platform === 'win32'

/** Can this process listen there right now? A squatter bound only to 127.0.0.1 counts. */
export function portIsFree(port, host = '127.0.0.1') {
  return new Promise((resolve) => {
    const probe = createServer()
    probe.once('error', () => resolve(false))
    probe.once('listening', () => probe.close(() => resolve(true)))
    try { probe.listen(port, host) } catch { resolve(false) }
  })
}

/** The first free port at or after `from`, skipping numbers the caller already owns. */
export async function findFreePort(from, { span = 20, host = '127.0.0.1', skip = [] } = {}) {
  const start = Math.trunc(Number(from) || 0)
  for (let port = start; port < start + span; port += 1) {
    if (port <= 0 || port > 65535) continue
    if (skip.includes(port)) continue
    if (await portIsFree(port, host)) return port
  }
  return null
}

function defaultRun(file, args) {
  try {
    return execFileSync(file, args, { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
  } catch { return '' }
}

/** The PID listening on `port`, or null. Read from netstat so nothing stays resident. */
export function portPid(port, { run = defaultRun } = {}) {
  if (!WINDOWS) return null
  for (const line of String(run('netstat', ['-ano', '-p', 'TCP'])).split('\n')) {
    const cols = line.trim().split(/\s+/)
    if (cols.length < 5) continue
    const [proto, local, , state, pid] = cols
    if (proto !== 'TCP' || state !== 'LISTENING') continue
    /* Compare the local port as a number, not as a suffix: "endsWith(':326')" also matched
       ":18326" and reported the wrong process as the owner of the port. */
    const cut = local.lastIndexOf(':')
    if (cut <= 0) continue
    if (Number(local.slice(cut + 1)) !== port) continue
    const found = Number(pid)
    if (Number.isInteger(found) && found > 0) return found
  }
  return null
}

/** Name (and executable path, when Windows will say) of whatever holds `port`. */
export function portOwner(port, { run = defaultRun } = {}) {
  const pid = portPid(port, { run })
  if (pid === null) return null
  const csv = String(run('tasklist', ['/fi', 'PID eq ' + pid, '/fo', 'csv', '/nh']))
  const row = csv.split('\n').map((line) => line.trim()).find((line) => line !== '') ?? ''
  const named = row.match(/^"([^"]*)"/)
  const listing = String(run('wmic', ['process', 'where', 'ProcessId=' + pid, 'get', 'ExecutablePath', '/format:list']))
  const located = listing.match(/ExecutablePath=(.+)/)
  return { pid, name: named === null ? '' : named[1], path: located === null ? '' : located[1].trim() }
}

/** 'XIOM.exe（PID 56556）' — or '' when nobody can be named. */
export function describeOwner(owner) {
  if (owner === null || owner === undefined || !Number.isInteger(owner.pid)) return ''
  const name = typeof owner.name === 'string' ? owner.name.trim() : ''
  return name === '' ? 'PID ' + owner.pid : name + '（PID ' + owner.pid + '）'
}

/** 'XIOM.exe（PID 56556）' for whoever holds `port`, '' when the port is free or unknown. */
export function occupiedOwnerOf(port, options = {}) {
  return describeOwner(portOwner(port, options))
}
