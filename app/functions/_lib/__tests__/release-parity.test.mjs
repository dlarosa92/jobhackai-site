// Release parity tool (app/scripts/release-parity.mjs). Schema reads run
// against real SQLite built from the repository's own schema and migrations;
// content and served file sets come from temporary git repositories; served
// pages come from an in memory fetch. Nothing here reaches D1, a git remote or
// a deployed site. Runs in CI from .github/workflows/test-release-parity.yml.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import {
  APP_BUILD_SCRIPTS, APP_POSTBUILD_DIRECTORIES, CACHE_BUST_PARAMETER, CANARY_PATH_PREFIX, MARKETING_PUBLISHED, SCHEMA_QUERIES, SITE_ORIGINS,
  assertSchemaStatement, buildSchemaModel, canonicalJson, checkConstraints, compareSchemaModels, compareServed,
  decodeCloudflareEmail, environmentPairs, expectedObservation, fallbackPragma, globToRegExp, hasAutoincrement,
  hashServedFiles, marketingPublishedEntries, normalizeHtml, normalizeSql, normalizedHtmlHash, parseAllowlist,
  parseNameStatus, readSchema, schemaReport, servedFilesForTree, sha256, siteBuildConfig, urlPathFor
} from '../../../scripts/lib/release-parity-core.mjs';
import { DEFAULT_ALLOWLIST, assertRef, exitCode, loadAllowlist, main, parseArgs, servedFilesAt } from '../../../scripts/release-parity.mjs';

const repoFile = path => readFileSync(new URL('../../../../' + path, import.meta.url), 'utf8');
const migration = name => repoFile('app/db/migrations/' + name);
const capture = () => ({ text: '', write(chunk) { this.text += chunk; } });
async function runMain(argv, dependencies) {
  const stdout = capture();
  const code = await main(argv, { stdout, ...dependencies });
  return { code, report: JSON.parse(stdout.text), text: stdout.text };
}
const defaultAllowlist = () => parseAllowlist(JSON.parse(readFileSync(DEFAULT_ALLOWLIST, 'utf8')));

// ------------------------------------------------------------------ schema

// Migrations whose objects schema.sql does not already contain (the others
// only add columns schema.sql already has), applied in order after it.
const SHARED_MIGRATIONS = ['001_interview_question_sets.sql', '002_add_feature_daily_usage.sql',
  '004_add_rule_based_scores_to_resume_sessions.sql', '005_mock_interview_sessions.sql', '006_linkedin_runs.sql',
  '008_add_cookie_consents.sql', '009_role_templates.sql', '017_add_deleted_auth_ids.sql', '019_add_terms_acceptance.sql',
  '022_billing_periods_and_audit.sql', '023_stripe_id_uniqueness.sql', '024_collected_payments.sql',
  '025_checkout_attribution.sql', '026_payment_campaign_links.sql', '027_analytics_delivery.sql',
  '028_account_deletion_recovery.sql', '033_voice_early_end_grace.sql', '034_voice_question_retries.sql',
  '035_voice_audio_readiness.sql'];
// The leads table as app/functions/api/lead-magnet.js creates it on first use.
const LEADS_DDL = `CREATE TABLE IF NOT EXISTS leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  asset TEXT NOT NULL,
  source TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
)`;
const ROW_SENTINEL = 'parity-row-sentinel';

function database(t, ...scripts) {
  const db = sqliteD1();
  t.after(() => db.close());
  if (scripts.length) db.exec(scripts.join('\n;\n'));
  return db;
}
const queryOf = db => async (_env, sql) => (await db.prepare(sql).all()).results;
// Routes each environment to its own database and records every statement.
function routed(databases) {
  const issued = [];
  const query = async (env, sql) => {
    issued.push({ env, sql });
    return (await databases[env].prepare(sql).all()).results;
  };
  return { issued, query };
}

// The three databases before the parity steps of 2026-12-06: QA alone had the
// 010 index; production lacked the 002 indexes, idx_first_snapshot_user_id and
// migration 036, and alone had leads. The directory request intake (030, 031)
// is in all three, identical, as the first run against D1 found.
const INTAKE_MIGRATIONS = ['030_directory_requests.sql', '031_directory_request_categories.sql'];
function realisticDatabases(t) {
  const base = [repoFile('app/db/schema.sql'), ...SHARED_MIGRATIONS.map(migration), ...INTAKE_MIGRATIONS.map(migration)];
  return {
    dev: database(t, ...base, migration('036_stale_api_claim_releases.sql')),
    qa: database(t, ...base, migration('010_add_unique_ats_score_usage.sql'), migration('036_stale_api_claim_releases.sql')),
    prod: database(t, ...base, 'DROP INDEX idx_feature_daily_usage_user_id', 'DROP INDEX idx_feature_daily_usage_feature',
      'DROP INDEX idx_feature_daily_usage_date', 'DROP INDEX idx_feature_daily_usage_user_feature_date',
      'DROP INDEX idx_first_snapshot_user_id', LEADS_DDL,
      `INSERT INTO leads (email, asset, source) VALUES ('${ROW_SENTINEL}', '${ROW_SENTINEL}', '${ROW_SENTINEL}')`)
  };
}
const describeDifferences = list => list.map(item => `${item.status} ${item.type} ${item.name}` +
  (item.status === 'missing' ? ` in ${item.presentIn}` : '')).sort();

test('schema reports each known gap per pair and excuses nothing', async t => {
  const { issued, query } = routed(realisticDatabases(t));
  const { code, report, text } = await runMain(['schema'], { query });
  assert.equal(code, 1);
  assert.equal(report.ok, false);
  assert.equal(report.mode, 'select');
  assert.equal(report.allowlist.file, 'app/scripts/release-parity-allowlist.json');
  assert.deepEqual(report.environments.dev.databaseId, 'c5c0eee5-a223-4ea2-974e-f4aee5a28bab');
  assert.deepEqual(report.environments.prod.databaseId, 'f9b709fd-56c3-4a0b-8141-4542327c9d4d');
  assert.deepEqual(report.pairs.map(pair => pair.pair), ['dev:qa', 'qa:prod', 'dev:prod']);
  const pair = name => report.pairs.find(item => item.pair === name);

  assert.deepEqual(describeDifferences(pair('dev:qa').differences), ['missing index idx_usage_events_user_feature_unique in qa']);
  assert.deepEqual(pair('dev:qa').allowed, []);

  const productionGaps = ['missing index idx_feature_daily_usage_date in qa', 'missing index idx_feature_daily_usage_feature in qa',
    'missing index idx_feature_daily_usage_user_feature_date in qa', 'missing index idx_feature_daily_usage_user_id in qa',
    'missing index idx_first_snapshot_user_id in qa', 'missing index idx_stale_release_batch in qa',
    'missing index idx_stale_release_owner in qa', 'missing index idx_usage_events_user_feature_unique in qa',
    'missing table account_operation_stale_releases in qa', 'missing table leads in prod',
    'missing trigger release_stale_api_claim in qa'];
  assert.deepEqual(describeDifferences(pair('qa:prod').differences), productionGaps);
  assert.deepEqual(pair('qa:prod').allowed, []);
  assert.deepEqual(describeDifferences(pair('dev:prod').differences),
    productionGaps.filter(item => !item.includes('idx_usage_events')).map(item => item.replace(/ in qa$/, ' in dev')).sort());
  assert.deepEqual(pair('dev:prod').allowed, []);
  assert.deepEqual(report.counts, { pairs: 3, differences: 22, allowed: 0, violations: 0 });
  // The intake is compared like any other object: identical, so never listed.
  assert.equal(/directory_requests/.test(JSON.stringify(report.pairs)), false);
  assert.deepEqual([report.violations, report.notes], [[], []]);

  // Missing objects carry their normalized definition.
  const leads = pair('qa:prod').differences.find(item => item.name === 'leads').definition;
  assert.equal(leads.autoincrement, true);
  assert.deepEqual(leads.columns.find(column => column.name === 'email'), { name: 'email', type: 'TEXT', notnull: 1, default: null, pk: 0 });
  assert.deepEqual(leads.columns.find(column => column.name === 'created_at').default, "datetime('now')");
  const index = pair('qa:prod').differences.find(item => item.name === 'idx_usage_events_user_feature_unique').definition;
  assert.deepEqual(index, { name: 'idx_usage_events_user_feature_unique', table: 'usage_events', unique: true, partial: true,
    columns: ['user_id', 'feature'],
    sql: "CREATE UNIQUE INDEX idx_usage_events_user_feature_unique ON usage_events(user_id, feature) WHERE feature = 'ats_score'" });
  const trigger = pair('qa:prod').differences.find(item => item.type === 'trigger').definition;
  assert.match(trigger.sql, /^CREATE TRIGGER release_stale_api_claim AFTER INSERT ON account_operation_stale_releases BEGIN UPDATE /);

  // Read only: the four fixed SELECTs, once per environment, and nothing else.
  assert.equal(issued.length, 12);
  for (const env of ['dev', 'qa', 'prod']) {
    assert.deepEqual(issued.filter(item => item.env === env).map(item => item.sql), Object.values(SCHEMA_QUERIES));
  }
  // Schema metadata only: a row stored in production never reaches the report.
  assert.equal(text.includes(ROW_SENTINEL), false);
  // Neither the D1 ledger name space nor SQLite's own objects are compared.
  assert.equal(/sqlite_|_cf_|d1_migrations/.test(JSON.stringify(report.pairs)), false);
});

test('identical environments exit 0, and a narrower run compares only the requested pair', async t => {
  const script = [repoFile('app/db/schema.sql'), migration('036_stale_api_claim_releases.sql')];
  const { query } = routed({ qa: database(t, ...script), prod: database(t, ...script) });
  const { code, report } = await runMain(['schema', '--envs=prod,qa'], { query });
  assert.equal(code, 0);
  assert.equal(report.ok, true);
  assert.deepEqual(Object.keys(report.environments), ['qa', 'prod']);
  assert.deepEqual(report.pairs, [{ pair: 'qa:prod', identical: true, differences: [], allowed: [] }]);
  // The checked in allowlist declares no schema entry, so there is nothing to note.
  assert.deepEqual(report.notes, []);
  // A dev only entry cannot apply to a qa and prod run: it is neither a
  // violation nor an unused note there.
  const models = { qa: await readSchema('qa', queryOf(database(t, ...script))), prod: await readSchema('prod', queryOf(database(t, ...script))) };
  const narrow = schemaReport({ envs: ['qa', 'prod'], models, allowlist: parseAllowlist(DEV_ONLY_INTAKE) });
  assert.deepEqual([narrow.ok, narrow.violations, narrow.notes], [true, [], []]);
});

// One table written two ways that SQLite treats as the same definition, and a
// third that really differs.
const PROBE_DEV = [
  "CREATE TABLE probe (id TEXT PRIMARY KEY, a TEXT NOT NULL DEFAULT 'x', CHECK (length(a) < 10))",
  'ALTER TABLE probe ADD COLUMN b INTEGER NOT NULL DEFAULT 0 CHECK (b >= 0)',
  'CREATE INDEX probe_a ON probe(a)',
  'CREATE TRIGGER probe_touch AFTER UPDATE OF a ON probe BEGIN UPDATE probe SET b = b + 1 WHERE id = NEW.id; END',
  'CREATE VIEW probe_view AS SELECT id, a FROM probe WHERE b > 0'
];
const PROBE_QA = [
  `create table if not exists "probe" (
    -- written by hand, columns in another order
    id text primary key,
    b integer not null default 0 check (b >= 0),
    a TEXT not null default 'x',
    check (length(a) < 10)
  )`,
  'create index if not exists [probe_a] on probe (a)',
  `create trigger probe_touch after update of a on probe
   begin
     /* same body, other spacing */
     update probe set b=b+1 where id=new.id;
   end`,
  'create view `probe_view` as select id,a from probe where b>0'
];
const PROBE_PROD = [
  "CREATE TABLE probe (id TEXT PRIMARY KEY, a TEXT NOT NULL DEFAULT 'y', b INTEGER, UNIQUE (a, b))",
  'CREATE UNIQUE INDEX probe_a ON probe(a, b)',
  'CREATE TRIGGER probe_touch AFTER UPDATE OF a ON probe BEGIN UPDATE probe SET b = b + 2 WHERE id = NEW.id; END',
  'CREATE VIEW probe_view AS SELECT id, a FROM probe WHERE b > 1'
];

