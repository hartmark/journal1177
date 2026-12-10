import { chromium } from 'playwright'
import { createServer } from './server.mjs'
import { startDebugServer } from './debug.mjs'
import { Session } from './session.mjs'
import { collectJournal } from './journal.mjs'
import { collectInbox } from './inbox.mjs'
import { Library } from './library.mjs'

// Where journals are saved (one folder per personnummer). Set JOURNAL_DIR in .env.
const root = process.env.JOURNAL_DIR || './data'
const debug = process.env.JOURNAL_DEBUG === '1'

const session = new Session({
  chromium,
  hold: debug && process.env.JOURNAL_HOLD === '1',
  collect: context => collectJournal({ ...context, root, inbox: collectInbox, debugDir: debug ? process.env.JOURNAL_DEBUG_DIR || null : null }),
})
const auth = process.env.BASIC_AUTH_USER && process.env.BASIC_AUTH_PASSWORD
  ? { user: process.env.BASIC_AUTH_USER, password: process.env.BASIC_AUTH_PASSWORD } : null
if (!auth) console.warn('[journal] no BASIC_AUTH_USER/BASIC_AUTH_PASSWORD: the page and the journals are open to anyone who reaches this port')
const server = createServer(session, { origin: process.env.PUBLIC_ORIGIN || null, library: new Library(root), auth })
server.requestTimeout = 30_000
server.headersTimeout = 10_000
server.listen(Number(process.env.PORT || 8080), process.env.HOST || '127.0.0.1', () => console.log(`[journal] listening, saving under ${root}`))
const debugServer = debug ? startDebugServer(session, { dir: process.env.JOURNAL_DEBUG_DIR || null, root }) : null

async function stop() {
  server.close(); debugServer?.close()
  await session.close()
  process.exit(0)
}
process.on('SIGTERM', () => { void stop() })
process.on('SIGINT', () => { void stop() })
