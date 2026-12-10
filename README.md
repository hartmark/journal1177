# journal1177

Download your own journal from 1177 (Journalen, journalen.1177.se) with BankID,
keep it as searchable PDF and HTML in a folder of your choice, and read it in a
small web page. Run it again later and only new entries are fetched.

- One folder per journal the login can read: your own and every journal under
  "Växla journal" (for example a child's), named by personnummer.
- Your own inbox at 1177 (messages and cases, archived ones too) is saved the same
  way under `Inkorg`, with attached files. Nothing is marked read, archived or
  deleted; a case you have not read yet is left until you have.
- Each entry is saved twice: an HTML file (1177's own text with a header of the
  entry's facts) and a PDF printed from it, with searchable text.
- The web page has two tabs: **Läs journalen** (browse by year and type, search
  the text, open the PDF) and **Hämta från 1177** (log in and download).
- Lab results: an analysis name or its "Graf" link in a saved entry opens that
  analysis over time, built from every saved entry: a chart with the reference
  interval and a table of all results. 1177's own versions of these links need
  a login there and do not work in a saved copy.

```
<JOURNAL_DIR>/<YYYYMMDD-XXXX>/.journal-index.json
<JOURNAL_DIR>/<YYYYMMDD-XXXX>/<type>/<date> <title> (<care unit>).pdf
<JOURNAL_DIR>/<YYYYMMDD-XXXX>/<type>/<date> <title> (<care unit>).html
```

## How the login works

A headless Chromium opens 1177. The web page shows 1177's own BankID QR code;
on a phone, "BankID på den här enheten" switches 1177 to its same-device view
and hands you the `bankid:///?autostarttoken=…` link, rebuilt from the token
alone. You approve in your own BankID app. The browser has no stored profile and
is closed when the run ends; nothing about the session is kept.

## How entries are fetched

1177's "Ladda ner" button builds an image-only PDF in the browser (jsPDF); there
is no server download behind it, it takes ~15 s per entry, and a headless page
crashed after a few dozen. Instead, the logged-in page lists every row of the
journal overview ("Visa alla") and asks 1177's detail-view endpoint
(`POST /journalcategories/journaloverview/detailview`, `{"id": …}`, with the
page's anti-forgery token) for each entry's HTML: the same request the page makes
when you open a row. The HTML is cleaned (no scripts, controls or handlers),
saved, and printed to PDF in a separate browser context with JavaScript and
network off. About 650 entries take two minutes.

Rows are keyed by type, date and overview label (numbered when identical),
because 1177's row ids change with every login. An entry whose text was already
saved under another key is recorded as an alias, not saved twice.

### The inbox

The login also covers e-tjanster.1177.se, whose inbox lists every thread as JSON
(`GET /api/core/inbox/message`). A thread's text comes from the same API, or, when
the thread is a case, from its page at arende.1177.se with its attachments. 1177's
own page marks a message read with a separate request, which is never made here;
the case service has no such request, so opening a case may mark it read, and
unread cases are skipped. A thread with a new message or status is saved again in
full; the earlier copy stays on disk but is no longer listed in the reader.

## Setup

Copy `.env.example` to `.env` and set at least where to save and how to log in
to the page:

| Variable | Meaning |
|---|---|
| `JOURNAL_HOST_DIR` | Host folder for the journals (compose mounts it at `/data`). |
| `JOURNAL_DIR` | Without a container: the folder to save in (default `./data`). |
| `BASIC_AUTH_USER`, `BASIC_AUTH_PASSWORD` | Built-in basic auth. Leave empty only behind a reverse proxy that authenticates. |
| `PUBLIC_ORIGIN` | The page's address; when set, start/cancel requests must come from it. |
| `JOURNAL_PORT` | Where compose publishes the port (default `127.0.0.1:8080`). |

The journals are sensitive. Do not expose the page without authentication, and
serve it over HTTPS (`deploy/Caddyfile.snippet` is an example with Caddy).

### Container (compose)

```
cp .env.example .env    # then edit
docker compose up -d    # or: podman compose up -d
```

### Podman Quadlet

`deploy/journal1177.container` is an example unit; it reads
`~/.config/journal1177/.env`. Build with `podman build -t localhost/journal1177:latest .`,
or rebuild and restart with `bash deploy/deploy.sh`.

### Without a container

Node 22.15 or newer:

```
npm ci
npx playwright install --with-deps --only-shell chromium
cp .env.example .env    # then edit
npm start               # http://127.0.0.1:8080
```

## Development

```
node --test test/*.test.mjs
```

`deploy/debug.conf` (a Quadlet drop-in) keeps the logged-in browser open and
starts a loopback-only debug interface inside the container (port 9090:
`outline`, `click`, `goto`, `eval`, `requests`, `trail`, `cookies`, `collect`).
`collect` with `module` imports a copy of `src/` from the debug folder, so
collector changes can be tried without a new BankID login. Empty the debug
folder afterwards; it can hold journal data.

1177 changes its pages now and then. If a run reports that the layout changed,
map the page again with the debug interface.

## License

AGPL-3.0-or-later. The BankID same-device hand-off and file capture follow the
approach of the isolated bank browser proposed for
[Accounted](https://github.com/erp-mafia/accounted/pull/4510).

I have used AI to generate the tests and scripts, but the interpretation is mine.
