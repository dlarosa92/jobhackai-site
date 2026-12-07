// Deletion tombstones keep only a one way hash of the normalized address, as
// the privacy policy describes, so a returning address can be refused another
// free trial without storing the address itself. Never log the input or the
// output of these functions, or the rows they read.

export const TOMBSTONE_EMAIL_PREFIX='sha256:';
const HASH_HEX_DIGITS=64;
/** SQL that is 1 for a stored hash (the prefix and 64 lowercase hex digits,
 * nothing else), 0 for any other text and NULL for NULL. D1 rejects any LIKE
 * or GLOB pattern longer than 50 bytes ("LIKE or GLOB pattern too complex"),
 * so the shape is checked with short case sensitive patterns and a length
 * instead of one bracket class per digit. `column` must be a trusted
 * identifier, never input. */
export function tombstoneEmailHashSql(column) {
  if(!/^[A-Za-z_][A-Za-z0-9_]*(\.[A-Za-z_][A-Za-z0-9_]*)?$/.test(column))throw new Error('tombstone_column_invalid');
  const prefix=TOMBSTONE_EMAIL_PREFIX,length=prefix.length+HASH_HEX_DIGITS,firstDigit=prefix.length+1;
  return `(${column} GLOB '${prefix}*' AND length(${column})=${length} AND substr(${column},${firstDigit}) NOT GLOB '*[^0-9a-f]*')`;
}
// Rows converted per run. Each row costs one D1 UPDATE, so this bound keeps
// a scheduled run with a conversion backlog to a small number of queries.
export const TOMBSTONE_CONVERSION_BATCH=20;

/** 'sha256:' + lowercase hex SHA-256 of email.trim().toLowerCase(), or null
 * when there is no address. Uses WebCrypto, available in Workers and Node. */
export async function tombstoneEmailHash(email) {
  if(typeof email!=='string')return null;
  const normalized=email.trim().toLowerCase();
  if(!normalized)return null;
  const digest=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(normalized)));
  let hex='';
  for(const byte of digest)hex+=byte.toString(16).padStart(2,'0');
  return TOMBSTONE_EMAIL_PREFIX+hex;
}

export function isTombstoneEmailHash(value) {
  return typeof value==='string' && /^sha256:[0-9a-f]{64}$/.test(value);
}

const unconverted=`email IS NOT NULL AND NOT ${tombstoneEmailHashSql('email')}`;

/** Converts tombstones written before hashing, at most `limit` rows per call.
 * D1 has no SQL hash function, so each row is hashed here and written back
 * with a compare and set on the value that was read: a row changed by a
 * concurrent writer is skipped, never overwritten. A failed row is counted
 * and does not stop the batch. Every tombstone is in scope whatever
 * INACTIVITY_TEST_UID says: conversion changes no account and sends nothing,
 * and `remaining` must count every unconverted row because it decides when
 * the raw trial match can be removed. Returns counts only. */
export async function convertTombstoneEmails(db,{limit=TOMBSTONE_CONVERSION_BATCH}={}) {
  if(!db || typeof db.prepare!=='function')throw new Error('tombstone_database_unavailable');
  if(!Number.isSafeInteger(limit) || limit<1 || limit>TOMBSTONE_CONVERSION_BATCH)throw new Error('tombstone_conversion_limit_invalid');
  const result={converted:0,skipped:0,failed:0,remaining:0};
  const rows=await db.prepare(`SELECT auth_id,email FROM deleted_auth_ids WHERE ${unconverted} ORDER BY auth_id LIMIT ?`)
    .bind(limit).all();
  for(const row of rows.results) {
    try {
      // An empty or blank value is not an address; it is cleared, not hashed.
      const hash=await tombstoneEmailHash(row.email);
      const saved=await db.prepare('UPDATE deleted_auth_ids SET email=? WHERE auth_id=? AND email=?')
        .bind(hash,row.auth_id,row.email).run();
      if(saved.meta?.changes===1)result.converted++;
      else result.skipped++;
    } catch (_) { result.failed++; }
  }
  // A failed count keeps the conversions already made: it reports the
  // remaining rows as unknown and counts one failure.
  try {
    result.remaining=await db.prepare(`SELECT COUNT(*) AS n FROM deleted_auth_ids WHERE ${unconverted}`)
      .first('n');
  } catch (_) { result.remaining=null;result.failed++; }
  return result;
}
