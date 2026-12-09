import { isPdf, MAX_FILE } from './browser.mjs'

const EXT = { 'application/pdf': '.pdf', 'text/plain': '.txt', 'text/html': '.html', 'application/zip': '.zip', 'image/png': '.png', 'image/jpeg': '.jpg', 'application/xml': '.xml', 'text/xml': '.xml', 'application/json': '.json' }

function filenameFrom(disposition) {
  if (!disposition) return null
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(disposition)
  if (star) { try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')) } catch { /* fall through */ } }
  const plain = /filename\s*=\s*"?([^";]+)"?/.exec(disposition)
  return plain ? plain[1].trim() : null
}

async function readDownload(download) {
  try {
    const stream = await download.createReadStream()
    if (!stream) return null
    const chunks = []; let size = 0
    for await (const chunk of stream) {
      size += chunk.length
      if (size > MAX_FILE) { stream.destroy(); return null }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks)
  } finally { await download.delete().catch(() => {}) }
}

/**
 * Run `click` and return the first file it produces: a browser download, a file response
 * (Content-Disposition: attachment, or a PDF), or a PDF opened as a blob: tab. Null when nothing
 * arrives within `wait` ms. { buffer, filename, type, ext, via }
 */
export async function captureFile(page, click, { wait = 20_000 } = {}) {
  const context = page.context()
  let done
  const result = new Promise(resolve => { done = resolve })
  const listeners = []
  const on = (target, event, fn) => { target.on(event, fn); listeners.push(() => target.off(event, fn)) }

  const onDownload = async download => {
    const buffer = await readDownload(download).catch(() => null)
    if (buffer) done({ buffer, filename: download.suggestedFilename(), type: isPdf(buffer) ? 'application/pdf' : null, via: 'download' })
  }
  on(page, 'download', onDownload)
  on(context, 'response', async response => {
    try {
      const headers = response.headers()
      const type = (headers['content-type'] || '').split(';')[0].trim().toLowerCase()
      const disposition = headers['content-disposition'] || ''
      if (!response.ok() || response.request().method() === 'OPTIONS') return
      if (!/attachment/i.test(disposition) && type !== 'application/pdf') return
      // A real download is also reported as a download event; the body is read from whichever lands first.
      const buffer = await response.body().catch(() => null)
      if (!buffer || buffer.length > MAX_FILE) return
      done({ buffer, filename: filenameFrom(disposition), type: type || null, via: 'response' })
    } catch { /* a body that is not readable is not the file */ }
  })
  on(context, 'page', popup => {
    if (popup === page) return
    popup.on('download', onDownload)
    void popup.waitForLoadState('domcontentloaded', { timeout: 10_000 }).then(async () => {
      if (!popup.url().startsWith('blob:')) return
      const base64 = await popup.evaluate(async url => {
        const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer())
        let out = ''
        for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
        return btoa(out)
      }, popup.url())
      const buffer = Buffer.from(base64, 'base64')
      if (buffer.length <= MAX_FILE) done({ buffer, filename: null, type: isPdf(buffer) ? 'application/pdf' : null, via: 'blob' })
    }).catch(() => {}).finally(() => setTimeout(() => { void popup.close().catch(() => {}) }, 3000))
  })
  try {
    await click()
    const file = await Promise.race([result, new Promise(resolve => setTimeout(() => resolve(null), wait))])
    if (file) file.ext = EXT[file.type] || (file.filename && /\.[a-z0-9]{2,5}$/i.exec(file.filename)?.[0]) || ''
    return file
  } finally {
    for (const off of listeners) off()
  }
}
