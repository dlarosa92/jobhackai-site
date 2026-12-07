import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sqliteD1 } from './sqlite-d1-helper.mjs';
import { tombstoneEmailHash, isTombstoneEmailHash, tombstoneEmailHashSql, convertTombstoneEmails, TOMBSTONE_CONVERSION_BATCH } from '../tombstone-email.js';
import { writeDeletedTombstone, isTrialEligible } from '../db.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;

// Independent reference: Node's own SHA-256 of the already normalized address.
const expected=value=>'sha256:'+createHash('sha256').update(value).digest('hex');
const migration=name=>readFileSync(new URL(`../../../db/migrations/${name}.sql`,import.meta.url),'utf8');

function setup(t,{column=true}={}) {
  const db=sqliteD1();t.after(()=>db.close());
  db.exec(migration('017_add_deleted_auth_ids'));
  if(column)db.exec(migration('018_add_email_to_deleted_auth_ids'));
  db.exec(`CREATE TABLE users(id INTEGER PRIMARY KEY,auth_id TEXT UNIQUE,email TEXT,plan TEXT DEFAULT 'free',
    trial_ends_at TEXT,has_ever_paid INTEGER DEFAULT 0)`);
  return {db,env:{DB:db},
    email:uid=>db.prepare('SELECT email FROM deleted_auth_ids WHERE auth_id=?').bind(uid).first('email'),
    raw:()=>db.prepare("SELECT COUNT(*) AS n FROM deleted_auth_ids WHERE email LIKE '%@%'").first('n')};
}
// Collects console output so tests can prove nothing personal is logged.
function captureLogs(t) {
  const lines=[];
  for(const level of ['log','info','warn','error'])t.mock.method(console,level,(...args)=>{
    lines.push(args.map(arg=>arg instanceof Error?`${arg.message} ${arg.stack}`:typeof arg==='string'?arg:JSON.stringify(arg)).join(' '));
  });
  return lines;
}
const personal=/@|example\.test|sha256:|owner|legacy|raced|steady/i;

test('the tombstone hash is sha256 of the trimmed lowercase address and null without an address',async()=>{
  const hash=await tombstoneEmailHash('owner@example.test');
  assert.equal(hash,expected('owner@example.test'));assert.match(hash,/^sha256:[0-9a-f]{64}$/);assert.equal(isTombstoneEmailHash(hash),true);
  for(const variant of [' Owner@Example.TEST ','OWNER@EXAMPLE.TEST','\towner@example.test\n'])assert.equal(await tombstoneEmailHash(variant),hash);
  assert.notEqual(await tombstoneEmailHash('other@example.test'),hash);
  for(const missing of [null,undefined,'','   ',42,{}])assert.equal(await tombstoneEmailHash(missing),null);
  for(const value of ['owner@example.test',hash.toUpperCase(),hash.slice(0,-1),hash+'0','sha256:'+'g'.repeat(64),null,undefined])
    assert.equal(isTombstoneEmailHash(value),false);
});

