import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, afterEach, expect } from 'vitest';
import { createApp } from '../src/app.js';
import { applySchema, ingestPool, pool, seedSystemAccounts } from '../src/db.js';
import type { Currency } from '../src/ledger/ledger.js';
import { processor } from '../src/topups/processor.js';
import { sign, SIGNATURE_HEADER } from '../src/topups/signature.js';

export const app = createApp();
export const api = () => request(app);

/** Call at the top of every test file. Real Postgres, clean tables per test. */
export function useDatabase() {
  beforeAll(async () => {
    await applySchema();
  });
  beforeEach(async () => {
    await pool.query(
      `TRUNCATE ledger_entries, ledger_transactions, provider_events, topups, idempotency_keys, accounts, users RESTART IDENTITY CASCADE`,
    );
    await seedSystemAccounts();
  });
  afterEach(async () => {
    await processor.idle();
    // Invariant after every test: the topups table and the ledger tell the same story.
    // A credited top-up has exactly one credit for its amount; refunds posted equal refunded_minor.
    const { rows } = await pool.query<{ provider_reference: string }>(
      `SELECT t.provider_reference FROM topups t
       WHERE COALESCE((SELECT SUM(e.amount_minor) FROM ledger_transactions lt
                       JOIN ledger_entries e ON e.transaction_id = lt.id
                       WHERE lt.kind = 'topup_credit' AND lt.external_ref = t.id::text), 0)
             <> CASE WHEN t.status IN ('succeeded', 'partially_refunded', 'refunded') THEN t.amount_minor ELSE 0 END
          OR COALESCE((SELECT SUM(e.amount_minor) FROM ledger_transactions lt
                       JOIN ledger_entries e ON e.transaction_id = lt.id
                       JOIN provider_events pe ON pe.event_id = lt.external_ref
                       WHERE lt.kind = 'topup_refund' AND pe.provider_reference = t.provider_reference), 0)
             <> t.refunded_minor`,
    );
    expect(rows).toEqual([]);
  });
  afterAll(async () => {
    await Promise.all([pool.end(), ingestPool.end()]);
  });
}

export async function createUser(currency: Currency = 'EUR'): Promise<string> {
  const res = await api().post('/users').send({ currency }).expect(201);
  return res.body.userId;
}

export async function balance(userId: string): Promise<number> {
  const res = await api().get(`/users/${userId}/balance`).expect(200);
  return res.body.balanceMinor;
}

export interface WebhookEvent {
  id?: string;
  type: 'payment.succeeded' | 'payment.failed' | 'payment.refunded';
  reference: string;
  amountMinor: number;
  currency: Currency;
  occurredAt?: string;
}

export function sendWebhook(event: WebhookEvent, opts: { secret?: string; tamper?: boolean } = {}) {
  const full = {
    ...event,
    id: event.id ?? `evt_${randomUUID()}`,
    occurredAt: event.occurredAt ?? new Date().toISOString(),
  };
  const raw = JSON.stringify(full);
  const signature = sign(raw, opts.secret);
  const body = opts.tamper ? raw.replace(`"amountMinor":${full.amountMinor}`, `"amountMinor":${full.amountMinor * 100}`) : raw;
  return api().post('/webhooks/provider').set('Content-Type', 'application/json').set(SIGNATURE_HEADER, signature).send(body);
}

export async function createTopup(userId: string, amountMinor: number, currency: Currency = 'EUR'): Promise<string> {
  const res = await api().post('/topups').send({ userId, amountMinor, currency }).expect(201);
  return res.body.providerReference;
}

/** Tops up through the real flow: create, signed "succeeded" webhook, wait for processing. */
export async function fundWallet(userId: string, amountMinor: number, currency: Currency = 'EUR', occurredAt?: string) {
  const reference = await createTopup(userId, amountMinor, currency);
  await sendWebhook({ type: 'payment.succeeded', reference, amountMinor, currency, occurredAt }).expect(200);
  await processor.idle();
  return reference;
}

export function transfer(body: Record<string, unknown>, key: string | null = randomUUID()) {
  const req = api().post('/transfers');
  if (key !== null) req.set('Idempotency-Key', key);
  return req.send(body);
}

export async function ledgerTransactionCount(kind?: string): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT COUNT(*)::bigint AS n FROM ledger_transactions ${kind ? 'WHERE kind = $1' : ''}`,
    kind ? [kind] : [],
  );
  return rows[0]!.n;
}
