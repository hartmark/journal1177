import { createHash } from 'node:crypto'
import { readdir, readFile, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'

const PNR = /^\d{8}-\d{4}$/
const ENTRY = /^[0-9a-f]{16}$/
const entryId = key => createHash('sha256').update(key).digest('hex').slice(0, 16)

/**
 * Read access to what was downloaded: the journals under the root and their entries, from each
 * person's index. Files are only ever served by their index entry, resolved inside that person's
 * folder, so a request cannot name a path.
 */
export class Library {
  constructor(root) { this.root = resolve(root); this.texts = new Map() }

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
      .filter(([key, item]) => !item.alias && !key.endsWith(':html') && item.path)
      .map(([key, item]) => ({
        id: entryId(key), date: item.date || '', type: item.type || '', category: item.category || '',
        title: item.title || '', unit: item.unit || '', html: !!items[`${key}:html`]?.path, pdf: /\.pdf$/i.test(item.path),
      }))
      .sort((a, b) => b.date.localeCompare(a.date) || a.category.localeCompare(b.category))
  }

  /** The file of one entry ('pdf' or 'html'): { path, name } inside the person's folder, or null. */
  async file(pnr, id, kind) {
    if (!PNR.test(pnr) || !ENTRY.test(id) || !['pdf', 'html'].includes(kind)) return null
    const index = await this.index(pnr)
    if (!index?.items) return null
    const key = Object.keys(index.items).find(k => !k.endsWith(':html') && entryId(k) === id)
    const item = key && index.items[kind === 'html' ? `${key}:html` : key]
    if (!item?.path || item.alias) return null
    const dir = resolve(this.root, pnr)
    const path = resolve(dir, item.path)
    if (!path.startsWith(dir + sep)) return null
    return { path, name: item.path.split('/').pop() }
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
