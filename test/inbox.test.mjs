import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { attachmentName, attachments, caseId, collectInbox, localDate, threadHtml, threadKey, threadKind } from '../src/inbox.mjs'
import { Library } from '../src/library.mjs'
import { PersonStore } from '../src/store.mjs'
import { createServer } from '../src/server.mjs'

const TOLVAN = '19121212-1212'
const thread = (over = {}) => ({ id: 7, threadTitle: 'Fråga', threadLabel: 'Information', facilityName: 'Vårdcentralen Exempel', messageDate: '2026-12-01T23:30:00Z', readStatus: 'READ', messageUrl: null, messagesInThread: 1, hasAttachment: false, ...over })

test('threads: own text, case, unread case, other service; only the case service by https', () => {
  const url = 'https://arende.1177.se/inkorg/123'
  assert.equal(threadKind(thread({ readStatus: 'UNREAD' })), 'message')
  assert.equal(threadKind(thread({ messageUrl: url })), 'case')
  assert.equal(threadKind(thread({ messageUrl: url, readStatus: 'UNREAD' })), 'unread')
  for (const bad of ['http://arende.1177.se/inkorg/1', 'https://arende.1177.se.evil.example/inkorg/1', 'https://arende.1177.se/inkorg/1/../x', 'https://sob.1177.se/inkorg/1', 'x']) {
    assert.equal(caseId({ messageUrl: bad }), null)
    assert.equal(threadKind(thread({ messageUrl: bad })), 'elsewhere')
  }
})

test('dates are Swedish; a new message or status is a new version', () => {
  assert.equal(localDate('2026-12-01T23:30:00Z'), '2026-12-02')
  assert.equal(localDate('2026-12-01T23:30:00Z', true), '2026-12-02 00:30')
  assert.equal(localDate('nonsense'), '')
  const key = threadKey(thread())
  assert.notEqual(key, threadKey(thread({ messagesInThread: 2 })))
  assert.notEqual(key, threadKey(thread({ threadLabel: 'Ärendet avslutat' })))
  assert.equal(key, threadKey(thread({ favorite: true, readStatus: 'ARCHIVED' })))
})

test('attachments are found at any depth, once, without deleted ones; names keep their extension', () => {
  const a = { id: 'a', name: 'Svar.pdf' }
  assert.deepEqual(attachments([{ mainMessage: { attachmentList: [a, { id: 'b', name: 'x', isDeleted: true }] }, subMessage: { attachmentList: [a] } }]), [a])
  const name = attachmentName({ date: '2026-12-01', title: 'T'.repeat(200) }, `../${'n'.repeat(200)}.pdf`)
  assert.match(name, /^2026-12-01 T+ - .*n\.pdf$/)
  assert.ok(name.length <= 120 && !name.includes('/'))
})

test('message headers are escaped', () => {
  assert.match(threadHtml([{ title: '<b>x', messageDate: '', messageText: '<p>Hej</p>' }]), /&lt;b&gt;x[\s\S]*<p>Hej<\/p>/)
})

// 1177's inbox API, read by the collector; every request it makes is recorded.
function fakeInbox(state) {
  const requests = []
  const bodies = { '/api/core/userprofile': () => ({ agent: state.agent ?? null }), '/api/core/inbox/message': () => state.threads, ...state.paths }
  return {
    requests,
    goto: async url => { requests.push(url) }, waitForURL: async () => {}, waitForTimeout: async () => {},
    evaluate: async (fn, path) => { requests.push(path); return bodies[path] ? { body: bodies[path]() } : { status: 404 } },
  }
}
const fakeSession = () => ({ progress: { saved: 0, skipped: 0, failed: 0 }, notes: [], note(text) { this.notes.push(text) } })
async function run(root, state, session = fakeSession()) {
  const page = fakeInbox(state)
  await collectInbox({ page, session, alive: () => true, root, personnummer: TOLVAN, renderer: { pdf: async () => Buffer.from('%PDF-1 x') } })
  return { page, session }
}

