import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizePersonnummer, PersonStore, safeSegment } from '../src/store.mjs'
import { findPersonnummer } from '../src/journal.mjs'

// Skatteverket's public test person "Tolvan Tolvansson".
const TOLVAN = '19121212-1212'

test('personnummer in every common form becomes YYYYMMDD-XXXX', () => {
  assert.equal(normalizePersonnummer('191212121212'), TOLVAN)
  assert.equal(normalizePersonnummer('19121212-1212'), TOLVAN)
  assert.equal(normalizePersonnummer('121212-1212'), '20121212-1212')
  assert.equal(normalizePersonnummer('19121212-1213'), null, 'bad check digit')
  assert.equal(normalizePersonnummer('19121312-1212'), null, 'month 13')
  assert.equal(normalizePersonnummer('abc'), null)
})

test('the first valid personnummer is found in page text', () => {
  assert.equal(findPersonnummer('Telefon 0701234567 Tolvan Tolvansson 19121212-1212'), TOLVAN)
  assert.equal(findPersonnummer('Datum 2024-01-01 1234'), null)
})

test('path segments cannot escape their folder', () => {
  assert.equal(safeSegment('../../etc/passwd'), 'etc passwd')
  assert.equal(safeSegment('Anteckning: 2024/01/02'), 'Anteckning 2024 01 02')
  assert.equal(safeSegment('...'), 'namnlös')
  assert.equal(safeSegment(''), 'namnlös')
  assert.ok(safeSegment('x'.repeat(500)).length <= 120)
})

test('saved items are remembered across runs and never overwrite each other', async () => {
  const root = await mkdtemp(join(tmpdir(), 'journal-test-'))
  try {
    const first = await new PersonStore(root, TOLVAN).load()
    assert.equal(first.has('note:1'), false)
    const a = await first.save('note:1', 'Anteckningar', '2024-01-02 Besök.pdf', Buffer.from('%PDF-1 a'))
    const b = await first.save('note:2', 'Anteckningar', '2024-01-02 Besök.pdf', Buffer.from('%PDF-1 b'))
    assert.notEqual(a, b)
    assert.deepEqual((await readdir(join(root, TOLVAN, 'Anteckningar'))).sort(), ['2024-01-02 Besök (2).pdf', '2024-01-02 Besök.pdf'])
    assert.equal((await readFile(b)).toString(), '%PDF-1 b')

    const second = await new PersonStore(root, TOLVAN).load()
    assert.equal(second.has('note:1'), true)
    assert.equal(second.has('note:3'), false)
    assert.equal(second.hasContent(first.index.items['note:2'].sha256), true)
    assert.deepEqual((await readdir(join(root, TOLVAN))).sort(), ['.journal-index.json', 'Anteckningar'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('overview row labels become category, title, unit and a file name', async () => {
  const { parseRowLabel, fileName } = await import('../src/journal.mjs')
  const row = parseRowLabel('Datum 1 december 2026, Anteckningar, Åtgärd/behandling, Vårdcentralen Exempel, Stockholm,')
  assert.deepEqual(row, { category: 'Anteckningar', title: 'Åtgärd/behandling', unit: 'Vårdcentralen Exempel, Stockholm' })
  assert.equal(fileName({ ...row, date: '2026-12-01' }), '2026-12-01 Åtgärd-behandling (Vårdcentralen Exempel, Stockholm).pdf')
  assert.ok(fileName({ date: '2026-12-01', title: 'x'.repeat(200), unit: 'y' }).length <= 120)
  assert.deepEqual(parseRowLabel(''), { category: 'Övrigt', title: '', unit: '' })
})

test('row keys survive a new login: type, date and label, numbered when repeated', async () => {
  const { rowKeys, contentHash } = await import('../src/journal.mjs')
  const a = { type: 'Diagnosis', date: '2026-01-02', label: 'Datum 2 januari 2026, Diagnoser, X, Enhet,' }
  const b = { type: 'CareDocumentation', date: '2026-01-02', label: 'Datum 2 januari 2026, Anteckningar, Y, Enhet,' }
  const first = rowKeys([{ ...a, id: 'one' }, { ...b, id: 'two' }, { ...a, id: 'three' }])
  const second = rowKeys([{ ...a, id: 'four' }, { ...b, id: 'five' }, { ...a, id: 'six' }])
  assert.deepEqual(first, second)
  assert.notEqual(first[0], first[2])
  assert.equal(contentHash('<p>Text  här</p>'), contentHash('<div>Text\nhär</div>'))
  assert.notEqual(contentHash('<p>a</p>'), contentHash('<p>b</p>'))
})

test('findBy finds a saved item by a recorded field, never an alias', async () => {
  const root = await mkdtemp(join(tmpdir(), 'journal-test-'))
  try {
    const store = await new PersonStore(root, TOLVAN).load()
    await store.save('k1', 'A', 'a.pdf', Buffer.from('%PDF-1'), { contentSha: 'h1' })
    await store.alias('k2', { contentSha: 'h2' })
    assert.equal(store.findBy('contentSha', 'h1'), 'k1')
    assert.equal(store.findBy('contentSha', 'h2'), null)
  } finally { await rm(root, { recursive: true, force: true }) }
})
