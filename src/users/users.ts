import { Router } from 'express';
import { z } from 'zod';
import { pool, withTx } from '../db.js';
import { AppError } from '../errors.js';
import { balanceOf, type Currency } from '../ledger/ledger.js';
import { currencySchema, parseBody, uuidSchema } from '../validation.js';

// demo/test helpers, no auth in scope
export const usersRouter = Router();

usersRouter.post('/users', async (req, res) => {
  const { currency } = parseBody(z.object({ currency: currencySchema }).strict(), req.body);
  const created = await withTx(async (tx) => {
    const user = await tx.query<{ id: string }>(`INSERT INTO users DEFAULT VALUES RETURNING id`);
    const userId = user.rows[0]!.id;
    const wallet = await tx.query<{ id: string }>(
      `INSERT INTO accounts (type, user_id, currency) VALUES ('user_wallet', $1, $2) RETURNING id`,
      [userId, currency],
    );
    return { userId, walletId: wallet.rows[0]!.id, currency };
  });
  res.status(201).json(created);
});

usersRouter.get('/users/:userId/balance', async (req, res) => {
  const userId = parseBody(uuidSchema, req.params.userId, 'userId');
  const { rows } = await pool.query<{ id: string; currency: Currency }>(
    `SELECT id, currency FROM accounts WHERE user_id = $1 AND type = 'user_wallet'`,
    [userId],
  );
  const wallet = rows[0];
  if (!wallet) throw new AppError(404, 'WALLET_NOT_FOUND', `No wallet for user ${userId}.`);
  res.json({ userId, currency: wallet.currency, balanceMinor: await balanceOf(pool, wallet.id) });
});
