import { awaitPerson } from './journal.mjs'
import { onJournal, onLoginPage, openBrowser, qrLocator, sameDeviceUrl, startBankId } from './browser.mjs'

const LOGIN_TIMEOUT_MS = 5 * 60 * 1000
const RUN_TIMEOUT_MS = 3 * 60 * 60 * 1000

/**
 * The one browser session: BankID login, then the journal download. Only one runs at a time; it
 * lives in memory and ends (browser closed) when the download finishes, fails or is cancelled.
 *
 * states: idle → starting → login → collecting → done | failed | cancelled
 *         (with hold: login → exploring, kept open for the debug interface)
 */
export class Session {
  constructor({ chromium, collect, hold = false, now = Date.now }) {
    this.chromium = chromium; this.collect = collect; this.hold = hold; this.now = now
    this.reset()
  }
  reset() {
    this.state = 'idle'; this.error = null; this.launchUrl = null; this.browser = null; this.page = null
    this.log = []; this.progress = { persons: [], saved: 0, skipped: 0, failed: 0 }
    this.startedAt = null; this.finishedAt = null; this.run = 0
  }
  note(text) {
    this.log.push({ at: new Date(this.now()).toISOString(), text })
    if (this.log.length > 300) this.log.splice(0, this.log.length - 300)
    console.log(`[journal] ${text}`)
  }
  get active() { return ['starting', 'login', 'collecting', 'exploring'].includes(this.state) }

  status() {
    return {
      state: this.state, error: this.error, startedAt: this.startedAt, finishedAt: this.finishedAt,
      launchUrl: this.state === 'login' ? this.launchUrl : null,
      progress: this.progress, log: this.log.slice(-80),
    }
  }

  async start() {
    if (this.active) return this.status()
    await this.close()
    this.reset()
    const run = ++this.run
    this.state = 'starting'; this.startedAt = new Date(this.now()).toISOString()
    this.note('Öppnar 1177')
    void this.drive(run)
    return this.status()
  }

  async drive(run) {
    const current = () => run === this.run && this.active
    const deadline = setTimeout(() => { if (current()) void this.fail('TIMEOUT', 'Körningen tog för lång tid och avbröts') }, RUN_TIMEOUT_MS)
    try {
      const { browser, page } = await openBrowser(this.chromium)
      if (!current()) { await browser.close(); return }
      this.browser = browser; this.page = page
      if (onLoginPage(page)) {
        await startBankId(page)
        if (!current()) return
        this.state = 'login'
        this.note('Väntar på BankID')
        const until = this.now() + LOGIN_TIMEOUT_MS
        while (current() && !onJournal(page)) {
          if (this.now() > until) return this.fail('LOGIN_TIMEOUT', 'Inloggningen tog för lång tid')
          if (await page.getByRole('button', { name: /försök igen/i }).isVisible().catch(() => false))
            return this.fail('LOGIN_EXPIRED', 'BankID-förfrågan gick ut. Starta om.')
          await page.waitForTimeout(1000)
        }
        if (!current()) return
        await page.waitForLoadState('domcontentloaded').catch(() => {})
      }
      this.launchUrl = null
      this.note('Inloggad')
      // Let 1177 finish its own landing page: a navigation right after login can end the session.
      if (!this.hold) await awaitPerson(page, { alive: current })
      if (!current()) return
      if (this.hold) { this.state = 'exploring'; this.note('Felsökningsläge: webbläsaren hålls öppen'); return }
      this.state = 'collecting'
      await this.collect({ page, session: this, alive: current })
      if (!current()) return
      this.state = 'done'; this.finishedAt = new Date(this.now()).toISOString()
      const { saved, skipped, failed } = this.progress
      this.note(`Klart: ${saved} nya filer, ${skipped} fanns redan, ${failed} misslyckades`)
      await this.close()
    } catch (error) {
      if (current()) await this.fail(error.code || 'FAILED', error.userMessage || 'Något gick fel mot 1177', error)
    } finally {
      clearTimeout(deadline)
    }
  }

  async fail(code, message, error) {
    this.state = 'failed'; this.error = code; this.finishedAt = new Date(this.now()).toISOString()
    this.note(message)
    if (error) console.warn('[journal] failure', { code, name: error.name, message: String(error.message || '').slice(0, 300) })
    await this.close()
  }

  async cancel() {
    if (!this.active) return this.status()
    this.state = 'cancelled'; this.finishedAt = new Date(this.now()).toISOString()
    this.note('Avbruten')
    await this.close()
    return this.status()
  }

  /** BankID on this device: the launch URL for the person's own device; the QR view goes away. */
  async sameDevice() {
    if (this.state !== 'login' || !this.page) return { error: 'NOT_IN_LOGIN' }
    if (!this.launchUrl) this.launchUrl = await sameDeviceUrl(this.page).catch(() => null)
    if (!this.launchUrl) return { error: 'NO_LAUNCH' }
    this.note('BankID öppnas på den här enheten')
    return { launchUrl: this.launchUrl }
  }

  async qr() {
    if (this.state !== 'login' || !this.page) return null
    const qr = qrLocator(this.page)
    if (!(await qr.isVisible().catch(() => false))) return null
    return qr.screenshot({ type: 'png', animations: 'disabled', timeout: 5000 }).catch(() => null)
  }

  async close() {
    const browser = this.browser
    this.browser = null; this.page = null
    await browser?.close().catch(() => {})
  }
}
