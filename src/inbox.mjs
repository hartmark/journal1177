import { contentHash, fileName } from './journal.mjs'
import { isPdf, MAX_FILE } from './browser.mjs'
import { entryDocument } from './render.mjs'
import { PersonStore, safeSegment } from './store.mjs'

const INBOX = 'https://e-tjanster.1177.se/mvk/messageList.xhtml'
const API = '/api/core/inbox/message'
export const CATEGORY = 'Inkorg'

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
/** 1177's UTC timestamp as a Swedish date ("2026-12-01") or date and time ("2026-12-01 14:05"). */
export function localDate(iso, time = false) {
  const at = new Date(iso)
  if (!iso || Number.isNaN(at.getTime())) return ''
  return at.toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm', year: 'numeric', month: '2-digit', day: '2-digit', ...(time ? { hour: '2-digit', minute: '2-digit' } : {}) })
}

/** The part of a thread's keys that stays the same when the thread gets a new message. */
export const threadPrefix = thread => `inbox:${thread.id}|`
/** One version of a thread: a reply or a new status gives a new key, so the thread is fetched again. */
export const threadKey = thread => `${threadPrefix(thread)}${thread.messageDate}|${thread.threadLabel || ''}|${thread.messagesInThread ?? ''}|1`

/** A thread handled by 1177's case service: its case number. Null for any other link. */
export function caseId(thread) {
  try {
    const url = new URL(thread.messageUrl)
    if (url.protocol !== 'https:' || url.host !== 'arende.1177.se') return null
    return /^\/inkorg\/(\d+)\/?$/.exec(url.pathname)?.[1] || null
  } catch { return null }
}

/**
 * How a thread is fetched: 'message' (the inbox's own text), 'case' (the case service), 'unread'
 * (a case not yet read: opening it may mark it read at 1177, so it waits), 'elsewhere' (a link
 * to some other service).
 */
export function threadKind(thread) {
  if (!thread.messageUrl) return 'message'
  if (!caseId(thread)) return 'elsewhere'
  return thread.readStatus === 'UNREAD' ? 'unread' : 'case'
}

/** An inbox thread's messages as one document body, in 1177's own order (newest first). */
export function threadHtml(messages) {
  return messages.map(message => `<section class="message"><h2>${escape(message.title || message.threadTitle)}</h2>
<p class="sent">${escape([localDate(message.messageDate, true), message.facilityName].filter(Boolean).join(', '))}</p>
${String(message.messageText || '')}</section>`).join('\n')
}

/** Every file attached anywhere in a case, once, deleted ones left out. */
export function attachments(node, found = new Map()) {
  if (Array.isArray(node)) for (const item of node) attachments(item, found)
  else if (node && typeof node === 'object') {
    for (const [key, value] of Object.entries(node)) {
      if (key === 'attachmentList' && Array.isArray(value)) {
        for (const file of value) if (file?.id && !file.isDeleted) found.set(file.id, { id: String(file.id), name: String(file.name || 'bilaga') })
      } else attachments(value, found)
    }
  }
  return [...found.values()]
}

/** "2026-12-01 Rubrik - filen.pdf": both parts shortened so the extension always survives. */
export function attachmentName({ date, title }, name) {
  const ext = /\.[A-Za-z0-9]{1,5}$/.exec(String(name).trim())?.[0] || ''
  const clean = safeSegment(String(name).trim().slice(0, ext ? -ext.length : undefined), 'bilaga')
  return safeSegment(`${`${date} ${safeSegment(title, CATEGORY)}`.slice(0, 55).trim()} - ${clean.slice(0, 50).trim()}${ext}`)
}

/** GET a JSON resource with the logged-in page's own session. Nothing here ever changes anything at 1177. */
async function getJson(page, path) {
  const result = await page.evaluate(async path => {
    const response = await fetch(path, { credentials: 'same-origin', headers: { Accept: 'application/json' } })
    return response.ok ? { body: await response.json() } : { status: response.status }
  }, path)
  if (!('body' in result)) throw Object.assign(new Error(`HTTP ${result.status}`), { code: `HTTP_${result.status}` })
  return result.body
}

