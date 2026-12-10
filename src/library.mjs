import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { labRows, analysisKey } from './lab.mjs'
import { isEntryKey } from './store.mjs'

const PNR = /^\d{8}-\d{4}$/
const ENTRY = /^[0-9a-f]{16}$/
const entryId = key => createHash('sha256').update(key).digest('hex').slice(0, 16)

/**
 * Read access to what was downloaded: the journals under the root and their entries, from each
 * person's index. Files are only ever served by their index entry, resolved inside that person's
 * folder, so a request cannot name a path.
 */
export class Library {
  constructor(root) { this.root = resolve(root); this.texts = new Map(); this.labs = new Map() }

  async journals() {
    let names = []
    try { names = await readdir(this.root) } catch (error) { if (error.code === 'ENOENT') return []; throw error }
    const out = []
    for (const name of names.filter(n => PNR.test(n)).sort()) {
      const entries = await this.entries(name).catch(() => null)
      if (entries) out.push({ personnummer: name, entries: entries.length, newest: entries[0]?.date || null })
    }
    return out
  }

  async index(pnr) {
    if (!PNR.test(pnr)) return null
    try { return JSON.parse(await readFile(join(this.root, pnr, '.journal-index.json'), 'utf8')) } catch { return null }
  }

  /** The person's entries, newest first: one per saved PDF, with its HTML twin when there is one. */
  async entries(pnr) {
    const index = await this.index(pnr)
    if (!index?.items) return null
    const items = index.items
    return Object.entries(items)
      .filter(([key, item]) => !item.alias && !item.supersededBy && isEntryKey(key) && item.path)
      .map(([key, item]) => ({
        id: entryId(key), date: item.date || '', type: item.type || '', category: item.category || '',
        title: item.title || '', unit: item.unit || '', html: !!items[`${key}:html`]?.path, pdf: /\.pdf$/i.test(item.path),
        files: this.attachmentKeys(items, key).map(k => items[k].name || items[k].path.split('/').pop()),
      }))
      .sort((a, b) => b.date.localeCompare(a.date) || a.category.localeCompare(b.category))
  }

  /** The file of one entry ('pdf' or 'html'): { path, name } inside the person's folder, or null. */
  async file(pnr, id, kind) {
    if (!PNR.test(pnr) || !ENTRY.test(id) || !['pdf', 'html'].includes(kind)) return null
    const index = await this.index(pnr)
    if (!index?.items) return null
    const key = Object.keys(index.items).find(k => isEntryKey(k) && entryId(k) === id)
    return key ? this.inside(pnr, index.items[kind === 'html' ? `${key}:html` : key]) : null
  }

  attachmentKeys(items, key) {
    return Object.keys(items).filter(k => k.startsWith(`${key}:file:`) && items[k].path)
  }

  /** An entry's nth attached file: { path, name }, or null. */
  async attachment(pnr, id, n) {
    if (!PNR.test(pnr) || !ENTRY.test(id) || !Number.isInteger(n) || n < 0) return null
    const index = await this.index(pnr)
    if (!index?.items) return null
    const key = Object.keys(index.items).find(k => isEntryKey(k) && entryId(k) === id)
    return key ? this.inside(pnr, index.items[this.attachmentKeys(index.items, key)[n]]) : null
  }

  inside(pnr, item) {
    if (!item?.path || item.alias) return null
    const dir = resolve(this.root, pnr)
    const path = resolve(dir, item.path)
    if (!path.startsWith(dir + sep)) return null
    return { path, name: item.path.split('/').pop() }
  }

  /**
   * Every saved result of one analysis, oldest first. The analysis is named by analysisKey(); names
   * that share a valid NPU code with it (the same analysis renamed over the years) count as it too.
   */
  async lab(pnr, name) {
    const index = await this.index(pnr)
    if (!index?.items) return null
    const wanted = analysisKey(name)
    const all = []
    for (const [key, item] of Object.entries(index.items)) {
      if (!key.endsWith(':html')) continue
      const base = index.items[key.slice(0, -5)]
      const file = this.inside(pnr, item)
      if (!file || !base || base.alias) continue
      const rows = await this.labRowsOf(file.path)
      for (const row of rows) all.push({ ...row, entry: entryId(key.slice(0, -5)), date: (row.at || base.date || '').slice(0, 10), title: base.title || '' })
    }
    const codes = new Set(all.filter(r => r.key === wanted && r.npu).map(r => r.npu))
    const seen = new Set()
    const results = all
      .filter(r => r.key === wanted || (r.npu && codes.has(r.npu)))
      .filter(r => { const id = `${r.entry}|${r.key}|${r.at}|${r.value}`; return !seen.has(id) && seen.add(id) })
      .sort((a, b) => a.at.localeCompare(b.at) || a.date.localeCompare(b.date))
    if (!results.length) return { name: '', results: [] }
    const latest = results.at(-1)
    return {
      name: latest.name, unit: latest.unit, reference: latest.reference,
      results: results.map(({ at, date, value, number, abnormal, reference, entry, title, name }) => ({ at, date, value, number, abnormal, reference, entry, title, name })),
    }
  }

  async labRowsOf(path) {
    const { mtimeMs } = await stat(path)
    const cached = this.labs.get(path)
    if (cached?.mtimeMs === mtimeMs) return cached.rows
    const html = await readFile(path, 'utf8')
    const rows = html.includes('cumulative-link') ? labRows(html) : []
    this.labs.set(path, { mtimeMs, rows })
    return rows
  }

  /** Entries whose text contains every word of the query (case-insensitive). */
  async search(pnr, query) {
    const words = String(query || '').toLocaleLowerCase('sv').split(/\s+/).filter(w => w.length >= 2).slice(0, 8)
    const entries = await this.entries(pnr)
    if (!entries || !words.length) return entries ? [] : null
    const hits = []
    for (const entry of entries) {
      const text = `${entry.category} ${entry.title} ${entry.unit} ${entry.html ? await this.text(pnr, entry.id) : ''}`.toLocaleLowerCase('sv')
      if (words.every(word => text.includes(word))) hits.push(entry)
    }
    return hits
  }

  async text(pnr, id) {
    const file = await this.file(pnr, id, 'html')
    if (!file) return ''
    const { mtimeMs } = await stat(file.path)
    const cached = this.texts.get(file.path)
    if (cached?.mtimeMs === mtimeMs) return cached.text
    const text = (await readFile(file.path, 'utf8')).replace(/<style[\s\S]*?<\/style>/gi, ' ').replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ')
    this.texts.set(file.path, { mtimeMs, text })
    return text
  }
}
