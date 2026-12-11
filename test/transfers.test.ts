import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { MAX_AMOUNT_MINOR } from '../src/validation.js';
import { balance, createUser, fundWallet, ledgerTransactionCount, transfer, useDatabase } from './helpers.js';

useDatabase();

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('POST /transfers: rules', () => {
  it('moves money and derives both balances from the ledger', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 10_000);

    const res = await transfer({ fromUserId: a, toUserId: b, amountMinor: 2_500, currency: 'EUR' }).expect(201);
    expect(res.body).toMatchObject({ fromUserId: a, toUserId: b, amountMinor: 2_500, currency: 'EUR' });
    expect(await balance(a)).toBe(7_500);
    expect(await balance(b)).toBe(2_500);
  });

  it('rejects insufficient funds, currency mismatch, same wallet and unknown wallets with clear codes', async () => {
    const eur = await createUser('EUR');
    const eur2 = await createUser('EUR');
    const usd = await createUser('USD');
    await fundWallet(eur, 1_000);

    const cases: Array<[Record<string, unknown>, number, string]> = [
      [{ fromUserId: eur, toUserId: eur2, amountMinor: 1_001, currency: 'EUR' }, 422, 'INSUFFICIENT_FUNDS'],
      [{ fromUserId: eur, toUserId: usd, amountMinor: 100, currency: 'EUR' }, 422, 'CURRENCY_MISMATCH'],
      [{ fromUserId: eur, toUserId: eur2, amountMinor: 100, currency: 'USD' }, 422, 'CURRENCY_MISMATCH'],
      [{ fromUserId: eur, toUserId: eur, amountMinor: 100, currency: 'EUR' }, 422, 'SAME_WALLET'],
      [{ fromUserId: eur, toUserId: randomUUID(), amountMinor: 100, currency: 'EUR' }, 404, 'WALLET_NOT_FOUND'],
    ];
    for (const [body, status, code] of cases) {
      const res = await transfer(body).expect(status);
      expect(res.body.error.code).toBe(code);
    }
    expect(await balance(eur)).toBe(1_000);
    expect(await ledgerTransactionCount('transfer')).toBe(0);
  });

  it('the same wallet written in different UUID casing is still SAME_WALLET', async () => {
    const a = await createUser();
    await fundWallet(a, 1_000);
    const res = await transfer({ fromUserId: a, toUserId: a.toUpperCase(), amountMinor: 100, currency: 'EUR' }).expect(422);
    expect(res.body.error.code).toBe('SAME_WALLET');
  });

  it('only accepts whole positive minor units', async () => {
    const a = await createUser();
    const b = await createUser();
    for (const amountMinor of [10.5, '100', 0, -5, MAX_AMOUNT_MINOR + 1]) {
      const res = await transfer({ fromUserId: a, toUserId: b, amountMinor, currency: 'EUR' }).expect(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });

  it('requires an Idempotency-Key header', async () => {
    const res = await transfer({ fromUserId: randomUUID(), toUserId: randomUUID(), amountMinor: 1, currency: 'EUR' }, null).expect(400);
    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });
});