async function openInbox(page) {
  await page.goto(INBOX, { waitUntil: 'domcontentloaded', timeout: 30_000 })
  // Single sign-on: Inera's login answers by itself and posts back, ending on the message list.
  await page.waitForURL(url => url.hostname === 'e-tjanster.1177.se' && /^\/messageList/.test(url.pathname), { waitUntil: 'domcontentloaded', timeout: 25_000 })
}

async function listThreads(page) {
  const list = await getJson(page, API)
  if (!Array.isArray(list)) throw Object.assign(new Error('inbox list is not a list'), { code: 'LAYOUT_CHANGED' })
  return list.filter(thread => thread?.id != null && thread.messageDate)
}

/** A case as the case service shows it: { html, files }. */
async function fetchCase(page, thread) {
  const id = caseId(thread)
  const [response] = await Promise.all([
    page.waitForResponse(r => { const u = new URL(r.url()); return u.host === 'arende.1177.se' && u.pathname === `/api/1.0/citizen/cases/${id}` }, { timeout: 30_000 }),
    page.goto(`https://arende.1177.se/inkorg/${id}`, { waitUntil: 'domcontentloaded', timeout: 30_000 }),
  ])
  if (!response.ok()) throw Object.assign(new Error(`case HTTP ${response.status()}`), { code: `HTTP_${response.status()}` })
  const data = await response.json()
  await page.locator('etj-citizen-inbox-thread-message').first().waitFor({ state: 'attached', timeout: 15_000 })
  const root = page.locator('etj-citizen-feature-citizen-inbox-thread').first()
  for (let last = -1, i = 0; i < 15; i++) {
    const now = await root.evaluate(el => el.textContent.length)
    if (now === last) break
    last = now
    await page.waitForTimeout(300)
  }
  const { html, shown } = await root.evaluate(el => {
    const copy = el.cloneNode(true)
    const shown = copy.querySelectorAll('etj-citizen-inbox-thread-message').length
    // The title is in the document's own header; dialogs and links only work at 1177.
    for (const node of copy.querySelectorAll('h1, hr, id-dialog, a.print\\:\\!hidden')) node.remove()
    return { html: copy.innerHTML, shown }
  })
  if (Array.isArray(data?.messages) && shown < data.messages.length) throw Object.assign(new Error(`case shows ${shown} of ${data.messages.length} messages`), { code: 'INCOMPLETE' })
  return { html, files: attachments(data?.messages).map(file => ({ ...file, path: `/file/api/1.0/fileservice/citizen/case/${id}/files/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}` })) }
}

async function fetchFile(page, path) {
  const result = await page.evaluate(async ({ path, max }) => {
    const response = await fetch(path, { credentials: 'same-origin' })
    if (!response.ok) return { error: `HTTP_${response.status}` }
    if (/text\/html/i.test(response.headers.get('content-type') || '')) return { error: 'NOT_A_FILE' }
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (bytes.length > max) return { error: 'TOO_LARGE' }
    let out = ''
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return { base64: btoa(out) }
  }, { path, max: MAX_FILE })
  if (result.error) throw Object.assign(new Error(`attachment ${result.error}`), { code: result.error })
  return Buffer.from(result.base64, 'base64')
}

/**
 * The login's own inbox, every thread not already saved, into <root>/<personnummer>/Inkorg/. Only
 * reads: nothing is marked read, archived or deleted. A thread with a new message is saved again
 * in full; the earlier copy stays on disk but is marked superseded.
 */
