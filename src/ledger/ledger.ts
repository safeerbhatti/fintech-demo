import type { Db, Tx } from '../db.js';

export type Currency = 'EUR' | 'USD';
export type TransactionKind = 'transfer' | 'topup_credit' | 'topup_refund';

export interface Posting {
  kind: TransactionKind;
  externalRef: string; // (kind, externalRef) is unique, so each event posts once
  debitAccountId: string;
  creditAccountId: string;
  amountMinor: number;
  currency: Currency;
}

// Only writer of the ledger. No funds check here: transfers check under the wallet lock.
export async function post(tx: Tx, p: Posting): Promise<{ transactionId: string; createdAt: Date }> {
  const { rows } = await tx.query<{ id: string; created_at: Date }>(
    `INSERT INTO ledger_transactions (kind, external_ref) VALUES ($1, $2) RETURNING id, created_at`,
    [p.kind, p.externalRef],
  );
  const t = rows[0]!;
  await tx.query(
    `INSERT INTO ledger_entries (transaction_id, debit_account_id, credit_account_id, amount_minor, currency)
     VALUES ($1, $2, $3, $4, $5)`,
    [t.id, p.debitAccountId, p.creditAccountId, p.amountMinor, p.currency],
  );
  return { transactionId: t.id, createdAt: t.created_at };
}

// credits - debits. Clearing accounts go negative (money the provider holds for us).
export async function balanceOf(db: Db, accountId: string): Promise<number> {
  const { rows } = await db.query<{ balance: number }>(
    `SELECT (
       COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE credit_account_id = $1), 0)
     - COALESCE((SELECT SUM(amount_minor) FROM ledger_entries WHERE debit_account_id = $1), 0)
     )::bigint AS balance`,
    [accountId],
  );
  return rows[0]!.balance;
}

export async function clearingAccountId(db: Db, currency: Currency): Promise<string> {
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM accounts WHERE type = 'provider_clearing' AND currency = $1`,
    [currency],
  );
  if (!rows[0]) throw new Error(`no provider_clearing account for ${currency}`);
  return rows[0].id;
}
