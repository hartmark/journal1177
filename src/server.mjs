import { createServer as createHttpServer } from 'node:http'
import { createReadStream } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { timingSafeEqual, createHash } from 'node:crypto'
import { withScreenStyle } from './render.mjs'
import { linkEntry } from './lab.mjs'

/** What a saved entry may do, in the reader's iframe and when opened directly. */
export const ENTRY_SANDBOX = 'allow-top-navigation-by-user-activation allow-popups allow-popups-to-escape-sandbox'
const PAGE = new URL('../public/index.html', import.meta.url)
const same = (a, b) => timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest())

/** Basic auth when a user and password are configured; otherwise everything is open (put it behind a proxy that authenticates). */
export function authorized(header, auth) {
  if (!auth) return true
  const match = /^Basic\s+([A-Za-z0-9+/=]+)$/.exec(header || '')
  if (!match) return false
  const decoded = Buffer.from(match[1], 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon < 0) return false
  // Both compared, always: no early exit on the user name.
  const userOk = same(decoded.slice(0, colon), auth.user)
  const passOk = same(decoded.slice(colon + 1), auth.password)
  return userOk && passOk
}

/**
 * The web interface: start a download (BankID login), follow it, and read what was downloaded.
 * Mutations need the page's own header and, when the browser sends one, the public Origin.
 */
export function createServer(session, { origin = null, library = null, auth = null } = {}) {
  return createHttpServer(async (req, res) => {
    const url = new URL(req.url, 'http://local')
    const headers = (type, extra = {}) => {
      res.setHeader('Content-Type', type)
      res.setHeader('Cache-Control', 'no-store')
      res.setHeader('X-Content-Type-Options', 'nosniff')
      res.setHeader('Referrer-Policy', 'no-referrer')
      for (const [k, v] of Object.entries(extra)) res.setHeader(k, v)
    }
    const send = (status, body, type = 'application/json; charset=utf-8', extra) => {
      res.statusCode = status
      headers(type, extra)
      res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    }
    try {
      if (req.method === 'GET' && url.pathname === '/health') return send(200, { ok: true })
      if (!authorized(req.headers.authorization, auth)) {
        return send(401, { error: 'UNAUTHORIZED' }, 'application/json; charset=utf-8', { 'WWW-Authenticate': 'Basic realm="journal1177", charset="UTF-8"' })
      }
      if (req.method === 'GET' && url.pathname === '/') {
        return send(200, await readFile(PAGE), 'text/html; charset=utf-8', {
          'Content-Security-Policy': "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; frame-src 'self'; frame-ancestors 'none'",
        })
      }
      if (req.method === 'GET' && url.pathname === '/api/status') return send(200, session.status())
      if (req.method === 'GET' && url.pathname === '/api/qr.png') {
        const png = await session.qr()
        return png ? send(200, png, 'image/png') : send(404, { error: 'NO_QR' })
      }
      const actions = { '/api/start': () => session.start(), '/api/cancel': () => session.cancel(), '/api/same-device': () => session.sameDevice() }
      if (req.method === 'POST' && Object.hasOwn(actions, url.pathname)) {
        if (req.headers['x-journal'] !== '1') return send(403, { error: 'FORBIDDEN' })
        if (origin && req.headers.origin && req.headers.origin !== origin) return send(403, { error: 'FORBIDDEN' })
        return send(200, await actions[url.pathname]())
      }

      // Reading: /api/journals, /api/journals/<pnr>[?q=], /api/journals/<pnr>/<id>.(html|pdf), /api/journals/<pnr>/lab/<analysis>, /api/journals/<pnr>/<id>/files/<n>
      if (req.method === 'GET' && library && url.pathname.startsWith('/api/journals')) {
        const parts = url.pathname.split('/').slice(3).map(decodeURIComponent)
        if (parts.length === 0 || (parts.length === 1 && parts[0] === '')) return send(200, await library.journals())
        const [pnr, file] = parts
        if (parts.length === 1) {
          const q = url.searchParams.get('q')
          const entries = q ? await library.search(pnr, q) : await library.entries(pnr)
          return entries ? send(200, entries) : send(404, { error: 'NOT_FOUND' })
        }
        if (parts.length === 3 && file === 'lab') {
          const name = parts[2]
          if (!name || name.length > 200) return send(404, { error: 'NOT_FOUND' })
          const lab = await library.lab(pnr, name)
          return lab ? send(200, lab) : send(404, { error: 'NOT_FOUND' })
        }
        if (parts.length === 4 && parts[2] === 'files' && /^\d{1,3}$/.test(parts[3])) {
          const found = await library.attachment(pnr, file, Number(parts[3]))
          if (!found) return send(404, { error: 'NOT_FOUND' })
          // Only types a browser shows without running anything open in it; the rest are downloaded.
          const type = { pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif' }[/\.([a-z]+)$/i.exec(found.name)?.[1].toLowerCase()]
          res.statusCode = 200
          headers(type || 'application/octet-stream', { 'Content-Disposition': `${type ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(found.name)}` })
          createReadStream(found.path).on('error', () => res.destroy()).pipe(res)
          return
        }
        const match = parts.length === 2 && /^([0-9a-f]{16})\.(html|pdf)$/.exec(file || '')
        const found = match && await library.file(pnr, match[1], match[2])
        if (!found) return send(404, { error: 'NOT_FOUND' })
        res.statusCode = 200
        if (match[2] === 'html') {
          // A saved entry is inert: no scripts, no requests, sandboxed even when opened directly. Its
          // only ways out are a click: a lab link to the reader's own view, or an external link in a new tab.
          headers('text/html; charset=utf-8', { 'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox ${ENTRY_SANDBOX}` })
          res.end(linkEntry(withScreenStyle(await readFile(found.path, 'utf8'))))
          return
        } else {
          headers('application/pdf', { 'Content-Disposition': `inline; filename*=UTF-8''${encodeURIComponent(found.name)}` })
        }
        createReadStream(found.path).on('error', () => res.destroy()).pipe(res)
        return
      }
      return send(404, { error: 'NOT_FOUND' })
    } catch (error) {
      console.warn('[journal] request failed', { path: url.pathname.replace(/\d{8}-\d{4}/g, '<pnr>'), name: error.name })
      if (!res.headersSent) return send(500, { error: 'FAILED' })
      res.destroy()
    }
  })
}
