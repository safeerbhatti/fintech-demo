import { describe, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { processor, sweepUnprocessed, unprocessedBacklog } from '../src/topups/processor.js';
import { sign, SIGNATURE_HEADER } from '../src/topups/signature.js';
import { api, balance, createTopup, createUser, fundWallet, ledgerTransactionCount, sendWebhook, transfer, useDatabase } from './helpers.js';

useDatabase();

async function topupStatus(reference: string) {
  const { rows } = await pool.query<{ status: string; refunded_minor: number }>(
    `SELECT status, refunded_minor FROM topups WHERE provider_reference = $1`,
    [reference],
  );
  return rows[0];
}

describe('POST /topups', () => {
  it('creates a pending top-up with a provider reference and credits nothing yet', async () => {
    const u = await createUser();
    const res = await api().post('/topups').send({ userId: u, amountMinor: 5_000, currency: 'EUR' }).expect(201);
    expect(res.body.status).toBe('pending');
    expect(res.body.providerReference).toMatch(/^prov_/);
    expect(await balance(u)).toBe(0);
  });
});

describe('webhook signature', () => {
  it('a valid signature credits the wallet once', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    await sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 5_000, currency: 'EUR' }).expect(200);
    await processor.idle();
    expect(await balance(u)).toBe(5_000);
    expect(await topupStatus(ref)).toMatchObject({ status: 'succeeded' });
  });

  it('a tampered body is rejected with 401, stored nowhere, and credits nothing', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    const res = await sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 5_000, currency: 'EUR' }, { tamper: true }).expect(401);
    expect(res.body.error.code).toBe('INVALID_SIGNATURE');
    await processor.idle();

    const { rows } = await pool.query(`SELECT 1 FROM provider_events`);
    expect(rows).toHaveLength(0);
    expect(await balance(u)).toBe(0);
  });

  it('a wrong secret, a missing header and a malformed header are all 401, never 500', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    const event = { type: 'payment.succeeded' as const, reference: ref, amountMinor: 5_000, currency: 'EUR' as const };

    await sendWebhook(event, { secret: 'not-the-secret' }).expect(401);
    await api().post('/webhooks/provider').set('Content-Type', 'application/json').send(JSON.stringify({ ...event, id: 'e1' })).expect(401);
    await api()
      .post('/webhooks/provider')
      .set('Content-Type', 'application/json')
      .set(SIGNATURE_HEADER, 'sha256=short')
      .send(JSON.stringify({ ...event, id: 'e2' }))
      .expect(401);
    expect(await balance(u)).toBe(0);
  });
});

describe('webhook transport', () => {
  it('a signed event with no Content-Type is still verified on its bytes and accepted', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    const raw = JSON.stringify({ id: 'evt_no_ct', type: 'payment.succeeded', reference: ref, amountMinor: 5_000, currency: 'EUR', occurredAt: new Date().toISOString() });
    await api().post('/webhooks/provider').set(SIGNATURE_HEADER, sign(raw)).send(Buffer.from(raw)).unset('Content-Type').expect(200);
    await processor.idle();
    expect(await balance(u)).toBe(5_000);
  });

  it('a large signed event (65kb) is acknowledged, not a 5xx the provider would retry forever', async () => {
    const raw = JSON.stringify({ id: 'evt_big', type: 'payment.succeeded', reference: 'prov_unknown', amountMinor: 1, currency: 'EUR', occurredAt: new Date().toISOString(), meta: 'x'.repeat(66_000) });
    await api().post('/webhooks/provider').set('Content-Type', 'application/json').set(SIGNATURE_HEADER, sign(raw)).send(raw).expect(200);
  });

  it('the ack does not wait behind transfers queued on a busy wallet', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 100_000);
    const u = await createUser();
    const ref = await createTopup(u, 5_000);

    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query(`SELECT 1 FROM accounts WHERE user_id = $1 FOR NO KEY UPDATE`, [a]);
    // 20 transfers wait on the lock and take every connection in the main pool
    const queued = Array.from({ length: 20 }, () => transfer({ fromUserId: a, toUserId: b, amountMinor: 1, currency: 'EUR' }).then((r) => r)); // .then() sends it now
    await new Promise((r) => setTimeout(r, 300));

    const t0 = Date.now();
    await sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 5_000, currency: 'EUR' }).expect(200);
    const ackMs = Date.now() - t0;

    await blocker.query('COMMIT');
    blocker.release();
    await Promise.all(queued);
    expect(ackMs).toBeLessThan(500);
  });
});

