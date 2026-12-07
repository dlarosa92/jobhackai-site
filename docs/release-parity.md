# Release parity

`app/scripts/release-parity.mjs` proves that environments match before and after a release, at four levels: the D1 schema, the repository content of the deploying branches, the files the deployed sites actually serve, and the code the deployed Workers run. It is a local operator tool. It only reads: it never writes to a database, never changes a branch and never fetches from git. Every command prints one JSON report on stdout.

```sh
node app/scripts/release-parity.mjs schema [--envs=dev,qa,prod] [--allow=FILE] [--pragma-fallback]
node app/scripts/release-parity.mjs content --from=REF --to=REF [--allow=FILE]
node app/scripts/release-parity.mjs served --env=ENV (--against-env=ENV | --commit=REF)
    [--site=app|marketing|both] [--allow=FILE] [--paths-from=REF,REF] [--concurrency=N] [--html=strict|report]
node app/scripts/release-parity.mjs workers --env=ENV [--commit=REF]
```

Environments are `dev`, `qa` and `prod`, deployed from `dev0`, `develop` and `main` (AGENTS.md promotion rules).

## When to run it

1. After every database step (dev, then QA, then production): `schema`, to see that the migration landed and nothing else drifted.
2. Before a promotion: `content` between the two branches, to list every path the promotion would carry.
3. After every deploy: `served --commit` to prove the environment serves the merged commit, and `served --against-env` to compare two environments directly.
4. After every merge into a deploying branch, and on the commit QA signs off: `workers`, from a checkout of that branch, to prove each Worker runs the code of that commit.

Run `git fetch origin dev0 develop main` first. The tool never fetches: it reads `origin/dev0`, `origin/develop` and `origin/main` from the local clone as they are, reports every ref it used with its commit and commit date (`committedAt`) so that a stale ref shows, and stops with `release_parity_ref_unknown` naming the ref when one it needs is missing (a shallow CI checkout, for example).

## Output and exit codes

Exit 0 only when nothing differs beyond the allowlist. Exit 1 when something differs. Exit 2 when the check could not complete: a bad argument, an unreadable allowlist, an unknown ref, an unrecognized build configuration, a failed database request, an origin that cannot be reached or refuses the canary request, a file that could not be fetched or was answered with a Cloudflare challenge, or a file that neither environment served. A run that cannot complete as a whole prints `{ "ok": false, "error": "release_parity_...", "detail": ... }`; an unexpected failure prints the generic `release_parity_failed`.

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

Normalized SQL has keywords in upper case, identifiers in lower case, simple quoted identifiers unquoted, comments and extra whitespace removed, and trailing semicolons and `IF NOT EXISTS` dropped. String literals stay exactly as written. A double quoted token keeps its case (and its quotes, unless it is already a lower case name), because SQLite reads it as a string literal when no column has that name: `DEFAULT "Active"` and `DEFAULT "active"` differ.

Each pair lists `differences`: `missing` (with `presentIn`, `missingIn` and the definition that exists) or `differs` (with the changed columns or properties per environment, or both definitions). `violations` lists every object declared for some environments (`onlyIn`) that exists in another one (`present_outside_declared_environments`); a violation fails the run (exit 1) even when every compared environment has the object, so that no pair differs. `notes` flags an allowlist entry that no longer matches anything (`allowlist_entry_unused`).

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

* app: `app/package.json` must have the `build` script `next build` and no `prebuild` script. Served files are `app/public/**` plus what `postbuild` copies, read step by step: every root `*.html` except `index.html` (the `find` step) and each tree copied with `cp -r ../<dir> out/` (today `css/`, `js/` and `assets/`). Postbuild runs after the build, so its copies win a collision. The copies of `_redirects` and `_headers` are configuration. The deploy stamp step (`printf ... > out/deploy-commit.txt`, on dev0 since 2026-12-06 and read by `scripts/wait-for-pages-deploy.mjs`) writes the commit a deployment was built from; that differs between any two deployments by design, so the stamp is never requested.
* marketing: the `const assets = [...]` publish list in `marketing/scripts/build.mjs`; served files are everything under those entries of `marketing/`.
* Pages control files at the output root (`_headers`, `_redirects`, `_routes.json`, `_worker.js`) are configuration and are skipped.
* URLs follow Pages pretty URLs: `name.html` at `/name`, `dir/index.html` at `/dir/`.

