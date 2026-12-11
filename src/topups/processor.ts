import { pool, withTx, type Tx } from '../db.js';
import { clearingAccountId, post, type Currency } from '../ledger/ledger.js';

type TopupStatus = 'pending' | 'succeeded' | 'failed' | 'partially_refunded' | 'refunded';
type EventType = 'payment.succeeded' | 'payment.failed' | 'payment.refunded';

interface TopupRow {
  id: string;
  account_id: string;
  amount_minor: number;
  currency: Currency;
  status: TopupStatus;
  refunded_minor: number;
  succeeded_at: Date | null;
}

interface EventRow {
  event_id: string;
  type: EventType;
  amount_minor: number;
  currency: Currency;
  occurred_at: Date;
}

const CREDITED: TopupStatus[] = ['succeeded', 'partially_refunded', 'refunded'];

// Applies all unprocessed events for one top-up under a row lock. Re-runnable.
// Outcome events go before refunds; a refund for a still-pending top-up is left
// unprocessed until "succeeded" arrives, so either arrival order ends the same.
export async function processTopupEvents(reference: string): Promise<void> {
  await withTx(async (tx) => {
    const topup = (
      await tx.query<TopupRow>(
        `SELECT id, account_id, amount_minor, currency, status, refunded_minor, succeeded_at
         FROM topups WHERE provider_reference = $1 FOR UPDATE`,
        [reference],
      )
    ).rows[0];

    const events = (
      await tx.query<EventRow>(
        `SELECT event_id, type, amount_minor, currency, occurred_at FROM provider_events
         WHERE provider_reference = $1 AND processed_at IS NULL
         ORDER BY occurred_at, received_at
         FOR UPDATE`,
        [reference],
      )
    ).rows;

    if (!topup) {
      for (const e of events) await markProcessed(tx, e.event_id, 'unknown_reference');
      return;
    }

    const outcomesFirst = [...events].sort((a, b) => rank(a.type) - rank(b.type));
    for (const e of outcomesFirst) {
      const outcome = await applyEvent(tx, topup, e);
      if (outcome !== 'deferred') await markProcessed(tx, e.event_id, outcome);
    }

    await tx.query(
      `UPDATE topups SET status = $2, refunded_minor = $3, succeeded_at = $4 WHERE id = $1`,
      [topup.id, topup.status, topup.refunded_minor, topup.succeeded_at],
    );
  });
}

// mutates topup in memory, caller saves it
async function applyEvent(tx: Tx, topup: TopupRow, e: EventRow): Promise<string> {
  if (e.currency !== topup.currency) return 'currency_mismatch';

  switch (e.type) {
    case 'payment.succeeded': {
      if (CREDITED.includes(topup.status)) return 'duplicate_success';
      if (topup.status === 'failed') return 'needs_review_success_after_failed';
      if (e.amount_minor !== topup.amount_minor) return 'amount_mismatch'; // recon picks it up

      await post(tx, {
        kind: 'topup_credit',
        externalRef: topup.id,
        debitAccountId: await clearingAccountId(tx, topup.currency),
        creditAccountId: topup.account_id,
        amountMinor: topup.amount_minor,
        currency: topup.currency,
      });
      topup.status = 'succeeded';
      topup.succeeded_at = e.occurred_at;
      return 'applied';
    }

    case 'payment.failed': {
      if (topup.status !== 'pending') return `ignored_${topup.status}`;
      topup.status = 'failed';
      return 'applied';
    }

    case 'payment.refunded': {
      if (topup.status === 'pending') return 'deferred';
      if (topup.status === 'failed') return 'needs_review_refund_on_failed';
      if (topup.refunded_minor + e.amount_minor > topup.amount_minor) return 'over_refund';

      // No funds check on purpose: the refund already happened at the provider, so it
      // posts in full and the wallet can go negative. See README.
      // It does take the wallet lock transfers use, so a transfer can't pass its funds
      // check, then commit on top of this refund.
      await tx.query(`SELECT 1 FROM accounts WHERE id = $1 FOR NO KEY UPDATE`, [topup.account_id]);
      await post(tx, {
        kind: 'topup_refund',
        externalRef: e.event_id,
        debitAccountId: topup.account_id,
        creditAccountId: await clearingAccountId(tx, topup.currency),
        amountMinor: e.amount_minor,
        currency: topup.currency,
      });
      topup.refunded_minor += e.amount_minor;
      topup.status = topup.refunded_minor === topup.amount_minor ? 'refunded' : 'partially_refunded';
      return 'applied';
    }
  }
}

function rank(type: EventType): number {
  return type === 'payment.refunded' ? 1 : 0;
}

async function markProcessed(tx: Tx, eventId: string, outcome: string) {
  await tx.query(`UPDATE provider_events SET processed_at = now(), outcome = $2 WHERE event_id = $1`, [eventId, outcome]);
}

// Simple in-process queue, one chain per reference. Would be SQS FIFO
// (MessageGroupId = reference) in prod; the row lock covers multiple instances anyway.
class Processor {
  private chains = new Map<string, Promise<void>>();
  private inFlight = new Set<Promise<void>>();

  enqueue(reference: string): void {
    const previous = this.chains.get(reference) ?? Promise.resolve();
    const run = previous
      .then(() => processTopupEvents(reference))
      .catch((err) => {
        // events stay unprocessed, sweep retries them
        console.error(`[processor] failed for ${reference}:`, err);
      });
    this.chains.set(reference, run);
    this.inFlight.add(run);
    void run.finally(() => {
      this.inFlight.delete(run);
      if (this.chains.get(reference) === run) this.chains.delete(reference);
    });
  }

  async idle(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.allSettled([...this.inFlight]);
  }
}

export const processor = new Processor();

export async function unprocessedBacklog(olderThanSeconds: number): Promise<number> {
  const { rows } = await pool.query<{ n: number }>(
    `SELECT COUNT(*)::bigint AS n FROM provider_events
     WHERE processed_at IS NULL AND received_at < now() - make_interval(secs => $1)`,
    [olderThanSeconds],
  );
  return rows[0]!.n;
}

// covers a crash between the 200 and processing, or a processing error
export async function sweepUnprocessed(): Promise<number> {
  const { rows } = await pool.query<{ provider_reference: string }>(
    `SELECT DISTINCT provider_reference FROM provider_events WHERE processed_at IS NULL`,
  );
  for (const r of rows) processor.enqueue(r.provider_reference);
  return rows.length;
}
