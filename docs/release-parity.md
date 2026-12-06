# Release parity

`app/scripts/release-parity.mjs` proves that environments match before and after a release, at three levels: the D1 schema, the repository content of the deploying branches, and the files the deployed sites actually serve. It is a local operator tool. It only reads: it never writes to a database, never changes a branch and never fetches from git. Every command prints one JSON report on stdout.

```sh
node app/scripts/release-parity.mjs schema [--envs=dev,qa,prod] [--allow=FILE] [--pragma-fallback]
node app/scripts/release-parity.mjs content --from=REF --to=REF [--allow=FILE]
node app/scripts/release-parity.mjs served --env=ENV (--against-env=ENV | --commit=REF)
    [--site=app|marketing|both] [--allow=FILE] [--paths-from=REF,REF] [--concurrency=N] [--html=strict|report]
```

Environments are `dev`, `qa` and `prod`, deployed from `dev0`, `develop` and `main` (AGENTS.md promotion rules).

## When to run it

1. After every database step (dev, then QA, then production): `schema`, to see that the migration landed and nothing else drifted.
2. Before a promotion: `content` between the two branches, to list every path the promotion would carry.
3. After every deploy: `served --commit` to prove the environment serves the merged commit, and `served --against-env` to compare two environments directly.

Run `git fetch origin` first. The tool reads `origin/dev0`, `origin/develop` and `origin/main` from the local clone as they are.

## Output and exit codes

Exit 0 only when nothing differs beyond the allowlist. Exit 1 when something differs. Exit 2 when the check could not complete: a bad argument, an unreadable allowlist, an unknown ref, an unrecognized build configuration, a failed database request, or a file that could not be fetched. A run that cannot complete prints `{ "ok": false, "error": "release_parity_...", "detail": ... }`; an unexpected failure prints the generic `release_parity_failed`.

Reports name environments, paths, URLs, HTTP statuses, SHA-256 hashes and schema metadata. They never contain row data, response bodies or credentials. Every report records the allowlist file it used and that file's SHA-256.

## schema

Reads each database through `d1Query` from `app/scripts/deletion-execution-reconcile.mjs`: wrangler with the pinned account and database ids (`TARGETS` in `app/scripts/lib/deletion-execution-reconcile-core.mjs`) and the operator's local wrangler authentication. Each environment gets exactly four statements, the fixed SELECTs in `SCHEMA_QUERIES` of `app/scripts/lib/release-parity-core.mjs`:

1. `objects`: tables, indexes, triggers and views from `sqlite_master`.
2. `columns`: `pragma_table_info` for every table.
3. `indexes`: `pragma_index_list` and `pragma_index_info` for every table.
4. `foreignKeys`: `pragma_foreign_key_list` for every table.

`assertSchemaStatement` checks every statement against that set by exact text before it is sent, so no other statement, no second statement and no comment can reach a database. Names starting with `sqlite_` or `_cf_`, and `d1_migrations`, are excluded.

What is compared, for each pair of the selected environments (dev against QA, QA against production, dev against production):

* Tables by their columns, keyed by name so `ADD COLUMN` order does not matter: declared type, NOT NULL, default and primary key position. Also their automatic indexes (from UNIQUE and PRIMARY KEY constraints, by origin and columns, because SQLite numbers those indexes itself), foreign keys, CHECK expressions and AUTOINCREMENT. Never the CREATE TABLE text, which records the order columns were added in.
* Indexes created with CREATE INDEX by normalized SQL, uniqueness, the partial flag and the indexed columns.
* Triggers and views by normalized SQL.

Normalized SQL has keywords in upper case, identifiers in lower case, simple quoted identifiers unquoted, comments and extra whitespace removed, and trailing semicolons and `IF NOT EXISTS` dropped. String literals stay exactly as written.

Each pair lists `differences`: `missing` (with `presentIn`, `missingIn` and the definition that exists) or `differs` (with the changed columns or properties per environment, or both definitions). `notes` flags an allowlist entry that no longer matches anything (`allowlist_entry_unused`) and an object declared for some environments that now exists elsewhere (`present_outside_declared_environments`).

Not compared: row data and row counts, column collations, generated columns, and table options such as STRICT and WITHOUT ROWID.

### PRAGMA fallback

If a database refuses the table valued pragma functions, the run fails with `release_parity_database_request_failed` naming the query. `--pragma-fallback` then reads the same metadata with one statement per object: `PRAGMA table_info("name")`, `index_list`, `index_info` and `foreign_key_list`, accepted only from that closed list and only for simple identifiers. The model and the report are the same; it needs many more wrangler calls.