Any other build configuration, including a postbuild step of any other form, stops the run with `release_parity_build_config_unrecognized` before a single request; update the tool together with the build. Refs whose builds differ only in steps the tool reads (dev0 with the deploy stamp and develop without it, say) compare as usual. Pages generated by `next build` itself are not repository files and are not checked.

With `--against-env`, the file set is the union of the files that the branches of both environments serve (`origin/develop` and `origin/main` for QA against production), or of the refs given in `--paths-from`. Every ref must exist. The operator's own branch is not part of it, since no environment serves it. A file that only one branch has is still requested from both environments.

A file counts as identical only when an environment actually served it. When neither did, because it is missing on both sides or both answer it with another status than 200 or a redirect (a 403 from a firewall, say), nothing was compared: the file is an error of kind `unserved` and the run exits 2, unless an allowlist entry covers that path. The checked in allowlist declares no such page.

### Requests

Each origin first gets one canary request, for a path no deployment has (`/release-parity-absent-<random>`), to learn how it answers a missing file. An origin that cannot be reached stops the run with `release_parity_origin_unreachable`; one that refuses the canary with a Cloudflare challenge or with another status than 200, a redirect, 404 or 410 stops it with `release_parity_origin_refused`. Either way no file is requested from it.

Then one GET per file and environment, with a random `parity` query parameter plus `cache-control: no-cache` and `pragma: no-cache` so that no cache answers, redirects not followed, `accept: text/html` for pages, at most six requests at a time (`--concurrency`, 1 to 16) and a 30 second timeout. Network errors and 408, 425, 429, 500, 502, 503, 504, 52x and 530 answers are retried twice, after 0.5 and 1 second. A file that still fails is an error and the run exits 2, and so is a file answered with a Cloudflare challenge (`cf-mitigated: challenge`). After 12 failed files in a row, or 10 minutes per origin, the remaining files are not requested and are errors (`not_attempted`), so a failing origin ends the run within minutes.

### Comparison

* Assets (anything that is not `.html`): SHA-256 of the exact bytes.
* Pages: SHA-256 of the normalized text, computed the same way for both sides. `htmlRawIdentical` counts the pages whose raw bytes matched as well.
* Redirects compare status and location (a same origin location without the `parity` parameter, its fragment kept). A redirect is a 301, 302, 303, 307 or 308 answer with a `Location` header. A 304, or any 3xx without a `Location`, serves nothing: it is a `status` difference against a served file and `unserved` when both sides answer that way. A canary answered that way refuses the origin.
* Missing: 404, 410, an asset answered with an HTML page, and any answer equal to the origin's answer to the canary (marked `fallback`). The app hosts answer a missing path with 404. The marketing hosts, which have no `404.html`, answer it with their home page and status 200; such an answer equals the canary's and so counts as missing, except at `/`, where the home page is the file itself.

Difference kinds are `missing`, `redirect`, `status` and `content`; errors are of kind `request` (fetching failed) or `unserved`. `--html=report` lists page content changes under `htmlContentReported` without failing on them; the default, `strict`, fails on them.

### Edge changes that are normalized

Cloudflare changes pages on their way out. These changes, and only these, are undone on both sides before a page is hashed; `normalized` in the report counts how often each one applied per environment.

1. Email address obfuscation: `/cdn-cgi/l/email-protection#...` links and `__cf_email__` placeholders are decoded back to the address.
2. Inserted scripts: anything under `/cdn-cgi/` (email decoder, Rocket Loader, Zaraz), the inline bot detection loader (`__CF$cv$params`), and the Web Analytics beacon from `static.cloudflareinsights.com` together with the line break it adds before `</body>`.
3. Script stamping by `app/functions/_middleware.js`: `nonce` and `data-cfasync` attributes are dropped, attributes are compared in sorted order, `defer=""` equals `defer`, and `type="text/javascript"` equals no type.
4. Rocket Loader types: `<hex>-text/javascript` and `<hex>-module` are restored to the original type.
5. Cloudflare Fonts: the inline `@font-face` style served from `/cf-fonts/` and the Google Fonts stylesheet link both become one marker naming the families, styles, weights and display. Preconnect and dns-prefetch hints to `fonts.googleapis.com` and `fonts.gstatic.com`, which Cloudflare Fonts removes, are removed on both sides.

Everything else that differs is reported.

### Limits

* A page whose content equals the site's home page cannot be told apart from the fallback answer, so it would count as missing.
* `--against-env` proves that two environments serve the same files. That they serve their branch is what `--commit` proves, one environment at a time.
* Generated marketing files (the `*.md` twins, `sitemap.xml`, `llms*.txt`, `agent-index.json`) are compared as committed, so commit them regenerated.
* Requests carry no cookies: pages are compared as an anonymous visitor receives them.
* Only GET requests for the files above are sent. Nothing is posted and no API route is called.

