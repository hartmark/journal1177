import { mkdir, readFile, rename, writeFile, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { sha256 } from './browser.mjs'

/** "199001011234", "19900101-1234" or "900101-1234" → "19900101-1234"; null when it is not a personnummer. */
export function normalizePersonnummer(raw) {
  const digits = String(raw || '').replace(/[\s-+]/g, '')
  let full
  if (/^\d{12}$/.test(digits)) full = digits
  else if (/^\d{10}$/.test(digits)) {
    const yy = Number(digits.slice(0, 2))
    const now = new Date().getFullYear() % 100
    full = (yy > now ? '19' : '20') + digits
  } else return null
  const month = Number(full.slice(4, 6)), day = Number(full.slice(6, 8))
  // Samordningsnummer add 60 to the day.
  if (month < 1 || month > 12 || !((day >= 1 && day <= 31) || (day >= 61 && day <= 91))) return null
  if (!luhn(full.slice(2))) return null
  return `${full.slice(0, 8)}-${full.slice(8)}`
}

function luhn(ten) {
  let sum = 0
  for (let i = 0; i < 10; i++) {
    let d = Number(ten[i]) * (i % 2 === 0 ? 2 : 1)
    if (d > 9) d -= 9
    sum += d
  }
  return sum % 10 === 0
}

/** One path segment: no separators, control characters or leading dots; at most 120 characters. */
export function safeSegment(raw, fallback = 'namnlös') {
  const clean = String(raw || '')
    .normalize('NFC')
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
    // Dot-only words ("..") and leading dots (hidden files) go.
    .replace(/(^|\s)\.+(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 120)
    .trim()
  return clean || fallback
}

const INDEX = '.journal-index.json'

/** Whether an index key is an entry of its own, not the HTML twin or an attachment of one. */
export const isEntryKey = key => !/:html$|:file:/.test(key)

/**
 * The folder of one person: <root>/<personnummer>/. Its index records every downloaded item by a
 * stable key, so the next run fetches only what is new.
 */
export class PersonStore {
  constructor(root, personnummer) {
    this.dir = join(root, personnummer)
    this.indexPath = join(this.dir, INDEX)
    this.index = null
  }
  async load() {
    try {
      const parsed = JSON.parse(await readFile(this.indexPath, 'utf8'))
      this.index = parsed && parsed.version === 1 && parsed.items ? parsed : { version: 1, items: {} }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      this.index = { version: 1, items: {} }
    }
    return this
  }
  has(key) { return Object.hasOwn(this.index.items, key) }
  /** The key of the first saved item whose field equals value, or null. */
  findBy(field, value) {
    for (const [key, item] of Object.entries(this.index.items)) if (!item.alias && item[field] === value && isEntryKey(key)) return key
    return null
  }
  /** Whether the same bytes were already saved under another key (a note listed twice). */
  hasContent(hash) { return Object.values(this.index.items).some(item => item.sha256 === hash) }

  /**
   * Write the file under <category>/<name>, never over another file (a "(2)" suffix instead), and
   * record it. Write then rename, so an interrupted run leaves no half file under the real name.
   */
  async save(key, category, name, buffer, meta = {}) {
    const hash = sha256(buffer)
    const folder = join(this.dir, safeSegment(category, 'Övrigt'))
    await mkdir(folder, { recursive: true })
    const base = safeSegment(name)
    const dot = base.lastIndexOf('.')
    const [stem, ext] = dot > 0 ? [base.slice(0, dot), base.slice(dot)] : [base, '']
    let target = join(folder, base)
    for (let n = 2; await exists(target); n++) target = join(folder, `${stem} (${n})${ext}`)
    const partial = join(folder, `.${process.pid}.${Date.now()}.part`)
    await writeFile(partial, buffer, { mode: 0o600 })
    await rename(partial, target)
    this.index.items[key] = { path: target.slice(this.dir.length + 1), sha256: hash, size: buffer.length, savedAt: new Date().toISOString(), ...meta }
    await this.flush()
    return target
  }
  /** Record a key without a file of its own (its bytes were saved under another key). */
  async alias(key, meta = {}) {
    this.index.items[key] = { alias: true, savedAt: new Date().toISOString(), ...meta }
    await this.flush()
  }
  /** The saved entries whose key starts with prefix: the versions of one inbox thread. */
  versions(prefix) {
    return Object.entries(this.index.items).filter(([key, item]) => key.startsWith(prefix) && isEntryKey(key) && !item.alias).map(([key]) => key)
  }
  /** Mark earlier versions as replaced by another entry: their files stay, the reader shows the new one. */
  async supersede(keys, by) {
    for (const key of keys) this.index.items[key].supersededBy = by
    await this.flush()
  }
  async flush() {
    await mkdir(dirname(this.indexPath), { recursive: true })
    const partial = `${this.indexPath}.${process.pid}.part`
    await writeFile(partial, JSON.stringify(this.index, null, 2), { mode: 0o600 })
    await rename(partial, this.indexPath)
  }
}

async function exists(path) {
  try { await stat(path); return true } catch (error) { if (error.code === 'ENOENT') return false; throw error }
}
