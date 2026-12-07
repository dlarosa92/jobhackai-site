// Pure logic for app/scripts/release-parity.mjs. Nothing here opens a
// database, runs git or touches the network on its own: queries and fetch are
// injected by the caller. The schema reader can only send the fixed SELECT
// statements below (or, when explicitly requested, read only introspection
// PRAGMAs from a closed list); every statement is checked before it is sent.
import { createHash, randomUUID } from 'node:crypto';
import { TARGETS } from './deletion-execution-reconcile-core.mjs';

export const ENVIRONMENTS = Object.freeze(['dev', 'qa', 'prod']);
// Branch that deploys each environment (AGENTS.md promotion rules).
export const ENV_BRANCHES = Object.freeze({ dev: 'dev0', qa: 'develop', prod: 'main' });
// Hostnames as the code itself uses them: js/navigation.js getAppBaseUrl() and
// VISITOR_DIRECTORY_HREF. Dev marketing has no custom domain; the canonical
// dev0 Pages alias is the one the directory API accepts
// (docs/directory-request-development.md).
export const SITE_ORIGINS = Object.freeze({
  app: Object.freeze({ dev: 'https://dev.jobhackai.io', qa: 'https://qa.jobhackai.io', prod: 'https://app.jobhackai.io' }),
  marketing: Object.freeze({
    dev: 'https://dev0.jobhackai-app-marketing-seo.pages.dev',
    qa: 'https://qa-marketing.jobhackai.io',
    prod: 'https://jobhackai.io'
  })
});
export const SITES = Object.freeze(Object.keys(SITE_ORIGINS));

export function parityError(code, detail) {
  const error = new Error(code);
  if (detail !== undefined) error.detail = detail;
  return error;
}

export function assertEnvironment(environment) {
  if (!ENVIRONMENTS.includes(environment)) throw parityError('release_parity_environment_invalid');
  return environment;
}

export function sha256(value) {
  return createHash('sha256').update(value).digest('hex');
}

// Stable JSON: object keys sorted, so equal structures compare equal.
export function canonicalJson(value) {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') {
    return '{' + Object.keys(value).sort().map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  }
  return JSON.stringify(value === undefined ? null : value);
}

// Ordered pairs as operators read them: dev vs qa, qa vs prod, dev vs prod.
export function environmentPairs(envs) {
  const ordered = ENVIRONMENTS.filter(env => envs.includes(env));
  const pairs = [];
  for (let gap = 1; gap < ordered.length; gap++) {
    for (let i = 0; i + gap < ordered.length; i++) pairs.push([ordered[i], ordered[i + gap]]);
  }
  return pairs;
}

// ---------------------------------------------------------------- allowlist

// Glob over repository paths: `*` and `?` stay inside one directory, `**`
// crosses directories, and `**/` also matches no directory at all.
export function globToRegExp(glob) {
  if (typeof glob !== 'string' || !glob || glob.startsWith('/') || glob.includes('\0')) {
    throw parityError('release_parity_allowlist_invalid');
  }
  let pattern = '';
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === '*' && glob[i + 1] === '*') {
      i++;
      if (glob[i + 1] === '/') { i++; pattern += '(?:.*/)?'; } else pattern += '.*';
    } else if (char === '*') pattern += '[^/]*';
    else if (char === '?') pattern += '[^/]';
    else pattern += char.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + pattern + '$');
}

const OBJECT_TYPES = Object.freeze(['table', 'index', 'trigger', 'view']);
function strictEntry(entry, allowed, required) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw parityError('release_parity_allowlist_invalid');
  for (const key of Object.keys(entry)) if (!allowed.includes(key)) throw parityError('release_parity_allowlist_invalid', key);
  for (const key of required) if (entry[key] === undefined) throw parityError('release_parity_allowlist_invalid', key);
  if (typeof entry.reason !== 'string' || entry.reason.trim().length < 10) throw parityError('release_parity_allowlist_reason_required');
  return entry;
}
function envList(value) {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.some(env => !ENVIRONMENTS.includes(env))) {
    throw parityError('release_parity_allowlist_invalid');
  }
  return [...new Set(value)];
}

// A served entry may name the one answer it excuses: a redirect with this
// status to this same origin path. Then only that answer from every
// environment in the comparison is allowed; any other difference on the
// path (another target or status, a 404, the file served as itself) still
// fails the run.
// The location must be written exactly as the tool reports a same origin
// Location (path, query, fragment, without the cache bust parameter), so an
// entry that could never match is refused when the allowlist loads.
function expectedRedirect(value) {
  if (value === undefined) return undefined;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw parityError('release_parity_allowlist_invalid', 'expect');
  for (const key of Object.keys(value)) if (!['status', 'location'].includes(key)) throw parityError('release_parity_allowlist_invalid', key);
  if (!REDIRECT_STATUSES.has(value.status) || typeof value.location !== 'string' || !value.location.startsWith('/')) {
    throw parityError('release_parity_allowlist_invalid', 'expect');
  }
  const base = 'https://parity.invalid';
  let url;
  try { url = new URL(value.location, base); } catch (_) { throw parityError('release_parity_allowlist_invalid', 'expect'); }
  if (url.origin !== base || url.pathname + url.search + url.hash !== value.location || url.searchParams.has(CACHE_BUST_PARAMETER)) {
    throw parityError('release_parity_allowlist_invalid', 'expect');
  }
  return { status: value.status, location: value.location };
}

// Every exception is explicit and carries its reason; nothing is implied.
export function parseAllowlist(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || value.version !== 1) {
    throw parityError('release_parity_allowlist_invalid');
  }
  for (const key of Object.keys(value)) {
    if (!['version', 'description', 'content', 'schema', 'served'].includes(key)) throw parityError('release_parity_allowlist_invalid', key);
  }
  const list = name => {
    if (value[name] === undefined) return [];
    if (!Array.isArray(value[name])) throw parityError('release_parity_allowlist_invalid', name);
    return value[name];
  };
  return {
    content: list('content').map(entry => {
      strictEntry(entry, ['glob', 'reason'], ['glob', 'reason']);
      return { glob: entry.glob, reason: entry.reason, pattern: globToRegExp(entry.glob) };
    }),
    schema: list('schema').map(entry => {
      strictEntry(entry, ['type', 'name', 'onlyIn', 'reason'], ['type', 'name', 'reason']);
      if (!OBJECT_TYPES.includes(entry.type) || typeof entry.name !== 'string' || !entry.name) {
        throw parityError('release_parity_allowlist_invalid');
      }
      return { type: entry.type, name: entry.name, onlyIn: envList(entry.onlyIn), reason: entry.reason };
    }),
    served: list('served').map(entry => {
      strictEntry(entry, ['glob', 'envs', 'expect', 'reason'], ['glob', 'reason']);
      return { glob: entry.glob, envs: envList(entry.envs), expect: expectedRedirect(entry.expect), reason: entry.reason,
        pattern: globToRegExp(entry.glob) };
    })
  };
}

// --------------------------------------------------------------- SQL text