describe('webhook duplicates', () => {
  it('the same event delivered three times credits once', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    const event = { id: 'evt_dup_1', type: 'payment.succeeded' as const, reference: ref, amountMinor: 5_000, currency: 'EUR' as const };

    const responses = await Promise.all([sendWebhook(event), sendWebhook(event), sendWebhook(event)]);
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(responses.filter((r) => r.body.duplicate === false)).toHaveLength(1);
    await processor.idle();

    expect(await balance(u)).toBe(5_000);
    expect(await ledgerTransactionCount('topup_credit')).toBe(1);
  });

  it('two different "succeeded" events for one payment still credit once', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    await Promise.all([
      sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 5_000, currency: 'EUR' }),
      sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 5_000, currency: 'EUR' }),
    ]);
    await processor.idle();

    expect(await balance(u)).toBe(5_000);
    expect(await ledgerTransactionCount('topup_credit')).toBe(1);
  });
});

describe('webhook ordering', () => {
  it('"refunded" arriving before "succeeded" ends with one credit and one refund', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 10_000);

    await sendWebhook({ type: 'payment.refunded', reference: ref, amountMinor: 4_000, currency: 'EUR', occurredAt: '2026-12-09T10:05:00Z' }).expect(200);
    await processor.idle();
    // Nothing to refund yet: the refund waits instead of being dropped or erroring.
    expect(await balance(u)).toBe(0);
    expect(await topupStatus(ref)).toMatchObject({ status: 'pending', refunded_minor: 0 });

    await sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 10_000, currency: 'EUR', occurredAt: '2026-12-09T10:00:00Z' }).expect(200);
    await processor.idle();

    expect(await balance(u)).toBe(6_000);
    expect(await topupStatus(ref)).toMatchObject({ status: 'partially_refunded', refunded_minor: 4_000 });
    expect(await ledgerTransactionCount('topup_credit')).toBe(1);
    expect(await ledgerTransactionCount('topup_refund')).toBe(1);
  });

  it('both arrival orders end in the same state', async () => {
    const inOrder = await createUser();
    const reversed = await createUser();
    const r1 = await createTopup(inOrder, 10_000);
    const r2 = await createTopup(reversed, 10_000);

    await sendWebhook({ type: 'payment.succeeded', reference: r1, amountMinor: 10_000, currency: 'EUR' });
    await processor.idle();
    await sendWebhook({ type: 'payment.refunded', reference: r1, amountMinor: 10_000, currency: 'EUR' });
    await processor.idle();

    await sendWebhook({ type: 'payment.refunded', reference: r2, amountMinor: 10_000, currency: 'EUR' });
    await processor.idle();
    await sendWebhook({ type: 'payment.succeeded', reference: r2, amountMinor: 10_000, currency: 'EUR' });
    await processor.idle();

    expect(await balance(inOrder)).toBe(0);
    expect(await balance(reversed)).toBe(0);
    expect(await topupStatus(r1)).toEqual(await topupStatus(r2));
    expect(await topupStatus(r2)).toMatchObject({ status: 'refunded', refunded_minor: 10_000 });
  });

  it('a late "failed" after "succeeded" does not undo the credit', async () => {
    const u = await createUser();
    const ref = await fundWallet(u, 5_000);
    await sendWebhook({ type: 'payment.failed', reference: ref, amountMinor: 5_000, currency: 'EUR' }).expect(200);
    await processor.idle();
    expect(await balance(u)).toBe(5_000);
    expect(await topupStatus(ref)).toMatchObject({ status: 'succeeded' });
  });
});