test('tables compare by columns and constraints, other objects by normalized SQL', async t => {
  const dev = await readSchema('dev', queryOf(database(t, ...PROBE_DEV)));
  const qa = await readSchema('qa', queryOf(database(t, ...PROBE_QA)));
  const prod = await readSchema('prod', queryOf(database(t, ...PROBE_PROD)));
  // Column order, case, quoting, comments, spacing and IF NOT EXISTS do not matter.
  assert.deepEqual(compareSchemaModels('dev', dev, 'qa', qa), []);
  assert.deepEqual(dev.tables.probe.checks, ['b >= 0', 'length(a) < 10']);

  const differences = compareSchemaModels('qa', qa, 'prod', prod);
  assert.deepEqual(differences.map(item => `${item.type}:${item.name}:${item.status}`),
    ['table:probe:differs', 'index:probe_a:differs', 'trigger:probe_touch:differs', 'view:probe_view:differs']);
  const table = differences[0].changes;
  assert.deepEqual(table.columns.changed, [
    { column: 'a', qa: { type: 'TEXT', notnull: 1, default: "'x'", pk: 0 }, prod: { type: 'TEXT', notnull: 1, default: "'y'", pk: 0 } },
    { column: 'b', qa: { type: 'INTEGER', notnull: 1, default: '0', pk: 0 }, prod: { type: 'INTEGER', notnull: 0, default: null, pk: 0 } }
  ]);
  // A UNIQUE constraint is a property of its table, never an index object.
  assert.deepEqual(table.unique, { qa: [{ origin: 'pk', columns: ['id'] }],
    prod: [{ origin: 'u', columns: ['a', 'b'] }, { origin: 'pk', columns: ['id'] }] });
  assert.deepEqual(table.checks, { qa: ['b >= 0', 'length(a) < 10'], prod: [] });
  assert.equal(Object.keys(prod.indexes).some(name => name.startsWith('sqlite_')), false);
  const index = differences[1].definitions;
  assert.deepEqual([index.qa.unique, index.qa.columns, index.prod.unique, index.prod.columns], [false, ['a'], true, ['a', 'b']]);
  assert.deepEqual(differences[2].definitions.prod.sql,
    'CREATE TRIGGER probe_touch AFTER UPDATE OF a ON probe BEGIN UPDATE probe SET b = b + 2 WHERE id = new.id; END');

  // A double quoted default that names no column is a string literal: its
  // case is part of the value SQLite stores, so it is never folded.
  const quotedDefault = value => readSchema('dev', queryOf(database(t, `CREATE TABLE plan (state TEXT NOT NULL DEFAULT "${value}")`)));
  assert.deepEqual(compareSchemaModels('qa', await quotedDefault('Active'), 'prod', await quotedDefault('active'))[0].changes.columns.changed,
    [{ column: 'state', qa: { type: 'TEXT', notnull: 1, default: '"Active"', pk: 0 }, prod: { type: 'TEXT', notnull: 1, default: 'active', pk: 0 } }]);
});

test('the one PRAGMA per table fallback reads the same model, and only when asked', async t => {
  const db = database(t, ...PROBE_DEV, LEADS_DDL,
    'CREATE TABLE child (id INTEGER PRIMARY KEY, probe_id TEXT REFERENCES probe(id) ON DELETE CASCADE, note TEXT)',
    'CREATE INDEX child_note ON child(note) WHERE note IS NOT NULL', 'CREATE INDEX child_lower_note ON child(lower(note))');
  // A database that refuses table valued pragma functions inside SELECT.
  const issued = [];
  const strict = async (_env, sql) => {
    issued.push(sql);
    if (/pragma_/.test(sql)) throw new Error('not authorized');
    return (await db.prepare(sql).all()).results;
  };
  await assert.rejects(readSchema('dev', strict), error => error.message === 'release_parity_database_request_failed' &&
    canonicalJson(error.detail) === canonicalJson({ environment: 'dev', query: 'columns', cause: 'not authorized' }));
  const select = await readSchema('dev', queryOf(db));
  issued.length = 0;
  const fallback = await readSchema('dev', strict, { pragmaFallback: true });
  assert.equal(canonicalJson(fallback), canonicalJson(select));
  assert.equal(issued[0], SCHEMA_QUERIES.objects);
  assert.ok(issued.length > 8);
  for (const sql of issued.slice(1)) assert.match(sql, /^PRAGMA (table_info|index_list|index_info|foreign_key_list)\("[A-Za-z0-9_]+"\)$/);
  assert.deepEqual(select.tables.child.foreignKeys,
    [{ references: 'probe', from: ['probe_id'], to: ['id'], onUpdate: 'NO ACTION', onDelete: 'CASCADE', match: 'NONE' }]);
  assert.deepEqual([select.indexes.child_note.partial, select.indexes.child_lower_note.columns], [true, [null]]);

  // The CLI flag selects the fallback and says so in the report.
  const { code, report } = await runMain(['schema', '--envs=dev,qa', '--pragma-fallback'],
    { query: async (env, sql) => strict(env, sql) });
  assert.equal(code, 0);
  assert.equal(report.mode, 'pragma-fallback');
});

