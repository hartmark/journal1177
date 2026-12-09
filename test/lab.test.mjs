import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { analysisKey, labRows, linkEntry, numberOf } from '../src/lab.mjs'
import { Library } from '../src/library.mjs'
import { PersonStore } from '../src/store.mjs'
import { createServer, ENTRY_SANDBOX } from '../src/server.mjs'

const TOLVAN = '19121212-1212'

// The shape of 1177's lab table (desktop rows), with made-up values.
const row = ({ name, npu = 'NPU01567', valid = 'True', at, value, star = false, ref }) => `<tr>
<td><a href="#" class="cumulative-link iu-hide-sm" aria-label="Öppna i Grupperade analyser" data-npu-code="${npu}" data-analysis-name="${name}" data-analysis-unit="mmol/L" data-selected-date="${at}" data-analysis-code-is-valid="${valid}">${name}</a>
<div class="iu-mt-200"><span class="">Referensintervall:</span> ${ref}</div></td>
<td><div class="iu-display-flex"><span class=" iu-fw-bold">${value} <span aria-hidden="true">${star ? '*' : ''}</span></span>
${star ? '<span class="iu-sr-only">VÃ¤rdet ligger utanfÃ¶r referensintervall</span>' : ''}
<a href="/JournalCategories/LaboratoryOutcome/LaboratoryOutcomeTool?selectedAnalysisId=${npu}&amp;selectedAnalysisName=${encodeURIComponent(name)}" title="Visa som graf" class="iu-display-flex js-graph-link">Graf</a></div></td></tr>`
const table = rows => `<table class="nc-laboratory-table"><tbody>${rows.map(row).join('')}</tbody></table>
<div class="iu-hide-from-md nc-analysis-mobile"><a href="/JournalCategories/LaboratoryOutcome/LaboratoryOutcomeTool?selectedAnalysisName=P--CRP" class="js-graph-link">Graf</a>
<a href="http://www.fass.se/LIF/product?x=1">Fass</a> <a href="/JournalCategories/Other">Intern</a></div>`

test('lab rows: analysis, time, value, marker and reference from each table row', () => {
  const rows = labRows(table([
    { name: 'P—Kolesterol', at: '2025-05-20 08:00:00', value: '4,5 mmol/L', ref: '3,3-6,9' },
    { name: 'P--CRP', npu: 'XCRP', valid: 'False', at: '2025-05-20 08:00:00', value: '12 mg/L', star: true, ref: '&lt;5' },
  ]))
  assert.equal(rows.length, 2, 'the mobile copy has no cumulative link and is not counted twice')
  assert.deepEqual(rows.map(r => [r.key, r.npu, r.number, r.abnormal, r.reference]), [
    ['p—kolesterol', 'NPU01567', 4.5, false, '3,3-6,9'],
    ['p—crp', null, 12, true, '<5'],
  ])
  assert.equal(rows[1].value.includes('Värdet'), false, 'the screen-reader text is not part of the value')
  assert.equal(numberOf('<0,6 mg/L'), 0.6)
  assert.equal(numberOf('1 200 E/L'), 1200)
  assert.equal(numberOf('Negativ'), null)
  assert.equal(analysisKey('P--CRP'), analysisKey('p — crp'))
})

test('served entries: lab links open the reader, external links a new tab, 1177 links are unlinked', () => {
  const out = linkEntry(table([{ name: 'P—Kolesterol', at: '2025-05-20 08:00:00', value: '4,5 mmol/L', ref: '3,3-6,9' }]))
  const lab = `href="/#lab=${encodeURIComponent('p—kolesterol')}" target="_top"`
  assert.equal(out.split(lab).length - 1, 2, 'both the name and Graf')
  assert.ok(out.includes(`href="/#lab=${encodeURIComponent('p—crp')}" target="_top"`))
  assert.ok(out.includes('href="https://www.fass.se/LIF/product?x=1" target="_blank" rel="noopener noreferrer"'))
  assert.ok(out.includes('<a>Intern</a>'))
  assert.equal(/href="\/JournalCategories/.test(out), false)
  assert.equal(out.includes('href="#"'), false)
})

test('one analysis over time, renamed entries joined by NPU code, served with a sandbox that allows only clicks out', async () => {
  const root = await mkdtemp(join(tmpdir(), 'journal-lab-'))
  try {
    const store = await new PersonStore(root, TOLVAN).load()
    const meta = date => ({ date, type: 'Lab', category: 'Provsvar', title: 'Prov: Slutsvar', unit: 'Lab' })
    const save = async (k, date, rows) => {
      await store.save(`entry:${k}:html`, 'Provsvar', `${date} Prov.html`, Buffer.from(`<html><head></head><body>${table(rows)}</body></html>`), meta(date))
      await store.save(`entry:${k}`, 'Provsvar', `${date} Prov.pdf`, Buffer.from('%PDF-1'), meta(date))
    }
    await save('a', '2024-01-10', [{ name: 'P-Kolesterol', at: '2024-01-10 08:00:00', value: '5,9 mmol/L', ref: '3,3-6,9' }])
    await save('b', '2025-05-20', [{ name: 'P—Kolesterol', at: '2025-05-20 08:00:00', value: '7,1 mmol/L', star: true, ref: '3,3-6,9' },
      { name: 'P—Glukos', npu: 'NPU02192', at: '2025-05-20 08:00:00', value: '5,0 mmol/L', ref: '4,0-6,0' }])
    await store.flush()
    const lib = new Library(root)
    const lab = await lib.lab(TOLVAN, 'p—kolesterol')
    assert.deepEqual(lab.results.map(r => [r.date, r.number, r.abnormal]), [['2024-01-10', 5.9, false], ['2025-05-20', 7.1, true]])
    assert.match(lab.results[0].entry, /^[0-9a-f]{16}$/)
    assert.equal(lab.name, 'P—Kolesterol')
    assert.deepEqual((await lib.lab(TOLVAN, 'okänd')).results, [])
    assert.equal(await lib.lab('../x', 'a'), null)

    const server = createServer({ status: () => ({}) }, { library: lib })
    await new Promise(r => server.listen(0, '127.0.0.1', r))
    const base = `http://127.0.0.1:${server.address().port}/api/journals/${TOLVAN}`
    try {
      const api = await (await fetch(`${base}/lab/${encodeURIComponent('P--Kolesterol')}`)).json()
      assert.equal(api.results.length, 2)
      const entry = await fetch(`${base}/${lab.results[1].entry}.html`)
      assert.match(entry.headers.get('content-security-policy'), new RegExp(`sandbox ${ENTRY_SANDBOX}$`))
      assert.equal(ENTRY_SANDBOX.includes('allow-scripts') || ENTRY_SANDBOX.includes('allow-same-origin'), false)
      assert.ok((await entry.text()).includes('target="_top"'))
    } finally { server.close() }
  } finally { await rm(root, { recursive: true, force: true }) }
})
