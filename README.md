# fintech-demo

Wallet and payments service demo: double-entry ledger, idempotent transfers, provider top-ups via signed webhooks, daily reconciliation.

Most of it is about what happens when a payment goes wrong:
- **Customer retries or double-clicks:** the same `Idempotency-Key` returns the first result and moves money once, even while the first request is still running.
- **The provider's confirmation is late, duplicated or out of order** (a refund before the success): the wallet is still credited exactly once, and the end state is the same in any order.
- **Card charged but we never heard back:** the daily reconciliation lists payments the provider has that we don't, so nothing is silently lost.
- **Refund after the money was spent:** handled and explained below.

Node 22, TypeScript, Express 5, Postgres 16 (raw SQL with `pg`), zod, Vitest + supertest.

## Running

```bash
docker compose up -d db   # postgres on :5440, creates fintech + fintech_test
npm ci
npm test                  # runs against the real db
cp .env.example .env      # db url, webhook secret, port
npm start                 # http://localhost:3000
```

The server won't start without `WEBHOOK_SECRET` (no default secret in code, or anyone could sign a "succeeded" event). Schema is applied on boot.

Quick manual run:

```bash
B=http://localhost:3000
curl -s -X POST $B/users -H 'content-type: application/json' -d '{"currency":"EUR"}'   # user A
curl -s -X POST $B/users -H 'content-type: application/json' -d '{"currency":"EUR"}'   # user B
curl -s -X POST $B/topups -H 'content-type: application/json' -d '{"userId":"<A>","amountMinor":50000,"currency":"EUR"}'

# pretend to be the provider
BODY='{"id":"evt_1","type":"payment.succeeded","reference":"<providerReference>","amountMinor":50000,"currency":"EUR","occurredAt":"2026-12-09T09:00:00Z"}'
SIG="sha256=$(printf '%s' "$BODY" | openssl dgst -sha256 -hmac whsec_test_demo -hex | awk '{print $NF}')"
curl -s -X POST $B/webhooks/provider -H 'content-type: application/json' -H "X-Provider-Signature: $SIG" -d "$BODY"

curl -s -X POST $B/transfers -H 'content-type: application/json' -H 'Idempotency-Key: t-1' \
  -d '{"fromUserId":"<A>","toUserId":"<B>","amountMinor":12000,"currency":"EUR"}'
curl -s $B/users/<A>/balance

# the sample report uses placeholder references, so it lists them as missing on our side
# (and exits 1) until you swap in real providerReference values from the top-ups above
npm run reconcile -- --file fixtures/provider-report-2026-12-09.json
```

## Endpoints

| | |
|---|---|
| `POST /users` | `{currency}`, creates a user + wallet (helper, no auth) |
| `GET /users/:id/balance` | balance from the ledger |
| `POST /transfers` | `{fromUserId, toUserId, amountMinor, currency}` + `Idempotency-Key` header |
| `POST /topups` | `{userId, amountMinor, currency}`, returns a pending top-up + `providerReference` |
| `POST /webhooks/provider` | provider events, `X-Provider-Signature: sha256=<hex hmac of raw body>` |

Errors are `{"error": {"code", "message"}}`: 400 `VALIDATION_ERROR` / `INVALID_JSON` / `IDEMPOTENCY_KEY_REQUIRED` / `BAD_REQUEST`, 401 `INVALID_SIGNATURE`, 404 `WALLET_NOT_FOUND` / `NOT_FOUND`, 409 `IDEMPOTENCY_KEY_REUSED` / `IDEMPOTENCY_IN_PROGRESS`, 413 `PAYLOAD_TOO_LARGE`, 415 `UNSUPPORTED_MEDIA_TYPE`, 422 `INSUFFICIENT_FUNDS` / `CURRENCY_MISMATCH` / `SAME_WALLET`, 503 `WALLET_BUSY`.

There's no real provider, so I made up the event shape:
`{ id, type: payment.succeeded | payment.failed | payment.refunded, reference, amountMinor, currency, occurredAt }`. For refunds `amountMinor` is the refunded amount.

## Design notes

### Ledger

Amounts are integer minor units everywhere (`bigint` in the db, validation rejects `10.5`, `"100"`, 0 and negatives). pg returns `bigint` as a string, so there's a type parser that converts it and throws if it's past `MAX_SAFE_INTEGER`. A single amount is capped at 10^12 (10bn EUR in cents), so a wallet would need about 9,000 max-size top-ups to get near that limit. If that's not good enough, balances should go over the API as strings and be `BigInt` in the code.

Each money movement is a `ledger_transactions` row with one `ledger_entries` row that debits one account and credits another, so it always balances. The db also enforces positive amounts, debit != credit, same currency on both sides (composite FKs on `(account_id, currency)`), and append-only entries (trigger). Balances aren't stored anywhere, it's always `SUM(credits) - SUM(debits)`.

Besides user wallets there's one `provider_clearing` account per currency for money the provider is holding for us:

- top-up succeeded: debit clearing, credit wallet
- transfer: debit sender, credit receiver
- refund: debit wallet, credit clearing

