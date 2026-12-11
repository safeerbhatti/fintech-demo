CREATE TABLE IF NOT EXISTS users (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  created_at timestamptz NOT NULL DEFAULT now()
);

-- provider_clearing = money the provider holds for us
CREATE TABLE IF NOT EXISTS accounts (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type       text NOT NULL CHECK (type IN ('user_wallet', 'provider_clearing')),
  user_id    uuid UNIQUE REFERENCES users (id),
  currency   char(3) NOT NULL CHECK (currency IN ('EUR', 'USD')),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (id, currency),
  CHECK ((type = 'user_wallet') = (user_id IS NOT NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_one_clearing_per_currency
  ON accounts (currency) WHERE type = 'provider_clearing';

-- unique(kind, external_ref): each event can only ever post once
CREATE TABLE IF NOT EXISTS ledger_transactions (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         text NOT NULL CHECK (kind IN ('transfer', 'topup_credit', 'topup_refund')),
  external_ref text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  UNIQUE (kind, external_ref)
);

-- one debit + one credit per row, so it always balances; composite FKs block mixed currencies
CREATE TABLE IF NOT EXISTS ledger_entries (
  id                bigserial PRIMARY KEY,
  transaction_id    uuid NOT NULL REFERENCES ledger_transactions (id),
  debit_account_id  uuid NOT NULL,
  credit_account_id uuid NOT NULL,
  amount_minor      bigint NOT NULL CHECK (amount_minor > 0),
  currency          char(3) NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  CHECK (debit_account_id <> credit_account_id),
  FOREIGN KEY (debit_account_id, currency) REFERENCES accounts (id, currency),
  FOREIGN KEY (credit_account_id, currency) REFERENCES accounts (id, currency)
);
CREATE INDEX IF NOT EXISTS ledger_entries_debit_idx ON ledger_entries (debit_account_id);
CREATE INDEX IF NOT EXISTS ledger_entries_credit_idx ON ledger_entries (credit_account_id);

-- append-only
CREATE OR REPLACE FUNCTION ledger_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'ledger_entries is append-only';
END
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS ledger_entries_append_only ON ledger_entries;
CREATE TRIGGER ledger_entries_append_only
  BEFORE UPDATE OR DELETE ON ledger_entries
  FOR EACH ROW EXECUTE FUNCTION ledger_append_only();

-- response_body is text not jsonb: jsonb reorders keys and replays must match exactly
CREATE TABLE IF NOT EXISTS idempotency_keys (
  scope           text NOT NULL,
  key             text NOT NULL,
  request_hash    text NOT NULL,
  response_status int,
  response_body   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (scope, key)
);

CREATE TABLE IF NOT EXISTS topups (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id            uuid NOT NULL REFERENCES users (id),
  account_id         uuid NOT NULL REFERENCES accounts (id),
  amount_minor       bigint NOT NULL CHECK (amount_minor > 0),
  currency           char(3) NOT NULL,
  provider_reference text NOT NULL UNIQUE,
  status             text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'succeeded', 'failed', 'partially_refunded', 'refunded')),
  refunded_minor     bigint NOT NULL DEFAULT 0,
  succeeded_at       timestamptz,
  created_at         timestamptz NOT NULL DEFAULT now(),
  CHECK (refunded_minor >= 0 AND refunded_minor <= amount_minor)
);

CREATE TABLE IF NOT EXISTS provider_events (
  event_id           text PRIMARY KEY,
  provider_reference text NOT NULL,
  type               text NOT NULL,
  amount_minor       bigint NOT NULL,
  currency           char(3) NOT NULL,
  occurred_at        timestamptz NOT NULL,
  payload            jsonb NOT NULL,
  received_at        timestamptz NOT NULL DEFAULT now(),
  processed_at       timestamptz,
  outcome            text
);
CREATE INDEX IF NOT EXISTS provider_events_reference_idx ON provider_events (provider_reference);
CREATE INDEX IF NOT EXISTS provider_events_unprocessed_idx
  ON provider_events (provider_reference) WHERE processed_at IS NULL;
