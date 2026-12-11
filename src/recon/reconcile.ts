import { readFileSync } from 'node:fs';
import { z } from 'zod';
import type { Db } from '../db.js';
import { amountMinorSchema, currencySchema } from '../validation.js';

// A status we don't know is rejected, not guessed: guessing "unpaid" would hide a real payment.
const providerStatusSchema = z.enum(['succeeded', 'partially_refunded', 'refunded', 'pending', 'failed']);

export const providerReportSchema = z.object({
  date: z.string().date(), // YYYY-MM-DD and a real calendar day
  payments: z.array(
    z.object({
      reference: z.string().min(1),
      amountMinor: amountMinorSchema,
      currency: currencySchema,
      status: providerStatusSchema.optional(), // missing = succeeded
    }),
  ),
});
export type ProviderReport = z.infer<typeof providerReportSchema>;

export interface Payment {
  reference: string;
  amountMinor: number;
  currency: string;
}

export type ProviderPayment = Payment & { status?: z.infer<typeof providerStatusSchema> };

// any top-up of ours the report mentions, credited or not
export type KnownTopup = Payment & { status: string };

// provider statuses meaning the money was taken (refunds are a separate flow)
const PAID = new Set(['succeeded', 'partially_refunded', 'refunded']);
const isPaid = (p: ProviderPayment) => p.status === undefined || PAID.has(p.status);

export interface ReconciliationResult {
  date: string;
  summary: { ours: number; provider: number; matched: number };
  missingInOurs: Array<Payment & { ourStatus: string | null }>; // ourStatus 'pending' = we missed the webhook
  missingInProvider: Payment[];
  // credited: false = we refused to credit it because the provider's amount/currency didn't match
  amountMismatches: Array<{
    reference: string;
    oursMinor: number;
    providerMinor: number;
    diffMinor: number;
    oursCurrency: string;
    providerCurrency: string;
    credited: boolean;
  }>;
  duplicateInProvider: string[];
  statusConflicts: Array<{ reference: string; providerStatus: string }>; // we credited it, provider says it wasn't paid
}

export function reconcile(
  date: string,
  ours: Payment[],
  provider: ProviderPayment[],
  knownByReference: Map<string, KnownTopup> = new Map(),
): ReconciliationResult {
  const oursByRef = new Map(ours.map((p) => [p.reference, p]));
  const providerByRef = new Map<string, ProviderPayment>();
  const duplicateInProvider: string[] = [];
  for (const p of provider) {
    if (providerByRef.has(p.reference)) duplicateInProvider.push(p.reference);
    else providerByRef.set(p.reference, p);
  }

  const result: ReconciliationResult = {
    date,
    summary: { ours: oursByRef.size, provider: providerByRef.size, matched: 0 },
    missingInOurs: [],
    missingInProvider: [],
    amountMismatches: [],
    duplicateInProvider,
    statusConflicts: [],
  };

  const differs = (a: Payment, b: Payment) => a.amountMinor !== b.amountMinor || a.currency !== b.currency;
  const mismatch = (ref: string, mine: Payment, theirs: Payment, credited: boolean) => ({
    reference: ref,
    oursMinor: mine.amountMinor,
    providerMinor: theirs.amountMinor,
    diffMinor: theirs.amountMinor - mine.amountMinor,
    oursCurrency: mine.currency,
    providerCurrency: theirs.currency,
    credited,
  });

  for (const [ref, theirs] of providerByRef) {
    const mine = oursByRef.get(ref);
    const known = knownByReference.get(ref);
    if (!isPaid(theirs)) {
      // a failed/pending row only matters if we credited it
      if (mine) result.statusConflicts.push({ reference: ref, providerStatus: theirs.status! });
    } else if (!mine && known && differs(known, theirs)) {
      // the webhook did arrive; we held the credit back because the amount was wrong
      result.amountMismatches.push(mismatch(ref, known, theirs, false));
    } else if (!mine) {
      result.missingInOurs.push({
        reference: ref,
        amountMinor: theirs.amountMinor,
        currency: theirs.currency,
        ourStatus: known?.status ?? null,
      });
    } else if (differs(mine, theirs)) {
      result.amountMismatches.push(mismatch(ref, mine, theirs, true));
    } else {
      result.summary.matched++;
    }
  }
  for (const [ref, mine] of oursByRef) {
    if (!providerByRef.has(ref)) result.missingInProvider.push(mine);
  }
  return result;
}

export function hasDiscrepancies(r: ReconciliationResult): boolean {
  return (
    r.missingInOurs.length + r.missingInProvider.length + r.amountMismatches.length + r.duplicateInProvider.length + r.statusConflicts.length > 0
  );
}

// Ours = top-ups that succeeded that UTC day, including ones refunded since
// (the provider still reports the original payment).
export async function reconcileDay(db: Db, report: ProviderReport): Promise<ReconciliationResult> {
  const { rows: ours } = await db.query<{ reference: string; amount_minor: number; currency: string }>(
    `SELECT provider_reference AS reference, amount_minor, currency
     FROM topups
     WHERE succeeded_at >= ($1::date)::timestamp AT TIME ZONE 'UTC'
       AND succeeded_at <  ($1::date + 1)::timestamp AT TIME ZONE 'UTC'
       AND status IN ('succeeded', 'partially_refunded', 'refunded')`,
    [report.date],
  );

  const refs = report.payments.map((p) => p.reference);
  const { rows: known } = await db.query<{ reference: string; status: string; amount_minor: number; currency: string }>(
    `SELECT provider_reference AS reference, status, amount_minor, currency FROM topups WHERE provider_reference = ANY($1)`,
    [refs],
  );

  return reconcile(
    report.date,
    ours.map((r) => ({ reference: r.reference, amountMinor: r.amount_minor, currency: r.currency.trim() })),
    report.payments,
    new Map(
      known.map((k) => [k.reference, { reference: k.reference, amountMinor: k.amount_minor, currency: k.currency.trim(), status: k.status }]),
    ),
  );
}

export function loadReport(path: string): ProviderReport {
  return providerReportSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
}
