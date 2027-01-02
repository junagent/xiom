// Gate for XIOM's local UI control plane (/xiom/*).
//
// The UI server listens on 127.0.0.1, so every page the user's browser opens can reach it.
// Browsers allow a cross-origin "simple" POST (text/plain body, no preflight) to any local
// port, and the host webserver does no Origin or content-type check of its own. Checking the
// per-launch UI token inside each handler therefore left eleven routes open — a page could
// rewrite the gateway key through POST /xiom/gateway. The check lives here instead, and
// main.mjs wraps every /xiom/* registration with it, so a new route cannot ship without it.
//
// Deliberately dependency-free (no electron import) so the rules are unit-testable.
import { timingSafeEqual } from 'node:crypto'

/* Intentionally readable without the token: /xiom/about is provenance and /xiom/info is the
   version + warnings banner; neither carries a secret. Host and Origin are still checked. */
export const PUBLIC_UI_PATHS = Object.freeze(['/xiom/about', '/xiom/info'])

/** Constant-time compare: guessing the token byte by byte must not learn its prefix from timing. */
export function sameSecret(given, expected) {
  if (typeof expected !== 'string' || expected === '') return false
  const a = Buffer.from(String(given ?? ''), 'utf8')
  const b = Buffer.from(expected, 'utf8')
  if (a.length !== b.length) {
    /* Keep the cost independent of where the lengths differ. */
    timingSafeEqual(b, b)
    return false
  }
  return timingSafeEqual(a, b)
}

/* The UI is loaded on http://127.0.0.1:<port>; localhost and ::1 name the same listener for
   curl-style tools. A DNS-rebound page reaches 127.0.0.1 with its own Host (evil.example), so
   an allow-list of hostnames closes that door without touching normal use. */
function allowedHosts(origin) {
  const port = new URL(origin).port
  const suffix = port === '' ? '' : ':' + port
  return new Set(['127.0.0.1' + suffix, 'localhost' + suffix, '[::1]' + suffix])
}

export function createUiGuard({ token, origin, publicPaths = PUBLIC_UI_PATHS }) {
  const hosts = allowedHosts(origin)
  const origins = new Set([...hosts].map((host) => 'http://' + host))
  const open = new Set(publicPaths)

  /**
   * Decide a /xiom/* request. Returns null when the handler may run, or { status, error }
   * to answer with instead. `path` is a literal route path (the UI server is exact-match).
   */
  const check = (req, path) => {
    const host = String(req.headers.host ?? '').toLowerCase()
    if (!hosts.has(host)) return { status: 403, error: 'unexpected Host header' }
    const originHeader = req.headers.origin
    if (originHeader !== undefined && !origins.has(String(originHeader).toLowerCase())) {
      return { status: 403, error: 'unexpected Origin' }
    }
    if (open.has(path)) return null
    if (!sameSecret(req.headers['x-xiom-ui'], token)) {
      return { status: 403, error: 'the XIOM UI token is required' }
    }
    return null
  }

  return { check, isPublic: (path) => open.has(path) }
}

/**
 * Gate every /xiom/* route a host webserver will serve. Call once, right after the server
 * exists and before any route is registered: ws.register is replaced so each /xiom/* route
 * gets the guard in front of its own handler. Static renderer assets ('/', '/app.js', ...)
 * pass through untouched, and a route added later is covered without anyone remembering to.
 *
 * `ws` is the host's WebServer (register(route) -> disposer); its handlers are (req, res).
 */
export function installUiGuard(ws, guard, { prefix = '/xiom/' } = {}) {
  if (typeof ws?.register !== 'function') throw new TypeError('installUiGuard: ws.register is required')
  const register = ws.register.bind(ws)
  ws.register = (route) => {
    if (route === null || typeof route !== 'object' || typeof route.path !== 'string' || !route.path.startsWith(prefix)) {
      return register(route)
    }
    if (typeof route.handler !== 'function') return register(route)
    const handler = route.handler
    const path = route.path
    return register({
      ...route,
      handler: (req, res) => {
        const denied = guard.check(req, path)
        if (denied !== null) {
          res.statusCode = denied.status
          res.setHeader('content-type', 'application/json')
          res.end(JSON.stringify({ error: denied.error }))
          return
        }
        return handler(req, res)
      },
    })
  }
  return ws
}
