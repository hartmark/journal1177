import test from 'node:test'
import assert from 'node:assert/strict'
import { onJournal } from '../src/browser.mjs'
import { awaitPerson } from '../src/journal.mjs'

// A page whose state advances one step each time it is waited on (the last step stays).
const fakePage = (steps, { stuck = false } = {}) => {
  let i = 0, gotos = 0
  const now = () => steps[Math.min(i, steps.length - 1)]
  return {
    url: () => now().url,
    locator: () => ({ first: () => ({ textContent: async () => now().text ?? '' }) }),
    evaluate: async () => ({}),
    goto: async () => { gotos++; i++ },
    get gotos() { return gotos },
    waitForTimeout: async () => { if (!stuck) i++; await new Promise(resolve => setTimeout(resolve, 5)) },
  }
}
const at = (path, text) => ({ url: `https://journalen.1177.se${path}`, text })

test("the login's redirect chain is not yet Journalen", () => {
  assert.equal(onJournal(fakePage([at('/AuthServices/Acs')])), false)
  assert.equal(onJournal(fakePage([at('/Dashboard')])), true)
  assert.equal(onJournal(fakePage([{ url: 'https://idp.invanar-idp.inera.se/x' }])), false)
})

test('waits for a personnummer that arrives late', async () => {
  // 191212121212: the Swedish Tax Agency's well-known test number.
  const pnr = await awaitPerson(fakePage([at('/'), at('/Dashboard'), at('/Dashboard', '19121212-1212')]), { timeout: 2000 })
  assert.ok(pnr)
})

test('a lost session is reported as logged out, at once', async () => {
  const start = Date.now()
  await assert.rejects(awaitPerson(fakePage([at('/Dashboard'), at('/LoggedOut/TimedOut')])), { code: 'LOGGED_OUT' })
  await assert.rejects(awaitPerson(fakePage([{ url: 'https://idp.invanar-idp.inera.se/x' }])), { code: 'LOGGED_OUT' })
  assert.ok(Date.now() - start < 1000)
})

test('a page without a personnummer names its path', async () => {
  await assert.rejects(awaitPerson(fakePage([at('/Nyhet')]), { timeout: 30 }), error =>
    error.code === 'LAYOUT_CHANGED' && error.userMessage.includes('/Nyhet') && error.message.includes('journalen.1177.se/Nyhet'))
})

test('stops quietly when cancelled', async () => {
  assert.equal(await awaitPerson(fakePage([at('/')]), { alive: () => false }), null)
})

test('a login left on a page without a personnummer gets the dashboard reloaded', async () => {
  const page = fakePage([at('/'), at('/Dashboard', '19121212-1212')], { stuck: true })
  assert.ok(await awaitPerson(page, { timeout: 2000, retryAfter: 20 }))
  assert.equal(page.gotos, 1)
})
