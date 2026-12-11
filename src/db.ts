import { readFileSync } from 'node:fs';
import pg from 'pg';

// pg returns bigint as string; parse it, but never past MAX_SAFE_INTEGER
pg.types.setTypeParser(pg.types.builtins.INT8, (value) => {
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw new Error(`int8 value ${value} is outside the safe integer range`);
  return n;
});

const connectionString = process.env.DATABASE_URL ?? 'postgres://fintech:fintech@localhost:5440/fintech';

export const pool = new pg.Pool({ connectionString, max: 20 });

// Webhook acks get their own connections: if transfers pile up on one hot wallet and
// hold every connection in `pool`, the provider still gets its 200 straight away.
export const ingestPool = new pg.Pool({ connectionString, max: 5 });

export type Db = pg.Pool | pg.PoolClient;
export type Tx = pg.PoolClient;

// explicit READ COMMITTED: transfers depend on it (see transfers.ts), so don't rely on the server default
export async function withTx<T>(fn: (tx: Tx) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query('BEGIN ISOLATION LEVEL READ COMMITTED');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

export async function applySchema(): Promise<void> {
  const sql = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
  await withTx(async (tx) => {
    await tx.query('SELECT pg_advisory_xact_lock(424242)');
    await tx.query(sql);
  });
  await seedSystemAccounts();
}

export async function seedSystemAccounts(): Promise<void> {
  await pool.query(
    `INSERT INTO accounts (type, currency) VALUES ('provider_clearing', 'EUR'), ('provider_clearing', 'USD')
     ON CONFLICT DO NOTHING`,
  );
}
