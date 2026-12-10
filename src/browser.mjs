import { createHash } from 'node:crypto'

// The site root, not a deep link: a deep link straight after login is answered with "TimedOut".
export const START_URL = 'https://journalen.1177.se/'
export const MAX_FILE = 50 * 1024 * 1024

/** The only origins the browser may load documents from: 1177 itself and Inera's login. */
export function allowedUrl(raw) {
  try {
    const url = new URL(raw)
    if (url.protocol === 'blob:' || raw === 'about:blank') return true
    if (url.protocol !== 'https:' || url.username || url.password || (url.port && url.port !== '443')) return false
    const host = url.hostname
    return host === '1177.se' || host.endsWith('.1177.se') || host === 'inera.se' || host.endsWith('.inera.se')
  } catch { return false }
}

const LAUNCH = /^bankid:\/\/\/?\?autostarttoken=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:&|$)/i

/** Rebuild the BankID launch URL from its token alone: nothing else from the page is passed on. */
export function sameDeviceLaunchUrl(raw) {
  const match = LAUNCH.exec(String(raw || ''))
  return match ? `bankid:///?autostarttoken=${match[1].toLowerCase()}&redirect=null` : null
}

export const isPdf = buffer => buffer.length > 4 && buffer.subarray(0, 5).toString('latin1') === '%PDF-'
export const sha256 = buffer => createHash('sha256').update(buffer).digest('hex')

/** A locked-down Chromium on 1177's start page. */
export async function openBrowser(chromium) {
  const browser = await chromium.launch({ headless: true })
  try {
    const context = await browser.newContext({
      acceptDownloads: true, viewport: { width: 1200, height: 900 }, locale: 'sv-SE', timezoneId: 'Europe/Stockholm',
      // 1177's CDN rejects the default HeadlessChrome user agent on some paths.
      userAgent: `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${browser.version()} Safari/537.36`,
      serviceWorkers: 'block',
    })
    // No request interception (it can lose cookies set on redirects): a main-frame navigation
    // outside 1177/Inera instead closes the browser, ending the session.
    const page = await context.newPage()
    page.on('framenavigated', frame => {
      if (frame === page.mainFrame() && !allowedUrl(frame.url())) {
        console.warn('[journal] navigation outside 1177, closing', { host: (() => { try { return new URL(frame.url()).host } catch { return '?' } })() })
        void browser.close()
      }
    })
    page.setDefaultTimeout(10_000)
    page.on('dialog', dialog => { void dialog.dismiss() })
    await page.goto(START_URL, { waitUntil: 'domcontentloaded', timeout: 30_000 })
    return { browser, context, page }
  } catch (error) {
    await browser.close()
    throw error
  }
}

export const onLoginPage = page => /(^|\.)inera\.se$/.test(new URL(page.url()).hostname)
/** On Journalen itself; /AuthServices is the login's own redirect chain, not yet a session. */
export const onJournal = page => {
  const url = new URL(page.url())
  return url.hostname === 'journalen.1177.se' && !/^\/AuthServices(\/|$)/i.test(url.pathname)
}

/** From Inera's method list to the BankID QR view. Returns once the QR image shows. */
export async function startBankId(page) {
  const qr = page.locator('img.img-qr-code')
  if (await qr.isVisible().catch(() => false)) return
  await page.getByRole('link', { name: 'BankID', exact: true }).click()
  await qr.waitFor({ state: 'visible', timeout: 15_000 })
}

export const qrLocator = page => page.locator('img.img-qr-code').first()

/**
 * Switch Inera's QR view to "BankID på denna enhet" and press its "Öppna BankID": that navigates
 * to bankid:///?autostarttoken=..., which a headless browser cannot open, so the navigation is
 * caught and the launch URL (rebuilt from the token alone) returned. Null when none was caught.
 */
export async function sameDeviceUrl(page) {
  const open = page.locator('button, a', { hasText: /öppna bankid/i }).first()
  if (!(await open.isVisible().catch(() => false))) {
    await page.locator('a, button', { hasText: /starta bankid/i }).first().click()
    await open.waitFor({ state: 'visible', timeout: 10_000 })
  }
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('Page.enable')
    let found = null
    const caught = new Promise(resolve => {
      cdp.on('Page.frameRequestedNavigation', event => {
        const url = sameDeviceLaunchUrl(event.url)
        if (url) { found = url; resolve() }
      })
    })
    await open.click()
    await Promise.race([caught, new Promise(resolve => setTimeout(resolve, 8000))])
    return found
  } finally { await cdp.detach().catch(() => {}) }
}