describe('POST /transfers: idempotency', () => {
  it('a retry with the same key and body returns exactly the first response and moves money once', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 10_000);
    const key = randomUUID();
    const body = { fromUserId: a, toUserId: b, amountMinor: 3_000, currency: 'EUR' };

    const first = await transfer(body, key).expect(201);
    const retry = await transfer(body, key).expect(201);

    expect(retry.text).toBe(first.text); // byte for byte, not just deep-equal
    expect(retry.headers['idempotent-replayed']).toBe('true');
    expect(await ledgerTransactionCount('transfer')).toBe(1);
    expect(await balance(a)).toBe(7_000);
  });

  it('key order and whitespace in the JSON do not count as a different body', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 1_000);
    const key = randomUUID();

    const first = await transfer({ fromUserId: a, toUserId: b, amountMinor: 100, currency: 'EUR' }, key).expect(201);
    const reordered = await transfer({ currency: 'EUR', amountMinor: 100, toUserId: b, fromUserId: a }, key).expect(201);
    expect(reordered.text).toBe(first.text);
  });

  it('the same key with a different body returns 409 and moves nothing', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 10_000);
    const key = randomUUID();

    await transfer({ fromUserId: a, toUserId: b, amountMinor: 1_000, currency: 'EUR' }, key).expect(201);
    const res = await transfer({ fromUserId: a, toUserId: b, amountMinor: 2_000, currency: 'EUR' }, key).expect(409);

    expect(res.body.error.code).toBe('IDEMPOTENCY_KEY_REUSED');
    expect(await balance(a)).toBe(9_000);
  });

  it('a rejected request is replayed as rejected, even after the wallet is funded', async () => {
    const a = await createUser();
    const b = await createUser();
    const key = randomUUID();
    const body = { fromUserId: a, toUserId: b, amountMinor: 500, currency: 'EUR' };

    const first = await transfer(body, key).expect(422);
    await fundWallet(a, 1_000);
    const retry = await transfer(body, key).expect(422);

    expect(retry.text).toBe(first.text);
    expect(await balance(a)).toBe(1_000);
  });

  it('a duplicate sent while the first call is still in progress waits and returns the first response', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 10_000);
    const key = randomUUID();
    const body = { fromUserId: a, toUserId: b, amountMinor: 4_000, currency: 'EUR' };

    // Hold the sender's wallet lock so the first call gets stuck mid-transaction,
    // after it has claimed the idempotency key.
    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query(`SELECT 1 FROM accounts WHERE user_id = $1 FOR UPDATE`, [a]);

    let firstDone = false;
    let secondDone = false;
    const first = transfer(body, key).then((r) => ((firstDone = true), r));
    await sleep(150);
    const second = transfer(body, key).then((r) => ((secondDone = true), r));
    await sleep(150);

    expect(firstDone).toBe(false); // stuck on the wallet lock
    expect(secondDone).toBe(false); // waiting on the first call's key, not answering early

    await blocker.query('COMMIT');
    blocker.release();

    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.status).toBe(201);
    expect(r2.status).toBe(201);
    expect(r2.text).toBe(r1.text);
    expect(r2.headers['idempotent-replayed']).toBe('true');
    expect(await ledgerTransactionCount('transfer')).toBe(1);
    expect(await balance(a)).toBe(6_000);
  });

  it('many simultaneous calls with one key produce one transfer and identical responses', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 10_000);
    const key = randomUUID();
    const body = { fromUserId: a, toUserId: b, amountMinor: 1_000, currency: 'EUR' };

    const responses = await Promise.all(Array.from({ length: 8 }, () => transfer(body, key)));

    expect(new Set(responses.map((r) => r.status))).toEqual(new Set([201]));
    expect(new Set(responses.map((r) => r.text)).size).toBe(1);
    expect(await ledgerTransactionCount('transfer')).toBe(1);
    expect(await balance(a)).toBe(9_000);
  });
});

describe('POST /transfers: concurrency', () => {
  it('ten simultaneous transfers from one wallet never overdraw it', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 1_000);

    const responses = await Promise.all(
      Array.from({ length: 10 }, () => transfer({ fromUserId: a, toUserId: b, amountMinor: 300, currency: 'EUR' })),
    );

    const statuses = responses.map((r) => r.status).sort();
    expect(statuses.filter((s) => s === 201)).toHaveLength(3);
    expect(statuses.filter((s) => s === 422)).toHaveLength(7);
    for (const r of responses.filter((r) => r.status === 422)) expect(r.body.error.code).toBe('INSUFFICIENT_FUNDS');
    expect(await balance(a)).toBe(100);
    expect(await balance(b)).toBe(900);
  });

  it('two simultaneous transfers that each fit but not together: exactly one wins', async () => {
    const a = await createUser();
    const b = await createUser();
    const c = await createUser();
    await fundWallet(a, 1_000);

    const [r1, r2] = await Promise.all([
      transfer({ fromUserId: a, toUserId: b, amountMinor: 700, currency: 'EUR' }),
      transfer({ fromUserId: a, toUserId: c, amountMinor: 700, currency: 'EUR' }),
    ]);

    expect([r1.status, r2.status].sort()).toEqual([201, 422]);
    expect(await balance(a)).toBe(300);
  });

  it('transfers in opposite directions at the same time do not deadlock', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 10_000);
    await fundWallet(b, 10_000);

    const requests = Array.from({ length: 20 }, (_, i) =>
      i % 2 === 0
        ? transfer({ fromUserId: a, toUserId: b, amountMinor: 100, currency: 'EUR' })
        : transfer({ fromUserId: b, toUserId: a, amountMinor: 100, currency: 'EUR' }),
    );
    const responses = await Promise.all(requests);

    expect(responses.map((r) => r.status)).toEqual(Array(20).fill(201));
    expect(await balance(a)).toBe(10_000);
    expect(await balance(b)).toBe(10_000);
  });
});

describe('POST /transfers: busy wallet', () => {
  it('a transfer stuck behind the wallet lock past lock_timeout gets 503, and the same key works on retry', async () => {
    const a = await createUser();
    const b = await createUser();
    await fundWallet(a, 10_000);

    const blocker = await pool.connect();
    await blocker.query('BEGIN');
    await blocker.query(`SELECT 1 FROM accounts WHERE user_id = $1 FOR NO KEY UPDATE`, [a]);

    const body = { fromUserId: a, toUserId: b, amountMinor: 100, currency: 'EUR' };
    const busy = await transfer(body, 'busy-1');
    await blocker.query('COMMIT');
    blocker.release();

    expect(busy.status).toBe(503);
    expect(busy.body.error.code).toBe('WALLET_BUSY');
    expect(busy.headers['retry-after']).toBe('1');

    // the 503 rolled back, so the key isn't burned
    await transfer(body, 'busy-1').expect(201);
    expect(await balance(a)).toBe(9_900);
  });
});