test('a thread is saved once, saved again in full when it grows, and the reader shows the latest', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inbox-'))
  try {
    const message = text => ({ title: 'Svar', messageDate: '2026-12-01T10:00:00Z', messageText: `<p>${text}</p>` })
    const state = { threads: [thread(), thread({ id: 8, messageUrl: 'https://arende.1177.se/inkorg/9', readStatus: 'UNREAD' })], paths: { '/api/core/inbox/message/7': () => [message('Första')] } }
    const first = await run(root, state)
    assert.deepEqual(first.session.progress, { saved: 1, skipped: 0, failed: 0 })
    assert.ok(!first.page.requests.some(r => r.includes('arende')), 'an unread case is not opened')
    assert.ok(first.session.notes.some(n => /1 olästa/.test(n)))
    assert.deepEqual((await run(root, state)).session.progress, { saved: 0, skipped: 1, failed: 0 })

    state.threads[0].messagesInThread = 2
    assert.equal((await run(root, state)).session.progress.saved, 0, 'same text: no second copy')
    state.threads[0] = thread({ messagesInThread: 3 })
    state.paths['/api/core/inbox/message/7'] = () => [message('Andra'), message('Första')]
    assert.equal((await run(root, state)).session.progress.saved, 1)

    const lib = new Library(root)
    const entries = await lib.entries(TOLVAN)
    assert.deepEqual(entries.map(e => [e.category, e.title, e.date, e.html, e.pdf]), [['Inkorg', 'Fråga', '2026-12-02', true, true]])
    assert.match(await readFile((await lib.file(TOLVAN, entries[0].id, 'html')).path, 'utf8'), /Andra[\s\S]*Första/)
    assert.equal((await lib.search(TOLVAN, 'andra')).length, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a failed thread is left for next time; acting for someone else saves nothing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inbox-'))
  try {
    const { session } = await run(root, { threads: [thread()], paths: {} })
    assert.deepEqual(session.progress, { saved: 0, skipped: 0, failed: 1 })
    assert.equal((await new PersonStore(root, TOLVAN).load()).has(threadKey(thread())), false)
    await assert.rejects(run(root, { threads: [thread()], agent: {}, paths: {} }), { code: 'AGENT_MODE' })
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('attached files are served with their entry and only there', async () => {
  const root = await mkdtemp(join(tmpdir(), 'inbox-'))
  const server = createServer({}, { library: new Library(root) })
  try {
    const store = await new PersonStore(root, TOLVAN).load()
    const meta = { date: '2026-12-01', category: 'Inkorg', title: 'Fråga' }
    await store.save('inbox:7|x|1:file:a', 'Inkorg', 'a.pdf', Buffer.from('%PDF-1 a'), { ...meta, name: 'Svar.pdf' })
    await store.save('inbox:7|x|1:file:b', 'Inkorg', 'b.html', Buffer.from('<script>'), { ...meta, name: 'b.html' })
    await store.save('inbox:7|x|1', 'Inkorg', 'm.pdf', Buffer.from('%PDF-1 m'), meta)
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    const base = `http://127.0.0.1:${server.address().port}/api/journals/${TOLVAN}`
    const entries = await (await fetch(base)).json()
    assert.deepEqual(entries.map(e => e.files), [['Svar.pdf', 'b.html']])
    const get = n => fetch(`${base}/${entries[0].id}/files/${n}`)
    const pdf = await get(0)
    assert.equal(pdf.headers.get('content-type'), 'application/pdf')
    assert.equal(await pdf.text(), '%PDF-1 a')
    const other = await get(1)
    assert.equal(other.headers.get('content-type'), 'application/octet-stream')
    assert.match(other.headers.get('content-disposition'), /^attachment/)
    await other.text()
    assert.equal((await get(2)).status, 404)
  } finally { server.close(); await rm(root, { recursive: true, force: true }) }
})