export async function collectInbox({ page, session, alive, root, personnummer, renderer, limit = 0 }) {
  await openInbox(page)
  const profile = await getJson(page, '/api/core/userprofile')
  if (profile?.agent) throw Object.assign(new Error('acting for someone else'), { code: 'AGENT_MODE' })
  const threads = await listThreads(page)
  const store = await new PersonStore(root, personnummer).load()
  const kinds = Object.groupBy(threads, threadKind)
  const wanted = [...(kinds.message || []), ...(kinds.case || [])]
  const fresh = wanted.filter(thread => !store.has(threadKey(thread)))
  session.progress.skipped += wanted.length - fresh.length
  session.note(`Inkorgen: ${threads.length} trådar, ${fresh.length} nya eller ändrade`)
  if (kinds.unread) session.note(`Inkorgen: ${kinds.unread.length} olästa ärenden hämtas först när du har läst dem på 1177`)
  if (kinds.elsewhere) session.note(`Inkorgen: ${kinds.elsewhere.length} meddelanden ligger i en annan tjänst och hämtas inte`)

  let done = 0, failedInRow = 0
  for (const thread of fresh) {
    if (!alive()) return
    if (limit && done >= limit) break
    done++
    try {
      await saveThread({ page, thread, store, session, personnummer, renderer })
      failedInRow = 0
    } catch (error) {
      session.progress.failed++
      session.note(`Inkorgen: kunde inte hämta meddelandet från ${localDate(thread.messageDate)}`)
      console.warn('[journal] inbox thread failed', { kind: threadKind(thread), code: error.code, name: error.name, message: String(error.message).slice(0, 120) })
      if (++failedInRow >= 5) throw Object.assign(new Error('too many failures'), { code: 'STOPPED' })
    }
  }

  // Reading is meant to leave every unread thread unread: say so if 1177 disagrees.
  const unread = threads.filter(thread => thread.readStatus === 'UNREAD')
  if (unread.length && done && alive()) {
    await openInbox(page)
    const now = new Map((await listThreads(page)).map(thread => [thread.id, thread.readStatus]))
    const read = unread.filter(thread => now.get(thread.id) === 'READ').length
    if (read) session.note(`Inkorgen: ${read} olästa meddelanden står nu som lästa på 1177`)
  }
}

async function saveThread({ page, thread, store, session, personnummer, renderer }) {
  const key = threadKey(thread)
  let html, files = []
  if (threadKind(thread) === 'case') ({ html, files } = await fetchCase(page, thread))
  else {
    const messages = await getJson(page, `${API}/${encodeURIComponent(thread.id)}`)
    if (!Array.isArray(messages) || !messages.length) throw Object.assign(new Error('no messages'), { code: 'NO_MESSAGES' })
    html = threadHtml(messages)
    if (messages.some(message => message.hasAttachment)) session.note(`Inkorgen: en bilaga från ${localDate(thread.messageDate)} kunde inte hämtas`)
  }
  const contentSha = contentHash(html)
  const earlier = store.versions(threadPrefix(thread))
  const same = earlier.find(k => store.index.items[k].contentSha === contentSha)
  if (same) {
    await store.alias(key, { sameAs: same })
    session.progress.skipped++
    return
  }
  const meta = { date: localDate(thread.messageDate), category: CATEGORY, title: thread.threadTitle || 'Meddelande', unit: thread.facilityName || '' }
  const record = { ...meta, type: 'Inbox', label: thread.threadLabel || '', contentSha }
  for (const file of files) {
    const fileKey = `${key}:file:${file.id}`
    if (store.has(fileKey)) continue
    const buffer = await fetchFile(page, file.path)
    if (/\.pdf$/i.test(file.name) && !isPdf(buffer)) throw Object.assign(new Error('attachment is not a PDF'), { code: 'NOT_A_FILE' })
    await store.save(fileKey, CATEGORY, attachmentName(meta, file.name), buffer, { ...meta, type: 'Attachment', name: file.name })
  }
  const document = entryDocument({ ...meta, status: thread.threadLabel, source: '1177 Inkorg', personnummer, fetchedAt: new Date().toISOString().slice(0, 10) }, html)
  const pdf = await renderer.pdf(document)
  const name = fileName(meta)
  if (!store.has(`${key}:html`)) await store.save(`${key}:html`, CATEGORY, name.replace(/\.pdf$/, '.html'), Buffer.from(document, 'utf8'), record)
  await store.save(key, CATEGORY, name, pdf, record)
  if (earlier.length) await store.supersede(earlier, key)
  session.progress.saved++
}