`unique(kind, external_ref)` on ledger transactions means the same thing can't post twice (top-up id for credits, event id for refunds, idempotency key for transfers).

### Overdraw protection

A transfer locks the sender's account row (`SELECT ... FOR NO KEY UPDATE`), sums the balance, then either rejects or writes the entry, all in one transaction. Every debit takes that lock, so debits on one wallet happen one at a time.

This depends on READ COMMITTED, so transactions start with `BEGIN ISOLATION LEVEL READ COMMITTED` instead of trusting the server default. Each statement gets a fresh snapshot, so the SUM after the lock sees anything that committed while we were waiting. Under REPEATABLE READ the snapshot would be from before the wait and it could overdraw.

Only the sender is locked. Credits can only increase a balance, so not waiting for them is safe. Refunds are the other debit, so they take the same lock (without the funds check). Otherwise a refund could commit between a transfer's check and its insert, and the transfer would land on a balance it never saw.

Why `NO KEY UPDATE` and not `FOR UPDATE`: inserting a ledger entry runs the foreign key checks, which take `FOR KEY SHARE` on both accounts. `FOR UPDATE` blocks that, so A→B and B→A at the same moment each hold their own wallet and wait for the other's: deadlock. `FOR NO KEY UPDATE` still conflicts with itself (debits on one wallet still queue) but not with `KEY SHARE`, so the FK checks go through. There's a test that runs 20 transfers in opposite directions at once; with `FOR UPDATE` it fails with `deadlock detected`.

Test: 10 simultaneous transfers of 300 from a 1000 wallet → 3 succeed, 7 get `INSUFFICIENT_FUNDS`, 100 left. I checked the test by taking the lock out, and it fails without it.

### Idempotency

The idempotency row and the transfer are in the same transaction, so they commit together or not at all.

`INSERT ... ON CONFLICT DO NOTHING RETURNING` on `(scope, key)`:
- got a row back → this request owns the key, run the transfer, save status + body, commit
- no row → key already used. Different body hash → 409 `IDEMPOTENCY_KEY_REUSED`; same hash → replay the saved response (with `Idempotent-Replayed: true`)

If the first request is still running, the second one's INSERT just blocks on the primary key until the first transaction ends. If it committed, we replay; if it rolled back, the second request takes over. So no polling, and the duplicate gets the actual first response instead of an error. `lock_timeout` is 5s, after that it's a 409 `IDEMPOTENCY_IN_PROGRESS` with `Retry-After`.

The same 5s also caps the wait for the sender's wallet lock. Running out of that is a 503 `WALLET_BUSY` with `Retry-After`: the transaction rolls back, so the key is free and the client's retry with the same key goes through.

Other details:
- the hash is over the parsed fields, so key order / whitespace in the JSON doesn't make it a "different body"
- 4xx rejections are saved and replayed too (a savepoint rolls back anything partial first). 5xx rolls back everything and frees the key
- the response body is stored as `text`, not `jsonb`, because jsonb reorders keys and the replay should be identical

This only works while the whole handler fits in one db transaction. If it had to call an external service I'd change it to a committed `in_progress` row with an expiry.

### Webhooks

The route verifies, stores, answers 200, and only then processes:

1. it's mounted before `express.json()` so the HMAC is checked on the raw bytes (re-serialising `req.body` isn't guaranteed to give the same bytes)
2. HMAC-SHA256 compared with `timingSafeEqual`, with a length check first since it throws on different lengths. Bad/missing signature → 401, nothing stored
3. insert into `provider_events` with `ON CONFLICT (event_id) DO NOTHING`, so duplicates are just acknowledged
4. 200, then queue the reference for processing

The insert uses its own small connection pool, so even if transfers on a hot wallet are holding every connection in the main pool, the provider still gets its 200 straight away. Any `Content-Type` is accepted (the body is read raw either way), and the body limit is 1mb so a big but valid event isn't bounced with an error the provider would keep retrying.

