import { createHash } from 'node:crypto'
import { createRenderer, entryDocument } from './render.mjs'
import { normalizePersonnummer, PersonStore, safeSegment } from './store.mjs'

const ORIGIN = 'https://journalen.1177.se'
const DASHBOARD = `${ORIGIN}/Dashboard`
const OVERVIEW = `${ORIGIN}/JournalCategories/JournalOverview`
const changeJournal = id => `${ORIGIN}/ChangeJournal/ChangeJournal/${id}`
const OWN_JOURNAL = '-1'

const PNR = /\b(\d{6}|\d{8})[-+ ]?(\d{4})\b/g

/** The first valid personnummer in the text, normalized; null when none. */
export function findPersonnummer(text) {
  for (const match of String(text || '').matchAll(PNR)) {
    const pnr = normalizePersonnummer(match[1] + match[2])
    if (pnr) return pnr
  }
  return null
}

const MONTHS = ['januari', 'februari', 'mars', 'april', 'maj', 'juni', 'juli', 'augusti', 'september', 'oktober', 'november', 'december']

/**
 * An overview row's aria-label, "Datum 1 december 2026, Anteckningar, Åtgärd/behandling, Vårdcentralen
 * Exempel, Stockholm," → { category, title, unit }. The date comes from the row's data-date.
 */
export function parseRowLabel(label) {
  const parts = String(label || '').split(',').map(part => part.trim()).filter(Boolean)
  if (/^datum\b/i.test(parts[0] || '')) parts.shift()
  const [category = 'Övrigt', title = '', ...rest] = parts
  return { category, title, unit: rest.join(', ') }
}