test('D1 internal objects and the migration ledger are never read or compared', async t => {
  const users = 'CREATE TABLE users (id TEXT PRIMARY KEY, email TEXT UNIQUE)';
  // What D1 keeps for itself, plus objects attached to it by name or by table.
  const internal = ['CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB) WITHOUT ROWID',
    'CREATE TABLE _cf_METADATA (key INTEGER PRIMARY KEY, value BLOB)',
    'CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)',
    'CREATE INDEX d1_migrations_applied ON d1_migrations(applied_at)',
    'CREATE TRIGGER _cf_touch AFTER INSERT ON _cf_METADATA BEGIN SELECT 1; END'];
  const dev = database(t, users, ...internal), qa = database(t, users);
  // Like D1, which refuses user reads in its reserved name space: a statement
  // that names such an object, or an answer that describes one, fails the read.
  const reserved = /^(?:_cf_|sqlite_)|^d1_migrations$/i;
  const d1Like = db => async (_env, sql) => {
    if (/_cf_|d1_migrations/i.test(sql.replace(/'(?:[^']|'')*'/g, "''"))) throw new Error('not authorized');
    const rows = (await db.prepare(sql).all()).results;
    const described = sql === SCHEMA_QUERIES.objects ? rows.flatMap(row => [row.name, row.tbl_name]) : rows.map(row => row.table_name);
    if (described.some(name => typeof name === 'string' && reserved.test(name))) throw new Error('not authorized');
    return rows;
  };
  for (const pragmaFallback of [false, true]) {
    const devModel = await readSchema('dev', d1Like(dev), { pragmaFallback });
    assert.deepEqual([Object.keys(devModel.tables), devModel.indexes, devModel.triggers], [['users'], {}, {}]);
    assert.deepEqual(compareSchemaModels('dev', devModel, 'qa', await readSchema('qa', d1Like(qa), { pragmaFallback })), []);
  }
  const { code, report } = await runMain(['schema', '--envs=dev,qa'], { query: (env, sql) => d1Like(env === 'dev' ? dev : qa)(env, sql) });
  assert.deepEqual([code, report.ok, report.counts.differences], [0, true, 0]);
  assert.equal(/_cf_|d1_migrations|sqlite_/i.test(JSON.stringify(report)), false);

  // The model drops them as well, should a read ever return them.
  const model = buildSchemaModel({
    objects: [{ type: 'table', name: '_cf_KV', tbl_name: '_cf_KV', sql: 'CREATE TABLE _cf_KV (key TEXT)' },
      { type: 'index', name: 'd1_migrations_applied', tbl_name: 'd1_migrations', sql: internal[3] },
      { type: 'trigger', name: 'sqlite_touch', tbl_name: 'users', sql: 'CREATE TRIGGER sqlite_touch AFTER INSERT ON users BEGIN SELECT 1; END' },
      { type: 'table', name: 'users', tbl_name: 'users', sql: users }],
    columns: [{ table_name: '_cf_KV', cid: 0, name: 'key', type: 'TEXT', notnull: 0, dflt_value: null, pk: 1 }],
    indexes: [{ table_name: 'd1_migrations', index_name: 'd1_migrations_applied', is_unique: 0, origin: 'c', partial: 0, seqno: 0,
      cid: 2, column_name: 'applied_at' }],
    foreignKeys: []
  });
  assert.deepEqual([Object.keys(model.tables), model.indexes, model.triggers], [['users'], {}, {}]);
});

test('the schema reader can send only the fixed SELECT statements', async () => {
  for (const sql of Object.values(SCHEMA_QUERIES)) {
    assert.match(sql, /^SELECT /);
    assert.doesNotMatch(sql, /;|--|\/\*/);
    assert.doesNotMatch(sql, /\b(INSERT|UPDATE|DELETE|REPLACE|UPSERT|DROP|ALTER|CREATE|ATTACH|DETACH|VACUUM|REINDEX|PRAGMA)\b/i);
    assert.equal(assertSchemaStatement(sql), sql);
  }
  const refused = ['SELECT * FROM users', 'DELETE FROM users', "INSERT INTO leads (email, asset) VALUES ('a', 'b')",
    SCHEMA_QUERIES.objects + '; DROP TABLE users', SCHEMA_QUERIES.objects + ' ', ' ' + SCHEMA_QUERIES.columns,
    SCHEMA_QUERIES.columns.toLowerCase(), 'PRAGMA writable_schema = 1', "ATTACH DATABASE 'other' AS other",
    'PRAGMA table_info("users")', 'VACUUM', null, undefined, 42];
  for (const sql of refused) assert.throws(() => assertSchemaStatement(sql), /release_parity_statement_refused/);
  // The fallback widens the gate to four introspection PRAGMAs on a plain name.
  assert.equal(assertSchemaStatement('PRAGMA table_info("users")', { pragmaFallback: true }), 'PRAGMA table_info("users")');
  for (const sql of ['PRAGMA table_info("users"); DELETE FROM users', 'PRAGMA table_info(users)', 'PRAGMA journal_mode = DELETE',
    'PRAGMA foreign_keys = OFF', 'PRAGMA table_info("a""b")', 'PRAGMA table_info("users") ', 'SELECT * FROM users']) {
    assert.throws(() => assertSchemaStatement(sql, { pragmaFallback: true }), /release_parity_statement_refused/);
  }
  assert.throws(() => fallbackPragma('table_info', 'users"); DROP TABLE users; --'), /release_parity_identifier_unsupported/);
  assert.throws(() => fallbackPragma('writable_schema', 'users'), /release_parity_identifier_unsupported/);

  // The reader itself runs every statement through the gate before sending
  // it: a refused statement stops the read, and nothing after it is sent.
  const sentStatements = [];
  const recorder = async (_env, sql) => { sentStatements.push(sql); return []; };
  await assert.rejects(readSchema('dev', recorder, { statements: { ...SCHEMA_QUERIES, columns: 'DELETE FROM users' } }),
    /release_parity_statement_refused/);
  assert.deepEqual(sentStatements, [SCHEMA_QUERIES.objects]);
  sentStatements.length = 0;
  await assert.rejects(readSchema('dev', recorder, { statements: { ...SCHEMA_QUERIES, objects: SCHEMA_QUERIES.objects + '; DROP TABLE users' } }),
    /release_parity_statement_refused/);
  await assert.rejects(readSchema('dev', recorder, { pragmaFallback: true, statements: { objects: 'PRAGMA writable_schema = 1' } }),
    /release_parity_statement_refused/);
  assert.deepEqual(sentStatements, []);

  // Bad answers stop the read.
  let sent = 0;
  await assert.rejects(readSchema('dev', async () => { sent++; return { results: [] }; }), /release_parity_database_response_invalid/);
  assert.equal(sent, 1);
  await assert.rejects(readSchema('staging', async () => []), /release_parity_environment_invalid/);
  const { code, report } = await runMain(['schema'], { query: async () => { throw new Error('reconciliation_database_request_failed'); } });
  assert.equal(code, 2);
  assert.deepEqual(report, { ok: false, error: 'release_parity_database_request_failed',
    detail: { environment: 'dev', query: 'objects', cause: 'reconciliation_database_request_failed' } });
});

// A declared dev only object, for the onlyIn rules. The checked in allowlist
// declares none.
const DEV_ONLY_REASON = 'Example: declared dev only, so it must not exist in QA or production.';
const DEV_ONLY_INTAKE = { version: 1, schema: [
  { type: 'table', name: 'directory_requests', onlyIn: ['dev'], reason: DEV_ONLY_REASON },
  { type: 'index', name: 'directory_requests_abuse', onlyIn: ['dev'], reason: DEV_ONLY_REASON },
  { type: 'index', name: 'directory_requests_notifications', onlyIn: ['dev'], reason: DEV_ONLY_REASON },
  { type: 'index', name: 'directory_requests_category_created', onlyIn: ['dev'], reason: DEV_ONLY_REASON }] };

test('a dev only object outside dev is a violation, even when every environment has it', async t => {
  const intake = INTAKE_MIGRATIONS.map(migration);
  const devOnly = parseAllowlist(DEV_ONLY_INTAKE);
  const allowFile = join(mkdtempSync(join(tmpdir(), 'release-parity-allow-')), 'dev-only.json');
  t.after(() => rmSync(dirname(allowFile), { recursive: true, force: true }));
  writeFileSync(allowFile, JSON.stringify(DEV_ONLY_INTAKE));
  const models = {
    dev: await readSchema('dev', queryOf(database(t, ...intake))),
    qa: await readSchema('qa', queryOf(database(t, ...intake))),
    prod: await readSchema('prod', queryOf(database(t)))
  };
  const report = schemaReport({ envs: ['dev', 'qa', 'prod'], models, allowlist: devOnly });
  assert.equal(report.ok, false);
  assert.deepEqual(describeDifferences(report.pairs[1].differences), ['missing index directory_requests_abuse in qa',
    'missing index directory_requests_category_created in qa', 'missing index directory_requests_notifications in qa',
    'missing table directory_requests in qa']);
  assert.deepEqual([report.pairs[2].pair, describeDifferences(report.pairs[2].allowed)], ['dev:prod', [
    'missing index directory_requests_abuse in dev', 'missing index directory_requests_category_created in dev',
    'missing index directory_requests_notifications in dev', 'missing table directory_requests in dev']]);
  assert.deepEqual([...new Set(report.pairs[2].allowed.map(item => `${item.presentIn}>${item.missingIn}`))], ['dev>prod']);
  const violations = result => result.violations.map(item => `${item.violation} ${item.type} ${item.name} ${item.presentIn}`).sort();
  const intakeObjects = ['index directory_requests_abuse', 'index directory_requests_category_created',
    'index directory_requests_notifications', 'table directory_requests'];
  assert.deepEqual(violations(report), intakeObjects.map(name => `present_outside_declared_environments ${name} qa`));
  assert.ok(report.violations.every(item => canonicalJson(item.onlyIn) === '["dev"]' && item.reason === DEV_ONLY_REASON));
  assert.deepEqual([report.counts.violations, report.notes], [4, []]);

  // Migrated everywhere, the intake differs in no pair at all; the run must
  // still fail on it, from the CLI as well (exit 1), and for a qa and prod run.
  const everywhere = { dev: database(t, ...intake), qa: database(t, ...intake), prod: database(t, ...intake) };
  const all = schemaReport({ envs: ['dev', 'qa', 'prod'], allowlist: devOnly,
    models: { ...models, prod: await readSchema('prod', queryOf(everywhere.prod)) } });
  assert.deepEqual(all.pairs.map(pair => pair.differences.length + pair.allowed.length), [0, 0, 0]);
  assert.deepEqual([all.ok, all.counts.violations], [false, 4]);
  assert.deepEqual(violations(all), intakeObjects.map(name => `present_outside_declared_environments ${name} qa,prod`));
  let run = await runMain(['schema', `--allow=${allowFile}`], { query: routed(everywhere).query });
  assert.deepEqual([run.code, run.report.ok, run.report.counts], [1, false, { pairs: 3, differences: 0, allowed: 0, violations: 4 }]);
  run = await runMain(['schema', '--envs=qa,prod', `--allow=${allowFile}`], { query: routed(everywhere).query });
  assert.deepEqual([run.code, run.report.counts.violations, run.report.notes], [1, 4, []]);
  // With the checked in allowlist, an intake that is everywhere and identical
  // passes: it is not an exception.
  run = await runMain(['schema'], { query: routed(everywhere).query });
  assert.deepEqual([run.code, run.report.ok, run.report.counts], [0, true, { pairs: 3, differences: 0, allowed: 0, violations: 0 }]);
  // An entry without environments allows any difference of that object, and
  // an entry that matched nothing is reported.
  const allowlist = parseAllowlist({ version: 1, schema: [
    { type: 'table', name: 'directory_requests', reason: 'Example: any difference of this table is accepted.' },
    { type: 'view', name: 'no_such_view', reason: 'Example: an entry that no longer matches anything.' }] });
  const loose = schemaReport({ envs: ['dev', 'qa', 'prod'], models, allowlist });
  assert.deepEqual(loose.pairs.flatMap(pair => pair.allowed.map(item => item.name)), ['directory_requests', 'directory_requests']);
  assert.deepEqual(loose.violations, []);
  assert.deepEqual(loose.notes, [{ type: 'view', name: 'no_such_view', note: 'allowlist_entry_unused' }]);
});

test('SQL normalization drops formatting only', () => {
  assert.equal(normalizeSql('create  unique index if not exists "idx_a" on [t] ( "a" , `b` ) -- note\n;'),
    'CREATE UNIQUE INDEX idx_a ON t(a, b)');
  assert.equal(normalizeSql("SELECT 'Keep  This', \"Odd Name\" FROM t WHERE x = X'AB'"),
    "SELECT 'Keep  This', \"Odd Name\" FROM t WHERE x = X'ab'");
  assert.equal(normalizeSql("select 'it''s' /* c */ from t"), "SELECT 'it''s' FROM t");
  assert.notEqual(normalizeSql('CREATE INDEX i ON t(a) WHERE a = 1'), normalizeSql('CREATE INDEX i ON t(a) WHERE a = 2'));
  assert.notEqual(normalizeSql("SELECT 'A'"), normalizeSql("SELECT 'a'"));
  // Brackets and grave accents always quote an identifier, so case folds; a
  // double quoted token may be a string literal, so it keeps its case and its
  // quotes unless it is already a lower case name. A quoted keyword stays quoted.
  assert.equal(normalizeSql('CREATE INDEX [Idx_A] ON `Probe`(a)'), 'CREATE INDEX idx_a ON probe(a)');
  assert.equal(normalizeSql('DEFAULT "active"'), 'DEFAULT active');
  assert.equal(normalizeSql('DEFAULT "Active"'), 'DEFAULT "Active"');
  assert.notEqual(normalizeSql('CHECK (state IN ("Active", "closed"))'), normalizeSql('CHECK (state IN ("active", "closed"))'));
  assert.equal(normalizeSql('SELECT "order", [key] FROM t'), 'SELECT "order", "key" FROM t');
  assert.equal(normalizeSql(null), null);
  assert.throws(() => normalizeSql("SELECT 'open"), /release_parity_sql_unterminated/);
  assert.deepEqual(checkConstraints('CREATE TABLE t (a INT CHECK (a > 0), b INT, CHECK (b IN (1, 2)))'), ['a > 0', 'b IN(1, 2)']);
  assert.equal(hasAutoincrement('CREATE TABLE t (id INTEGER PRIMARY KEY AUTOINCREMENT)'), true);
  assert.equal(hasAutoincrement("CREATE TABLE t (id INTEGER PRIMARY KEY, note TEXT DEFAULT 'autoincrement')"), false);
  assert.deepEqual(environmentPairs(['prod', 'dev', 'qa']), [['dev', 'qa'], ['qa', 'prod'], ['dev', 'prod']]);
});

// ------------------------------------------------------------- allowlist

test('a served entry with expect excuses only that redirect, from every environment compared', () => {
  const allowlist = parseAllowlist({ version: 1, served: [{ glob: 'alias.html', expect: { status: 301, location: '/target' },
    reason: 'The alias redirects to the target page.' }] });
  const files = [{ path: 'alias.html', url: '/alias', html: true }];
  const file = { status: 200, sha256: 'c', htmlSha256: 'c' };
  const redirect = (status, location) => ({ status, location });
  const run = (left, right, rightLabel) => compareServed({ files, left: [left], right: [right], leftLabel: 'qa', rightLabel,
    allowlist, envs: rightLabel === 'commit' ? ['qa'] : ['qa', rightLabel], html: 'strict' });
  const verdict = report => [report.ok, report.counts.allowed, report.differences.map(item => item.kind).join(',')];
  // Against the commit, only the expected redirect is excused.
  assert.deepEqual(verdict(run(redirect(301, '/target'), file, 'commit')), [true, 1, '']);
  assert.deepEqual(verdict(run(redirect(301, '/login'), file, 'commit')), [false, 0, 'redirect']);
  assert.deepEqual(verdict(run(redirect(302, '/target'), file, 'commit')), [false, 0, 'redirect']);
  assert.deepEqual(verdict(run({ status: 404 }, file, 'commit')), [false, 0, 'missing']);
  assert.deepEqual(verdict(run({ status: 200, sha256: 'x', htmlSha256: 'x' }, file, 'commit')), [false, 0, 'content']);
  // Between environments, both must give it; the same redirect on both is identical without the entry.
  assert.deepEqual(verdict(run(redirect(301, '/target'), redirect(301, '/target'), 'prod')), [true, 0, '']);
  assert.deepEqual(verdict(run(redirect(301, '/target'), file, 'prod')), [false, 0, 'redirect']);
  assert.deepEqual(verdict(run(redirect(301, '/target'), { status: 404 }, 'prod')), [false, 0, 'missing']);
  assert.deepEqual(verdict(run(redirect(301, '/target'), redirect(301, '/elsewhere'), 'prod')), [false, 0, 'redirect']);
  // A caller whose labels name no environment gets no excuse from expect.
  const unlabeled = compareServed({ files, left: [redirect(301, '/login')], right: [file], leftLabel: 'left', rightLabel: 'commit',
    allowlist, envs: ['qa'], html: 'strict' });
  assert.deepEqual(verdict(unlabeled), [false, 0, 'redirect']);
  // A query and a fragment in the expected location are compared exactly.
  assert.deepEqual(parseAllowlist({ version: 1, served: [{ glob: 'a', expect: { status: 302, location: '/b?x=1#top' },
    reason: 'Query and fragment are allowed.' }] }).served[0].expect, { status: 302, location: '/b?x=1#top' });
  // Without expect, an entry still excuses any difference on its path.
  const loose = parseAllowlist({ version: 1, served: [{ glob: 'alias.html', reason: 'Any answer is accepted here.' }] });
  const looseRun = compareServed({ files, left: [redirect(301, '/login')], right: [file], leftLabel: 'qa', rightLabel: 'commit',
    allowlist: loose, envs: ['qa'], html: 'strict' });
  assert.deepEqual(verdict(looseRun), [true, 1, '']);
});

test('the allowlist is explicit: every entry has a reason and nothing else is implied', () => {
  const parsed = defaultAllowlist();
  // No content or schema exception is declared. The directory request intake
  // is live in every environment (its API, admin endpoint, their app test and
  // migrations 030 and 031 are the same on dev0, develop and main, and its
  // table is in all three databases), so it is compared. Its Get listed page
  // and form still differ between develop and main; B10 back ports main's.
  assert.deepEqual([parsed.content, parsed.schema], [[], []]);
  assert.deepEqual(parsed.served.map(entry => `${entry.glob} ${entry.envs ? entry.envs.join(',') : 'all'}`),
    ['pricing-a.html all', 'js/dashboard-trial.html all', 'voice-connection-check.html prod', 'voice-coaching-check.html prod', 'text-model-check.html prod']);
  // The legacy alias is excused only while _redirects still sends it away.
  const redirects = readFileSync(new URL('../../../public/_redirects', import.meta.url), 'utf8');
  assert.match(redirects, /^\/js\/dashboard-trial\.html +\/dashboard-trial +301$/m);
  assert.match(redirects, /^\/js\/dashboard-trial +\/dashboard-trial +301$/m);
  const compared = ['app/functions/api/directory-requests.js', 'app/functions/_lib/directory-requests.js',
    'app/functions/api/admin/directory-notifications.js', 'app/db/migrations/030_directory_requests.sql',
    'app/db/migrations/031_directory_request_categories.sql', 'docs/directory-request-development.md',
    'marketing/directory/get-listed.html', 'marketing/directory/get-listed.md', 'marketing/directory/request-form.js',
    'marketing/directory/index.html', 'marketing/scripts/build-directory.mjs', 'marketing/sitemap.xml',
    'app/functions/api/directory-listings.js', 'app/db/migrations/036_stale_api_claim_releases.sql', 'dashboard-trial.html', 'pricing.html'];
  // Both redirect entries excuse only the redirect they name.
  assert.deepEqual(parsed.served.filter(entry => entry.expect).map(entry => `${entry.glob} ${entry.expect.status} ${entry.expect.location}`),
    ['pricing-a.html 301 /pricing', 'js/dashboard-trial.html 301 /dashboard-trial']);
  for (const path of compared) {
    assert.equal([...parsed.content, ...parsed.served].some(entry => entry.pattern.test(path)), false, path);
  }
  for (const list of [parsed.content, parsed.schema, parsed.served]) for (const entry of list) assert.ok(entry.reason.length >= 10);

  const invalid = [null, [], { version: 2 }, { version: 1, extra: [] }, { version: 1, content: {} },
    { version: 1, content: [{ glob: 'a' }] }, { version: 1, content: [{ glob: 'a', reason: 'short' }] },
    { version: 1, content: [{ glob: '/abs', reason: 'Absolute paths are refused.' }] },
    { version: 1, content: [{ glob: 'a', reason: 'Unknown keys are refused.', envs: ['dev'] }] },
    { version: 1, schema: [{ type: 'column', name: 'a', reason: 'Only object types are allowed.' }] },
    { version: 1, schema: [{ type: 'table', name: 'a', onlyIn: ['staging'], reason: 'Only known environments.' }] },
    { version: 1, served: [{ glob: 'a', envs: [], reason: 'An empty environment list is refused.' }] },
    { version: 1, served: [{ glob: 'a', expect: { status: 200, location: '/b' }, reason: 'Only a redirect can be expected.' }] },
    { version: 1, served: [{ glob: 'a', expect: { status: 301, location: 'https://x.test/b' }, reason: 'Only a same origin path.' }] },
    { version: 1, served: [{ glob: 'a', expect: { status: 301, location: '//x.test/b' }, reason: 'Only a same origin path.' }] },
    { version: 1, served: [{ glob: 'a', expect: { status: 301 }, reason: 'The location is required too.' }] },
    { version: 1, served: [{ glob: 'a', expect: { status: 301, location: '/b', body: 'x' }, reason: 'Unknown keys are refused.' }] },
    { version: 1, served: [{ glob: 'a', expect: { status: '301', location: '/b' }, reason: 'The status is a number.' }] },
    { version: 1, served: [{ glob: 'a', expect: null, reason: 'An empty expectation is refused.' }] },
    ...['/\\x.test/b', '/a b', '/b/../c', '/b\n', '/b?parity=1'].map(location =>
      ({ version: 1, served: [{ glob: 'a', expect: { status: 301, location }, reason: 'A location that can never match.' }] }))];
  for (const value of invalid) assert.throws(() => parseAllowlist(value), /release_parity_allowlist_(invalid|reason_required)/);

  const glob = globToRegExp('app/functions/**/directory-*.js');
  assert.ok(glob.test('app/functions/directory-a.js') && glob.test('app/functions/api/admin/directory-b.js'));
  assert.equal(glob.test('app/functions/api/notdirectory-a.js') || glob.test('app/functions/api/directory-a.jsx'), false);
  assert.equal(globToRegExp('docs/*.md').test('docs/sub/a.md'), false);
  assert.equal(globToRegExp('a?c').test('a/c'), false);

  const loaded = loadAllowlist();
  assert.equal(loaded.info.file, 'app/scripts/release-parity-allowlist.json');
  assert.equal(loaded.info.sha256, sha256(readFileSync(DEFAULT_ALLOWLIST)));
  assert.throws(() => loadAllowlist('/nonexistent/release-parity-allowlist.json'), /release_parity_allowlist_unreadable/);
});

// ----------------------------------------------------------------- content

function gitRepository(t) {
  const dir = mkdtempSync(join(tmpdir(), 'release-parity-git-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Parity Test', '-c', 'user.email=parity@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  return {
    dir,
    git,
    commit(files, message = 'fixture') {
      for (const [path, content] of Object.entries(files)) {
        const absolute = join(dir, path);
        if (content === null) rmSync(absolute);
        else {
          mkdirSync(dirname(absolute), { recursive: true });
          writeFileSync(absolute, content);
        }
      }
      git('add', '-A');
      git('commit', '-q', '--allow-empty', '-m', message);
      return git('rev-parse', 'HEAD').trim();
    }
  };
}

test('content compares trees, then lists changed paths beyond the declared exceptions', async t => {
  const repo = gitRepository(t);
  // The checked in allowlist declares no content exception; this one does.
  const allowFile = join(mkdtempSync(join(tmpdir(), 'release-parity-allow-')), 'content.json');
  t.after(() => rmSync(dirname(allowFile), { recursive: true, force: true }));
  writeFileSync(allowFile, JSON.stringify({ version: 1, content: [
    { glob: 'app/functions/api/directory-requests.js', reason: 'Example: a declared exception for one file.' },
    { glob: 'docs/directory-*.md', reason: 'Example: a declared exception for a group of files.' }] }));
  const allow = `--allow=${allowFile}`;
  const base = repo.commit({ 'app/functions/api/usage.js': 'one\n', 'app/functions/api/directory-requests.js': 'intake one\n',
    'old.txt': 'old\n', 'docs/a b ü.md': 'a\n' });
  const sameTree = repo.commit({}, 'empty');
  const changed = repo.commit({ 'app/functions/api/usage.js': 'two\n', 'app/functions/api/directory-requests.js': 'intake two\n',
    'docs/directory-request-development.md': 'Do not migrate QA or production.\n', 'old.txt': null, 'docs/a b ü.md': 'b\n' });

  let run = await runMain(['content', `--from=${base}`, `--to=${sameTree}`], { cwd: repo.dir });
  assert.equal(run.code, 0);
  assert.equal(run.report.identical, true);
  assert.equal(run.report.from.tree, run.report.to.tree);
  assert.notEqual(run.report.from.commit, run.report.to.commit);

  // Without a declared exception every changed path is a difference.
  run = await runMain(['content', `--from=${base}`, `--to=${changed}`], { cwd: repo.dir });
  assert.equal(run.code, 1);
  assert.deepEqual(run.report.differences.map(item => `${item.status} ${item.path}`), ['M app/functions/api/directory-requests.js',
    'M app/functions/api/usage.js', 'M docs/a b ü.md', 'A docs/directory-request-development.md', 'D old.txt']);
  assert.deepEqual([run.report.allowed, run.report.counts], [[], { changed: 5, differences: 5, allowed: 0 }]);

  run = await runMain(['content', `--from=${base}`, `--to=${changed}`, allow], { cwd: repo.dir });
  assert.equal(run.code, 1);
  assert.deepEqual(run.report.differences, [{ status: 'M', path: 'app/functions/api/usage.js' },
    { status: 'M', path: 'docs/a b ü.md' }, { status: 'D', path: 'old.txt' }]);
  assert.deepEqual(run.report.allowed.map(item => `${item.status} ${item.path}`),
    ['M app/functions/api/directory-requests.js', 'A docs/directory-request-development.md']);
  assert.deepEqual(run.report.counts, { changed: 5, differences: 3, allowed: 2 });

  // Only declared changes: not identical, but nothing beyond the allowlist.
  const intakeOnly = repo.commit({ 'app/functions/api/directory-requests.js': 'intake three\n' });
  run = await runMain(['content', `--from=${changed}`, `--to=${intakeOnly}`, allow], { cwd: repo.dir });
  assert.deepEqual([run.code, run.report.ok, run.report.identical], [0, true, false]);
  run = await runMain(['content', `--from=${changed}`, `--to=${intakeOnly}`], { cwd: repo.dir });
  assert.deepEqual([run.code, run.report.ok, run.report.counts], [1, false, { changed: 1, differences: 1, allowed: 0 }]);

  for (const [ref, error] of [['--output=/tmp/x', 'release_parity_ref_invalid'], ['HEAD@{1}', 'release_parity_ref_invalid'],
    [`${base}..${changed}`, 'release_parity_ref_invalid'], [`${base}^{tree}`, 'release_parity_ref_invalid'],
    ['no-such-branch', 'release_parity_ref_unknown']]) {
    run = await runMain(['content', `--from=${ref}`, `--to=${changed}`], { cwd: repo.dir });
    assert.deepEqual([run.code, run.report.error], [2, error], ref);
  }
  // Ancestry suffixes name commits and work; every ref reports its commit date.
  run = await runMain(['content', '--from=HEAD~1', '--to=HEAD^'], { cwd: repo.dir });
  assert.deepEqual([run.code, run.report.identical, run.report.from.commit, run.report.to.commit], [0, true, changed, changed]);
  assert.equal(run.report.from.committedAt, repo.git('show', '-s', '--format=%cI', changed).trim());
  assert.deepEqual(parseNameStatus('M\0a\0A\0b c\0'), [{ status: 'M', path: 'a' }, { status: 'A', path: 'b c' }]);
  assert.throws(() => parseNameStatus('M\0'), /release_parity_git_output_invalid/);
  assert.throws(() => parseNameStatus('R100\0a\0'), /release_parity_git_output_invalid/);
});

// ------------------------------------------------------------------ served

const FIXTURE_ADDRESS = 'team@example.test';
const LOGIN_HTML = `<!doctype html>
<html><head>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap">
<script src="js/shared.js" defer></script>
<script type="module" src="/js/app.js"></script>
<script>window.flag = 1;</script>
</head><body>
<p>Write to <a href="mailto:${FIXTURE_ADDRESS}">${FIXTURE_ADDRESS}</a> or
<a href="mailto:${FIXTURE_ADDRESS}?subject=Hello&amp;body=It&#39;s me">ask</a>.</p>
</body></html>
`;
const APP_PACKAGE = JSON.stringify({ name: 'fixture', scripts: { build: APP_BUILD_SCRIPTS.build, postbuild: APP_BUILD_SCRIPTS.postbuild } });
// The app scripts on dev0 since the deploy stamp (scripts/wait-for-pages-deploy.mjs),
// as they are written in app/package.json there.
const STAMPED_APP_PACKAGE = String.raw`{ "scripts": { "build": "next build", "postbuild": "cp -f public/_redirects out/_redirects && ` +
  String.raw`cp -f public/_headers out/_headers && find .. -maxdepth 1 -type f -name '*.html' ! -name 'index.html' -exec cp -f {} out/ \\; && ` +
  String.raw`cp -r ../css out/ && cp -r ../js out/ && cp -r ../assets out/ && printf '%s\\n' \"$CF_PAGES_COMMIT_SHA\" > out/deploy-commit.txt" } }`;
const MARKETING_BUILD = "export function build() {\n  const assets = ['assets', 'blog', 'index.html', '_headers'];\n}\n";
const SITE_FILES = {
  'app/package.json': APP_PACKAGE,
  'app/public/_redirects': '/* /index.html 200\n',
  'app/public/_headers': '/*\n  X-Fixture: 1\n',
  'app/public/main.css': 'body { margin: 0 }\n',
  'app/public/auth/action/index.html': '<!doctype html><title>action</title>\n',
  'app/public/js/shared.js': 'public copy\n',
  'app/functions/api/usage.js': 'export const x = 1;\n',
  'index.html': '<!doctype html><title>landing</title>\n',
  'login.html': LOGIN_HTML,
  'voice-connection-check.html': '<!doctype html><title>check</title>\n',
  'Upper.HTML': 'not copied by the case sensitive find\n',
  'css/site.css': 'a { color: red }\n',
  'js/shared.js': 'root copy\n',
  'js/app.js': 'export const app = 1;\n',
  'assets/logo one.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
  'docs/readme.md': 'not served\n',
  'marketing/scripts/build.mjs': MARKETING_BUILD,
  'marketing/index.html': '<!doctype html><title>home</title>\n',
  'marketing/blog/index.html': '<!doctype html><title>blog</title>\n',
  'marketing/blog/post.html': '<!doctype html><title>post</title><script src="/js/x.js"></script>\n',
  'marketing/assets/a.png': Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]),
  'marketing/_headers': '/*\n  X-Fixture: 1\n',
  'marketing/features.html': 'not in this fixture publish list\n',
  'marketing/tests/a.test.mjs': 'not published\n'
};

