import { describe, expect, it } from 'vitest';
import { pool } from '../src/db.js';
import { processor } from '../src/topups/processor.js';
import { hasDiscrepancies, loadReport, providerReportSchema, reconcile, reconcileDay } from '../src/recon/reconcile.js';
import { createTopup, createUser, fundWallet, sendWebhook, useDatabase } from './helpers.js';

useDatabase();

const DAY = '2026-12-09';
const at = (time: string) => `${DAY}T${time}Z`;

describe('reconcile() (pure)', () => {
  it('finds each kind of discrepancy and counts matches', () => {
    const result = reconcile(
      DAY,
      [
        { reference: 'p1', amountMinor: 1_000, currency: 'EUR' },
        { reference: 'p2', amountMinor: 2_000, currency: 'EUR' },
        { reference: 'p3', amountMinor: 3_000, currency: 'EUR' },
      ],
      [
        { reference: 'p1', amountMinor: 1_000, currency: 'EUR' },
        { reference: 'p2', amountMinor: 2_500, currency: 'EUR' },
        { reference: 'p4', amountMinor: 4_000, currency: 'EUR' },
        { reference: 'p4', amountMinor: 4_000, currency: 'EUR' },
      ],
    );
    expect(result.summary).toEqual({ ours: 3, provider: 3, matched: 1 });
    expect(result.amountMismatches).toEqual([
      { reference: 'p2', oursMinor: 2_000, providerMinor: 2_500, diffMinor: 500, oursCurrency: 'EUR', providerCurrency: 'EUR', credited: true },
    ]);
    expect(result.missingInProvider.map((p) => p.reference)).toEqual(['p3']);
    expect(result.missingInOurs.map((p) => p.reference)).toEqual(['p4']);
    expect(result.duplicateInProvider).toEqual(['p4']);
  });

  it('flags a payment we credited that the provider reports as failed', () => {
    const result = reconcile(
      DAY,
      [{ reference: 'p1', amountMinor: 1_000, currency: 'EUR' }],
      [
        { reference: 'p1', amountMinor: 1_000, currency: 'EUR', status: 'failed' },
        { reference: 'p2', amountMinor: 2_000, currency: 'EUR', status: 'failed' }, // failed on both sides: fine
        { reference: 'p3', amountMinor: 3_000, currency: 'EUR', status: 'refunded' },
      ],
    );
    expect(result.statusConflicts).toEqual([{ reference: 'p1', providerStatus: 'failed' }]);
    expect(result.summary.matched).toBe(0);
    expect(result.missingInProvider).toEqual([]);
    expect(result.missingInOurs.map((p) => p.reference)).toEqual(['p3']);
    expect(hasDiscrepancies(result)).toBe(true);
  });
});

describe('reconcileDay() against the database', () => {
  it('compares a day of real top-ups with a provider report', async () => {
    const u = await createUser();

    const matched = await fundWallet(u, 1_000, 'EUR', at('09:00:00'));
    const refunded = await fundWallet(u, 2_000, 'EUR', at('10:00:00')); // refunded later, still a payment that day
    await sendWebhook({ type: 'payment.refunded', reference: refunded, amountMinor: 2_000, currency: 'EUR', occurredAt: at('11:00:00') });
    const mismatch = await fundWallet(u, 3_000, 'EUR', at('12:00:00'));
    const onlyOurs = await fundWallet(u, 4_000, 'EUR', at('13:00:00'));
    const missedWebhook = await createTopup(u, 5_000); // provider has it; we never got the webhook
    await fundWallet(u, 6_000, 'EUR', '2026-12-10T00:00:01Z'); // next day: must not appear
    await processor.idle();

    const report = {
      date: DAY,
      payments: [
        { reference: matched, amountMinor: 1_000, currency: 'EUR' as const },
        { reference: refunded, amountMinor: 2_000, currency: 'EUR' as const },
        { reference: mismatch, amountMinor: 3_100, currency: 'EUR' as const },
        { reference: missedWebhook, amountMinor: 5_000, currency: 'EUR' as const },
        { reference: 'prov_stranger', amountMinor: 700, currency: 'EUR' as const },
      ],
    };

    const result = await reconcileDay(pool, report);

    expect(result.summary).toEqual({ ours: 4, provider: 5, matched: 2 });
    expect(result.amountMismatches).toEqual([
      { reference: mismatch, oursMinor: 3_000, providerMinor: 3_100, diffMinor: 100, oursCurrency: 'EUR', providerCurrency: 'EUR', credited: true },
    ]);
    expect(result.missingInProvider).toEqual([{ reference: onlyOurs, amountMinor: 4_000, currency: 'EUR' }]);
    expect(result.missingInOurs).toEqual([
      { reference: missedWebhook, amountMinor: 5_000, currency: 'EUR', ourStatus: 'pending' },
      { reference: 'prov_stranger', amountMinor: 700, currency: 'EUR', ourStatus: null },
    ]);
    expect(hasDiscrepancies(result)).toBe(true);
  });

  it('a payment we refused to credit (wrong amount) is an amount mismatch, not a missed webhook', async () => {
    const u = await createUser();
    const ref = await createTopup(u, 5_000);
    await sendWebhook({ type: 'payment.succeeded', reference: ref, amountMinor: 50_000, currency: 'EUR', occurredAt: at('10:00:00') }).expect(200);
    await processor.idle();

    const result = await reconcileDay(pool, { date: DAY, payments: [{ reference: ref, amountMinor: 50_000, currency: 'EUR', status: 'succeeded' }] });
    expect(result.missingInOurs).toEqual([]);
    expect(result.amountMismatches).toEqual([
      { reference: ref, oursMinor: 5_000, providerMinor: 50_000, diffMinor: 45_000, oursCurrency: 'EUR', providerCurrency: 'EUR', credited: false },
    ]);
  });

  it('a report with an unknown status or an impossible date is rejected, not half-read', () => {
    const ok = { reference: 'p1', amountMinor: 1_000, currency: 'EUR' };
    expect(providerReportSchema.safeParse({ date: DAY, payments: [{ ...ok, status: 'paid' }] }).success).toBe(false);
    expect(providerReportSchema.safeParse({ date: '2026-13-45', payments: [ok] }).success).toBe(false);
    expect(providerReportSchema.safeParse({ date: DAY, payments: [{ ...ok, status: 'succeeded' }] }).success).toBe(true);
  });

  it('the sample fixture file loads and validates', () => {
    const report = loadReport(new URL('../fixtures/provider-report-2026-12-09.json', import.meta.url).pathname);
    expect(report.date).toBe(DAY);
    expect(report.payments.length).toBeGreaterThan(0);
  });
});
