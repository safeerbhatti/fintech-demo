import { z } from 'zod';
import { AppError } from './errors.js';

// Per-transaction cap (10bn EUR in cents). Balances are JS numbers, so this keeps any
// realistic wallet total far below 2^53. See README.
export const MAX_AMOUNT_MINOR = 1_000_000_000_000;
export const amountMinorSchema = z.number().int().positive().max(MAX_AMOUNT_MINOR);
// pg treats UUIDs case-insensitively; normalise so string comparisons and hashes agree
export const uuidSchema = z.string().uuid().transform((s) => s.toLowerCase());
export const currencySchema = z.enum(['EUR', 'USD']);

export function parseBody<T extends z.ZodTypeAny>(schema: T, body: unknown, label = 'body'): z.infer<T> {
  const result = schema.safeParse(body);
  if (!result.success) {
    const detail = result.error.issues.map((i) => `${i.path.join('.') || label}: ${i.message}`).join('; ');
    throw new AppError(400, 'VALIDATION_ERROR', detail);
  }
  return result.data;
}