## content

Compares the trees of two refs. Identical trees report `"identical": true` and exit 0. Otherwise every path in `git diff --name-status --no-renames` from `--from` to `--to` is a difference (status A, D, M or T) unless a `content` allowlist entry covers it. Refs are single names such as `origin/develop` or a commit id; a leading dash, a range or a reflog form is refused.

```sh
# What a QA promotion would carry.
node app/scripts/release-parity.mjs content --from=origin/develop --to=origin/dev0
```

## served

Fetches every file a site serves and compares it with a commit (`--commit=REF`) or with another environment (`--against-env=ENV`). `--site` defaults to both sites.

Hosts:

* app: dev `https://dev.jobhackai.io`, QA `https://qa.jobhackai.io`, production `https://app.jobhackai.io`.
* marketing: dev `https://dev0.jobhackai-app-marketing-seo.pages.dev`, QA `https://qa-marketing.jobhackai.io`, production `https://jobhackai.io`.

### Which files

The file set comes from the build configuration in the compared commit itself, so each branch is read with its own rules:

* app: `app/package.json` must have exactly the `build` and `postbuild` scripts the tool knows (`APP_BUILD_SCRIPTS`). Served files are `app/public/**`, plus every root `*.html` except `index.html`, plus the `css/`, `js/` and `assets/` trees, which postbuild copies last and which therefore win a collision.
* marketing: the `const assets = [...]` publish list in `marketing/scripts/build.mjs`; served files are everything under those entries of `marketing/`.
* Pages control files at the output root (`_headers`, `_redirects`, `_routes.json`, `_worker.js`) are configuration and are skipped.
* URLs follow Pages pretty URLs: `name.html` at `/name`, `dir/index.html` at `/dir/`.

Any other build configuration stops the run with `release_parity_build_config_unrecognized` before a single request; update the tool together with the build. Pages generated by `next build` itself are not repository files and are not checked.

With `--against-env`, the file set is the union of the files at `HEAD` and at the branches of both environments (`origin/develop` and `origin/main` for QA against production), or at the refs given in `--paths-from`. A file that only one branch has is still requested from both environments. A file absent from both is counted in `absentBoth`, not reported as a difference.

### Requests

One GET per file and environment, with a random `parity` query parameter plus `cache-control: no-cache` and `pragma: no-cache` so that no cache answers, redirects not followed, `accept: text/html` for pages, at most six requests at a time (`--concurrency`, 1 to 16) and a 30 second timeout. Network errors and 408, 425, 429, 500, 502, 503, 504, 52x and 530 answers are retried twice, after 0.5 and 1 second. A file that still fails is an error and the run exits 2.

### Comparison