test('served file sets come from each commit build configuration', async t => {
  const repo = gitRepository(t);
  const commit = repo.commit(SITE_FILES);
  const app = servedFilesAt(commit, 'app', { cwd: repo.dir }).files.map(({ path, url, html }) => [path, url, html]);
  assert.deepEqual(app, [
    ['app/public/auth/action/index.html', '/auth/action/', true],
    ['app/public/main.css', '/main.css', false],
    ['assets/logo one.svg', '/assets/logo%20one.svg', false],
    ['css/site.css', '/css/site.css', false],
    ['js/app.js', '/js/app.js', false],
    ['js/shared.js', '/js/shared.js', false],
    ['login.html', '/login', true],
    ['voice-connection-check.html', '/voice-connection-check', true]
  ]);
  const marketing = servedFilesAt(commit, 'marketing', { cwd: repo.dir }).files.map(({ path, url }) => [path, url]);
  assert.deepEqual(marketing, [['marketing/assets/a.png', '/assets/a.png'], ['marketing/blog/index.html', '/blog/'],
    ['marketing/blog/post.html', '/blog/post'], ['marketing/index.html', '/']]);

  // Postbuild is read step by step. Another copied tree is served too; the
  // deploy stamp is generated, so it is never requested, not even when the
  // repository has a file of that name.
  const withDocs = repo.commit({ 'app/package.json': JSON.stringify({ scripts: { build: 'next build',
    postbuild: APP_BUILD_SCRIPTS.postbuild + ' && cp -r ../docs out/' } }) });
  assert.deepEqual(servedFilesAt(withDocs, 'app', { cwd: repo.dir }).files.map(({ path, url, html }) => [path, url, html]),
    [...app.slice(0, 4), ['docs/readme.md', '/docs/readme.md', false], ...app.slice(4)]);
  const stamped = repo.commit({ 'app/package.json': STAMPED_APP_PACKAGE, 'app/public/deploy-commit.txt': 'a repository copy\n' });
  assert.deepEqual(servedFilesAt(stamped, 'app', { cwd: repo.dir }).files.map(({ path, url, html }) => [path, url, html]), app);
  // A step of any other form stops the run instead of guessing.
  const changedBuild = repo.commit({ 'app/package.json': JSON.stringify({ scripts: { build: 'next build',
    postbuild: APP_BUILD_SCRIPTS.postbuild + ' && node scripts/minify.mjs out' } }) });
  assert.throws(() => servedFilesAt(changedBuild, 'app', { cwd: repo.dir }), /release_parity_build_config_unrecognized/);
  const run = await runMain(['served', '--env=qa', `--commit=${changedBuild}`, '--site=app'],
    { cwd: repo.dir, fetchImpl: async () => { throw new Error('must not fetch'); } });
  assert.deepEqual([run.code, run.report.error, run.report.detail], [2, 'release_parity_build_config_unrecognized', { file: 'app/package.json' }]);

  assert.equal(urlPathFor('index.html'), '/');
  assert.equal(urlPathFor('blog/index.html'), '/blog/');
  assert.equal(urlPathFor('a b/c#d?.png'), '/a%20b/c%23d%3F.png');
  assert.equal(urlPathFor('x.HTML'), '/x.HTML');
  assert.throws(() => servedFilesForTree([], 'docs'), /release_parity_site_invalid/);
});

