/**
 * Lab results in saved entries. 1177 shows each analysis with two links, "Grupperade analyser"
 * (the analysis name) and "Graf", that only work inside 1177. Here both point at the reader's own
 * view of that analysis over time, built from every saved entry.
 */

const decode = text => String(text ?? '')
  .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCodePoint(parseInt(h, 16)))
  .replace(/&#(\d+);/g, (_, d) => String.fromCodePoint(Number(d)))
  .replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&')
const textOf = html => decode(String(html).replace(/<[^>]*>/g, ' ')).replace(/[\s­]+/g, ' ').trim()
const attr = (tag, name) => { const m = new RegExp(`\\s${name}\\s*=\\s*"([^"]*)"`, 'i').exec(tag); return m ? decode(m[1]) : null }
const escapeAttr = value => String(value).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** The same analysis written as "P--CRP" or "P—CRP", in any case or spacing, is one name. */
export const analysisKey = name => String(name || '').replace(/\s*(?:--|—|–)\s*/g, '—').replace(/\s+/g, ' ').trim().toLocaleLowerCase('sv')

/** "1,3 mmol/L" → 1.3; "<5" → 5 (with its sign kept in the text); no number → null. */
export function numberOf(text) {
  const m = /(?:^|[^\d])(-?\d+(?:[.,]\d+)?)/.exec(String(text || '').replace(/(\d) (?=\d{3}\b)/g, '$1'))
  return m ? Number(m[1].replace(',', '.')) : null
}

/** One result per row of the detail view's lab table: analysis, time, value text and reference. */
export function labRows(html) {
  const rows = []
  for (const [tr] of String(html || '').matchAll(/<tr\b[\s\S]*?<\/tr\s*>/gi)) {
    const link = /<a\b[^>]*\bcumulative-link\b[^>]*>/i.exec(tr)?.[0]
    if (!link) continue
    const name = attr(link, 'data-analysis-name')
    if (!name) continue
    const cells = [...tr.matchAll(/<td\b[^>]*>([\s\S]*?)<\/td\s*>/gi)].map(m => m[1])
    const ref = /Referensintervall:\s*<\/span>([\s\S]*?)<\/div>/i.exec(cells[0] || '')
    const valueHtml = /<span\b[^>]*\biu-fw-bold\b[^>]*>((?:[^<]|<span\b[^>]*>[^<]*<\/span>)*)<\/span>/i.exec(cells[1] || '')?.[1] ?? ''
    const value = textOf(valueHtml)
    const npu = attr(link, 'data-npu-code')
    rows.push({
      name: textOf(name), key: analysisKey(name),
      npu: attr(link, 'data-analysis-code-is-valid') === 'True' && npu ? npu : null,
      unit: attr(link, 'data-analysis-unit') || '',
      at: attr(link, 'data-selected-date') || '',
      value, number: numberOf(value), abnormal: value.includes('*'),
      reference: ref ? textOf(ref[1]) : '',
    })
  }
  return rows
}

/**
 * Served entries: both lab links open the reader's view of that analysis (in the top window, by its
 * fragment), external links open in a new tab, and links into 1177 that cannot work here are unlinked.
 */
export function linkEntry(html) {
  return String(html).replace(/<a\b[^>]*>/gi, tag => {
    const href = attr(tag, 'href')
    let name = null
    if (/\bcumulative-link\b/.test(tag)) name = attr(tag, 'data-analysis-name')
    else if (href && /LaboratoryOutcomeTool/i.test(href)) {
      try { name = new URL(href, 'https://journalen.1177.se').searchParams.get('selectedAnalysisName') } catch { name = null }
    }
    const rest = tag.replace(/\s(href|target|rel)\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '').replace(/^<a\b/i, '').replace(/>$/, '')
    if (name) return `<a href="/#lab=${escapeAttr(encodeURIComponent(analysisKey(name)))}" target="_top"${rest}>`
    if (href && /^https?:\/\//i.test(href)) {
      const safe = href.replace(/^http:\/\/(www\.)?fass\.se\b/i, 'https://www.fass.se')
      return `<a href="${escapeAttr(safe)}" target="_blank" rel="noopener noreferrer"${rest}>`
    }
    return `<a${rest}>`
  })
}