That way the provider never waits on a wallet lock and never gets a 5xx because of our logic. Signed but malformed events get a 400 (retrying won't fix them). A signed event of a type we don't handle (say `payment.disputed`) or in a currency we don't hold gets a 200 and is stored as `ignored_unsupported`, so a provider adding new event types can't cause a retry storm. Unknown references get a 200 and are kept for ops/recon.

Processing takes a lock on the top-up row and applies all its unprocessed events in one transaction. Outcome events (succeeded/failed) go first, then refunds, regardless of arrival order. A refund for a top-up that's still pending stays unprocessed until `succeeded` comes in, then the credit and refund post together. Both orders end with the same state and the same ledger rows (credit, then refund), which also matches what the provider's report will show.

Crediting exactly once is covered three ways: event id PK (redeliveries), the row lock + status check (two different "succeeded" events for one payment), and the ledger's unique constraint.

Other cases: wrong amount on success → not credited, marked `amount_mismatch`; `failed` after `succeeded` doesn't undo the credit; `succeeded` after `failed` is marked for review instead of auto-crediting; refunds can't add up to more than the payment.

If processing fails after the 200 (error, crash), the event is still in the table with `processed_at` null, and three things pick it up again: a redelivery of the same event (duplicates are still enqueued, and processing only touches unprocessed events), a sweep every 30s while the server runs, and a sweep on boot (also `npm run webhooks:sweep`). The sweep logs a warning when events have been unprocessed for more than 5 minutes; in production that would be a metric with an alert.

### Refund after the money's been spent

I post the refund in full and let the wallet go negative.

The refund already happened at the provider, the money is back on the customer's card. If we refuse it or cap it at the current balance, our ledger no longer matches reality and the clearing account stops reconciling.

"No negative balances" still holds for spending: every transfer checks the balance under the lock, so a user can't spend into the negative. The refund is the one place that skips the check. A negative wallet can't transfer, and the next top-up pays off the debt first.

Example from the tests: top up 10,000, send 9,000, 3,000 refund → -2,000, transfers blocked, top up 5,000 → 3,000.

For production I'd add a short hold on new top-up funds, alerts on negative wallets, and a write-off path. If finance doesn't want wallets to ever show below zero, the shortfall could go to a per-user receivable account instead.

### Reconciliation

`reconcile()` is a pure function (map per side, one pass each way). `reconcileDay()` loads our top-ups that succeeded in that UTC day, including ones refunded since, because the provider's report still has the original payment. Filtering on `status = 'succeeded'` would flag refunded payments as missing.

Output: `missingInOurs` (with our status if we know the reference, so `pending` = missed webhook), `missingInProvider`, `amountMismatches`, `duplicateInProvider`, `statusConflicts` (we credited it, the provider's row says `failed`/anything that isn't paid). Rows without a `status` count as paid; a failed row we never credited isn't a discrepancy. The CLI prints JSON and exits 1 if anything's off.

`amountMismatches` has a `credited` flag. `false` is the case where the webhook did arrive but we held the credit back because the provider's amount or currency didn't match the top-up. That shows up here, not as a missed webhook.

The report file is validated before anything runs: statuses must be one of `succeeded`, `partially_refunded`, `refunded`, `pending`, `failed`, and the date must be a real day. An unknown status is rejected instead of guessed, because guessing "unpaid" would quietly hide a payment.

## Tests

`npm test`, against Postgres, tables truncated between tests.

- idempotency: same key+body returns an identical response and moves money once; reordered JSON still matches; different body → 409; rejections are replayed; a duplicate sent while the first request is held mid-transaction waits and gets the first response (the test holds the wallet lock to freeze it); 8 parallel calls with one key
- concurrency: 10 × 300 from 1000, 2 × 700 from 1000, 20 transfers in opposite directions (deadlock check), and a refund that has to wait for a transfer holding the wallet lock
- webhooks: refunded before succeeded, both orders end the same, duplicate deliveries, a second "succeeded" with a new event id, late `failed`, refund after spend, over-refund, amount mismatch, unknown reference, unsupported event types and currencies
- recovery: a stuck event is processed on redelivery, and by the sweep
- signature: tampered body, wrong secret, missing header, malformed header → all 401, nothing stored
- webhook transport: no `Content-Type`, a 65kb event, and the ack staying fast while 20 transfers hold the main pool
- busy wallet: a transfer stuck behind the lock past 5s gets 503, and the same key works on retry
- framework errors: body too large → 413, bad encoding → 415, broken `%` escape → 400, never 500
- reconciliation: the pure function with every discrepancy type (incl. a provider `failed` row we credited), a db test with matched / refunded / mismatched / missing on each side / missed webhook / next-day payment, a payment we refused to credit for the wrong amount, and rejected report files

After each test there's also a check that the topups table and the ledger agree (one credit per credited top-up, refunds posted = `refunded_minor`).

## DynamoDB

How I'd map this to DynamoDB. There's no SUM-under-lock, so it becomes optimistic:

- the wallet item keeps a `balance`, and it's only ever changed inside a `TransactWriteItems` together with the entry items
- transfer = update sender with `ConditionExpression: balance >= :amt`, `ADD` to receiver, put the entry, put the idempotency item with `attribute_not_exists(pk)`, all in one transaction. `CancellationReasons` tells you whether it was funds or the key
- webhook dedupe = conditional put on the event id; credit-once = conditional update on top-up status in the same transaction as the credit
- processing via a DynamoDB stream or SQS FIFO with `MessageGroupId = reference`
- since balance is now stored, a job that replays the ledger to check it
- hot wallets (merchants) would need batched settlement or sharded sub-accounts

## For production

- auth, and idempotency keys scoped per caller with a TTL (24 to 72h)
- running balance or snapshots written with each entry instead of summing everything
- webhook timestamp in the signature + tolerance window, secret rotation, IP allowlist, a real queue, alerts on events stuck as `deferred` / `needs_review`
- idempotent top-up creation and an actual provider call
- recon for refunds and settlement, provider cutoff timezone, lookback window, clearing balance vs provider statement
- migrations instead of a schema file on boot, structured logs, metrics

## Next, with more time

- `GET /users/:id/transactions`
- property-based test with random transfers/top-ups/refunds checking the invariants
- run the tests in docker so Node isn't needed