// SQLite keywords (https://www.sqlite.org/lang_keywords.html).
const SQL_KEYWORDS = new Set(('ABORT ACTION ADD AFTER ALL ALTER ALWAYS ANALYZE AND AS ASC ATTACH AUTOINCREMENT BEFORE BEGIN ' +
  'BETWEEN BY CASCADE CASE CAST CHECK COLLATE COLUMN COMMIT CONFLICT CONSTRAINT CREATE CROSS CURRENT CURRENT_DATE ' +
  'CURRENT_TIME CURRENT_TIMESTAMP DATABASE DEFAULT DEFERRABLE DEFERRED DELETE DESC DETACH DISTINCT DO DROP EACH ELSE ' +
  'END ESCAPE EXCEPT EXCLUDE EXCLUSIVE EXISTS EXPLAIN FAIL FILTER FIRST FOLLOWING FOR FOREIGN FROM FULL GENERATED GLOB ' +
  'GROUP GROUPS HAVING IF IGNORE IMMEDIATE IN INDEX INDEXED INITIALLY INNER INSERT INSTEAD INTERSECT INTO IS ISNULL ' +
  'JOIN KEY LAST LEFT LIKE LIMIT MATCH MATERIALIZED NATURAL NO NOT NOTHING NOTNULL NULL NULLS OF OFFSET ON OR ORDER ' +
  'OTHERS OUTER OVER PARTITION PLAN PRAGMA PRECEDING PRIMARY QUERY RAISE RANGE RECURSIVE REFERENCES REGEXP REINDEX ' +
  'RELEASE RENAME REPLACE RESTRICT RETURNING RIGHT ROLLBACK ROW ROWS SAVEPOINT SELECT SET TABLE TEMP TEMPORARY THEN ' +
  'TIES TO TRANSACTION TRIGGER UNBOUNDED UNION UNIQUE UPDATE USING VACUUM VALUES VIEW VIRTUAL WHEN WHERE WINDOW WITH ' +
  'WITHOUT').split(' '));
const SIMPLE_IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const OPERATORS = ['->>', '||', '<<', '>>', '<=', '>=', '==', '!=', '<>', '->'];