* Assets (anything that is not `.html`): SHA-256 of the exact bytes.
* Pages: SHA-256 of the normalized text, computed the same way for both sides. `htmlRawIdentical` counts the pages whose raw bytes matched as well.
* Redirects compare status and location (a same origin location without the `parity` parameter).
* 404, 410, and an asset answered by an HTML page (the app's `/* /index.html 200` fallback) count as missing.

Difference kinds are `missing`, `redirect`, `status` and `content`. `--html=report` lists page content changes under `htmlContentReported` without failing on them; the default, `strict`, fails on them.

### Edge changes that are normalized

Cloudflare changes pages on their way out. These changes, and only these, are undone on both sides before a page is hashed; `normalized` in the report counts how often each one applied per environment.

1. Email address obfuscation: `/cdn-cgi/l/email-protection#...` links and `__cf_email__` placeholders are decoded back to the address.
2. Inserted scripts: anything under `/cdn-cgi/` (email decoder, Rocket Loader, Zaraz), the inline bot detection loader (`__CF$cv$params`), and the Web Analytics beacon from `static.cloudflareinsights.com` together with the line break it adds before `</body>`.
3. Script stamping by `app/functions/_middleware.js`: `nonce` and `data-cfasync` attributes are dropped, attributes are compared in sorted order, `defer=""` equals `defer`, and `type="text/javascript"` equals no type.
4. Rocket Loader types: `<hex>-text/javascript` and `<hex>-module` are restored to the original type.
5. Cloudflare Fonts: the inline `@font-face` style served from `/cf-fonts/` and the Google Fonts stylesheet link both become one marker naming the families, styles, weights and display. Preconnect and dns-prefetch hints to `fonts.googleapis.com` and `fonts.gstatic.com`, which Cloudflare Fonts removes, are removed on both sides.

Everything else that differs is reported.

### Limits

* A missing marketing page is answered with the home page and status 200, so it shows as `content`, not `missing`.
* Generated marketing files (the `*.md` twins, `sitemap.xml`, `llms*.txt`, `agent-index.json`) are compared as committed, so commit them regenerated.
* Requests carry no cookies: pages are compared as an anonymous visitor receives them.
* Only GET requests for the files above are sent. Nothing is posted and no API route is called.

## Allowlist

The default is `app/scripts/release-parity-allowlist.json`. `--allow=FILE` replaces it for that run; the two are not merged. The file is strict JSON, `version` 1, with three optional lists. An unknown key, a missing field or a reason shorter than ten characters is refused.

```json
{
  "version": 1,
  "content": [{ "glob": "path/**/file.js", "reason": "Why this path may differ." }],
  "schema": [{ "type": "table", "name": "table_name", "onlyIn": ["dev"], "reason": "Why this object may differ." }],
  "served": [{ "glob": "page.html", "envs": ["prod"], "reason": "Why this file may differ." }]
}
```

* `content` and `served` entries match repository paths: `*` and `?` stay within one directory, `**` crosses directories. Every change on a matching path is allowed.
* A `schema` entry names one table, index, trigger or view. With `onlyIn`, the only accepted difference is that the object is missing outside those environments; a definition change, or the object appearing elsewhere, is still a difference and also a note.
* A `served` entry with `envs` applies only to runs that include one of those environments.

The checked in entries:

* Directory listing request intake (API, D1 migrations 030 and 031, the Get listed page and its form, their tests and docs): dev only, per docs/directory-request-development.md ("Do not migrate QA or production").
* `pricing-a.html`: `app/functions/pricing-a.js` redirects `/pricing-a` to `/pricing`.
* `voice-connection-check.html`, `voice-coaching-check.html` and `text-model-check.html`, production only: `app/functions/_middleware.js` answers 404 for them there.

Add an entry only for a deliberate, documented exception, with a reason that points at the decision.

## Reusing the served check

Deploy wait scripts can import the same functions instead of reimplementing them:

```js
import { expectedFilesAtCommit, servedSnapshot } from './release-parity.mjs';
import { compareServed, parseAllowlist } from './lib/release-parity-core.mjs';

const { files, expected } = expectedFilesAtCommit({ commit: 'origin/dev0', site: 'app' });
const served = await servedSnapshot({ env: 'dev', site: 'app', files });
const { ok, differences } = compareServed({ files, left: served, right: expected, leftLabel: 'dev', rightLabel: 'commit',
  allowlist: parseAllowlist({ version: 1 }), envs: ['dev'] });
```

`hashServedFiles`, `normalizedHtmlHash`, `servedFilesForTree` and `siteBuildConfig` are exported from `app/scripts/lib/release-parity-core.mjs` as well.

## Tests

`app/functions/_lib/__tests__/release-parity.test.mjs` runs in `.github/workflows/test-release-parity.yml` on Node 20, for pull requests and pushes to `dev0`, `develop` and `main` that touch the tool, its allowlist, the D1 schema or migrations, `app/package.json` or `marketing/scripts/build.mjs`. The tests use real SQLite through python3, temporary git repositories and an in memory fetch; they need no credentials and reach no database and no deployed site.

```sh
node --test app/functions/_lib/__tests__/release-parity.test.mjs
```

## First runs, 2026-12-06

* `served --env=qa --against-env=prod --site=app`, public pages only: exit 1. 166 files (128 assets, 38 pages) from HEAD (15ccc81f, the dev0 tip), origin/develop 53734f1d and origin/main de2114a9; 117 identical, 46 differences, 3 allowed (the debug pages production answers with 404), 0 errors, about 10 seconds. Every difference matches a real difference between origin/develop and origin/main, for example `css/cookie-consent.css` and `js/signup-analytics.js` missing on QA and `js/terms-acceptance.js` missing in production.
* `served` against the deployed branch: dev app against origin/dev0, 163 of 164 files identical and the `pricing-a.html` redirect allowed; QA app and marketing against origin/develop, 379 of 380 identical and the same redirect allowed; dev marketing against origin/dev0, 216 of 216 identical. All exit 0.
* `content`: origin/develop to origin/dev0, 44 changed paths, 40 differences, 4 allowed; origin/main to origin/develop, 444 changed, 440 differences, 4 allowed.
* `schema` has not run against D1 yet: the session that built the tool had no Cloudflare credentials. Its logic is covered by the tests on real SQLite with the known differences between the three databases.
