/**
 * A journal entry's HTML (1177's detail view) as a standalone document and a text PDF. Rendering
 * happens in a separate browser context with JavaScript off and every request refused, so nothing
 * in the entry can run or reach the network.
 */

const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))

/** The detail view without scripts, controls or inline handlers. */
export function cleanPartial(html) {
  return String(html || '')
    .replace(/<script\b[\s\S]*?<\/script\s*>/gi, '')
    .replace(/<(button|form|select|textarea|iframe|object|style|template|noscript)\b[\s\S]*?<\/\1\s*>/gi, '')
    .replace(/<(input|link|meta|embed|base)\b[^>]*>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
    .replace(/\s(href|src)\s*=\s*("\s*javascript:[^"]*"|'\s*javascript:[^']*')/gi, '')
}

/**
 * On screen, an entry follows the reader's light or dark theme (and leaves room at the edges);
 * printed (the PDF) it stays black on white. Marked so it is added only once.
 */
export const SCREEN_STYLE = `/* journal1177:screen */
:root { color-scheme: light dark; }
@media screen { body { padding: 14px 16px 32px; max-width: 48rem; margin: 0 auto; } }
@media screen and (prefers-color-scheme: dark) {
  body { background: #141816; color: #e6ebe8; }
  header { border-bottom-color: #6b7672; }
  header dt, main h4, main .detail-title, main .italic, main .sent { color: #a9b4b0; }
  main th, main td { border-color: #3a4440; }
  a { color: #6fb1e6; }
}`

/** An entry saved before SCREEN_STYLE existed gets it when served. */
export function withScreenStyle(html) {
  const text = String(html)
  if (text.includes('journal1177:screen')) return text
  const style = `<style>${SCREEN_STYLE}</style>`
  return /<\/head>/i.test(text) ? text.replace(/<\/head>/i, `${style}</head>`) : style + text
}

const STYLE = `
@page { size: A4; margin: 16mm 15mm 18mm; }
* { box-sizing: border-box; }
body { font: 10.5pt/1.45 "DejaVu Sans", "Liberation Sans", Arial, sans-serif; color: #111; margin: 0; }
header { border-bottom: 1.5px solid #333; padding-bottom: 6px; margin-bottom: 14px; }
header h1 { font-size: 15pt; margin: 0 0 6px; }
header dl { display: grid; grid-template-columns: max-content 1fr; gap: 1px 14px; margin: 0; font-size: 9.5pt; }
header dt { color: #555; } header dd { margin: 0; }
main h1, main h2, main h3 { font-size: 12pt; margin: 12px 0 4px; }
main h4, main .detail-title { font-size: 10pt; text-transform: uppercase; letter-spacing: .02em; margin: 12px 0 2px; color: #333; }
main dl { margin: 0; } main dt { font-weight: 600; margin-top: 6px; } main dd { margin: 0 0 4px; }
main p { margin: 2px 0 6px; white-space: pre-wrap; }
main table { border-collapse: collapse; width: 100%; margin: 6px 0; font-size: 9.5pt; }
main th, main td { border: 1px solid #bbb; padding: 3px 5px; text-align: left; vertical-align: top; }
main img, main svg { display: none; }
main id-card, main id-alert, main .message, main etj-citizen-inbox-thread-message, main etj-citizen-inbox-form-item-renderer, main etj-citizen-inbox-key-value, main etj-file-attachment-list-item { display: block; }
main .message, main etj-citizen-inbox-thread-message { border-top: 1px solid #bbb; padding-top: 4px; margin-top: 14px; }
main .message:first-child { border-top: 0; margin-top: 0; padding-top: 0; }
main etj-citizen-inbox-form-item-renderer { margin: 6px 0; }
main .font-bold { font-weight: 600; } main .italic, main .sent { color: #555; } main .whitespace-pre-wrap { white-space: pre-wrap; }
[hidden], .iu-sr-only, .ids-sr-only, .sr-only { display: none !important; }
`

/** The standalone HTML file: a header with the entry's facts, then 1177's detail view. */
export function entryDocument({ personnummer, date, category, title, unit, id, fetchedAt, status, source = '1177 Journalen' }, partial) {
  const facts = [['Personnummer', personnummer], ['Datum', date], ['Typ', category], ['Rubrik', title], ['Vårdenhet', unit], ['Status', status], [`Hämtad från ${source}`, fetchedAt], ['Id', id]]
    .filter(([, value]) => value)
    .map(([label, value]) => `<dt>${escape(label)}</dt><dd>${escape(value)}</dd>`).join('')
  return `<!doctype html>
<html lang="sv"><head><meta charset="utf-8"><title>${escape(`${date} ${category} ${title}`)}</title>
<style>${STYLE}</style><style>${SCREEN_STYLE}</style></head>
<body><header><h1>${escape(title || category)}</h1><dl>${facts}</dl></header>
<main>${cleanPartial(partial)}</main></body></html>
`
}

/** A renderer on the same browser: one context, JavaScript off, no network. */
export async function createRenderer(browser) {
  const context = await browser.newContext({ javaScriptEnabled: false, locale: 'sv-SE', offline: true })
  await context.route('**/*', route => route.abort())
  const page = await context.newPage()
  return {
    async pdf(html) {
      await page.setContent(html, { waitUntil: 'domcontentloaded', timeout: 20_000 })
      return page.pdf({ format: 'A4', printBackground: true, preferCSSPageSize: true,
        displayHeaderFooter: true, headerTemplate: '<span></span>',
        footerTemplate: '<div style="font-size:8px;width:100%;text-align:center;color:#666">Sida <span class="pageNumber"></span> av <span class="totalPages"></span></div>' })
    },
    close: () => context.close().catch(() => {}),
  }
}
