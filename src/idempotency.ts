import { createHash } from 'node:crypto';
import { pool, type Tx } from './db.js';
import { AppError } from './errors.js';

export interface StoredResponse {
  status: number;
  body: string;
  replayed: boolean;
}

export function hashRequest(canonicalBody: unknown): string {
  return createHash('sha256').update(JSON.stringify(canonicalBody)).digest('hex');
}

// Key row and money movement share one transaction. If the first request is still
// running, a duplicate's INSERT blocks on the PK until it commits (replay) or rolls
// back (duplicate takes over). 4xx rejections are stored and replayed too.
export async function runIdempotent(
  scope: string,
  key: string,
  requestHash: string,
  handler: (tx: Tx) => Promise<{ status: number; body: unknown }>,
): Promise<StoredResponse> {
  const tx = await pool.connect();
  try {
    await tx.query('BEGIN ISOLATION LEVEL READ COMMITTED'); // transfers rely on it, see transfers.ts
    await tx.query(`SET LOCAL lock_timeout = '5s'`);

    let inserted;
    try {
      inserted = await tx.query(
        `INSERT INTO idempotency_keys (scope, key, request_hash) VALUES ($1, $2, $3)
         ON CONFLICT (scope, key) DO NOTHING RETURNING key`,
        [scope, key, requestHash],
      );
    } catch (err) {
      if (isLockTimeout(err)) {
        throw new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'A request with this Idempotency-Key is still being processed. Retry shortly.', {
          'Retry-After': '1',
        });
      }
      throw err;
    }

    if (inserted.rowCount === 0) {
      const { rows } = await tx.query<{ request_hash: string; response_status: number; response_body: string }>(
        `SELECT request_hash, response_status, response_body FROM idempotency_keys WHERE scope = $1 AND key = $2`,
        [scope, key],
      );
      await tx.query('COMMIT');
      const existing = rows[0]!;
      if (existing.request_hash !== requestHash) {
        throw new AppError(409, 'IDEMPOTENCY_KEY_REUSED', 'This Idempotency-Key was already used with a different request body.');
      }
      return { status: existing.response_status, body: existing.response_body, replayed: true };
    }

    // savepoint so a rejection can undo partial writes but still commit the key row
    await tx.query('SAVEPOINT handler');
    let result: { status: number; body: unknown };
    try {
      result = await handler(tx);
    } catch (err) {
      if (!(err instanceof AppError) || err.status >= 500) throw err;
      await tx.query('ROLLBACK TO SAVEPOINT handler');
      result = { status: err.status, body: err.toBody() };
    }

    const body = JSON.stringify(result.body);
    await tx.query(
      `UPDATE idempotency_keys SET response_status = $3, response_body = $4 WHERE scope = $1 AND key = $2`,
      [scope, key, result.status, body],
    );
    await tx.query('COMMIT');
    return { status: result.status, body, replayed: false };
  } catch (err) {
    await tx.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    tx.release();
  }
}

function isLockTimeout(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '55P03';
}