/** "2026-12-01 Åtgärd-behandling (Vårdcentralen Exempel).pdf", short enough for one path segment. */
export function fileName({ date, title, unit }) {
  const head = `${date || 'okänt datum'} ${title || 'Journaluppgift'}`.replace(/\//g, '-')
  const tail = unit ? ` (${unit})` : ''
  const room = 110 - head.length
  return safeSegment(`${head}${room > 8 ? tail.slice(0, room) + (tail.length > room ? '…)' : '') : ''}.pdf`)
}

/**
 * A row's key across sessions. 1177's data-id is new in every login, so the key is the row's own
 * type, date and label, numbered when identical rows repeat (in list order).
 */
export function rowKeys(rows) {
  const seen = new Map()
  return rows.map(row => {
    const base = `${row.type}|${row.date}|${String(row.label).replace(/\s+/g, ' ').trim()}`
    const n = (seen.get(base) || 0) + 1
    seen.set(base, n)
    return `entry:${base}|${n}`
  })
}

/** The entry's text without markup, hashed: the same entry fetched under another label. */
export function contentHash(html) {
  const text = String(html || '').replace(/<[^>]*>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim()
  return createHash('sha256').update(text).digest('hex')
}

/** What a page is, for the log, without its contents: path, status and the size of what it shows. */
async function pageFacts(page) {
  return page.evaluate(() => ({
    path: location.pathname, ready: document.readyState,
    status: performance.getEntriesByType('navigation')[0]?.responseStatus,
    text: document.body?.innerText.length, elements: document.querySelectorAll('*').length,
    person: !!document.querySelector('#active-person-pdf-info'),
  })).catch(error => ({ error: error.name }))
}

/**
 * The active journal's personnummer, from the hidden PDF header 1177 keeps on every page. Waits for
 * it, and throws an error telling a lost session from a changed page; null only when not alive.
 */
export async function awaitPerson(page, { alive = () => true, timeout = 45_000, retryAfter = 12_000 } = {}) {
  const info = page.locator('#active-person-pdf-info').first()
  const end = Date.now() + timeout
  let path = '', host = '', loggedOut = false, nextTry = Date.now() + retryAfter
  for (;;) {
    if (!alive()) return null
    const url = new URL(page.url())
    path = url.pathname; host = url.hostname
    loggedOut = /^\/LoggedOut(\/|$)/i.test(path) || /(^|\.)inera\.se$/.test(host)
    if (loggedOut) break
    const pnr = findPersonnummer(await info.textContent({ timeout: 1000 }).catch(() => ''))
    if (pnr) return pnr
    if (Date.now() >= end) break
    // 1177 sometimes leaves a good login on a page without it: ask for the dashboard again.
    if (Date.now() >= nextTry) {
      console.warn('[journal] no personnummer yet, reloading the dashboard', await pageFacts(page))
      await page.goto(DASHBOARD, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => {})
      nextTry = Date.now() + retryAfter
    }
    await page.waitForTimeout(500)
  }
  if (!alive()) return null
  // Where 1177 left us, for the log: host and path only (no query), digits masked.
  const where = `${host}${path}`.replace(/\d{5,}/g, '<n>')
  console.warn('[journal] page at failure', await pageFacts(page))
  const error = new Error(`${loggedOut ? 'logged out' : 'no personnummer'} at ${where}`)
  error.code = loggedOut ? 'LOGGED_OUT' : 'LAYOUT_CHANGED'
  error.userMessage = loggedOut
    ? '1177 avslutade inloggningen. Kör igen.'
    : `Hittade inget personnummer på Journalens sida (${path.replace(/\d{5,}/g, '<n>')}); 1177 kan ha ändrat sidan eller ha driftstörningar`
  throw error
}

/** The other journals this login may read ("Växla journal"): ids, never -1 (one's own). */
async function otherJournals(page) {
  // The "Växla journal" list is rendered after the page loads; a login without one never shows it.
  await page.locator('a[href*="/ChangeJournal/ChangeJournal/"]').first().waitFor({ state: 'attached', timeout: 8000 }).catch(() => {})
  const ids = await page.locator('a[href*="/ChangeJournal/ChangeJournal/"]').evaluateAll(links =>
    links.map(link => /\/ChangeJournal\/ChangeJournal\/(-?\d+)/.exec(link.getAttribute('href') || '')?.[1]).filter(Boolean))
  return [...new Set(ids)].filter(id => id !== OWN_JOURNAL)
}

/** Every row of the active journal's overview ("Visa alla"), oldest last. */
async function overviewRows(page) {
  await page.goto(OVERVIEW, { waitUntil: 'domcontentloaded', timeout: 30_000 })
  const rows = page.locator('li.nc-journal-overview-list__item')
  await rows.first().waitFor({ state: 'attached', timeout: 20_000 }).catch(() => {})
  const all = page.locator('a.load-all')
  if (await all.isVisible().catch(() => false)) await all.click()
  // Rows arrive as 1177 polls its source systems: wait until the count has held for 8 s (90 s at most).
  let last = -1, since = Date.now()
  for (const end = Date.now() + 90_000; Date.now() < end;) {
    await page.waitForTimeout(1000)
    const now = await rows.count()
    if (now !== last) { last = now; since = Date.now() } else if (Date.now() - since >= 8000) break
  }
  return rows.evaluateAll(items => items.map(item => {
    const button = item.querySelector('button.nc-journal-overview--expandable[data-id]')
    return button ? { id: button.dataset.id, date: button.dataset.date || (item.dataset.cyDatetime || '').slice(0, 10), type: item.dataset.cyJournalOverviewItemType || '', label: button.getAttribute('aria-label') || '' } : null
  }).filter(Boolean))
}

/**
 * One entry's HTML from 1177's own detail-view endpoint (the request the page makes when a row is
 * opened), with the page's anti-forgery token. If the token cannot be found, the row is opened in
 * the page and that response is read instead.
 */
export async function fetchEntry(page, id) {
  const viaFetch = await page.evaluate(async id => {
    const token = document.querySelector('input[name="__RequestVerificationToken"]')?.value ||
      document.querySelector('meta[name="__RequestVerificationToken"], meta[name="RequestVerificationToken"]')?.getAttribute('content')
    if (!token) return { error: 'NO_TOKEN' }
    const response = await fetch('/journalcategories/journaloverview/detailview', {
      method: 'POST', credentials: 'same-origin', redirect: 'manual',
      headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest', __RequestVerificationToken: token },
      body: JSON.stringify({ id }),
    })
    if (!response.ok) return { error: `HTTP_${response.status || 'REDIRECT'}` }
    const type = response.headers.get('content-type') || ''
    if (!type.includes('json')) return { error: 'NOT_JSON' }
    const body = await response.json()
    return typeof body?.PartialView === 'string' ? { html: body.PartialView } : { error: 'NO_PARTIAL' }
  }, id)
  if (viaFetch.html || viaFetch.error !== 'NO_TOKEN') return viaFetch
  const row = page.locator(`button.nc-journal-overview--expandable[data-id="${id}"]`)
  const [response] = await Promise.all([
    page.waitForResponse(r => /\/journaloverview\/detailview$/i.test(new URL(r.url()).pathname) && r.request().method() === 'POST', { timeout: 20_000 }),
    row.click(),
  ])
  const body = await response.json().catch(() => null)
  await page.locator('button.nc-close-detail-button:visible').first().click({ timeout: 2000 }).catch(() => {})
  return typeof body?.PartialView === 'string' ? { html: body.PartialView } : { error: 'NO_PARTIAL' }
}

/** One journal (the active one): every overview row not already in that person's folder. */
async function collectActive(page, { root, session, alive, limit, renderer }) {
  await page.goto(DASHBOARD, { waitUntil: 'domcontentloaded', timeout: 30_000 })
  const pnr = await awaitPerson(page, { alive })
  if (!pnr) return null
  const store = await new PersonStore(root, pnr).load()
  const person = { personnummer: pnr, rows: 0, saved: 0, skipped: 0, failed: 0 }
  session.progress.persons.push(person)
  const rows = await overviewRows(page)
  person.rows = rows.length
  const keys = rowKeys(rows)
  rows.forEach((row, i) => { row.key = keys[i] })
  const fresh = rows.filter(row => !store.has(row.key))
  person.skipped = rows.length - fresh.length
  session.progress.skipped += person.skipped
  session.note(`${pnr}: ${rows.length} journaluppgifter, ${fresh.length} nya`)
  let done = 0, failedInRow = 0
  for (const row of fresh) {
    if (!alive()) return pnr
    if (limit && done >= limit) break
    done++
    const meta = { ...parseRowLabel(row.label), date: row.date, type: row.type }
    try {
      const entry = await fetchEntry(page, row.id)
      if (!entry.html) throw Object.assign(new Error(entry.error || 'no entry'), { code: entry.error })
      const contentSha = contentHash(entry.html)
      const same = store.findBy('contentSha', contentSha)
      if (same) {
        await store.alias(row.key, { sameAs: same, label: row.label })
        person.skipped++; session.progress.skipped++; failedInRow = 0
        continue
      }
      const html = entryDocument({ ...meta, personnummer: pnr, fetchedAt: new Date().toISOString().slice(0, 10) }, entry.html)
      const pdf = await renderer.pdf(html)
      const record = { date: row.date, type: row.type, category: meta.category, title: meta.title, unit: meta.unit, label: row.label, contentSha }
      const name = fileName(meta)
      if (!store.has(`${row.key}:html`)) await store.save(`${row.key}:html`, meta.category, name.replace(/\.pdf$/, '.html'), Buffer.from(html, 'utf8'), record)
      await store.save(row.key, meta.category, name, pdf, record)
      person.saved++; session.progress.saved++; failedInRow = 0
      if (person.saved % 25 === 0) session.note(`${pnr}: ${person.saved} av ${fresh.length} sparade`)
    } catch (error) {
      person.failed++; session.progress.failed++
      session.note(`${pnr}: kunde inte hämta ${row.date} ${meta.category}`)
      console.warn('[journal] row failed', { type: row.type, code: error.code, name: error.name, message: String(error.message).slice(0, 120) })
      // Logged out, or 1177 down: stop instead of failing every remaining row.
      if (++failedInRow >= 5) {
        const stop = new Error('too many failures'); stop.code = 'STOPPED'
        stop.userMessage = 'Fem hämtningar i rad misslyckades; 1177 kan ha loggat ut sessionen. Det som hann sparas finns kvar.'
        throw stop
      }
    }
  }
  return pnr
}

/**
 * Every journal this login can read: one's own, then each one under "Växla journal". Files go to
 * <root>/<personnummer>/<category>/; rows already in a person's index are not fetched again. With
 * `inbox` (collectInbox), one's own inbox follows.
 */
export async function collectJournal({ page, session, alive, root, limit = 0, inbox = null }) {
  await page.goto(changeJournal(OWN_JOURNAL), { waitUntil: 'domcontentloaded', timeout: 30_000 })
  const others = await otherJournals(page)
  if (others.length) session.note(`${others.length} till journal${others.length > 1 ? 'er' : ''} under Växla journal`)
  const renderer = await createRenderer(page.context().browser())
  // The inbox is another service at 1177: when it fails, the journals are still done.
  const inboxOf = async personnummer => {
    try { await inbox({ page, session, alive, root, limit, renderer, personnummer }) } catch (error) {
      if (!alive()) return
      session.progress.failed++
      session.note('Inkorgen kunde inte hämtas; journalerna är klara')
      console.warn('[journal] inbox failed', { code: error.code, name: error.name, message: String(error.message).slice(0, 200) })
    }
  }
  try {
    const own = await collectActive(page, { root, session, alive, limit, renderer })
    for (const id of others) {
      if (!alive()) return
      await page.goto(changeJournal(id), { waitUntil: 'domcontentloaded', timeout: 30_000 })
      await collectActive(page, { root, session, alive, limit, renderer })
    }
    if (inbox && own && alive()) await inboxOf(own)
  } finally {
    await renderer.close()
    // Leave 1177 on one's own journal, as a normal login starts.
    if (others.length && alive()) await page.goto(changeJournal(OWN_JOURNAL), { waitUntil: 'domcontentloaded', timeout: 30_000 }).catch(() => {})
  }
}
