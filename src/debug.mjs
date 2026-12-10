import { createServer } from 'node:http'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { allowedUrl } from './browser.mjs'
import { captureFile } from './capture.mjs'
import { collectJournal } from './journal.mjs'
import { collectInbox } from './inbox.mjs'

/**
 * Development only (JOURNAL_DEBUG=1): a loopback-only interface inside the container for mapping
 * 1177's pages while a logged-in session is held open. Reached with `podman exec`, never through
 * Caddy. Answers one JSON command per POST.
 */
export function startDebugServer(session, { port = 9090, dir = null, root = '/journal' } = {}) {
  const seen = new Map()
  const trail = []
  let watched = null
  const watch = page => {
    if (!page || watched === page) return
    watched = page
    page.context().on('response', response => {
      try {
        const url = new URL(response.url())
        if (/\.(?:js|css|woff2?|png|svg|jpe?g|webp|ico|gif)$/i.test(url.pathname)) return
        const key = `${response.request().method()} ${url.host}${url.pathname.replace(/\d{5,}/g, '<n>').replace(/[0-9a-f-]{32,36}/gi, '<id>')} ${response.status()} ${(response.headers()['content-type'] || '').split(';')[0]}`
        seen.set(key, (seen.get(key) || 0) + 1)
        if (/1177\.se$/.test(url.host) && (response.status() >= 300 || response.request().resourceType() === 'document' || /Acs|Login|Logout|TimedOut/i.test(url.pathname))) {
          const headers = response.headers()
          const cookies = (headers['set-cookie'] || '').split('\n').filter(Boolean).map(c => c.split(';').map((part, i) => i === 0 ? part.split('=')[0] : part.trim()).join(';'))
          const location = headers.location ? (() => { try { return new URL(headers.location, url).pathname } catch { return '?' } })() : ''
          void response.request().allHeaders().then(h => {
            trail.push(`${new Date().toISOString()} ${response.status()} ${url.pathname} -> ${location} set=[${cookies.join(' | ')}] sent=[${(h.cookie || '').split(';').map(c => c.split('=')[0].trim()).filter(Boolean).join(',')}]`)
          }).catch(() => {})
        }
      } catch { /* ignore */ }
    })
  }
  let shots = 0
  const ops = {
    async outline(page, { scope = 'body', max = 400 } = {}) {
      return {
        url: page.url(), title: await page.title(),
        items: await page.locator(scope).first().evaluate((root, max) => {
          const out = []
          const label = e => (e.getAttribute('aria-label') || e.innerText || e.value || e.title || '').trim().replace(/\s+/g, ' ').slice(0, 90)
          for (const e of root.querySelectorAll('h1,h2,h3,h4,a,button,[role=button],[role=tab],[role=link],[role=menuitem],input,select,summary,[aria-expanded]')) {
            if (!e.offsetParent && getComputedStyle(e).position !== 'fixed') continue
            const tag = e.tagName.toLowerCase()
            out.push([tag, e.getAttribute('role') || '', label(e), e.getAttribute('href') || '', e.getAttribute('aria-expanded') || '', e.id || '', (typeof e.className === 'string' ? e.className : '').split(/\s+/).slice(0, 3).join('.')].join(' | '))
            if (out.length >= max) break
          }
          return out
        }, max),
      }
    },
    async text(page, { scope = 'main', max = 4000 } = {}) {
      return (await page.locator(scope).first().innerText()).slice(0, max)
    },
    async html(page, { scope = 'main', max = 20000 } = {}) {
      return (await page.locator(scope).first().evaluate(e => e.outerHTML)).slice(0, max)
    },
    async click(page, { role, name, exact = false, selector, text, nth = 0, wait = 1500 }) {
      const loc = selector ? page.locator(selector) : role ? page.getByRole(role, { name, exact }) : page.getByText(text, { exact })
      const count = await loc.count()
      await loc.nth(nth).click({ timeout: 8000 })
      await page.waitForTimeout(wait)
      return { count, url: page.url() }
    },
    async goto(page, { url }) {
      if (!allowedUrl(url)) throw new Error('not allowed')
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await page.waitForTimeout(1500)
      return { url: page.url() }
    },
    async shot(page, { full = false } = {}) {
      if (!dir) throw new Error('no debug dir')
      const path = join(dir, `shot-${++shots}.png`)
      await writeFile(path, await page.screenshot({ fullPage: full, type: 'png' }), { mode: 0o600 })
      return { path }
    },
    async capture(page, { role, name, exact = false, selector, nth = 0 }) {
      const loc = selector ? page.locator(selector) : page.getByRole(role, { name, exact })
      const file = await captureFile(page, () => loc.nth(nth).click({ timeout: 8000 }))
      if (!file) return { file: null }
      if (dir && file.buffer) await writeFile(join(dir, `capture-${++shots}${file.ext || ''}`), file.buffer, { mode: 0o600 })
      return { filename: file.filename, type: file.type, size: file.buffer.length, via: file.via }
    },
    async eval(page, { js }) { return page.evaluate(js) },
    // Run the collector in the held session; with `module`, a copy under the debug dir (code
    // changed without a new login), imported fresh each time.
    async collect(page, { limit = 3, module = null, into = root }) {
      const run = module ? (await import(`${join(dir, module)}?t=${Date.now()}`)).collectJournal : collectJournal
      session.progress = { persons: [], saved: 0, skipped: 0, failed: 0 }
      await run({ page, session, alive: () => !!session.page, root: into, limit, inbox: collectInbox })
      return { progress: session.progress, log: session.log.slice(-20).map(l => l.text) }
    },
    async trail() { return trail },
    async cookies(page) { return (await page.context().cookies()).map(c => `${c.domain} ${c.path} ${c.name} sameSite=${c.sameSite} secure=${c.secure} expires=${c.expires}`) },
    async requests() { return [...seen.entries()].map(([k, n]) => `${n}x ${k}`) },
    async status() { return session.status() },
  }
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    res.setHeader('Content-Type', 'application/json')
    try {
      const input = JSON.parse(body || '{}')
      const op = ops[input.op]
      if (!op) throw new Error('unknown op')
      const page = session.page
      if (!page && !['status', 'requests', 'trail'].includes(input.op)) throw new Error('no page')
      watch(page)
      res.end(JSON.stringify({ ok: true, result: await op(page, input) }, null, 1))
    } catch (error) {
      res.statusCode = 400
      res.end(JSON.stringify({ ok: false, error: String(error.message || error).slice(0, 500) }))
    }
  })
  server.listen(port, '127.0.0.1', () => console.log(`[journal] debug interface on 127.0.0.1:${port}`))
  const tick = setInterval(() => watch(session.page), 1000)
  server.on('close', () => clearInterval(tick))
  return server
}
