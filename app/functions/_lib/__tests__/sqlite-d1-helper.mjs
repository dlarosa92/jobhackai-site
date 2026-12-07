// Real SQLite, bound parameters and transactions; no SQL-pattern simulation.
// Python's stdlib keeps this runnable on the billing CI's Node 20 without npm.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const runner = `import json, sqlite3, sys
request = json.load(sys.stdin)
db = sqlite3.connect(sys.argv[1])
db.row_factory = sqlite3.Row
# D1 runs SQLite with much lower limits than SQLite's defaults (workerd
# setupSecurity, and the D1 limits page). Apply the same limits so a query
# D1 refuses fails here too: for example a LIKE or GLOB pattern over 50
# bytes fails with "LIKE or GLOB pattern too complex", which SQLite's
# default of 50000 would accept. Needs Python 3.11 or later; never fall back
# to running without the limits.
if not hasattr(db, 'setlimit'):
  sys.exit('sqlite-d1-helper needs Python 3.11 or later for Connection.setlimit')
for name, value in (('LIKE_PATTERN_LENGTH', 50), ('COMPOUND_SELECT', 5), ('VARIABLE_NUMBER', 100),
                    ('FUNCTION_ARG', 32), ('EXPR_DEPTH', 100), ('COLUMN', 100), ('LENGTH', 2000000),
                    ('ATTACHED', 0), ('TRIGGER_DEPTH', 10), ('VDBE_OP', 250000)):
  db.setlimit(getattr(sqlite3, 'SQLITE_LIMIT_' + name), value)
db.execute('PRAGMA foreign_keys=ON')
try:
  if 'script' in request:
    db.executescript(request['script'])
    result = []
  else:
    # D1 caps one statement at 100000 bytes. Fixture scripts load through
    # executescript, which checks the whole script, so the cap applies to
    # statements only.
    db.setlimit(sqlite3.SQLITE_LIMIT_SQL_LENGTH, 100000)
    db.execute('BEGIN')
    result = []
    for statement in request['statements']:
      cursor = db.execute(statement['sql'], statement['args'])
      result.append({'success': True, 'results': [dict(row) for row in cursor.fetchall()], 'meta': {'changes': max(cursor.rowcount, 0)}})
    db.commit()
  print(json.dumps({'result': result}))
except Exception as error:
  db.rollback()
  print(json.dumps({'error': str(error)}))
finally:
  db.close()
`;

export function sqliteD1() {
  const dir = mkdtempSync(join(tmpdir(), 'revenue-d1-'));
  const path = join(dir, 'test.sqlite');
  const execute = (request) => {
    const output = JSON.parse(execFileSync('python3', ['-c', runner, path], { input: JSON.stringify(request), encoding: 'utf8' }));
    if (output.error) throw new Error(output.error);
    return output.result;
  };
  return {
    prepare(sql) {
      const statement = {
        sql, args: [],
        bind(...args) { return { ...statement, args }; },
        async all() { return execute({ statements: [this] })[0]; },
        async first(column) { const row = (await this.all()).results[0]; return column ? row?.[column] ?? null : row ?? null; },
        async run() { return this.all(); }
      };
      return statement;
    },
    async batch(statements) { return execute({ statements }); },
    exec(script) { return execute({ script }); },
    close() { rmSync(dir, { recursive: true, force: true }); }
  };
}