test('this checkout builds both sites in a way the tool understands', () => {
  const app = siteBuildConfig('app', repoFile('app/package.json'));
  assert.equal(app.rootHtml, true);
  for (const directory of APP_POSTBUILD_DIRECTORIES) assert.ok(app.directories.includes(directory), directory);
  const published = siteBuildConfig('marketing', repoFile('marketing/scripts/build.mjs')).published;
  for (const entry of ['assets', 'css', 'js', 'blog', 'directory', 'index.html', 'sitemap.xml']) assert.ok(published.includes(entry), entry);
  for (const entry of ['scripts', 'tests', 'data', 'package.json', 'node_modules']) assert.equal(published.includes(entry), false, entry);
  assert.ok(MARKETING_PUBLISHED.every(entry => typeof entry === 'string'));
  for (const source of ["const assets = [...base, 'x'];", "const assets = ['a', other];", 'const assets = [];', 'nothing here',
    "const assets = ['../secrets'];"]) {
    assert.throws(() => marketingPublishedEntries(source), /release_parity_build_config_unrecognized/, source);
  }
  assert.throws(() => siteBuildConfig('app', 'not json'), /release_parity_build_config_unrecognized/);
});

test('the app postbuild is read step by step, so a new step of a known form does not stop the tool', () => {
  const app = postbuild => siteBuildConfig('app', JSON.stringify({ scripts: { build: 'next build', postbuild } }));
  const known = { site: 'app', rootHtml: true, directories: ['css', 'js', 'assets'], generated: [] };
  assert.deepEqual(app(APP_BUILD_SCRIPTS.postbuild), known);
  // dev0 since the deploy stamp: the same files, and a stamp that names the
  // commit of a deployment rather than any content.
  assert.deepEqual(siteBuildConfig('app', STAMPED_APP_PACKAGE), { ...known, generated: ['deploy-commit.txt'] });
  // Another tree, another order, a repeated step, no root pages.
  assert.deepEqual(app(APP_BUILD_SCRIPTS.postbuild + ' && cp -r ../images out/').directories, ['css', 'js', 'assets', 'images']);
  assert.deepEqual(app('cp -r ../js out/ && cp -r ../css out/ && cp -r ../js out/'),
    { site: 'app', rootHtml: false, directories: ['js', 'css'], generated: [] });
  // Anything else stops the tool: an unknown command, another separator, copy
  // form or target, a hidden or parent directory, another stamp, no postbuild.
  for (const postbuild of [APP_BUILD_SCRIPTS.postbuild + ' && node scripts/minify.mjs out',
    APP_BUILD_SCRIPTS.postbuild.replace(' && cp -r ../js out/', '; cp -r ../js out/'), 'cp -R ../css out/',
    'cp -r ../css out/css', 'cp -r ../css out/ &&', 'cp -r ../.well-known out/', 'cp -r ../../secrets out/',
    `printf '%s\\n' "$OTHER_SHA" > out/deploy-commit.txt`, '', undefined, 7]) {
    assert.throws(() => app(postbuild), /release_parity_build_config_unrecognized/, String(postbuild));
  }
  // npm runs a prebuild script before the build, and only `next build` is modeled.
  for (const scripts of [{ build: 'next build', prebuild: 'node generate.mjs', postbuild: APP_BUILD_SCRIPTS.postbuild },
    { build: 'next build && next export', postbuild: APP_BUILD_SCRIPTS.postbuild }, null]) {
    assert.throws(() => siteBuildConfig('app', JSON.stringify({ scripts })), /release_parity_build_config_unrecognized/);
  }
  // The rules decide the file set.
  const paths = ['app/public/deploy-commit.txt', 'app/public/a.txt', 'page.html', 'images/x.png', 'css/y.css'];
  assert.deepEqual(servedFilesForTree(paths, 'app', app('cp -r ../images out/')).map(file => file.url), ['/a.txt',
    '/deploy-commit.txt', '/images/x.png']);
  assert.deepEqual(servedFilesForTree(paths, 'app', siteBuildConfig('app', STAMPED_APP_PACKAGE)).map(file => file.url),
    ['/a.txt', '/css/y.css', '/page']);
});

// Cloudflare email obfuscation: a random key byte, then the text XOR that key.
const encodeEmail = (text, keyByte = 0x5a) => keyByte.toString(16).padStart(2, '0') +
  [...Buffer.from(text)].map(byte => (byte ^ keyByte).toString(16).padStart(2, '0')).join('');
// What the edge does to a page on its way out, in the shapes seen on the live
// sites: the middleware stamps every script, the zone obfuscates addresses
// and adds its decoder, Rocket Loader rewrites scripts, Cloudflare Fonts
// inlines the Google Fonts faces and drops the connection hints (leaving the
// whitespace around them), and Web Analytics adds its beacon and a line break
// right before </body>.
const BEACON_TAG = nonce => '<script type="module" src="https://static.cloudflareinsights.com/beacon.min.js/vfixture0123" ' +
  `integrity="sha512-Zml4dHVyZQ==" nonce="${nonce}" data-cf-beacon='{"version":"2024.11.0","token":"fixture","r":1,"spa":2}' ` +
  'crossorigin="anonymous"></script>';
function atEdge(html, { nonce = 'bm9uY2U', rocket = false, fonts = false, beacon = false } = {}) {
  let out = html.replace(/<script\b([^>]*)>/g, (tag, attributes) => {
    if (rocket) {
      return /\btype="module"/.test(attributes) ? tag.replace('type="module"', 'type="0123456789abcdef01234567-module"')
        : `<script${attributes} type="0123456789abcdef01234567-text/javascript">`;
    }
    return `<script data-cfasync="false"${attributes.replace(/\bdefer\b(?!=)/, 'defer=""')} nonce="${nonce}">`;
  });
  out = out.replace(/href="mailto:([^"]+)"/g, (_, target) => `href="/cdn-cgi/l/email-protection#${encodeEmail(target, 0x3c)}"`)
    .replace(new RegExp(`>${FIXTURE_ADDRESS}<`, 'g'),
      `><span class="__cf_email__" data-cfemail="${encodeEmail(FIXTURE_ADDRESS)}">[email&#160;protected]</span><`);
  if (/__cf_email__|email-protection/.test(out)) {
    out = out.replace('</body>', '<script data-cfasync="false" src="/cdn-cgi/scripts/5c5dd728/cloudflare-static/email-decode.min.js"></script></body>');
  }
  if (rocket) {
    out = out.replace('</body>', '<script src="/cdn-cgi/scripts/7d0fa10a/cloudflare-static/rocket-loader.min.js" ' +
      'data-cf-settings="0123456789abcdef01234567-|49" defer></script></body>');
  }
  if (fonts) {
    out = out.replace(/<link rel="stylesheet" href="https:\/\/fonts\.googleapis\.com[^>]*>/, '<style type="text/css">' +
      ['400', '600'].map(weight => `@font-face {font-family:'Inter';font-style:normal;font-weight:${weight};` +
        `src:url(/cf-fonts/v/inter/5.2.8/latin/wght/normal.woff2);unicode-range:U+0000-00FF;font-display:swap;}`).join('') + '</style>')
      .replace(/<link rel="preconnect" href="https:\/\/fonts\.[^"]*"[^>]*>/g, '');
  }
  if (beacon) out = out.replace('</body>', `${BEACON_TAG(nonce)}\n</body>`);
  return out;
}

