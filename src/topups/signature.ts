import { createHmac, timingSafeEqual } from 'node:crypto';

export const SIGNATURE_HEADER = 'X-Provider-Signature';

// No fallback: with a default secret in the repo, anyone could sign a "succeeded" event.
export function webhookSecret(): string {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret) throw new Error('WEBHOOK_SECRET is not set');
  return secret;
}

export function sign(rawBody: Buffer | string, secret = webhookSecret()): string {
  return 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex');
}

// Must be the raw bytes as received, not JSON.stringify(req.body).
// Length check first: timingSafeEqual throws on different lengths.
export function verifySignature(rawBody: Buffer, header: string | undefined, secret = webhookSecret()): boolean {
  if (!header) return false;
  const expected = Buffer.from(sign(rawBody, secret));
  const received = Buffer.from(header);
  return received.length === expected.length && timingSafeEqual(received, expected);
}
