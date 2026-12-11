import { Router } from 'express';
import { z } from 'zod';
import type { Tx } from '../db.js';
import { AppError } from '../errors.js';
import { hashRequest, runIdempotent } from '../idempotency.js';
import { balanceOf, post, type Currency } from '../ledger/ledger.js';
import { amountMinorSchema, currencySchema, parseBody, uuidSchema } from '../validation.js';

const transferSchema = z
  .object({
    fromUserId: uuidSchema,
    toUserId: uuidSchema,
    amountMinor: amountMinorSchema,
    currency: currencySchema,
  })
  .strict();

export type TransferRequest = z.infer<typeof transferSchema>;

export const transfersRouter = Router();

transfersRouter.post('/transfers', async (req, res) => {
  const key = req.header('Idempotency-Key')?.trim();
  if (!key) throw new AppError(400, 'IDEMPOTENCY_KEY_REQUIRED', 'The Idempotency-Key header is required.');
  if (key.length > 255) throw new AppError(400, 'VALIDATION_ERROR', 'Idempotency-Key must be at most 255 characters.');

  const body = parseBody(transferSchema, req.body);
  // hash parsed fields, not raw bytes, so key order/whitespace don't count as a different body
  const requestHash = hashRequest([body.fromUserId, body.toUserId, body.amountMinor, body.currency]);

  const result = await runIdempotent('POST /transfers', key, requestHash, (tx) => transfer(tx, key, body));
  if (result.replayed) res.setHeader('Idempotent-Replayed', 'true');
  res.status(result.status).type('application/json').send(result.body);
});

// Sender row is locked before the balance read, so debits on one wallet are serialised.
// Relies on READ COMMITTED (set explicitly in runIdempotent): the SUM after the lock sees
// debits committed while we waited. Under REPEATABLE READ this would overdraw.
// Refunds take the same lock, so they can't land between our check and our insert.
// NO KEY UPDATE, not UPDATE: inserting a ledger entry takes FOR KEY SHARE on both
// accounts (FK check). FOR UPDATE blocks that, so A->B and B->A at the same time
// deadlock. NO KEY UPDATE still serialises debits but lets FK checks through.
async function transfer(tx: Tx, idempotencyKey: string, req: TransferRequest) {
  if (req.fromUserId === req.toUserId) {
    throw new AppError(422, 'SAME_WALLET', 'Cannot transfer to the same wallet.');
  }

  const sender = await walletOf(tx, req.fromUserId, { lock: true }).catch(busyAs503);
  const receiver = await walletOf(tx, req.toUserId, { lock: false });
  if (!sender) throw new AppError(404, 'WALLET_NOT_FOUND', `No wallet for user ${req.fromUserId}.`);
  if (!receiver) throw new AppError(404, 'WALLET_NOT_FOUND', `No wallet for user ${req.toUserId}.`);

  if (sender.currency !== req.currency || receiver.currency !== req.currency) {
    throw new AppError(
      422,
      'CURRENCY_MISMATCH',
      `Transfer currency ${req.currency} must match both wallets (sender ${sender.currency}, receiver ${receiver.currency}).`,
    );
  }

  const balance = await balanceOf(tx, sender.id);
  if (balance < req.amountMinor) {
    throw new AppError(422, 'INSUFFICIENT_FUNDS', 'The sender wallet does not have enough funds.');
  }

  const { transactionId, createdAt } = await post(tx, {
    kind: 'transfer',
    externalRef: idempotencyKey,
    debitAccountId: sender.id,
    creditAccountId: receiver.id,
    amountMinor: req.amountMinor,
    currency: req.currency,
  });

  return {
    status: 201,
    body: {
      transactionId,
      fromUserId: req.fromUserId,
      toUserId: req.toUserId,
      amountMinor: req.amountMinor,
      currency: req.currency,
      createdAt: createdAt.toISOString(),
    },
  };
}

// The 5s lock_timeout set in runIdempotent also caps this wait. A 503 (not a 409 or 500)
// rolls the transaction back, frees the Idempotency-Key, and tells the client to retry.
function busyAs503(err: unknown): never {
  if ((err as { code?: string })?.code === '55P03') {
    throw new AppError(503, 'WALLET_BUSY', 'The sender wallet is busy with other transfers. Retry shortly.', { 'Retry-After': '1' });
  }
  throw err;
}

async function walletOf(tx: Tx, userId: string, opts: { lock: boolean }) {
  const { rows } = await tx.query<{ id: string; currency: Currency }>(
    `SELECT id, currency FROM accounts WHERE user_id = $1 AND type = 'user_wallet'${opts.lock ? ' FOR NO KEY UPDATE' : ''}`,
    [userId],
  );
  return rows[0];
}