describe('webhook edge cases', () => {
  it('a partial refund after the money was spent takes the wallet negative, and it cannot spend again', async () => {
    const u = await createUser();
    const friend = await createUser();
    const ref = await fundWallet(u, 10_000);
    await transfer({ fromUserId: u, toUserId: friend, amountMinor: 9_000, currency: 'EUR' }).expect(201);

    await sendWebhook({ type: 'payment.refunded', reference: ref, amountMinor: 3_000, currency: 'EUR' }).expect(200);
    await processor.idle();

    expect(await balance(u)).toBe(-2_000); // 10,000 - 9,000 - 3,000: the ledger tells the truth
    const blocked = await transfer({ fromUserId: u, toUserId: friend, amountMinor: 1, currency: 'EUR' }).expect(422);
    expect(blocked.body.error.code).toBe('INSUFFICIENT_FUNDS');

    // The next top-up pays the debt back first.
    await fundWallet(u, 5_000);
    expect(await balance(u)).toBe(3_000);
  });

  it('a refund waits for a transfer in flight on the same wallet', async () => {
    const u = await createUser();
    const ref = await fundWallet(u, 10_000);

    // stand in for a transfer that has locked the wallet and passed its funds check
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query(`SELECT 1 FROM accounts WHERE user_id = $1 FOR NO KEY UPDATE`, [u]);

    await sendWebhook({ id: 'evt_refund_wait', type: 'payment.refunded', reference: ref, amountMinor: 5_000, currency: 'EUR' }).expect(200);
    await new Promise((r) => setTimeout(r, 200));
    const { rows } = await pool.query(`SELECT processed_at FROM provider_events WHERE event_id = 'evt_refund_wait'`);
    expect(rows[0]!.processed_at).toBeNull(); // blocked on the wallet lock
    expect(await balance(u)).toBe(10_000);

    await blocker.query('COMMIT');
    blocker.release();
    await processor.idle();
    expect(await balance(u)).toBe(5_000);
  });

  it('refunds can never exceed what was paid', async () => {
    const u = await createUser();
    const ref = await fundWallet(u, 5_000);
    await sendWebhook({ type: 'payment.refunded', reference: ref, amountMinor: 3_000, currency: 'EUR' });
    await sendWebhook({ type: 'payment.refunded', reference: ref, amountMinor: 3_000, currency: 'EUR' });
    await processor.idle();

    expect(await balance(u)).toBe(2_000);
    const { rows } = await pool.query(`SELECT outcome FROM provider_events WHERE type = 'payment.refunded' ORDER BY outcome`);
    expect(rows.map((r) => r.outcome)).toEqual(['applied', 'over_refund']);
  });

  it('an amount that differs from the top-up is not credited and is flagged', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    await sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 50_000, currency: 'EUR' }).expect(200);
    await processor.idle();

    expect(await balance(u)).toBe(0);
    const { rows } = await pool.query(`SELECT outcome FROM provider_events`);
    expect(rows[0]!.outcome).toBe('amount_mismatch');
  });

  it('an unknown reference is acknowledged (no retry storm) and recorded for ops', async () => {
    await sendWebhook({ type: 'payment.succeeded', reference: 'prov_unknown', amountMinor: 100, currency: 'EUR' }).expect(200);
    await processor.idle();
    const { rows } = await pool.query(`SELECT outcome FROM provider_events`);
    expect(rows[0]!.outcome).toBe('unknown_reference');
  });

  it('a signed event of a type we do not handle is acknowledged, kept for ops, and moves no money', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    const raw = JSON.stringify({ id: 'evt_dispute_1', type: 'payment.disputed', reference: ref, amountMinor: 5_000, currency: 'EUR', occurredAt: new Date().toISOString() });
    const res = await api().post('/webhooks/provider').set('Content-Type', 'application/json').set(SIGNATURE_HEADER, sign(raw)).send(raw).expect(200);
    expect(res.body).toMatchObject({ received: true, ignored: true });
    await processor.idle();
    const { rows } = await pool.query(`SELECT type, outcome, processed_at FROM provider_events WHERE event_id = 'evt_dispute_1'`);
    expect(rows[0]).toMatchObject({ type: 'payment.disputed', outcome: 'ignored_unsupported' });
    expect(rows[0]!.processed_at).not.toBeNull();
    expect(await balance(u)).toBe(0);
  });

  it('a signed event in a currency we do not hold is acknowledged and ignored', async () => {
    const raw = JSON.stringify({ id: 'evt_gbp_1', type: 'payment.succeeded', reference: 'prov_x', amountMinor: 100, currency: 'GBP', occurredAt: new Date().toISOString() });
    await api().post('/webhooks/provider').set('Content-Type', 'application/json').set(SIGNATURE_HEADER, sign(raw)).send(raw).expect(200);
    const { rows } = await pool.query(`SELECT outcome FROM provider_events WHERE event_id = 'evt_gbp_1'`);
    expect(rows[0]!.outcome).toBe('ignored_unsupported');
  });
});

describe('webhook recovery', () => {
  // an event that was stored and acknowledged but whose processing failed
  async function storeStuckEvent(reference: string, eventId: string, amountMinor: number) {
    await pool.query(
      `INSERT INTO provider_events (event_id, provider_reference, type, amount_minor, currency, occurred_at, payload)
       VALUES ($1, $2, 'payment.succeeded', $3, 'EUR', now(), '{}')`,
      [eventId, reference, amountMinor],
    );
  }

  it('a redelivery of a stuck event gets it processed', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    await storeStuckEvent(ref, 'evt_stuck_1', 5_000);
    expect(await balance(u)).toBe(0);

    const res = await sendWebhook({ id: 'evt_stuck_1', type: 'payment.succeeded', reference: ref, amountMinor: 5_000, currency: 'EUR' }).expect(200);
    expect(res.body.duplicate).toBe(true);
    await processor.idle();

    expect(await balance(u)).toBe(5_000);
  });

  it('the sweep picks up stuck events without a redelivery', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 7_000);
    await storeStuckEvent(ref, 'evt_stuck_2', 7_000);
    expect(await unprocessedBacklog(0)).toBe(1);

    await sweepUnprocessed();
    await processor.idle();

    expect(await balance(u)).toBe(7_000);
    expect(await unprocessedBacklog(0)).toBe(0);
  });
});