// Splits SQL into tokens. Comments are dropped; string literals are kept
// verbatim; quoted tokens are unwrapped to their name and remember their quote.
export function tokenizeSql(sql) {
  const text = String(sql ?? '');
  const tokens = [];
  let i = 0;
  const readQuoted = (close, kind) => {
    let value = '';
    i++;
    while (i < text.length) {
      if (text[i] === close) {
        if (close !== ']' && text[i + 1] === close) { value += close; i += 2; continue; }
        i++;
        return { kind, value };
      }
      value += text[i++];
    }
    throw parityError('release_parity_sql_unterminated');
  };
  while (i < text.length) {
    const char = text[i];
    if (/\s/.test(char)) { i++; continue; }
    if (char === '-' && text[i + 1] === '-') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
      continue;
    }
    if ((char === 'x' || char === 'X') && text[i + 1] === "'") {
      i++;
      const literal = readQuoted("'", 'string');
      tokens.push({ kind: 'string', value: "X'" + literal.value.toLowerCase() + "'" });
      continue;
    }
    if (char === "'") {
      const literal = readQuoted("'", 'string');
      tokens.push({ kind: 'string', value: "'" + literal.value.replace(/'/g, "''") + "'" });
      continue;
    }
    if (char === '"' || char === '`' || char === '[') {
      tokens.push({ ...readQuoted(char === '[' ? ']' : char, 'quoted'), quote: char });
      continue;
    }
    const number = /^(?:0[xX][0-9A-Fa-f]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/.exec(text.slice(i));
    if (number) { tokens.push({ kind: 'number', value: number[0].toLowerCase() }); i += number[0].length; continue; }
    const word = /^[A-Za-z_\u0080-￿][A-Za-z0-9_$\u0080-￿]*/.exec(text.slice(i));
    if (word) { tokens.push({ kind: 'word', value: word[0] }); i += word[0].length; continue; }
    const parameter = /^(?:\?\d*|[:@$][A-Za-z0-9_]+)/.exec(text.slice(i));
    if (parameter) { tokens.push({ kind: 'parameter', value: parameter[0] }); i += parameter[0].length; continue; }
    const operator = OPERATORS.find(candidate => text.startsWith(candidate, i));
    tokens.push({ kind: 'punct', value: operator || char });
    i += operator ? operator.length : 1;
  }
  return tokens;
}

// Identifiers and keywords are case insensitive in SQLite: keywords become
// upper case, other names lower case, and quoting is dropped where the name
// does not need it. String literals keep their exact text. Brackets and grave
// accents always quote an identifier, but a double quoted token that names no
// column is a string literal (https://www.sqlite.org/quirks.html#dblquote), so
// its case is kept and it loses its quotes only when it is already lower case.
function renderToken(token) {
  if (token.kind === 'word') {
    const upper = token.value.toUpperCase();
    return SQL_KEYWORDS.has(upper) ? upper : token.value.toLowerCase();
  }
  if (token.kind === 'quoted') {
    const name = SIMPLE_IDENTIFIER.test(token.value) && !SQL_KEYWORDS.has(token.value.toUpperCase());
    if (name && (token.quote !== '"' || token.value === token.value.toLowerCase())) return token.value.toLowerCase();
    return '"' + token.value.replace(/"/g, '""') + '"';
  }
  return token.value;
}
const NO_SPACE_BEFORE = new Set([')', ',', ';', '.', '(']);
const NO_SPACE_AFTER = new Set(['(', '.']);
function renderTokens(tokens) {
  let out = '';
  let previous = null;
  for (const token of tokens) {
    const text = renderToken(token);
    if (previous !== null && !(token.kind === 'punct' && NO_SPACE_BEFORE.has(text)) &&
        !(previous.kind === 'punct' && NO_SPACE_AFTER.has(previous.text))) out += ' ';
    out += text;
    previous = { kind: token.kind, text };
  }
  return out;
}

// Normalized definition: comments removed, whitespace collapsed, keyword case
// and identifier quoting unified, a trailing semicolon and the no-op
// IF NOT EXISTS of a CREATE statement dropped.
export function normalizeSql(sql) {
  if (sql === null || sql === undefined) return null;
  const tokens = tokenizeSql(sql);
  while (tokens.length && tokens[tokens.length - 1].kind === 'punct' && tokens[tokens.length - 1].value === ';') tokens.pop();
  const word = index => tokens[index]?.kind === 'word' ? tokens[index].value.toUpperCase() : null;
  if (word(0) === 'CREATE') {
    let at = 1;
    while (['UNIQUE', 'TEMP', 'TEMPORARY', 'VIRTUAL'].includes(word(at))) at++;
    if (['INDEX', 'TABLE', 'TRIGGER', 'VIEW'].includes(word(at)) && word(at + 1) === 'IF' && word(at + 2) === 'NOT' && word(at + 3) === 'EXISTS') {
      tokens.splice(at + 1, 3);
    }
  }
  return renderTokens(tokens);
}

export function normalizeColumnType(type) {
  return String(type ?? '').trim().replace(/\s+/g, ' ').replace(/\s*([(),])\s*/g, '$1').toUpperCase();
}

// CHECK constraint expressions of a CREATE TABLE statement, normalized and
// sorted, so a constraint appended by ALTER TABLE ADD COLUMN compares equal to
// the same constraint written inline.
export function checkConstraints(createSql) {
  if (!createSql) return [];
  const tokens = tokenizeSql(createSql);
  const checks = [];
  for (let i = 0; i < tokens.length; i++) {
    if (!(tokens[i].kind === 'word' && tokens[i].value.toUpperCase() === 'CHECK' && tokens[i + 1]?.value === '(')) continue;
    let depth = 0;
    let end = i + 1;
    for (; end < tokens.length; end++) {
      if (tokens[end].kind !== 'punct') continue;
      if (tokens[end].value === '(') depth++;
      if (tokens[end].value === ')' && --depth === 0) break;
    }
    checks.push(renderTokens(tokens.slice(i + 2, end)));
    i = end;
  }
  return checks.sort();
}

export function hasAutoincrement(createSql) {
  return Boolean(createSql) && tokenizeSql(createSql).some(token => token.kind === 'word' && token.value.toUpperCase() === 'AUTOINCREMENT');
}

// ------------------------------------------------------------ schema reads

// D1 internal objects and the migration ledger name space are never compared.
// `!` is the LIKE escape character, so `_` is literal in these patterns.
const notInternal = column =>
  `${column} NOT LIKE 'sqlite!_%' ESCAPE '!' AND ${column} NOT LIKE '!_cf!_%' ESCAPE '!' AND ${column} <> 'd1_migrations'`;
export const SCHEMA_QUERIES = Object.freeze({
  objects: `SELECT type, name, tbl_name, sql FROM sqlite_master WHERE type IN ('table', 'index', 'trigger', 'view') AND ` +
    `${notInternal('name')} AND ${notInternal('tbl_name')} ORDER BY type, name`,
  columns: 'SELECT m.name AS table_name, c.cid AS cid, c.name AS name, c.type AS type, c."notnull" AS "notnull", ' +
    'c.dflt_value AS dflt_value, c.pk AS pk FROM sqlite_master AS m JOIN pragma_table_info(m.name) AS c ' +
    `WHERE m.type = 'table' AND ${notInternal('m.name')} ORDER BY m.name, c.cid`,
  indexes: 'SELECT m.name AS table_name, l.name AS index_name, l."unique" AS is_unique, l.origin AS origin, ' +
    'l.partial AS partial, i.seqno AS seqno, i.cid AS cid, i.name AS column_name FROM sqlite_master AS m ' +
    'JOIN pragma_index_list(m.name) AS l JOIN pragma_index_info(l.name) AS i ' +
    `WHERE m.type = 'table' AND ${notInternal('m.name')} ORDER BY m.name, l.name, i.seqno`,
  foreignKeys: 'SELECT m.name AS table_name, f.id AS id, f.seq AS seq, f."table" AS ref_table, f."from" AS from_column, ' +
    'f."to" AS to_column, f.on_update AS on_update, f.on_delete AS on_delete, f."match" AS match_type ' +
    'FROM sqlite_master AS m JOIN pragma_foreign_key_list(m.name) AS f ' +
    `WHERE m.type = 'table' AND ${notInternal('m.name')} ORDER BY m.name, f.id, f.seq`
});
const SCHEMA_STATEMENTS = new Set(Object.values(SCHEMA_QUERIES));
// Fallback for a database that refuses table valued pragma functions: one
// read only introspection PRAGMA per object, from this closed list only.
const FALLBACK_PRAGMA = /^PRAGMA (table_info|index_list|index_info|foreign_key_list)\("([A-Za-z_][A-Za-z0-9_]*)"\)$/;

// The only gate between this tool and a database. Exact membership, not a
// pattern: any other text, including a second statement or a comment, fails.
export function assertSchemaStatement(sql, { pragmaFallback = false } = {}) {
  if (typeof sql === 'string' && SCHEMA_STATEMENTS.has(sql)) return sql;
  if (pragmaFallback && typeof sql === 'string' && FALLBACK_PRAGMA.test(sql)) return sql;
  throw parityError('release_parity_statement_refused');
}

export function fallbackPragma(pragma, name) {
  const sql = `PRAGMA ${pragma}("${name}")`;
  if (!FALLBACK_PRAGMA.test(sql)) throw parityError('release_parity_identifier_unsupported');
  return sql;
}

const isInternalName = name => typeof name !== 'string' || /^sqlite_/i.test(name) || /^_cf_/i.test(name) || name === 'd1_migrations';

// Reads one database's schema through `query(environment, sql)`. Returns
// schema metadata only; no statement here can read or change a row.
// `statements` exists for tests: every statement still has to pass the gate,
// so other text there can only make the read fail before it is sent.
export async function readSchema(environment, query, { pragmaFallback = false, statements = SCHEMA_QUERIES } = {}) {
  assertEnvironment(environment);
  const ask = async (name, sql) => {
    assertSchemaStatement(sql, { pragmaFallback });
    let rows;
    try {
      rows = await query(environment, sql);
    } catch (error) {
      throw parityError('release_parity_database_request_failed', { environment, query: name, cause: error?.message });
    }
    if (!Array.isArray(rows)) throw parityError('release_parity_database_response_invalid', { environment, query: name });
    return rows;
  };
  const objects = await ask('objects', statements.objects);
  if (!pragmaFallback) {
    return buildSchemaModel({
      objects,
      columns: await ask('columns', statements.columns),
      indexes: await ask('indexes', statements.indexes),
      foreignKeys: await ask('foreignKeys', statements.foreignKeys)
    });
  }
  const columns = [], indexes = [], foreignKeys = [];
  for (const table of objects.filter(row => row.type === 'table' && !isInternalName(row.name))) {
    for (const row of await ask('table_info', fallbackPragma('table_info', table.name))) {
      columns.push({ table_name: table.name, cid: row.cid, name: row.name, type: row.type, notnull: row.notnull, dflt_value: row.dflt_value, pk: row.pk });
    }
    for (const index of await ask('index_list', fallbackPragma('index_list', table.name))) {
      for (const row of await ask('index_info', fallbackPragma('index_info', index.name))) {
        indexes.push({ table_name: table.name, index_name: index.name, is_unique: index.unique, origin: index.origin,
          partial: index.partial, seqno: row.seqno, cid: row.cid, column_name: row.name });
      }
    }
    for (const row of await ask('foreign_key_list', fallbackPragma('foreign_key_list', table.name))) {
      foreignKeys.push({ table_name: table.name, id: row.id, seq: row.seq, ref_table: row.table, from_column: row.from,
        to_column: row.to, on_update: row.on_update, on_delete: row.on_delete, match_type: row.match });
    }
  }
  return buildSchemaModel({ objects, columns, indexes, foreignKeys });
}

const key = name => String(name).toLowerCase();
const byCanonical = (a, b) => (canonicalJson(a) < canonicalJson(b) ? -1 : canonicalJson(a) > canonicalJson(b) ? 1 : 0);

// Builds the comparable model. Tables are described by their columns (keyed
// by name, so ADD COLUMN order does not matter), automatic unique indexes,
// foreign keys, CHECK expressions and AUTOINCREMENT; never by CREATE text.
export function buildSchemaModel({ objects, columns, indexes, foreignKeys }) {
  const model = { tables: {}, indexes: {}, triggers: {}, views: {} };
  for (const row of objects) {
    if (isInternalName(row.name) || isInternalName(row.tbl_name)) continue;
    if (row.type === 'table') {
      model.tables[key(row.name)] = { name: row.name, columns: {}, unique: [], foreignKeys: [],
        checks: checkConstraints(row.sql), autoincrement: hasAutoincrement(row.sql) };
    } else if (row.type === 'index' && row.sql) {
      model.indexes[key(row.name)] = { name: row.name, table: key(row.tbl_name), unique: false, partial: false,
        columns: [], sql: normalizeSql(row.sql) };
    } else if (row.type === 'trigger') {
      model.triggers[key(row.name)] = { name: row.name, table: key(row.tbl_name), sql: normalizeSql(row.sql) };
    } else if (row.type === 'view') {
      model.views[key(row.name)] = { name: row.name, sql: normalizeSql(row.sql) };
    }
  }
  for (const row of columns) {
    const table = model.tables[key(row.table_name)];
    if (!table) continue;
    table.columns[key(row.name)] = { name: row.name, type: normalizeColumnType(row.type), notnull: Number(row.notnull),
      default: row.dflt_value === null || row.dflt_value === undefined ? null : normalizeSql(String(row.dflt_value)),
      pk: Number(row.pk) };
  }
  const groups = new Map();
  for (const row of indexes) {
    if (!model.tables[key(row.table_name)]) continue;
    const id = key(row.table_name) + '\0' + key(row.index_name);
    if (!groups.has(id)) groups.set(id, { table: key(row.table_name), name: row.index_name, origin: row.origin,
      unique: Number(row.is_unique) === 1, partial: Number(row.partial) === 1, parts: [] });
    groups.get(id).parts.push([Number(row.seqno), row.column_name === null || row.column_name === undefined ? null : key(row.column_name)]);
  }
  for (const group of groups.values()) {
    const columnsInOrder = group.parts.sort((a, b) => a[0] - b[0]).map(part => part[1]);
    if (group.origin === 'c') {
      const index = model.indexes[key(group.name)] ??= { name: group.name, table: group.table, sql: null };
      Object.assign(index, { table: group.table, unique: group.unique, partial: group.partial, columns: columnsInOrder });
    } else {
      // Automatic indexes (UNIQUE or PRIMARY KEY constraints) are numbered by
      // SQLite, so they are compared only as a property of their table.
      model.tables[group.table].unique.push({ origin: group.origin, columns: columnsInOrder });
    }
  }
  const fks = new Map();
  for (const row of foreignKeys) {
    if (!model.tables[key(row.table_name)]) continue;
    const id = key(row.table_name) + '\0' + row.id;
    if (!fks.has(id)) fks.set(id, { table: key(row.table_name), references: key(row.ref_table), parts: [],
      onUpdate: String(row.on_update).toUpperCase(), onDelete: String(row.on_delete).toUpperCase(), match: String(row.match_type).toUpperCase() });
    fks.get(id).parts.push([Number(row.seq), key(row.from_column), row.to_column === null || row.to_column === undefined ? null : key(row.to_column)]);
  }
  for (const fk of fks.values()) {
    const parts = fk.parts.sort((a, b) => a[0] - b[0]);
    model.tables[fk.table].foreignKeys.push({ references: fk.references, from: parts.map(part => part[1]),
      to: parts.map(part => part[2]), onUpdate: fk.onUpdate, onDelete: fk.onDelete, match: fk.match });
  }
  for (const table of Object.values(model.tables)) {
    table.unique.sort(byCanonical);
    table.foreignKeys.sort(byCanonical);
  }
  return model;
}

const KINDS = Object.freeze([['table', 'tables'], ['index', 'indexes'], ['trigger', 'triggers'], ['view', 'views']]);

function comparable(type, definition) {
  if (type !== 'table') {
    const { name, ...rest } = definition;
    return rest;
  }
  return {
    columns: Object.fromEntries(Object.entries(definition.columns).map(([id, { name, ...column }]) => [id, column])),
    unique: definition.unique, foreignKeys: definition.foreignKeys, checks: definition.checks, autoincrement: definition.autoincrement
  };
}

// Public, printable definition: schema metadata only.
export function presentDefinition(type, definition) {
  if (type !== 'table') return { ...definition };
  return {
    name: definition.name,
    columns: Object.values(definition.columns).map(column => ({ ...column })).sort((a, b) => key(a.name) < key(b.name) ? -1 : 1),
    unique: definition.unique, foreignKeys: definition.foreignKeys, checks: definition.checks, autoincrement: definition.autoincrement
  };
}

function tableChanges(left, right, leftEnv, rightEnv) {
  const changes = {};
  const ids = [...new Set([...Object.keys(left.columns), ...Object.keys(right.columns)])].sort();
  const onlyLeft = [], onlyRight = [], changed = [];
  for (const id of ids) {
    const a = left.columns[id], b = right.columns[id];
    if (a && !b) onlyLeft.push(a.name);
    else if (!a && b) onlyRight.push(b.name);
    else {
      const { name: _a, ...ca } = a;
      const { name: _b, ...cb } = b;
      if (canonicalJson(ca) !== canonicalJson(cb)) changed.push({ column: a.name, [leftEnv]: ca, [rightEnv]: cb });
    }
  }
  if (onlyLeft.length || onlyRight.length || changed.length) {
    changes.columns = {};
    if (onlyLeft.length) changes.columns[`onlyIn_${leftEnv}`] = onlyLeft;
    if (onlyRight.length) changes.columns[`onlyIn_${rightEnv}`] = onlyRight;
    if (changed.length) changes.columns.changed = changed;
  }
  for (const property of ['unique', 'foreignKeys', 'checks', 'autoincrement']) {
    if (canonicalJson(left[property]) !== canonicalJson(right[property])) {
      changes[property] = { [leftEnv]: left[property], [rightEnv]: right[property] };
    }
  }
  return changes;
}

export function compareSchemaModels(leftEnv, left, rightEnv, right) {
  const differences = [];
  for (const [type, group] of KINDS) {
    const ids = [...new Set([...Object.keys(left[group]), ...Object.keys(right[group])])].sort();
    for (const id of ids) {
      const a = left[group][id], b = right[group][id];
      if (a && !b) {
        differences.push({ type, name: a.name, status: 'missing', presentIn: leftEnv, missingIn: rightEnv, definition: presentDefinition(type, a) });
      } else if (!a && b) {
        differences.push({ type, name: b.name, status: 'missing', presentIn: rightEnv, missingIn: leftEnv, definition: presentDefinition(type, b) });
      } else if (canonicalJson(comparable(type, a)) !== canonicalJson(comparable(type, b))) {
        const difference = { type, name: a.name, status: 'differs' };
        if (type === 'table') difference.changes = tableChanges(a, b, leftEnv, rightEnv);
        else difference.definitions = { [leftEnv]: presentDefinition(type, a), [rightEnv]: presentDefinition(type, b) };
        differences.push(difference);
      }
    }
  }
  return differences;
}

function schemaAllowance(difference, entries) {
  return entries.find(entry => {
    if (entry.type !== difference.type || key(entry.name) !== key(difference.name)) return false;
    if (!entry.onlyIn) return true;
    // An object declared to exist only in some environments may be missing
    // elsewhere; appearing outside them is a violation (schemaReport).
    return difference.status === 'missing' && entry.onlyIn.includes(difference.presentIn) && !entry.onlyIn.includes(difference.missingIn);
  }) || null;
}

const schemaCounts = model => Object.fromEntries(KINDS.map(([, group]) => [group, Object.keys(model[group]).length]));

export function schemaReport({ envs, models, allowlist }) {
  const pairs = environmentPairs(envs).map(([leftEnv, rightEnv]) => {
    const differences = [], allowed = [];
    for (const difference of compareSchemaModels(leftEnv, models[leftEnv], rightEnv, models[rightEnv])) {
      const entry = schemaAllowance(difference, allowlist.schema);
      if (entry) allowed.push({ type: difference.type, name: difference.name, status: difference.status,
        presentIn: difference.presentIn, missingIn: difference.missingIn, reason: entry.reason });
      else differences.push(difference);
    }
    return { pair: `${leftEnv}:${rightEnv}`, identical: !differences.length && !allowed.length, differences, allowed };
  });
  // An object declared for some environments that exists in another one is a
  // violation even when every compared environment has it, which no pair
  // would show as a difference. Entries that no longer match are only notes.
  const violations = [], notes = [];
  for (const entry of allowlist.schema) {
    const group = KINDS.find(([type]) => type === entry.type)[1];
    const presentIn = envs.filter(env => models[env][group][key(entry.name)]);
    const outside = entry.onlyIn ? presentIn.filter(env => !entry.onlyIn.includes(env)) : [];
    if (outside.length) {
      violations.push({ type: entry.type, name: entry.name, violation: 'present_outside_declared_environments',
        onlyIn: entry.onlyIn, presentIn: outside, reason: entry.reason });
      continue;
    }
    // An entry for environments outside this run cannot match; not a note.
    const applicable = !entry.onlyIn || entry.onlyIn.some(env => envs.includes(env));
    if (applicable && !pairs.some(pair => pair.allowed.some(item => item.type === entry.type && key(item.name) === key(entry.name)))) {
      notes.push({ type: entry.type, name: entry.name, note: 'allowlist_entry_unused' });
    }
  }
  const differenceCount = pairs.reduce((sum, pair) => sum + pair.differences.length, 0);
  return {
    command: 'schema',
    ok: differenceCount === 0 && violations.length === 0,
    environments: Object.fromEntries(envs.map(env => [env, { databaseId: TARGETS[env], ...schemaCounts(models[env]) }])),
    counts: { pairs: pairs.length, differences: differenceCount, allowed: pairs.reduce((sum, pair) => sum + pair.allowed.length, 0),
      violations: violations.length },
    pairs,
    violations,
    notes
  };
}

// ------------------------------------------------------------------ content

// `git diff --name-status --no-renames -z` output: STATUS NUL PATH NUL ...
export function parseNameStatus(output) {
  const parts = String(output).split('\0');
  if (parts[parts.length - 1] === '') parts.pop();
  if (parts.length % 2) throw parityError('release_parity_git_output_invalid');
  const changes = [];
  for (let i = 0; i < parts.length; i += 2) {
    if (!/^[ACDMTUXB][0-9]*$/.test(parts[i]) || !parts[i + 1]) throw parityError('release_parity_git_output_invalid');
    changes.push({ status: parts[i][0], path: parts[i + 1] });
  }
  return changes;
}

export function classifyContentChanges(changes, entries) {
  const differences = [], allowed = [];
  for (const change of changes) {
    const entry = entries.find(candidate => candidate.pattern.test(change.path));
    if (entry) allowed.push({ ...change, reason: entry.reason });
    else differences.push(change);
  }
  return { differences, allowed };
}

// ------------------------------------------------------------------- served

// The served file set comes from each site's build configuration, read at
// the commit being compared: app/package.json for the app site,
// marketing/scripts/build.mjs for the marketing site.
export const BUILD_CONFIG_FILES = Object.freeze({ app: 'app/package.json', marketing: 'marketing/scripts/build.mjs' });
// The app scripts when this tool was written. `next build` copies app/public/
// into out/, then "postbuild" adds every root *.html except index.html and
// the css/, js/ and assets/ trees (copied later, so they win a collision).
// Next's own generated pages and chunks are not repository files.
export const APP_BUILD_SCRIPTS = Object.freeze({
  build: 'next build',
  postbuild: "cp -f public/_redirects out/_redirects && cp -f public/_headers out/_headers && find .. -maxdepth 1 " +
    "-type f -name '*.html' ! -name 'index.html' -exec cp -f {} out/ \\; && cp -r ../css out/ && cp -r ../js out/ && " +
    'cp -r ../assets out/'
});
export const APP_PUBLIC_DIR = 'app/public/';
export const APP_POSTBUILD_DIRECTORIES = Object.freeze(['css', 'js', 'assets']);
// Postbuild is read step by step (appPostbuildRules), so that a commit that
// adds a step of a known form can still be compared with one that does not.
// The deploy stamp names the commit a deployment was built from
// (scripts/wait-for-pages-deploy.mjs). It differs between any two deployments
// by design and is no repository file, so it is never requested.
const APP_CONTROL_FILE_STEP = /^cp -f public\/(_redirects|_headers) out\/\1$/;
const APP_ROOT_HTML_STEP = "find .. -maxdepth 1 -type f -name '*.html' ! -name 'index.html' -exec cp -f {} out/ \\;";
const APP_DIRECTORY_STEP = /^cp -r \.\.\/([A-Za-z0-9_-]+) out\/$/;
export const APP_DEPLOY_STAMP_STEP = `printf '%s\\n' "$CF_PAGES_COMMIT_SHA" > out/deploy-commit.txt`;
export const MARKETING_ROOT = 'marketing/';
// The publish list of marketing/scripts/build.mjs on dev0 when this tool was
// written; the tool itself reads the list from the commit it compares.
export const MARKETING_PUBLISHED = Object.freeze(['assets', 'css', 'js', 'components', 'blog', 'directory',
  'interview-questions', 'index.html', 'features.html', 'blog.html', 'index.md', 'features.md', 'blog.md',
  'robots.txt', 'sitemap.xml', 'llms.txt', 'llms-full.txt', 'agent-index.json', '_headers', '_redirects']);
// Pages reads these as configuration and never serves them.
export const PAGES_CONTROL_FILES = Object.freeze(['_headers', '_redirects', '_routes.json', '_worker.js']);

function buildConfigUnrecognized(site) {
  return parityError('release_parity_build_config_unrecognized', { file: BUILD_CONFIG_FILES[site] });
}

// `const assets = [...]` of marketing/scripts/build.mjs: quoted names only.
export function marketingPublishedEntries(source) {
  const match = /\bconst assets = \[([^\]]*)\];/.exec(String(source ?? ''));
  const body = match?.[1] ?? '';
  const entries = [...body.matchAll(/'([^'\\\n/]+)'/g)].map(item => item[1]);
  if (!match || !entries.length || body.replace(/'[^'\\\n/]+'/g, '').replace(/[\s,]/g, '') !== '') {
    throw buildConfigUnrecognized('marketing');
  }
  return entries;
}

// What the app postbuild adds to out/: the root *.html files, repository
// trees, generated files. The steps run in the order given, joined by `&&`;
// a step of any other form stops the tool instead of guessing.
export function appPostbuildRules(postbuild) {
  if (typeof postbuild !== 'string') throw buildConfigUnrecognized('app');
  const rules = { rootHtml: false, directories: [], generated: [] };
  const include = (list, item) => { if (!list.includes(item)) list.push(item); };
  for (const step of postbuild.split(' && ')) {
    const directory = APP_DIRECTORY_STEP.exec(step)?.[1];
    if (APP_CONTROL_FILE_STEP.test(step)) continue;
    if (step === APP_ROOT_HTML_STEP) rules.rootHtml = true;
    else if (directory) include(rules.directories, directory);
    else if (step === APP_DEPLOY_STAMP_STEP) include(rules.generated, 'deploy-commit.txt');
    else throw buildConfigUnrecognized('app');
  }
  return rules;
}

// Build configuration of `site`, given the text of its BUILD_CONFIG_FILES file.
export function siteBuildConfig(site, source) {
  if (site === 'app') {
    let scripts = null;
    try {
      scripts = JSON.parse(String(source)).scripts;
    } catch {
      // Reported below as an unrecognized configuration.
    }
    // npm runs a prebuild script before the build; none is modeled.
    if (scripts?.build !== APP_BUILD_SCRIPTS.build || scripts.prebuild !== undefined) throw buildConfigUnrecognized('app');
    return { site, ...appPostbuildRules(scripts.postbuild) };
  }
  if (site === 'marketing') return { site, published: marketingPublishedEntries(source) };
  throw parityError('release_parity_site_invalid');
}

// Case sensitive, like the postbuild `find -name '*.html'`.
export const isHtmlPath = path => /\.html$/.test(path);

// Pages serves name.html at /name and dir/index.html at /dir/ (pretty URLs).
export function urlPathFor(relativePath) {
  let path = relativePath;
  if (/(^|\/)index\.html$/.test(path)) path = path.slice(0, -'index.html'.length);
  else if (isHtmlPath(path)) path = path.slice(0, -'.html'.length);
  return '/' + path.split('/').map(segment => encodeURIComponent(segment)).join('/');
}

// Repository files served byte for byte by a site, with their URL paths.
// The options are the site's siteBuildConfig(): the marketing publish list,
// and what the app postbuild copies or generates (a generated file replaces
// any repository file of the same name).
export function servedFilesForTree(paths, site, { published = MARKETING_PUBLISHED, rootHtml = true,
  directories = APP_POSTBUILD_DIRECTORIES, generated = [] } = {}) {
  if (!SITES.includes(site)) throw parityError('release_parity_site_invalid');
  const byUrl = new Map();
  const add = (path, relative, priority) => {
    if (!relative || PAGES_CONTROL_FILES.includes(relative) || generated.includes(relative)) return;
    const url = urlPathFor(relative);
    const existing = byUrl.get(url);
    if (!existing || priority >= existing.priority) byUrl.set(url, { site, path, url, html: isHtmlPath(relative), priority });
  };
  if (site === 'app') {
    for (const path of paths) if (path.startsWith(APP_PUBLIC_DIR)) add(path, path.slice(APP_PUBLIC_DIR.length), 0);
    for (const path of paths) {
      if (!path.includes('/')) {
        if (rootHtml && isHtmlPath(path) && path !== 'index.html') add(path, path, 1);
      } else if (directories.includes(path.split('/')[0])) add(path, path, 1);
    }
  } else {
    for (const path of paths) {
      if (!path.startsWith(MARKETING_ROOT)) continue;
      const relative = path.slice(MARKETING_ROOT.length);
      const entry = relative.includes('/') ? relative.split('/')[0] : relative;
      if (published.includes(entry)) add(path, relative, 0);
    }
  }
  return [...byUrl.values()].map(({ priority, ...file }) => file).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

// ------------------------------------------------------------- HTML changes

// Cloudflare email address obfuscation: the first byte is the XOR key.
export function decodeCloudflareEmail(hex) {
  if (!/^(?:[0-9a-fA-F]{2}){2,}$/.test(hex)) return null;
  const keyByte = parseInt(hex.slice(0, 2), 16);
  const bytes = [];
  for (let i = 2; i < hex.length; i += 2) bytes.push(parseInt(hex.slice(i, i + 2), 16) ^ keyByte);
  return Buffer.from(bytes).toString('utf8');
}

const EMAIL_ELEMENT = /<(a|span)\b(?:[^>"']|"[^"]*"|'[^']*')*?\bdata-cfemail=(["'])([0-9a-fA-F]+)\2(?:[^>"']|"[^"]*"|'[^']*')*>\[email(?:&#160;|&nbsp;| | )protected\]<\/\1>/g;
const EMAIL_HREF = /\bhref=(["'])\/cdn-cgi\/l\/email-protection#([0-9a-fA-F]+)\1/g;
// Scripts that Cloudflare inserts at the edge: the inline bot detection
// loader, email decoding, Rocket Loader and Zaraz (all under the reserved
// /cdn-cgi/ path), and the Web Analytics beacon. The beacon comes with a line
// break right before </body>, so it is removed last, once any other insertion
// between it and </body> is gone.
const INJECTED_SCRIPT = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*?\bsrc=(["'])\/cdn-cgi\/[^"']*\1(?:[^>"']|"[^"]*"|'[^']*')*>\s*<\/script>/gi;
const ANALYTICS_BEACON = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*?\bsrc=(["'])https:\/\/static\.cloudflareinsights\.com\/beacon\.min\.js[^"']*\1(?:[^>"']|"[^"]*"|'[^']*')*>\s*<\/script>(?:\n(?=<\/body>))?/gi;
const CHALLENGE_SCRIPT = /<script\b[^>]*>(?:(?!<\/script>)[\s\S])*?__CF\$cv\$params(?:(?!<\/script>)[\s\S])*?<\/script>/g;
// Cloudflare Fonts replaces a Google Fonts stylesheet link with inline
// @font-face rules served from /cf-fonts/, and drops the connection hints to
// the Google Fonts hosts, which no longer serve anything to the page.
const CF_FONTS_STYLE = /<style type="text\/css">((?:@font-face\s*\{[^{}]*\}\s*)+)<\/style>/g;
const GOOGLE_FONTS_LINK = /<link\b(?:[^>"']|"[^"]*"|'[^']*')*?\bhref=(["'])https:\/\/fonts\.googleapis\.com\/css2?\?([^"']*)\1(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const GOOGLE_FONTS_HINT = /<link\b(?=(?:[^>"']|"[^"]*"|'[^']*')*?\brel=(["']?)(?:preconnect|dns-prefetch)\1[\s/>])(?=(?:[^>"']|"[^"]*"|'[^']*')*?\bhref=(["'])https:\/\/fonts\.(?:googleapis|gstatic)\.com\/?\2)(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const SCRIPT_START_TAG = /<script\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
const ATTRIBUTE = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
const ROCKET_LOADER_TYPE = /^[0-9a-f]{16,64}-/;

const decodeAttribute = value => value
  .replace(/&quot;|&#34;|&#x22;/gi, '"').replace(/&apos;|&#39;|&#x27;/gi, "'").replace(/&amp;|&#38;|&#x26;/gi, '&');

function fontsMarker(faces, display) {
  return `<!--release-parity:google-fonts ${[...new Set(faces)].sort().join(',')};display=${display}-->`;
}
function fontsFromLink(query) {
  const params = new URLSearchParams(decodeAttribute(query));
  const faces = [];
  for (const family of params.getAll('family')) {
    const [name, spec] = family.split(':');
    if (!spec) { faces.push(`${name}:normal:400`); continue; }
    if (spec.includes('@')) {
      const [axes, values] = spec.split('@');
      const names = axes.split(',');
      for (const tuple of values.split(';')) {
        const parts = Object.fromEntries(tuple.split(',').map((part, i) => [names[i], part]));
        faces.push(`${name}:${parts.ital === '1' ? 'italic' : 'normal'}:${(parts.wght ?? '400').replace('..', '-')}`);
      }
    } else {
      for (const variant of spec.split(',')) {
        faces.push(`${name}:${/italic|i$/.test(variant) ? 'italic' : 'normal'}:${/\d+/.exec(variant)?.[0] ?? '400'}`);
      }
    }
  }
  return fontsMarker(faces, params.get('display') || 'auto');
}
function fontsFromStyle(css) {
  const faces = [], displays = new Set();
  for (const [, body] of css.matchAll(/@font-face\s*\{([^{}]*)\}/g)) {
    const property = name => new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*([^;]*)`).exec(body)?.[1].trim();
    const family = (property('font-family') || '').replace(/^['"]|['"]$/g, '');
    faces.push(`${family}:${property('font-style') || 'normal'}:${(property('font-weight') || '400').replace(/\s+/, '-')}`);
    displays.add(property('font-display') || 'auto');
  }
  return fontsMarker(faces, displays.size === 1 ? [...displays][0] : 'mixed');
}

// Attribute order, the per response nonce, Rocket Loader's opt out flag and
// its rewritten type are not part of a page's content.
function canonicalScriptTag(tag, applied) {
  const body = tag.slice('<script'.length, -1).replace(/\/\s*$/, '');
  const attributes = [];
  for (const [, rawName, dq, sq, uq] of body.matchAll(ATTRIBUTE)) {
    const name = rawName.toLowerCase();
    let value = decodeAttribute(dq ?? sq ?? uq ?? '');
    if (name === 'nonce') { applied.scriptNonce++; continue; }
    if (name === 'data-cfasync') { applied.scriptCfasync++; continue; }
    if (name === 'type') {
      if (ROCKET_LOADER_TYPE.test(value)) { applied.rocketLoaderType++; value = value.replace(ROCKET_LOADER_TYPE, ''); }
      if (value.toLowerCase() === 'text/javascript') continue;
    }
    attributes.push([name, value]);
  }
  attributes.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return '<script' + attributes.map(([name, value]) => ' ' + (value === '' ? name : `${name}="${value.replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)).join('') + '>';
}

// Undoes the known edge changes so a served page can be compared with its
// repository file. Applied to both sides of every HTML comparison; anything
// else that differs is reported, never ignored.
export function normalizeHtml(input) {
  const applied = { emailObfuscation: 0, injectedScripts: 0, cloudflareFonts: 0, scriptNonce: 0, scriptCfasync: 0, rocketLoaderType: 0 };
  let text = String(input);
  text = text.replace(EMAIL_ELEMENT, (match, _tag, _quote, hex) => {
    const email = decodeCloudflareEmail(hex);
    if (email === null) return match;
    applied.emailObfuscation++;
    return email;
  });
  text = text.replace(EMAIL_HREF, (match, quote, hex) => {
    const email = decodeCloudflareEmail(hex);
    if (email === null) return match;
    applied.emailObfuscation++;
    return `href=${quote}mailto:${email}${quote}`;
  });
  for (const pattern of [CHALLENGE_SCRIPT, INJECTED_SCRIPT, ANALYTICS_BEACON]) {
    text = text.replace(pattern, () => { applied.injectedScripts++; return ''; });
  }
  text = text.replace(CF_FONTS_STYLE, (match, css) => {
    if (!/url\(\/cf-fonts\//.test(css)) return match;
    applied.cloudflareFonts++;
    return fontsFromStyle(css);
  });
  text = text.replace(GOOGLE_FONTS_LINK, (match, _quote, query) => (/\brel=(["']?)stylesheet\1/i.test(match) ? fontsFromLink(query) : match));
  // Removed on both sides of every comparison, so a page compares equal
  // whether or not its zone has Cloudflare Fonts on.
  text = text.replace(GOOGLE_FONTS_HINT, '');
  text = text.replace(SCRIPT_START_TAG, tag => canonicalScriptTag(tag, applied));
  return { text, applied };
}

export const normalizedHtmlHash = text => sha256(normalizeHtml(text).text);

// -------------------------------------------------------------- fetching

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);
export const CACHE_BUST_PARAMETER = 'parity';
// The canary: a path that no deployment has, requested first from every
// origin to learn how that origin answers a file it does not have.
export const CANARY_PATH_PREFIX = '/release-parity-absent-';
// A redirect is one of these statuses with a Location to follow. A 304, or
// any 3xx without a Location, sends no content and no target, so it serves
// nothing; it counts as an unexpected status and fails closed.
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const isRedirect = observation => REDIRECT_STATUSES.has(observation.status) && Boolean(observation.location);

function sameOriginLocation(location, origin) {
  if (!location) return null;
  try {
    const url = new URL(location, origin);
    url.searchParams.delete(CACHE_BUST_PARAMETER);
    // The fragment is kept: a redirect to /login#signup is not one to /login.
    return url.origin === new URL(origin).origin ? url.pathname + url.search + url.hash : url.href;
  } catch {
    return location;
  }
}

// Fetches each file once (plus bounded retries) from `origin` and returns its
// status and SHA-256. HTML files also get the hash of their normalized text.
// A unique query parameter and no-cache headers bypass edge and browser
// caches. Reused by deploy wait scripts: pass the files from
// servedFilesForTree() and compare against expected hashes.
//
// The canary goes first. When a site has no 404.html, Pages answers a path it
// does not have with the root index.html and status 200 (the marketing
// sites), so an answer equal to the canary's is marked `fallback`, which
// counts as missing; at `/` that page is the file itself. An origin that
// cannot be reached, or that refuses even the canary (a Cloudflare challenge,
// or a status other than 200, 3xx, 404 and 410), stops the run before any
// file is requested. A Cloudflare challenge on a file is an error, never an
// answer. After `maxConsecutiveFailures` failed files in a row, or once
// `deadlineMs` has passed, no further file is requested and the rest are
// errors (`not_attempted`), so a failing origin cannot hold a run for hours.
export async function hashServedFiles({ origin, files, fetchImpl = globalThis.fetch, concurrency = 6, retries = 2,
  timeoutMs = 30000, backoffMs = 500, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)), token = randomUUID,
  maxConsecutiveFailures = 12, deadlineMs = 10 * 60 * 1000, now = Date.now } = {}) {
  if (typeof origin !== 'string' || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) throw parityError('release_parity_origin_invalid');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) throw parityError('release_parity_concurrency_invalid');
  if (!Number.isInteger(retries) || retries < 0 || retries > 5) throw parityError('release_parity_retries_invalid');
  if (!Number.isInteger(maxConsecutiveFailures) || maxConsecutiveFailures < 1) throw parityError('release_parity_breaker_invalid');
  if (!Number.isFinite(deadlineMs) || deadlineMs <= 0) throw parityError('release_parity_deadline_invalid');
  const deadline = now() + deadlineMs;
  const fetchOne = async file => {
    let last = null;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt) await sleep(backoffMs * 2 ** (attempt - 1));
      const url = `${origin}${file.url}?${CACHE_BUST_PARAMETER}=${encodeURIComponent(token())}`;
      try {
        const response = await fetchImpl(url, {
          method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: file.html ? 'text/html' : '*/*', 'cache-control': 'no-cache', pragma: 'no-cache',
            'user-agent': 'jobhackai-release-parity' }
        });
        const body = Buffer.from(await response.arrayBuffer());
        const contentType = response.headers.get('content-type') || '';
        if (RETRYABLE.has(response.status)) { last = { status: response.status, error: `http_${response.status}` }; continue; }
        const result = { path: file.path, url: file.url, status: response.status, contentType, attempts: attempt + 1 };
        // A challenge page is Cloudflare questioning the client, not the site.
        if (/^challenge$/i.test(response.headers.get('cf-mitigated') || '')) return { ...result, error: 'challenged' };
        if (REDIRECT_STATUSES.has(response.status)) {
          const location = sameOriginLocation(response.headers.get('location'), origin);
          if (location) result.location = location;
        }
        if (response.status === 200) {
          result.sha256 = sha256(body);
          // A missing asset answered by an HTML fallback page is not the asset.
          if (!file.html && /^text\/html\b/i.test(contentType)) result.fallback = true;
          if (file.html) {
            const normalized = normalizeHtml(body.toString('utf8'));
            result.htmlSha256 = sha256(normalized.text);
            result.normalized = normalized.applied;
          }
        }
        return result;
      } catch (error) {
        last = { error: 'fetch_failed', cause: error?.name === 'TimeoutError' ? 'timeout' : (error?.cause?.code || error?.name || 'error') };
      }
    }
    return { path: file.path, url: file.url, attempts: retries + 1, ...last };
  };
  if (!files.length) return [];
  const canary = await fetchOne({ path: null, url: CANARY_PATH_PREFIX + token(), html: true });
  if (canary.error && canary.error !== 'challenged') {
    throw parityError('release_parity_origin_unreachable', { origin, cause: canary.cause ?? canary.error });
  }
  if (canary.error || (![200, 404, 410].includes(canary.status) && !isRedirect(canary))) {
    throw parityError('release_parity_origin_refused', { origin, status: canary.status, ...(canary.error ? { cause: canary.error } : {}) });
  }
  const isFallback = (file, result) => {
    if (file.url === '/' || result.status !== canary.status) return false;
    if (isRedirect(canary)) return result.location === canary.location;
    return canary.status === 200 && (result.sha256 === canary.sha256 || (file.html && result.htmlSha256 === canary.htmlSha256));
  };
  const results = new Array(files.length);
  let next = 0, failures = 0;
  const worker = async () => {
    while (next < files.length) {
      const index = next++;
      const file = files[index];
      const skip = failures >= maxConsecutiveFailures ? 'origin_failing' : now() >= deadline ? 'deadline_exceeded' : null;
      if (skip) {
        results[index] = { path: file.path, url: file.url, attempts: 0, error: 'not_attempted', cause: skip };
        continue;
      }
      const result = await fetchOne(file);
      failures = result.error ? failures + 1 : 0;
      if (!result.error && isFallback(file, result)) result.fallback = true;
      results[index] = result;
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, files.length) }, worker));
  return results;
}

// Expected observation for a repository file, in the same shape.
export function expectedObservation(file, content) {
  const result = { path: file.path, url: file.url, status: 200, sha256: sha256(content) };
  if (file.html) result.htmlSha256 = normalizedHtmlHash(Buffer.from(content).toString('utf8'));
  return result;
}

function outcome(observation) {
  if (!observation || observation.error) return 'error';
  if (observation.status === 404 || observation.status === 410 || observation.fallback) return 'missing';
  if (isRedirect(observation)) return 'redirect';
  if (observation.status === 200) return 'ok';
  return 'status';
}
// Outcomes in which a side actually answered for the file.
const SERVED = new Set(['ok', 'redirect']);
function summary(observation, file) {
  if (!observation) return null;
  if (observation.error) {
    const result = { error: observation.error };
    if (observation.cause) result.cause = observation.cause;
    if (observation.status) result.status = observation.status;
    return result;
  }
  const result = { status: observation.status };
  if (observation.fallback) result.fallback = true;
  if (observation.location) result.location = observation.location;
  if (observation.status === 200 && !observation.fallback) result.sha256 = file.html ? observation.htmlSha256 : observation.sha256;
  return result;
}

// Compares two observations of the same files. `left` is always a served
// environment; `right` is another environment or the expected repository
// content. HTML compares by normalized hash, everything else byte for byte.
// A file counts as identical only when a side actually served it: when
// neither side did (missing on both, or a 401 or 403 on both, say), nothing
// was compared, and the file is an error of kind `unserved` unless the
// allowlist expects that.
export function compareServed({ files, left, right, leftLabel, rightLabel, allowlist, envs, html = 'strict' }) {
  if (!['strict', 'report'].includes(html)) throw parityError('release_parity_html_mode_invalid');
  const report = { counts: { files: files.length, assets: 0, html: 0, identical: 0, htmlRawIdentical: 0,
    differences: 0, htmlContentReported: 0, allowed: 0, errors: 0 },
  differences: [], htmlContent: [], allowed: [], errors: [], normalized: {} };
  files.forEach((file, index) => {
    const a = left[index], b = right[index];
    report.counts[file.html ? 'html' : 'assets']++;
    const oa = outcome(a), ob = outcome(b);
    for (const [label, side] of [[leftLabel, a], [rightLabel, b]]) {
      for (const [name, count] of Object.entries(side?.normalized || {})) {
        if (!count) continue;
        report.normalized[label] ??= {};
        report.normalized[label][name] = (report.normalized[label][name] || 0) + count;
      }
    }
    if (oa === 'error' || ob === 'error') {
      report.errors.push({ path: file.path, url: file.url, html: file.html, kind: 'request',
        [leftLabel]: summary(a, file), [rightLabel]: summary(b, file) });
      return;
    }
    let kind = null;
    if (!SERVED.has(oa) && !SERVED.has(ob)) kind = 'unserved';
    else if (oa !== ob) kind = oa === 'missing' || ob === 'missing' ? 'missing' : oa === 'redirect' || ob === 'redirect' ? 'redirect' : 'status';
    else if (oa === 'redirect' && (a.status !== b.status || a.location !== b.location)) kind = 'redirect';
    else if (oa === 'ok') {
      if (file.html && a.sha256 === b.sha256) report.counts.htmlRawIdentical++;
      if ((file.html ? a.htmlSha256 : a.sha256) !== (file.html ? b.htmlSha256 : b.sha256)) kind = 'content';
    }
    if (!kind) { report.counts.identical++; return; }
    const item = { path: file.path, url: file.url, html: file.html, kind, [leftLabel]: summary(a, file), [rightLabel]: summary(b, file) };
    const entry = allowlist.served.find(candidate => candidate.pattern.test(file.path) && (!candidate.envs || candidate.envs.some(env => envs.includes(env))));
    // With `expect`, every environment side must give exactly that redirect.
    const sides = [[leftLabel, a], [rightLabel, b]].filter(([label]) => envs.includes(label));
    const excused = entry && (!entry.expect || (sides.length > 0 && sides.every(([, side]) =>
      outcome(side) === 'redirect' && side.status === entry.expect.status && side.location === entry.expect.location)));
    if (excused) report.allowed.push({ ...item, reason: entry.reason });
    else if (kind === 'unserved') report.errors.push(item);
    else if (file.html && kind === 'content' && html === 'report') report.htmlContent.push(item);
    else report.differences.push(item);
  });
  Object.assign(report.counts, { differences: report.differences.length, htmlContentReported: report.htmlContent.length,
    allowed: report.allowed.length, errors: report.errors.length });
  report.ok = report.differences.length === 0 && report.errors.length === 0;
  return report;
}
