/** The persistent log, as a module.
 *
 *  Two reasons this is not inside main.mjs any more: the redaction rules are the only thing
 *  standing between a crash report and a leaked key, so they deserve a file you can point at
 *  (and test); and the rotator needs no Electron except a folder and a way to report a fatal
 *  error. Everything the console says used to die with the window — after a restart there was
 *  no evidence of what went wrong.
 */
import { appendFileSync, mkdirSync, readdirSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

const KEEP_DAYS = 7
/* One log line is a line, not a document. A 40 MB upstream error body used to land in the file
   whole (and in the string the redactor splits), which made the log unreadable and slow. */
const MAX_LINE = 8192

const two = (n) => String(n).padStart(2, '0')

/** YYYY-MM-DD in the machine's own time zone — the day the user would name. */
export function localDay(at = new Date()) {
  return at.getFullYear() + '-' + two(at.getMonth() + 1) + '-' + two(at.getDate())
}

/** 'YYYY-MM-DD HH:MM:SS', local. People compare a log line against what they were doing, not
    against UTC: a 01:00 crash used to be filed as 17:00 the previous day, in yesterday's file. */
export function localStamp(at = new Date()) {
  return localDay(at) + ' ' + two(at.getHours()) + ':' + two(at.getMinutes()) + ':' + two(at.getSeconds())
}

export function createLogging(options) {
  const dir = options.dir // () => absolute folder
  const onFatal = options.onFatal // (text) => void, host shows the dialog and quits
  const secrets = new Set()
  let logDay = ''

  const safeJson = (value) => { try { return JSON.stringify(value) } catch { return String(value) } }

  /* Any registered secret — the gateway key, a minted key — is shown as first4••••last4. A log
     file that names the key is worse than no log file: it sits on disk for a week, and users
     paste it into issues. */
  const redact = (text) => {
    let out = String(text)
    for (const secret of secrets) {
      if (typeof secret === 'string' && secret.length >= 8) out = out.split(secret).join(secret.slice(0, 4) + '••••' + secret.slice(-4))
    }
    return out
  }

  const stamp = () => localStamp()

  /* KEEP_DAYS files in total, today's included: counting only the ones already on disk left one
     extra file behind every day, so a "7 days" promise slowly became eight. */
  function prune(folder, today) {
    try {
      const keep = 'xiom-' + today + '.log'
      const files = readdirSync(folder).filter((name) => /^xiom-\d{4}-\d{2}-\d{2}\.log$/.test(name))
      if (!files.includes(keep)) files.push(keep)
      files.sort()
      for (const name of files.slice(0, Math.max(0, files.length - KEEP_DAYS))) {
        if (name !== keep) unlinkSync(join(folder, name))
      }
    } catch { /* pruning is best effort */ }
  }

  function write(level, args) {
    try {
      const day = localDay()
      const folder = dir()
      if (day !== logDay) { mkdirSync(folder, { recursive: true }); logDay = day; prune(folder, day) }
      const text = args.map((a) => (typeof a === 'string' ? a : a instanceof Error ? (a.stack ?? a.message) : safeJson(a))).join(' ')
      /* Redact FIRST, then cut: cutting first could leave the first half of a key in the file
         because the second half is past the limit. */
      const line = redact(stamp() + ' ' + level + ' ' + text)
      const body = line.length > MAX_LINE ? line.slice(0, MAX_LINE) + ' …（已截断 ' + (line.length - MAX_LINE) + ' 字符）' : line
      appendFileSync(join(folder, 'xiom-' + day + '.log'), body + '\n')
    } catch { /* a broken log must never break the app */ }
  }

  function install() {
    for (const level of ['log', 'warn', 'error']) {
      const original = console[level].bind(console)
      console[level] = (...args) => {
        write(level === 'log' ? 'INFO ' : level === 'warn' ? 'WARN ' : 'ERROR', args)
        original(...args)
      }
    }
    /* A crash used to leave nothing behind but a vanished window. */
    process.on('uncaughtException', (error) => {
      write('FATAL', [error])
      try { onFatal?.(String(error?.stack ?? error) + '\n\n日志：' + dir()) } catch { /* window may be gone */ }
    })
    process.on('unhandledRejection', (reason) => { write('ERROR', ['unhandled rejection', reason]) })
  }

  return {
    dir,
    write,
    redact,
    /* Anything that must never appear in a log line once it is known. */
    registerSecret: (value) => { if (typeof value === 'string' && value.length >= 8) secrets.add(value) },
    install,
  }
}