test('known edge changes normalize away; every other HTML change remains', () => {
  assert.equal(decodeCloudflareEmail(encodeEmail(FIXTURE_ADDRESS)), FIXTURE_ADDRESS);
  assert.equal(decodeCloudflareEmail('zz'), null);
  const repo = normalizeHtml(LOGIN_HTML);
  const app = normalizeHtml(atEdge(LOGIN_HTML));
  assert.equal(app.text, repo.text);
  assert.deepEqual(app.applied, { emailObfuscation: 3, injectedScripts: 1, cloudflareFonts: 0, scriptNonce: 3, scriptCfasync: 3,
    rocketLoaderType: 0 });
  const marketing = normalizeHtml(atEdge(LOGIN_HTML, { rocket: true, fonts: true }));
  assert.equal(marketing.text, repo.text);
  assert.deepEqual([marketing.applied.rocketLoaderType, marketing.applied.cloudflareFonts, marketing.applied.injectedScripts], [3, 1, 2]);
  assert.equal(normalizedHtmlHash(atEdge(LOGIN_HTML, { nonce: 'b3RoZXI' })), normalizedHtmlHash(LOGIN_HTML));
  // Bot detection and the Web Analytics beacon are edge additions too: the
  // beacon as served today (module script, integrity, nonce, then a line break
  // before </body>), an older shape without the line break, and the beacon
  // followed by the bot detection loader.
  const everything = normalizeHtml(atEdge(LOGIN_HTML, { rocket: true, fonts: true, beacon: true }));
  assert.equal(everything.text, repo.text);
  assert.equal(everything.applied.injectedScripts, 3);
  const challenge = '<script>(function(){window.__CF$cv$params={r:"x",t:"y"};})();</script>';
  for (const served of [
    atEdge(LOGIN_HTML, { beacon: true }),
    LOGIN_HTML.replace('</body>', '<script defer src="https://static.cloudflareinsights.com/beacon.min.js/v8b" ' +
      `data-cf-beacon='{"token":"t"}'></script>${challenge}</body>`),
    LOGIN_HTML.replace('</body>', `${BEACON_TAG('bm9uY2U')}\n${challenge}</body>`)
  ]) assert.equal(normalizeHtml(served).text, repo.text, served);
  // Only the line break the beacon brings before </body> goes; any other stays.
  const midPage = text => LOGIN_HTML.replace('</p>\n</body>', `</p>\n${text}<p>after</p></body>`);
  assert.equal(normalizeHtml(midPage(`${BEACON_TAG('bm9uY2U')}\n`)).text, normalizeHtml(midPage('\n')).text);
  assert.notEqual(normalizedHtmlHash(LOGIN_HTML.replace('</body>', `${BEACON_TAG('bm9uY2U')}\n\n</body>`)), normalizedHtmlHash(LOGIN_HTML));
  // The Google Fonts connection hints go on both sides; other hints stay.
  assert.equal(normalizeHtml(atEdge(LOGIN_HTML, { fonts: true })).text, repo.text);
  assert.ok(!repo.text.includes('fonts.gstatic.com'));

  const changes = [
    LOGIN_HTML.replace('Write to', 'Email'),
    LOGIN_HTML.replace('js/shared.js', 'js/other.js'),
    LOGIN_HTML.replace('<script src="js/shared.js" defer>', '<script src="js/shared.js">'),
    LOGIN_HTML.replace('<script type="module"', '<script type="text/plain"'),
    LOGIN_HTML.replace('window.flag = 1', 'window.flag = 2'),
    LOGIN_HTML.replace(`mailto:${FIXTURE_ADDRESS}?`, 'mailto:other@example.test?'),
    LOGIN_HTML.replace('wght@400;600', 'wght@400;700'),
    LOGIN_HTML.replace('</body>', '<script src="/js/added.js"></script></body>'),
    LOGIN_HTML.replace('https://fonts.gstatic.com', 'https://cdn.example.test'),
    LOGIN_HTML.replace('</body>', '<script type="module" src="https://static.example.test/beacon.min.js"></script>\n</body>')
  ];
  for (const changed of changes) assert.notEqual(normalizedHtmlHash(atEdge(changed)), normalizedHtmlHash(LOGIN_HTML), changed);
});

function respond(status, body = '', headers = {}) {
  const bytes = Buffer.isBuffer(body) ? body : Buffer.from(body);
  const map = new Map(Object.entries({ 'content-type': 'text/plain', ...headers }).map(([name, value]) => [name.toLowerCase(), value]));
  return { status, headers: { get: name => map.get(name.toLowerCase()) ?? null },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) };
}
const contentType = path => (/\.html$/.test(path) ? 'text/html; charset=utf-8' : /\.css$/.test(path) ? 'text/css' :
  /\.js$/.test(path) ? 'application/javascript' : 'application/octet-stream');
// One deployment of the fixture site: every served file at its URL, HTML
// changed the way the edge changes it, then per test overrides. With `spa`,
// a path the deployment does not have gets the home page and status 200, as
// the marketing sites (no 404.html) answer it; otherwise it gets a 404.
function deployment(files, site, { edge = {}, overrides = {}, bodies = SITE_FILES, spa = false } = {}) {
  const pages = new Map();
  for (const file of files.filter(item => item.site === site)) {
    const body = bodies[file.path];
    pages.set(file.url, () => respond(200, file.html ? atEdge(String(body), edge) : body, { 'content-type': contentType(file.path) }));
  }
  for (const [url, answer] of Object.entries(overrides)) pages.set(url, answer);
  if (spa) pages.fallback = pages.get('/');
  return pages;
}
// Every request to an origin answered the same way.
const everything = answer => Object.assign(new Map(), { fallback: answer });
const isCanary = url => new URL(url).pathname.startsWith(CANARY_PATH_PREFIX);
// In memory fetch over several origins; records every request.
function fakeFetch(origins) {
  const calls = [];
  let inFlight = 0;
  const state = { calls, maxInFlight: 0 };
  state.fetchImpl = async (url, init) => {
    calls.push({ url, init });
    inFlight++;
    state.maxInFlight = Math.max(state.maxInFlight, inFlight);
    try {
      await new Promise(resolve => setImmediate(resolve));
      const parsed = new URL(url);
      const pages = origins[parsed.origin];
      if (!pages) throw new Error('unexpected origin ' + parsed.origin);
      const answer = pages.get(parsed.pathname) ?? pages.fallback;
      if (!answer) return respond(404, '<!doctype html><title>404</title>', { 'content-type': 'text/html' });
      return answer(parsed, init);
    } finally {
      inFlight--;
    }
  };
  return state;
}
const noWait = async () => {};

test('served against a commit hashes every file once and passes when only edge changes differ', async t => {
  const repo = gitRepository(t);
  const commit = repo.commit(SITE_FILES);
  const files = [...servedFilesAt(commit, 'app', { cwd: repo.dir }).files, ...servedFilesAt(commit, 'marketing', { cwd: repo.dir }).files];
  let counter = 0;
  const token = () => `t${++counter}`;
  const fetch = fakeFetch({
    [SITE_ORIGINS.app.qa]: deployment(files, 'app', { edge: { beacon: true } }),
    // The marketing site answers unknown paths with its home page: the canary
    // learns that, and no real page is mistaken for it.
    [SITE_ORIGINS.marketing.qa]: deployment(files, 'marketing', { edge: { rocket: true, fonts: true, beacon: true }, spa: true })
  });
  const { code, report } = await runMain(['served', '--env=qa', `--commit=${commit}`],
    { cwd: repo.dir, fetchImpl: fetch.fetchImpl, sleep: noWait, token });
  assert.equal(code, 0);
  assert.deepEqual(report.against, { commit, ref: commit, committedAt: repo.git('show', '-s', '--format=%cI', commit).trim() });
  assert.deepEqual(report.sites.app.counts, { files: 8, assets: 5, html: 3, identical: 8, htmlRawIdentical: 2,
    differences: 0, htmlContentReported: 0, allowed: 0, errors: 0 });
  assert.deepEqual(report.sites.marketing.counts, { files: 4, assets: 1, html: 3, identical: 4, htmlRawIdentical: 2,
    differences: 0, htmlContentReported: 0, allowed: 0, errors: 0 });
  assert.deepEqual(report.sites.app.normalized.qa, { emailObfuscation: 3, injectedScripts: 2, scriptNonce: 3, scriptCfasync: 3 });
  assert.equal(report.counts.files, 12);

  // One canary per origin, first, then one request per file; each request has
  // its own cache busting token and no cache.
  assert.equal(fetch.calls.length, 14);
  assert.deepEqual(fetch.calls.flatMap((call, i) => (isCanary(call.url) ? [`${i} ${new URL(call.url).origin}`] : [])),
    [`0 ${SITE_ORIGINS.app.qa}`, `9 ${SITE_ORIGINS.marketing.qa}`]);
  const tokens = fetch.calls.map(call => new URL(call.url).searchParams.get(CACHE_BUST_PARAMETER));
  assert.equal(new Set(tokens).size, 14);
  for (const { url, init } of fetch.calls) {
    assert.equal(new URL(url).search, `?${CACHE_BUST_PARAMETER}=${new URL(url).searchParams.get(CACHE_BUST_PARAMETER)}`);
    assert.deepEqual([init.method, init.redirect, init.headers['cache-control'], init.headers.pragma], ['GET', 'manual', 'no-cache', 'no-cache']);
  }
  assert.ok(fetch.calls.some(call => call.url.startsWith(`${SITE_ORIGINS.app.qa}/assets/logo%20one.svg?`)));
});

test('served against a commit reports changed, missing and redirected files by path', async t => {
  const repo = gitRepository(t);
  const commit = repo.commit(SITE_FILES);
  const { files } = servedFilesAt(commit, 'app', { cwd: repo.dir });
  const fetch = fakeFetch({ [SITE_ORIGINS.app.prod]: deployment(files, 'app', { overrides: {
    '/css/site.css': () => respond(200, 'a { color: blue }\n', { 'content-type': 'text/css' }),
    // A missing asset answered by the HTML fallback page is still missing.
    '/js/app.js': () => respond(200, '<!doctype html><title>app</title>', { 'content-type': 'text/html' }),
    '/main.css': () => respond(404, 'gone'),
    '/auth/action/': url => respond(301, '', { location: `${SITE_ORIGINS.app.prod}/login?${url.searchParams}` }),
    // Production answers the debug page with 404 (_middleware.js): allowed for prod only.
    '/voice-connection-check': () => respond(404, 'Not found')
  } }) });
  const { code, report } = await runMain(['served', '--env=prod', `--commit=${commit}`, '--site=app'],
    { cwd: repo.dir, fetchImpl: fetch.fetchImpl, sleep: noWait });
  assert.equal(code, 1);
  assert.deepEqual(report.sites.app.differences.map(item => `${item.kind} ${item.path}`), ['redirect app/public/auth/action/index.html',
    'missing app/public/main.css', 'content css/site.css', 'missing js/app.js']);
  const redirect = report.sites.app.differences[0];
  assert.deepEqual(redirect.prod, { status: 301, location: '/login' });
  assert.equal(redirect.commit.sha256, normalizedHtmlHash(SITE_FILES['app/public/auth/action/index.html']));
  const content = report.sites.app.differences[2];
  assert.deepEqual(content.prod, { status: 200, sha256: sha256('a { color: blue }\n') });
  assert.deepEqual(content.commit, { status: 200, sha256: sha256(SITE_FILES['css/site.css']) });
  assert.deepEqual(report.sites.app.allowed.map(item => `${item.kind} ${item.path}`), ['missing voice-connection-check.html']);
  assert.equal(report.counts.identical, 3);

  // The same page missing from qa is not covered by the production only entry.
  const qa = fakeFetch({ [SITE_ORIGINS.app.qa]: deployment(files, 'app', { overrides: { '/voice-connection-check': () => respond(404, 'x') } }) });
  const qaRun = await runMain(['served', '--env=qa', `--commit=${commit}`, '--site=app'], { cwd: repo.dir, fetchImpl: qa.fetchImpl, sleep: noWait });
  assert.deepEqual([qaRun.code, qaRun.report.sites.app.differences.map(item => item.path)], [1, ['voice-connection-check.html']]);

  // A marketing page the deployment lacks is answered with the home page and
  // status 200. Equal to the canary's answer, it is missing, not changed.
  const marketingFiles = servedFilesAt(commit, 'marketing', { cwd: repo.dir }).files;
  const marketing = fakeFetch({ [SITE_ORIGINS.marketing.qa]: deployment(marketingFiles.filter(file => file.url !== '/blog/post'),
    'marketing', { edge: { rocket: true, fonts: true }, spa: true }) });
  const marketingRun = await runMain(['served', '--env=qa', `--commit=${commit}`, '--site=marketing'],
    { cwd: repo.dir, fetchImpl: marketing.fetchImpl, sleep: noWait });
  assert.equal(marketingRun.code, 1);
  assert.deepEqual(marketingRun.report.sites.marketing.differences.map(item => [item.kind, item.path, item.qa]),
    [['missing', 'marketing/blog/post.html', { status: 200, fallback: true }]]);
  assert.equal(marketingRun.report.counts.identical, 3);
});

