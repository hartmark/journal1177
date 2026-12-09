import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Library } from '../src/library.mjs'
import { PersonStore } from '../src/store.mjs'
import { authorized, createServer } from '../src/server.mjs'

const TOLVAN = '19121212-1212'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'journal-lib-'))
  const store = await new PersonStore(root, TOLVAN).load()
  const meta = { date: '2025-03-04', type: 'CareDocumentation', category: 'Anteckningar', title: 'Besök', unit: 'Vårdcentralen Exempel' }
  await store.save('entry:a|1:html', 'Anteckningar', '2025-03-04 Besök.html', Buffer.from('<p>Halsont och feber</p>'), meta)
  await store.save('entry:a|1', 'Anteckningar', '2025-03-04 Besök.pdf', Buffer.from('%PDF-1 a'), meta)
  await store.save('entry:b|1', 'Diagnoser', '2024-01-01 Diagnos.pdf', Buffer.from('%PDF-1 b'), { ...meta, date: '2024-01-01', category: 'Diagnoser', title: 'Diagnos' })
  await store.alias('entry:c|1', { sameAs: 'entry:a|1' })
  // A folder that is not a personnummer is not a journal.
  await mkdir(join(root, 'other'))
  return root
}

test('journals and their entries come from the index, newest first, aliases left out', async () => {
  const root = await fixture()
  try {
    const lib = new Library(root)
    assert.deepEqual(await lib.journals(), [{ personnummer: TOLVAN, entries: 2, newest: '2025-03-04' }])
    const entries = await lib.entries(TOLVAN)
    assert.deepEqual(entries.map(e => [e.date, e.category, e.html, e.pdf]), [['2025-03-04', 'Anteckningar', true, true], ['2024-01-01', 'Diagnoser', false, true]])
    assert.match(entries[0].id, /^[0-9a-f]{16}$/)
    assert.equal(await lib.entries('../etc'), null)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('files are found only through their index entry, inside the person folder', async () => {
  const root = await fixture()
  try {
    const lib = new Library(root)
    const [entry] = await lib.entries(TOLVAN)
    assert.match((await lib.file(TOLVAN, entry.id, 'html')).path, /Anteckningar\/2025-03-04 Besök\.html$/)
    assert.match((await lib.file(TOLVAN, entry.id, 'pdf')).path, /\.pdf$/)
    assert.equal(await lib.file(TOLVAN, entry.id, 'json'), null)
    assert.equal(await lib.file(TOLVAN, '../../../etc/passwd', 'pdf'), null)
    // An index that points outside the folder is refused.
    const index = join(root, TOLVAN, '.journal-index.json')
    await writeFile(index, JSON.stringify({ version: 1, items: { 'entry:x|1': { path: '../../outside.pdf', date: '2020-01-01' } } }))
    const [evil] = await new Library(root).entries(TOLVAN)
    assert.equal(await new Library(root).file(TOLVAN, evil.id, 'pdf'), null)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('search needs every word, in the entry text or its title', async () => {
  const root = await fixture()
  try {
    const lib = new Library(root)
    assert.deepEqual((await lib.search(TOLVAN, 'feber halsont')).map(e => e.title), ['Besök'])
    assert.deepEqual((await lib.search(TOLVAN, 'diagnos')).map(e => e.title), ['Diagnos'])
    assert.deepEqual(await lib.search(TOLVAN, 'feber ryggont'), [])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('basic auth: both parts must match; no configuration means open', () => {
  const auth = { user: 'anna', password: 'hemligt' }
  const header = (u, p) => `Basic ${Buffer.from(`${u}:${p}`).toString('base64')}`
  assert.equal(authorized(header('anna', 'hemligt'), auth), true)
  assert.equal(authorized(header('anna', 'fel'), auth), false)
  assert.equal(authorized(header('bertil', 'hemligt'), auth), false)
  assert.equal(authorized(undefined, auth), false)
  assert.equal(authorized(undefined, null), true)
})

test('the server serves an entry as inert HTML and refuses without auth', async () => {
  const root = await fixture()
  const session = { status: () => ({}), qr: async () => null }
  const server = createServer(session, { library: new Library(root), auth: { user: 'u', password: 'p' } })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  const auth = { Authorization: `Basic ${Buffer.from('u:p').toString('base64')}` }
  try {
    assert.equal((await fetch(`${base}/api/journals`)).status, 401)
    assert.equal((await fetch(`${base}/health`)).status, 200)
    const [entry] = await (await fetch(`${base}/api/journals/${TOLVAN}`, { headers: auth })).json()
    const html = await fetch(`${base}/api/journals/${TOLVAN}/${entry.id}.html`, { headers: auth })
    assert.equal(html.status, 200)
    assert.match(html.headers.get('content-security-policy'), /default-src 'none'.*sandbox/)
    const body = await html.text()
    assert.ok(body.includes('<p>Halsont och feber</p>'))
    assert.ok(body.includes('prefers-color-scheme: dark'), 'served with the screen (dark mode) style')
    const pdf = await fetch(`${base}/api/journals/${TOLVAN}/${entry.id}.pdf`, { headers: auth })
    assert.equal(pdf.headers.get('content-type'), 'application/pdf')
    assert.equal((await fetch(`${base}/api/journals/${TOLVAN}/..%2F..%2Fx.pdf`, { headers: auth })).status, 404)
    assert.deepEqual((await (await fetch(`${base}/api/journals/${TOLVAN}?q=feber`, { headers: auth })).json()).map(e => e.title), ['Besök'])
  } finally { server.close(); await rm(root, { recursive: true, force: true }) }
})