test('the stored hash check runs within D1 pattern limits and agrees with isTombstoneEmailHash',async t=>{
  // D1 rejects LIKE and GLOB patterns over 50 bytes; the helper applies the
  // same limit, so a pattern D1 would refuse fails this query too.
  const sql=tombstoneEmailHashSql('value');
  for(const [pattern] of sql.matchAll(/'[^']*'/g))assert.ok(pattern.length-2<=50,pattern);
  const hash=expected('person@example.test');
  const samples=[hash,hash.toUpperCase(),'sha256:'+hash.slice(7).toUpperCase(),hash.slice(0,-1),hash+'a',hash.slice(0,-1)+'g',
    hash.replace('sha256:','sha512:'),' '+hash,hash+' ','person@example.test','',null,
    // A bad first digit, right where the hex check starts.
    'sha256:g'+hash.slice(8),hash.slice(0,7)+'A'+hash.slice(8)];
  const db=sqliteD1();t.after(()=>db.close());
  db.exec('CREATE TABLE samples(id INTEGER PRIMARY KEY,value TEXT)');
  for(const [id,value] of samples.entries())await db.prepare('INSERT INTO samples(id,value) VALUES(?,?)').bind(id,value).run();
  const rows=(await db.prepare(`SELECT id,${sql} AS is_hash FROM samples ORDER BY id`).all()).results;
  assert.equal(rows.length,samples.length);
  for(const row of rows) {
    const value=samples[row.id];
    assert.equal(row.is_hash===1,isTombstoneEmailHash(value),JSON.stringify(value));
    if(value===null)assert.equal(row.is_hash,null);
  }
  assert.deepEqual(rows.filter(row=>row.is_hash===1).map(row=>row.id),[0]);
  assert.match(tombstoneEmailHashSql('deleted_auth_ids.email'),/^\(deleted_auth_ids\.email GLOB /);
  for(const column of ['email OR 1=1',"email'",'','1email','a.b.c'])assert.throws(()=>tombstoneEmailHashSql(column),/tombstone_column_invalid/);
});

test('writeDeletedTombstone stores the hash and never the address or anything personal in logs',async t=>{
  const f=setup(t),logs=captureLogs(t);
  assert.equal(await writeDeletedTombstone(f.env,'owner',' Owner@Example.TEST '),true);
  assert.equal(await f.email('owner'),expected('owner@example.test'));
  assert.equal(await writeDeletedTombstone(f.env,'no-address'),true);assert.equal(await f.email('no-address'),null);
  assert.equal(await f.raw(),0);assert.deepEqual(logs,[]);
});

test('writeDeletedTombstone falls back to the UID alone when the email column is missing',async t=>{
  const f=setup(t,{column:false}),logs=captureLogs(t);
  assert.equal(await writeDeletedTombstone(f.env,'owner','owner@example.test'),true);
  assert.deepEqual((await f.db.prepare('SELECT * FROM deleted_auth_ids').all()).results.map(row=>Object.keys(row).sort()),[['auth_id','deleted_at']]);
  assert.equal(await f.db.prepare('SELECT auth_id FROM deleted_auth_ids').first('auth_id'),'owner');
  assert.ok(logs.length>0);for(const line of logs)assert.doesNotMatch(line,personal);
});

test('the trial check finds a hashed tombstone for the same address in another case or with spaces',async t=>{
  const f=setup(t);await writeDeletedTombstone(f.env,'old-uid','owner@example.test');
  for(const email of ['owner@example.test','OWNER@Example.Test','  owner@example.test '])assert.equal(await isTrialEligible(f.env,'new-uid',email),false,email);
  assert.equal(await isTrialEligible(f.env,'new-uid','other@example.test'),true);
  assert.equal(await isTrialEligible(f.env,'new-uid',null),true);assert.equal(await isTrialEligible(f.env,'new-uid','   '),true);
});

test('the trial check still matches a legacy raw tombstone before and after its conversion',async t=>{
  const f=setup(t);f.db.exec("INSERT INTO deleted_auth_ids(auth_id,email) VALUES('legacy','legacy@example.test')");
  assert.equal(await isTrialEligible(f.env,'new-uid','legacy@example.test'),false);
  assert.equal(await isTrialEligible(f.env,'new-uid','another@example.test'),true);
  assert.equal((await convertTombstoneEmails(f.db)).converted,1);assert.equal(await f.raw(),0);
  for(const email of ['legacy@example.test','Legacy@Example.test '])assert.equal(await isTrialEligible(f.env,'new-uid',email),false,email);
});

test('the trial check skips the address match when the email column is missing',async t=>{
  const f=setup(t,{column:false}),logs=captureLogs(t);
  assert.equal(await isTrialEligible(f.env,'new-uid','owner@example.test'),true);
  for(const line of logs)assert.doesNotMatch(line,personal);
});

test('conversion hashes raw tombstones, skips hashed ones, respects its batch bound and reports counts only',async t=>{
  const f=setup(t),logs=captureLogs(t),kept=await tombstoneEmailHash('kept@example.test');
  f.db.exec(`INSERT INTO deleted_auth_ids(auth_id,email) VALUES('a1',' Raw1@Example.TEST '),('a2','raw2@example.test'),
    ('a3','raw3@example.test'),('h1','${kept}'),('n1',NULL),('w1','   ')`);
  const first=await convertTombstoneEmails(f.db,{limit:2});
  assert.deepEqual(first,{converted:2,skipped:0,failed:0,remaining:2});
  assert.equal(await f.email('a1'),expected('raw1@example.test'));assert.equal(await f.email('a2'),expected('raw2@example.test'));
  assert.equal(await f.email('a3'),'raw3@example.test');
  const second=await convertTombstoneEmails(f.db,{limit:2});
  assert.deepEqual(second,{converted:2,skipped:0,failed:0,remaining:0});
  assert.equal(await f.email('a3'),expected('raw3@example.test'));assert.equal(await f.email('w1'),null);
  assert.equal(await f.email('h1'),kept);assert.equal(await f.email('n1'),null);
  assert.deepEqual(await convertTombstoneEmails(f.db),{converted:0,skipped:0,failed:0,remaining:0});
  for(const result of [first,second])for(const value of Object.values(result))assert.equal(typeof value,'number');
  assert.equal(await f.raw(),0);assert.deepEqual(logs,[]);
});

test('a default conversion run converts at most 20 rows and counts the rest as remaining',async t=>{
  const f=setup(t),logs=captureLogs(t);assert.equal(TOMBSTONE_CONVERSION_BATCH,20);
  const rows=[];for(let i=0;i<23;i++)rows.push(`('a${String(i).padStart(2,'0')}','raw${i}@example.test')`);
  f.db.exec(`INSERT INTO deleted_auth_ids(auth_id,email) VALUES${rows.join(',')}`);
  for(const limit of [0,21,1.5,'20'])await assert.rejects(convertTombstoneEmails(f.db,{limit}),/tombstone_conversion_limit_invalid/);
  assert.equal(await f.raw(),23);
  assert.deepEqual(await convertTombstoneEmails(f.db),{converted:20,skipped:0,failed:0,remaining:3});assert.equal(await f.raw(),3);
  for(let i=0;i<20;i++)assert.equal(await f.email(`a${String(i).padStart(2,'0')}`),expected(`raw${i}@example.test`));
  assert.deepEqual(await convertTombstoneEmails(f.db),{converted:3,skipped:0,failed:0,remaining:0});assert.equal(await f.raw(),0);
  assert.deepEqual(logs,[]);
});

test('a failed remaining count keeps the conversions already made and is counted as a failure',async t=>{
  const f=setup(t),logs=captureLogs(t);
  f.db.exec("INSERT INTO deleted_auth_ids(auth_id,email) VALUES('a1','raw1@example.test'),('a2','raw2@example.test')");
  // Only the remaining count fails, as a transient database error would.
  const counting={prepare(sql) {
    const statement=f.db.prepare(sql);if(!sql.startsWith('SELECT COUNT(*)'))return statement;
    return {bind:()=>({first:async()=>{throw Error('fixture count failure');}})};
  }};
  assert.deepEqual(await convertTombstoneEmails(counting),{converted:2,skipped:0,failed:1,remaining:null});
  assert.equal(await f.email('a1'),expected('raw1@example.test'));assert.equal(await f.raw(),0);assert.deepEqual(logs,[]);
});

for(const replacement of ['hash','raw'])test(`conversion never overwrites a tombstone changed to a ${replacement} value after it was read`,async t=>{
  const f=setup(t),logs=captureLogs(t);
  const newer=replacement==='hash'?await tombstoneEmailHash('newer@example.test'):'newer@example.test';
  f.db.exec("INSERT INTO deleted_auth_ids(auth_id,email) VALUES('raced','old@example.test'),('steady','steady@example.test')");
  // A concurrent writer changes the row between the conversion's read and its write.
  const racing={prepare(sql) {
    const statement=f.db.prepare(sql);if(!sql.startsWith('UPDATE deleted_auth_ids'))return statement;
    return {...statement,bind(...args) {
      const bound=statement.bind(...args);
      return {...bound,async run() {
        if(args[1]==='raced')await f.db.prepare("UPDATE deleted_auth_ids SET email=? WHERE auth_id='raced'").bind(newer).run();
        return bound.run();
      }};
    }};
  }};
  assert.deepEqual(await convertTombstoneEmails(racing),{converted:1,skipped:1,failed:0,remaining:replacement==='raw'?1:0});
  assert.equal(await f.email('raced'),newer);assert.equal(await f.email('steady'),expected('steady@example.test'));
  if(replacement==='raw') {
    assert.deepEqual(await convertTombstoneEmails(f.db),{converted:1,skipped:0,failed:0,remaining:0});
    assert.equal(await f.email('raced'),expected('newer@example.test'));
  }
  assert.deepEqual(logs,[]);
});

test('a row that cannot be converted is counted and never stops the rest of the batch',async t=>{
  const f=setup(t),logs=captureLogs(t);
  f.db.exec(`INSERT INTO deleted_auth_ids(auth_id,email) VALUES('a-stuck','stuck@example.test'),('b-ok','ok@example.test');
    CREATE TRIGGER deny_stuck BEFORE UPDATE ON deleted_auth_ids WHEN OLD.auth_id='a-stuck' BEGIN SELECT RAISE(ABORT,'fixture conversion failure'); END;`);
  assert.deepEqual(await convertTombstoneEmails(f.db),{converted:1,skipped:0,failed:1,remaining:1});
  assert.equal(await f.email('b-ok'),expected('ok@example.test'));assert.equal(await f.email('a-stuck'),'stuck@example.test');
  f.db.exec('DROP TRIGGER deny_stuck');assert.deepEqual(await convertTombstoneEmails(f.db),{converted:1,skipped:0,failed:0,remaining:0});
  assert.deepEqual(logs,[]);
});
