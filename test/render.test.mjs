import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cleanPartial, entryDocument } from '../src/render.mjs'

test('the detail view loses scripts, controls, handlers and javascript: links', () => {
  const out = cleanPartial('<div onclick="x()"><h4>BEDÖMNING</h4><p>Text</p><script>alert(1)</script><button class="pdf-button">LADDA NER</button><a href="javascript:evil()">l</a><input value="t"></div>')
  assert.equal(out.includes('<script'), false)
  assert.equal(out.includes('LADDA NER'), false)
  assert.equal(out.includes('onclick'), false)
  assert.equal(out.includes('javascript:'), false)
  assert.equal(out.includes('<input'), false)
  assert.ok(out.includes('<h4>BEDÖMNING</h4><p>Text</p>'))
})

test('the entry document escapes its header facts', () => {
  const html = entryDocument({ personnummer: '19121212-1212', date: '2026-01-02', category: 'Anteckningar', title: '<b>x</b>', unit: 'A & B', id: 'id-1', fetchedAt: '2026-12-09' }, '<p>ok</p>')
  assert.ok(html.includes('&lt;b&gt;x&lt;/b&gt;'))
  assert.ok(html.includes('A &amp; B'))
  assert.ok(html.includes('<main><p>ok</p></main>'))
})

test('the screen style follows dark mode on screen only and is added once', async () => {
  const { withScreenStyle, SCREEN_STYLE } = await import('../src/render.mjs')
  assert.match(SCREEN_STYLE, /@media screen and \(prefers-color-scheme: dark\)/)
  const old = '<!doctype html><html><head><style>x</style></head><body><p>a</p></body></html>'
  const once = withScreenStyle(old)
  assert.ok(once.includes('journal1177:screen</') || once.includes('journal1177:screen'))
  assert.equal(withScreenStyle(once), once)
  assert.ok(once.indexOf('journal1177:screen') < once.indexOf('</head>'))
  const fresh = entryDocument({ date: '2026-01-01', category: 'A', title: 'B' }, '<p>c</p>')
  assert.equal(withScreenStyle(fresh), fresh, 'new documents already carry it')
})