## workers

The Workers under `workers/` are deployed separately from the two sites, and each bundle holds shared modules from `app/functions/_lib`. A change to one of those modules therefore makes a deployed Worker stale even when nothing under `workers/` changed. Only the voice Worker is deployed by CI (`.github/workflows/release-voice-deadlines.yml`, when a listed path changes); the other three are deployed by hand.

```sh
git fetch origin develop && git checkout --detach origin/develop
(cd workers/analytics-delivery && npm ci --ignore-scripts)
(cd workers/voice-deadlines && npm ci --ignore-scripts)
node app/scripts/release-parity.mjs workers --env=qa --commit=origin/develop
```

For each Worker in `WORKERS` (`app/scripts/lib/worker-parity-core.mjs`) the command:

1. Builds the Worker from this checkout with `wrangler deploy --dry-run --env <section> --outdir <temporary directory>` through the pinned wrangler helper. A dry run bundles exactly as a deploy does and uploads nothing.
2. Reads the modules the environment's script serves now, with one GET of the script content from the Cloudflare API. It needs `CLOUDFLARE_API_TOKEN` with Workers Scripts read access; the token goes to `api.cloudflare.com` only.
3. Compares the SHA-256 of every module by name. Source maps and the dry run's README are not modules.

The checkout is the thing compared. The command stops with `release_parity_checkout_dirty` when a tracked file under `workers/`, `app/functions/_lib` or `shared/` (every folder a Worker bundle takes source from) has an uncommitted change, and with `release_parity_checkout_mismatch` when `--commit` names another commit than `HEAD`. The report names the commit, and for each Worker the script, `equal`, the module names that differ and both hashes. A Worker that cannot be built (run `npm ci --ignore-scripts` in its folder first) or read is reported with an error code and counted in `errors`; the others are still compared.

Exit 0 only when every Worker is identical, 1 when one differs, 2 when one could not be checked.

Not compared: bindings, variables, secrets, schedules and compatibility settings, which are not part of a module (the configuration tables of a release cover them). The script content is the version the last `wrangler deploy` made active; this repository does not upload versions without deploying them. An untracked file is not noticed, so run the command from a clean checkout. Two builds are equal only with the same bundler, so a Worker deployed with another wrangler version than the pinned one can differ byte for byte with equal sources; the Workers with a `package.json` pin the same version.

When a Worker differs, redeploy it from the branch of its environment (`wrangler deploy --env <section>` in its folder, dev first; never without `--env`), then run the command again. For the voice Worker, prefer fixing the path list of its workflow: `scripts/voice-release-preflight-paths.test.mjs` fails when the Worker imports a module that the list does not name.

## Allowlist

The default is `app/scripts/release-parity-allowlist.json`. `--allow=FILE` replaces it for that run; the two are not merged. The file is strict JSON, `version` 1, with three optional lists. An unknown key, a missing field or a reason shorter than ten characters is refused.

```json
{
  "version": 1,
  "content": [{ "glob": "path/**/file.js", "reason": "Why this path may differ." }],
  "schema": [{ "type": "table", "name": "table_name", "onlyIn": ["dev"], "reason": "Why this object may differ." }],
  "served": [{ "glob": "page.html", "envs": ["prod"], "expect": { "status": 301, "location": "/target" }, "reason": "Why this file may differ." }]
}
```

* `content` and `served` entries match repository paths: `*` and `?` stay within one directory, `**` crosses directories. Without `expect`, every change on a matching path is allowed.
* A `served` entry with `expect` allows only that answer: every environment in the run must redirect the path with that status to that same origin path. Any other difference on the path (another target or status, a 404, the file served as itself) still fails the run. Two environments that give the same redirect are identical and need no entry, so in practice an `expect` entry only excuses `--commit` runs; with `envs`, only `--commit` runs on those environments. The location is written as the tool reports it: a same origin path with any query and fragment, without the `parity` parameter.
* A `schema` entry names one table, index, trigger or view. With `onlyIn`, the only accepted difference is that the object is missing outside those environments; a definition change is still a difference, and the object appearing elsewhere is a violation, even when every compared environment has it.
* A `served` entry with `envs` applies only to runs that include one of those environments.

The checked in entries:

