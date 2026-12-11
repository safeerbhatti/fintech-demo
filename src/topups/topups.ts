import { randomUUID } from 'node:crypto';
import express, { Router } from 'express';
import { z } from 'zod';
import { ingestPool, pool } from '../db.js';
import { AppError } from '../errors.js';
import type { Currency } from '../ledger/ledger.js';
import { amountMinorSchema, currencySchema, parseBody, uuidSchema } from '../validation.js';
import { processor } from './processor.js';
import { SIGNATURE_HEADER, verifySignature } from './signature.js';

export const topupsRouter = Router();

const topupSchema = z
  .object({ userId: uuidSchema, amountMinor: amountMinorSchema, currency: currencySchema })
  .strict();

topupsRouter.post('/topups', async (req, res) => {
  const body = parseBody(topupSchema, req.body);
  const { rows } = await pool.query<{ id: string; currency: Currency }>(
    `SELECT id, currency FROM accounts WHERE user_id = $1 AND type = 'user_wallet'`,
    [body.userId],
  );
  const wallet = rows[0];
  if (!wallet) throw new AppError(404, 'WALLET_NOT_FOUND', `No wallet for user ${body.userId}.`);
  if (wallet.currency !== body.currency) {
    throw new AppError(422, 'CURRENCY_MISMATCH', `Wallet currency is ${wallet.currency}, not ${body.currency}.`);
  }

  // stand-in for the reference a real provider would return
  const providerReference = `prov_${randomUUID()}`;
  const created = await pool.query<{ id: string; status: string; created_at: Date }>(
    `INSERT INTO topups (user_id, account_id, amount_minor, currency, provider_reference)
     VALUES ($1, $2, $3, $4, $5) RETURNING id, status, created_at`,
    [body.userId, wallet.id, body.amountMinor, body.currency, providerReference],
  );
  const t = created.rows[0]!;
  res.status(201).json({
    topupId: t.id,
    providerReference,
    userId: body.userId,
    amountMinor: body.amountMinor,
    currency: body.currency,
    status: t.status,
    createdAt: t.created_at.toISOString(),
  });
});

export const providerEventSchema = z.object({
  id: z.string().min(1).max(255),
  type: z.enum(['payment.succeeded', 'payment.failed', 'payment.refunded']),
  reference: z.string().min(1).max(255),
  amountMinor: amountMinorSchema,
  currency: currencySchema,
  occurredAt: z.string().datetime({ offset: true }),
});
export type ProviderEvent = z.infer<typeof providerEventSchema>;

export const webhookRouter = Router();

// verify -> store (dedupe on event id) -> 200 -> process async.
// The provider never waits on wallet locks or sees a business error.
// type: any, so a missing Content-Type still gets its signature checked on the real bytes.
webhookRouter.post('/webhooks/provider', express.raw({ type: () => true, limit: '1mb' }), async (req, res) => {
  const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
  if (!verifySignature(raw, req.header(SIGNATURE_HEADER))) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Webhook signature is missing or invalid.');
  }

  let json: unknown;
  try {
    json = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new AppError(400, 'INVALID_JSON', 'Webhook body is not valid JSON.');
  }
  const event = parseBody(providerEventSchema, json);

  const insert = await ingestPool.query(
    `INSERT INTO provider_events (event_id, provider_reference, type, amount_minor, currency, occurred_at, payload)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (event_id) DO NOTHING`,
    [event.id, event.reference, event.type, event.amountMinor, event.currency, event.occurredAt, json],
  );
  const duplicate = insert.rowCount === 0;

  res.status(200).json({ received: true, duplicate });
  // enqueue duplicates too: a redelivery retries an event whose earlier processing failed
  // (processing only touches unprocessed events, so this is a no-op otherwise)
  processor.enqueue(event.reference);
});