test('served compares two environments over the files of every relevant commit', async t => {
  const repo = gitRepository(t);
  const commit = repo.commit(SITE_FILES);
  // The newer commit also adds the deploy stamp to the app postbuild, as dev0
  // did before its other environments: the union of both builds still compares.
  const later = repo.commit({ 'js/new.js': 'only on the newer branch\n', 'app/package.json': STAMPED_APP_PACKAGE });
  const files = [...servedFilesAt(later, 'app', { cwd: repo.dir }).files, ...servedFilesAt(later, 'marketing', { cwd: repo.dir }).files];
  const bodies = { ...SITE_FILES, 'js/new.js': 'only on the newer branch\n' };
  const fetch = fakeFetch({
    [SITE_ORIGINS.app.qa]: deployment(files, 'app', { bodies, edge: { nonce: 'cWE' },
      overrides: { '/deploy-commit.txt': () => respond(200, later + '\n') } }),
    [SITE_ORIGINS.app.prod]: deployment(files, 'app', { bodies, edge: { nonce: 'cHJvZA' }, overrides: {
      '/deploy-commit.txt': () => respond(404, 'Not found'),
      '/js/new.js': () => respond(404, 'not deployed'),
      '/voice-connection-check': () => respond(404, 'Not found')
    } }),
    [SITE_ORIGINS.marketing.qa]: deployment(files, 'marketing', { bodies, edge: { rocket: true, fonts: true }, spa: true }),
    [SITE_ORIGINS.marketing.prod]: deployment(files, 'marketing', { bodies, edge: { rocket: true, fonts: true }, spa: true, overrides: {
      '/blog/post': () => respond(200, '<!doctype html><title>post, edited</title>', { 'content-type': 'text/html' })
    } })
  });
  const argv = ['served', '--env=qa', '--against-env=prod', `--paths-from=${commit},${later}`, '--concurrency=2'];
  let run = await runMain(argv, { cwd: repo.dir, fetchImpl: fetch.fetchImpl, sleep: noWait });
  assert.equal(run.code, 1);
  assert.deepEqual(run.report.against, { env: 'prod' });
  assert.deepEqual(run.report.pathsFrom, [commit, later].map(sha => ({ ref: sha, commit: sha,
    committedAt: repo.git('show', '-s', '--format=%cI', sha).trim() })));
  assert.deepEqual(run.report.sites.app.differences.map(item => `${item.kind} ${item.path}`), ['missing js/new.js']);
  assert.deepEqual(run.report.sites.app.allowed.map(item => item.path), ['voice-connection-check.html']);
  assert.deepEqual(run.report.sites.marketing.differences.map(item => `${item.kind} ${item.path}`), ['content marketing/blog/post.html']);
  assert.deepEqual(run.report.sites.app.origins, { qa: SITE_ORIGINS.app.qa, prod: SITE_ORIGINS.app.prod });
  assert.ok(fetch.maxInFlight <= 2);
  // Both environments, each with one canary per site and one request per file;
  // never the deploy stamp, which differs between any two deployments.
  assert.equal(fetch.calls.length, 2 * (1 + 9 + 1 + 4));
  assert.equal(fetch.calls.some(call => call.url.includes('deploy-commit')), false);

  // --html=report lists HTML content changes separately without failing on them.
  run = await runMain([...argv, '--html=report'], { cwd: repo.dir, fetchImpl: fetch.fetchImpl, sleep: noWait });
  assert.equal(run.report.sites.marketing.ok, true);
  assert.deepEqual(run.report.sites.marketing.htmlContentReported.map(item => item.path), ['marketing/blog/post.html']);
  assert.equal(run.code, 1);
});

test('served against another environment uses both environment branches, which must exist', async t => {
  const repo = gitRepository(t);
  const main = repo.commit(SITE_FILES, 'production');
  const qaOnly = { 'js/new.js': 'qa only\n', 'marketing/blog/next.html': '<!doctype html><title>next</title>\n' };
  const develop = repo.commit(qaOnly, 'qa');
  // The operator's own branch: no environment serves these, so none is requested.
  repo.commit({ 'js/draft.js': 'feature only\n', 'marketing/blog/draft.html': '<!doctype html><title>draft</title>\n' }, 'feature');
  repo.git('update-ref', 'refs/remotes/origin/main', main);
  // A missing environment branch stops the run instead of shrinking the file set.
  let run = await runMain(['served', '--env=qa', '--against-env=prod'],
    { cwd: repo.dir, fetchImpl: async () => { throw new Error('must not fetch'); }, sleep: noWait });
  assert.deepEqual([run.code, run.report.error, run.report.detail], [2, 'release_parity_ref_unknown', { ref: 'origin/develop' }]);
  repo.git('update-ref', 'refs/remotes/origin/develop', develop);

  const at = (commit, site) => servedFilesAt(commit, site, { cwd: repo.dir }).files;
  const bodies = { ...SITE_FILES, ...qaOnly };
  const fetch = fakeFetch({
    [SITE_ORIGINS.app.qa]: deployment(at(develop, 'app'), 'app', { bodies, edge: { nonce: 'cWE' } }),
    [SITE_ORIGINS.app.prod]: deployment(at(main, 'app'), 'app', { bodies, edge: { nonce: 'cHJvZA' },
      overrides: { '/voice-connection-check': () => respond(404, 'Not found') } }),
    [SITE_ORIGINS.marketing.qa]: deployment(at(develop, 'marketing'), 'marketing', { bodies, edge: { rocket: true }, spa: true }),
    [SITE_ORIGINS.marketing.prod]: deployment(at(main, 'marketing'), 'marketing', { bodies, edge: { rocket: true }, spa: true })
  });
  run = await runMain(['served', '--env=qa', '--against-env=prod'], { cwd: repo.dir, fetchImpl: fetch.fetchImpl, sleep: noWait });
  assert.equal(run.code, 1);
  // Every ref with its commit date, so that a stale local ref is visible.
  assert.deepEqual(run.report.pathsFrom, [['origin/develop', develop], ['origin/main', main]].map(([ref, commit]) =>
    ({ ref, commit, committedAt: repo.git('show', '-s', '--format=%cI', commit).trim() })));
  assert.deepEqual(run.report.sites.app.differences.map(item => `${item.kind} ${item.path}`), ['missing js/new.js']);
  assert.deepEqual(run.report.sites.app.allowed.map(item => item.path), ['voice-connection-check.html']);
  // Production answers the page it lacks with its home page: missing, not changed.
  assert.deepEqual(run.report.sites.marketing.differences.map(item => [item.kind, item.path, item.prod]),
    [['missing', 'marketing/blog/next.html', { status: 200, fallback: true }]]);
  assert.deepEqual([run.report.counts.files, run.report.counts.identical, run.report.counts.errors], [14, 11, 0]);
  assert.equal(fetch.calls.some(call => call.url.includes('draft')), false);
});

test('a served comparison never passes on files that neither environment served', async t => {
  const repo = gitRepository(t);
  const commit = repo.commit(SITE_FILES);
  const files = [...servedFilesAt(commit, 'app', { cwd: repo.dir }).files, ...servedFilesAt(commit, 'marketing', { cwd: repo.dir }).files];
  const argv = ['served', '--env=qa', '--against-env=prod', `--paths-from=${commit}`];
  const html = { 'content-type': 'text/html' };
  const deployments = (overrides = {}) => ({
    [SITE_ORIGINS.app.qa]: deployment(files, 'app', { overrides }),
    [SITE_ORIGINS.app.prod]: deployment(files, 'app'),
    [SITE_ORIGINS.marketing.qa]: deployment(files, 'marketing', { spa: true }),
    [SITE_ORIGINS.marketing.prod]: deployment(files, 'marketing', { spa: true })
  });
  const allOrigins = pages => Object.fromEntries(Object.keys(deployments()).map(origin => [origin, pages()]));
  const errors = report => Object.values(report.sites).flatMap(site => site.errors);
  let run = await runMain(argv, { cwd: repo.dir, fetchImpl: fakeFetch(deployments()).fetchImpl, sleep: noWait });
  assert.deepEqual([run.code, run.report.counts.identical], [0, 12]);

  // A firewall answers every file with 403 on both sides while the canary
  // still gets its 404: nothing was compared, so every file is an error.
  const blocked = () => new Map(files.map(file => [file.url, () => respond(403, '<!doctype html><title>blocked</title>', html)]));
  run = await runMain(argv, { cwd: repo.dir, fetchImpl: fakeFetch(allOrigins(blocked)).fetchImpl, sleep: noWait });
  assert.deepEqual([run.code, run.report.ok, run.report.counts.identical, run.report.counts.errors], [2, false, 0, 11]);
  assert.ok(errors(run.report).every(item => item.kind === 'unserved' && item.qa.status === 403 && item.prod.status === 403));
  // The production only debug page entry still covers that page.
  assert.deepEqual(run.report.sites.app.allowed.map(item => `${item.kind} ${item.path}`), ['unserved voice-connection-check.html']);

  // Both environments answer 404 for everything, the canary included.
  run = await runMain(argv, { cwd: repo.dir, fetchImpl: fakeFetch(allOrigins(() => new Map())).fetchImpl, sleep: noWait });
  assert.deepEqual([run.code, run.report.counts.identical, run.report.counts.errors], [2, 0, 11]);
  assert.ok(errors(run.report).every(item => item.kind === 'unserved' && item.qa.status === 404 && item.prod.status === 404));

  // A page that neither qa nor production serves is an error, unless an
  // entry declares it; the checked in allowlist declares no such page.
  const intake = [{ site: 'marketing', path: 'marketing/directory/get-listed.html', url: '/directory/get-listed', html: true }];
  const absent = [{ path: intake[0].path, url: intake[0].url, status: 200, fallback: true, sha256: 'a', htmlSha256: 'b' }];
  const declared = parseAllowlist({ version: 1, served: [{ glob: intake[0].path, reason: 'Example: declared absent on both sides.' }] });
  const intakeReport = compareServed({ files: intake, left: absent, right: absent, leftLabel: 'qa', rightLabel: 'prod',
    allowlist: declared, envs: ['qa', 'prod'] });
  assert.deepEqual([intakeReport.ok, intakeReport.allowed.map(item => item.kind), intakeReport.errors], [true, ['unserved'], []]);
  const undeclared = compareServed({ files: intake, left: absent, right: absent, leftLabel: 'qa', rightLabel: 'prod',
    allowlist: defaultAllowlist(), envs: ['qa', 'prod'] });
  assert.deepEqual([undeclared.ok, undeclared.allowed, undeclared.errors.map(item => `${item.kind} ${item.path}`)],
    [false, [], ['unserved marketing/directory/get-listed.html']]);

  // A Cloudflare challenge on one file is an error of that file, never an answer.
  const challenge = () => respond(403, '<!doctype html><title>Just a moment...</title>', { ...html, 'cf-mitigated': 'challenge' });
  run = await runMain(argv, { cwd: repo.dir, fetchImpl: fakeFetch(deployments({ '/css/site.css': challenge })).fetchImpl, sleep: noWait });
  assert.deepEqual([run.code, errors(run.report)], [2, [{ path: 'css/site.css', url: '/css/site.css', html: false, kind: 'request',
    qa: { error: 'challenged', status: 403 }, prod: { status: 200, sha256: sha256(SITE_FILES['css/site.css']) } }]]);

  // Challenged everywhere: the canary shows it and no file is requested.
  const challenged = fakeFetch(allOrigins(() => everything(challenge)));
  run = await runMain(argv, { cwd: repo.dir, fetchImpl: challenged.fetchImpl, sleep: noWait });
  assert.deepEqual([run.code, run.report.error, run.report.detail], [2, 'release_parity_origin_refused',
    { origin: SITE_ORIGINS.app.qa, status: 403, cause: 'challenged' }]);
  assert.deepEqual(challenged.calls.map(call => isCanary(call.url)), [true]);

  // An origin that cannot be reached: the canary and its retries, then stop.
  const down = fakeFetch(allOrigins(() => everything(() => {
    throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
  })));
  run = await runMain(argv, { cwd: repo.dir, fetchImpl: down.fetchImpl, sleep: noWait });
  assert.deepEqual([run.code, run.report.error, run.report.detail], [2, 'release_parity_origin_unreachable',
    { origin: SITE_ORIGINS.app.qa, cause: 'ECONNREFUSED' }]);
  assert.deepEqual(down.calls.map(call => isCanary(call.url)), [true, true, true]);
});