* `pricing-a.html`, expecting a 301 to `/pricing`: `app/functions/pricing-a.js` redirects `/pricing-a` to `/pricing`.
* `js/dashboard-trial.html`, expecting a 301 to `/dashboard-trial`: `app/public/_redirects` sends `/js/dashboard-trial` and `/js/dashboard-trial.html` there in every environment including production. On 2026-12-06 only production had the rule; develop and dev0 gained it with the back ports. `page-tracking-coverage.test.mjs` (marketing assets CI) pins both rules and their order before the `/*` fallback, and the allowlist test fails if either rule is removed.
* `voice-connection-check.html`, `voice-coaching-check.html` and `text-model-check.html`, production only: `app/functions/_middleware.js` answers 404 for them there.

No `content` or `schema` entry is declared. The directory listing request intake is not an exception, although docs/directory-request-development.md says "Do not migrate QA or production". On 2026-12-06 its code (the API, the admin notifications endpoint, their tests and migrations 030 and 031) was identical on origin/dev0, origin/develop and origin/main. Its table and three indexes were identical in the dev, QA and production databases, and every database held rows. Its remaining differences between branches are compared like any other path.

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

`hashServedFiles`, `normalizedHtmlHash`, `servedFilesForTree` and `siteBuildConfig` are exported from `app/scripts/lib/release-parity-core.mjs` as well. `servedSnapshot` and `hashServedFiles` throw `release_parity_origin_unreachable` or `release_parity_origin_refused` when the canary fails; a wait script treats that like any other failed attempt and tries again later.

## Tests

`app/functions/_lib/__tests__/release-parity.test.mjs` runs in `.github/workflows/test-release-parity.yml` on Node 20, for pull requests and pushes to `dev0`, `develop` and `main` that touch the tool, its allowlist, the D1 schema or migrations, `app/package.json` or `marketing/scripts/build.mjs`. The tests use real SQLite through python3, temporary git repositories and an in memory fetch; they need no credentials and reach no database and no deployed site.

```sh
node --test app/functions/_lib/__tests__/release-parity.test.mjs
```

`app/functions/_lib/__tests__/worker-parity.test.mjs` runs in the same workflow. It checks the Worker table against every `workers/*/wrangler.toml` and `wrangler.jsonc`, and uses temporary git repositories, an injected build and an in memory fetch: no wrangler, no credentials, no deployed Worker.

## First runs, 2026-12-06

With the refs of that afternoon: origin/dev0 a51827cd (which has the deploy stamp step), origin/develop 53734f1d and origin/main de2114a9. The served runs read public pages only; the schema run read D1 metadata only.

* `served --env=qa --against-env=prod --site=app`: exit 1 in about 7 seconds. 166 files (128 assets, 38 pages) from origin/develop and origin/main; 117 identical, 46 differences (42 content, 3 missing, 1 redirect), 3 allowed (the debug pages production answers with 404), 0 errors. Every difference matches a real difference between origin/develop and origin/main, for example `css/cookie-consent.css` and `js/signup-analytics.js` missing on QA, `js/terms-acceptance.js` missing in production, and the `/js/dashboard-trial` redirect that only production's `_redirects` has.
* `served --env=dev --against-env=qa`: app exit 1, 164 files from the builds of origin/dev0 and origin/develop, 154 identical and 10 content differences; marketing exit 1, 216 files, 210 identical and 6 content differences. All 16 files differ between origin/develop and origin/dev0 in git as well.
* `served` against the deployed branch, both sites: dev against origin/dev0 and QA against origin/develop, 379 of 380 files identical each and the `pricing-a.html` redirect allowed, exit 0 in about 5 seconds.
* `content`: origin/develop to origin/dev0, 51 changed paths, all 51 differences; origin/main to origin/develop, 444 changed, all 444 differences. No content exception is declared.
* `schema --envs=dev,qa,prod` against the three D1 databases, SELECT only: exit 1. The dev and QA schemas are identical. QA against production: 10 differences, exactly the objects planned for production at release (migration 036's table, two indexes and trigger, the four migration 002 indexes, `idx_first_snapshot_user_id` and the migration 010 index), each missing in production. 0 violations. The first run, with an allowlist that still declared the directory intake dev only, reported 4 violations: that intake's table and indexes exist in QA and production too. The allowlist was corrected.

## First workers run, 2026-12-07

`workers --env=dev` from origin/dev0 c71f45da: exit 1. Three Workers identical; the voice Worker differed, because a shared module it bundles had changed without a path of its release workflow changing. The differing lines were definitions the Worker never calls. The workflow now lists every module the Worker imports.
