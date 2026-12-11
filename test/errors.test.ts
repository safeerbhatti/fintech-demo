import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { api, useDatabase } from './helpers.js';

useDatabase();

// body-parser and the router throw errors with a 4xx status; they must not turn into 500s
describe('framework errors keep their 4xx status', () => {
  it('a body over the 16kb limit is 413', async () => {
    const res = await api()
      .post('/transfers')
      .set('Idempotency-Key', 'k')
      .send({ fromUserId: randomUUID(), toUserId: randomUUID(), amountMinor: 1, currency: 'EUR', pad: 'x'.repeat(17_000) });
    expect(res.status).toBe(413);
    expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
  });

  it('an unsupported Content-Encoding is 415', async () => {
    const res = await api().post('/users').set('Content-Type', 'application/json').set('Content-Encoding', 'foo').send('{"currency":"EUR"}');
    expect(res.status).toBe(415);
    expect(res.body.error.code).toBe('UNSUPPORTED_MEDIA_TYPE');
  });

  it('a broken %-escape in the path is 400', async () => {
    const res = await api().get('/users/%zz/balance');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_REQUEST');
  });

  it('a bad user id in the path names the path param', async () => {
    const res = await api().get('/users/not-a-uuid/balance').expect(400);
    expect(res.body.error.message).toMatch(/^userId:/);
  });
});