test('only a redirect status with a Location is a redirect, and the redirect keeps its fragment', async () => {
  const origin = SITE_ORIGINS.app.qa;
  const urls = ['/not-modified', '/no-location', '/fragment', '/elsewhere', '/plain'];
  const files = urls.map(url => ({ site: 'app', path: url.slice(1) + '.css', url, html: false }));
  const answers = new Map(Object.entries({
    '/not-modified': () => respond(304),
    '/no-location': () => respond(302),
    '/fragment': url => respond(301, '', { location: `${origin}/login?${url.searchParams}#signup` }),
    '/elsewhere': () => respond(308, '', { location: 'https://example.test/next?a=1#top' }),
    '/plain': () => respond(307, '', { location: '/plain/' })
  }));
  const observed = await hashServedFiles({ origin, files, fetchImpl: fakeFetch({ [origin]: answers }).fetchImpl, sleep: noWait });
  assert.deepEqual(observed.map(item => [item.url, item.status, item.location ?? null]), [['/not-modified', 304, null],
    ['/no-location', 302, null], ['/fragment', 301, '/login#signup'], ['/elsewhere', 308, 'https://example.test/next?a=1#top'],
    ['/plain', 307, '/plain/']]);

  const compare = (subset, left, right) => compareServed({ files: subset, left, right, leftLabel: 'qa', rightLabel: 'prod',
    allowlist: defaultAllowlist(), envs: ['qa', 'prod'] });
  // A 304 or a 3xx without a Location serves nothing, even when both sides answer it alike.
  const same = compare(files, observed, observed);
  assert.deepEqual([same.ok, same.counts.identical, same.errors.map(item => `${item.kind} ${item.url}`)],
    [false, 3, ['unserved /not-modified', 'unserved /no-location']]);
  // Against a page that is served, it is a status difference.
  const page = { status: 200, sha256: 'a' };
  const oneSide = compare(files.slice(0, 2), observed.slice(0, 2), [page, page]);
  assert.deepEqual(oneSide.differences.map(item => `${item.kind} ${item.url}`), ['status /not-modified', 'status /no-location']);
  // Redirects to the same path with another fragment differ.
  const elsewhere = observed.slice(2).map(item => (item.url === '/fragment' ? { ...item, location: '/login#pricing' } : item));
  const moved = compare(files.slice(2), observed.slice(2), elsewhere);
  assert.deepEqual([moved.ok, moved.differences.map(item => [item.kind, item.url, item.qa.location, item.prod.location])],
    [false, [['redirect', '/fragment', '/login#signup', '/login#pricing']]]);

  // A canary answered with a 304, or with a 3xx without a Location, refuses the origin before any file.
  for (const answer of [() => respond(304), () => respond(302), () => respond(301, '', { location: '' })]) {
    const refusing = fakeFetch({ [origin]: everything(answer) });
    await assert.rejects(hashServedFiles({ origin, files, fetchImpl: refusing.fetchImpl, sleep: noWait }),
      error => error.message === 'release_parity_origin_refused' && error.detail.origin === origin);
    assert.deepEqual(refusing.calls.map(call => isCanary(call.url)), [true]);
  }
});

test('served hashing retries transient failures with backoff and bounds concurrency', async () => {
  const files = ['a.css', 'b.css', 'c.css', 'd.css', 'e.css', 'flaky.css', 'down.css', 'page.html']
    .map(path => ({ site: 'app', path, url: urlPathFor(path), html: path.endsWith('.html') }));
  const attempts = new Map();
  const sleeps = [];
  const origin = 'https://qa.example.test';
  const fetch = fakeFetch({ [origin]: new Map([
    ...['/a.css', '/b.css', '/c.css', '/d.css', '/e.css'].map(url => [url, () => respond(200, url, { 'content-type': 'text/css' })]),
    ['/flaky.css', url => {
      const count = (attempts.get(url.pathname) || 0) + 1;
      attempts.set(url.pathname, count);
      return count === 1 ? respond(503, 'busy') : respond(200, 'ok', { 'content-type': 'text/css' });
    }],
    ['/down.css', () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); }],
    ['/page', () => respond(200, atEdge(LOGIN_HTML), { 'content-type': 'text/html' })]
  ]) });
  const results = await hashServedFiles({ origin, files, fetchImpl: fetch.fetchImpl, concurrency: 3, retries: 2,
    sleep: async ms => { sleeps.push(ms); } });
  assert.ok(fetch.maxInFlight <= 3 && fetch.maxInFlight >= 2);
  const byPath = Object.fromEntries(results.map(result => [result.path, result]));
  assert.deepEqual([byPath['flaky.css'].status, byPath['flaky.css'].attempts, byPath['flaky.css'].sha256], [200, 2, sha256('ok')]);
  assert.deepEqual(byPath['down.css'], { path: 'down.css', url: '/down.css', attempts: 3, error: 'fetch_failed', cause: 'ECONNRESET' });
  assert.deepEqual(sleeps.sort((a, b) => a - b), [500, 500, 1000]);
  assert.equal(byPath['page.html'].htmlSha256, normalizedHtmlHash(LOGIN_HTML));
  assert.equal(byPath['page.html'].sha256, sha256(atEdge(LOGIN_HTML)));
  assert.deepEqual(expectedObservation(files[7], Buffer.from(LOGIN_HTML)).htmlSha256, byPath['page.html'].htmlSha256);

  for (const bad of ['http://qa.example.test', 'https://qa.example.test/', 'https://qa.example.test/path', 'https://user@x.test']) {
    await assert.rejects(hashServedFiles({ origin: bad, files: [] }), /release_parity_origin_invalid/);
  }
  await assert.rejects(hashServedFiles({ origin, files: [], concurrency: 0 }), /release_parity_concurrency_invalid/);
  await assert.rejects(hashServedFiles({ origin, files: [], retries: 9 }), /release_parity_retries_invalid/);

  // A fetch that keeps failing is an error of the run (exit 2), never a pass.
  const report = compareServed({ files: files.slice(5, 7), left: results.slice(5, 7),
    right: files.slice(5, 7).map(file => expectedObservation(file, 'ok')), leftLabel: 'qa', rightLabel: 'commit',
    allowlist: defaultAllowlist(), envs: ['qa'] });
  assert.deepEqual([report.ok, report.counts.errors, report.counts.identical], [false, 1, 1]);
  assert.deepEqual([report.errors[0].kind, report.errors[0].qa], ['request', { error: 'fetch_failed', cause: 'ECONNRESET' }]);
  assert.equal(exitCode({ ok: false, counts: report.counts }), 2);
});

test('a failing origin ends the run early instead of waiting out every request', async () => {
  const files = ['a.css', 'b.css', 'c.css', 'd.css', 'e.css', 'f.css'].map(path => ({ site: 'app', path, url: urlPathFor(path), html: false }));
  const origin = 'https://qa.example.test';
  // The canary gets its 404, then every file fails: after three failures in a
  // row the remaining files are not requested.
  const reset = () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }); };
  const failing = fakeFetch({ [origin]: new Map(files.map(file => [file.url, reset])) });
  let results = await hashServedFiles({ origin, files, fetchImpl: failing.fetchImpl, concurrency: 1, retries: 0,
    maxConsecutiveFailures: 3, sleep: noWait });
  assert.deepEqual(results.map(result => `${result.error} ${result.cause}`),
    [...Array(3).fill('fetch_failed ECONNRESET'), ...Array(3).fill('not_attempted origin_failing')]);
  assert.equal(failing.calls.length, 1 + 3);

  // Once the deadline has passed, nothing more is requested either.
  let clock = 0;
  const slow = fakeFetch({ [origin]: new Map(files.map(file => [file.url, () => {
    clock += 60;
    return respond(200, file.path, { 'content-type': 'text/css' });
  }])) });
  results = await hashServedFiles({ origin, files, fetchImpl: slow.fetchImpl, concurrency: 1, deadlineMs: 100, now: () => clock, sleep: noWait });
  assert.deepEqual(results.map(result => result.status ?? result.cause), [200, 200, ...Array(4).fill('deadline_exceeded')]);
  assert.equal(slow.calls.length, 1 + 2);
  // Files that were not requested are errors of the run (exit 2).
  const report = compareServed({ files, left: results, right: files.map(file => expectedObservation(file, file.path)),
    leftLabel: 'qa', rightLabel: 'commit', allowlist: defaultAllowlist(), envs: ['qa'] });
  assert.deepEqual([report.ok, report.counts.identical, report.counts.errors], [false, 2, 4]);
  assert.deepEqual(report.errors[0].qa, { error: 'not_attempted', cause: 'deadline_exceeded' });

  await assert.rejects(hashServedFiles({ origin, files, maxConsecutiveFailures: 0 }), /release_parity_breaker_invalid/);
  await assert.rejects(hashServedFiles({ origin, files, deadlineMs: 0 }), /release_parity_deadline_invalid/);
});

// --------------------------------------------------------------------- CLI

test('arguments are validated before anything runs', () => {
  assert.deepEqual(parseArgs(['schema']), { command: 'schema', allow: undefined, envs: ['dev', 'qa', 'prod'], pragmaFallback: false });
  assert.deepEqual(parseArgs(['schema', '--envs=prod,dev', '--pragma-fallback']).envs, ['dev', 'prod']);
  assert.deepEqual(parseArgs(['content', '--from=origin/develop~2', '--to=origin/main^2']),
    { command: 'content', allow: undefined, from: 'origin/develop~2', to: 'origin/main^2' });
  assert.deepEqual(parseArgs(['served', '--env=qa', '--against-env=prod', '--site=app', '--concurrency=4', '--paths-from=HEAD,origin/main']),
    { command: 'served', allow: undefined, env: 'qa', againstEnv: 'prod', site: 'app', html: 'strict', concurrency: 4,
      pathsFrom: ['HEAD', 'origin/main'] });
  assert.equal(parseArgs(['served', '--env=dev', '--commit=HEAD~1']).site, 'both');
  const invalid = [[], ['apply'], ['schema', '--write'], ['schema', '--envs=dev'], ['schema', '--envs=dev,dev'], ['schema', '--envs=dev,staging'],
    ['schema', '--pragma-fallback=yes'], ['schema', '--allow=a', '--allow=b'], ['schema', 'extra'], ['content', '--from=HEAD'],
    ['served', '--against-env=prod'], ['served', '--env=qa'], ['served', '--env=qa', '--against-env=qa'],
    ['served', '--env=qa', '--against-env=prod', '--commit=HEAD'], ['served', '--env=qa', '--commit=HEAD', '--paths-from=HEAD'],
    ['served', '--env=qa', '--commit=HEAD', '--site=docs'], ['served', '--env=qa', '--commit=HEAD', '--html=loose'],
    ['served', '--env=qa', '--commit=HEAD', '--concurrency=0'], ['served', '--env=qa', '--commit=HEAD', '--concurrency=17'],
    ['served', '--env=qa', '--commit=HEAD', '--concurrency=1.5'], ['served', '--env=qa', '--commit=-p']];
  for (const argv of invalid) assert.throws(() => parseArgs(argv), /^Error: release_parity_/, argv.join(' '));
  // Brace forms never name a commit the tool can use (a peel to a tree, a
  // reflog entry), so they are refused up front instead of failing later.
  for (const ref of ['-p', 'a..b', 'HEAD@{1}', 'origin/main^{tree}', 'HEAD^{commit}', 'main@{u}', 'a b', 'x'.repeat(201), '']) {
    assert.throws(() => assertRef(ref), /release_parity_ref_invalid/, ref);
  }
  for (const ref of ['HEAD', 'HEAD~1', 'HEAD^', 'origin/main^2', 'release/v1.2', 'feature@team']) assert.equal(assertRef(ref), ref);
  assert.deepEqual([exitCode({ ok: true }), exitCode({ ok: false }), exitCode({ ok: false, error: 'x' }),
    exitCode({ ok: false, counts: { errors: 1 } })], [0, 1, 2, 2]);
});

test('unexpected failures print a generic error and exit 2', async () => {
  const { code, report } = await runMain(['schema', '--envs=dev,qa'], { query: async () => [null] });
  assert.deepEqual([code, report], [2, { ok: false, error: 'release_parity_failed' }]);
  const missing = await runMain(['schema', '--allow=/nonexistent/allowlist.json'], { query: async () => [] });
  assert.deepEqual([missing.code, missing.report.error], [2, 'release_parity_allowlist_unreadable']);
});
