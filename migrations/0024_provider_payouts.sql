-- Provider payout settlement. Until now a withdrawal inserted a 'pending'
-- earnings_ledger row and nothing ever settled it — providers accrued money
-- they could never actually receive, and there was nowhere to send it to
-- (no payout destination was stored anywhere, and the /me/payment-method
-- route the mobile app calls did not exist on the backend at all).
--
-- Adds: where to pay (payout_methods), the payout record and its rail state
-- (payouts), and a 'failed' terminal state on the ledger so a rejected
-- transfer returns the money to the provider's spendable balance.
--
--   psql "$DATABASE_URL" -f migrations/0024_provider_payouts.sql

CREATE TABLE IF NOT EXISTS payout_methods (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL UNIQUE REFERENCES users(id),
  rail text NOT NULL,
  account_name text NOT NULL,
  bank_code text,
  bank_name text,
  account_number text,
  paypal_email text,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE payout_methods DROP CONSTRAINT IF EXISTS payout_methods_rail_check;
ALTER TABLE payout_methods ADD CONSTRAINT payout_methods_rail_check CHECK (rail IN ('flutterwave_bank', 'paypal'));

CREATE TABLE IF NOT EXISTS payouts (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id uuid NOT NULL REFERENCES doctors(id),
  user_id uuid NOT NULL REFERENCES users(id),
  amount double precision NOT NULL,
  rail text NOT NULL,
  status text NOT NULL DEFAULT 'queued',
  destination_label text NOT NULL,
  -- Idempotency key sent to the rail; UNIQUE is what makes a retry safe.
  reference text NOT NULL UNIQUE,
  provider_reference text,
  failure_reason text,
  sent_amount double precision,
  sent_currency text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_rail_check;
ALTER TABLE payouts ADD CONSTRAINT payouts_rail_check CHECK (rail IN ('flutterwave_bank', 'paypal'));
ALTER TABLE payouts DROP CONSTRAINT IF EXISTS payouts_status_check;
ALTER TABLE payouts ADD CONSTRAINT payouts_status_check CHECK (status IN ('queued', 'processing', 'paid', 'failed'));

CREATE INDEX IF NOT EXISTS payouts_doctor_id_idx ON payouts (doctor_id);
CREATE INDEX IF NOT EXISTS payouts_status_idx ON payouts (status);

-- At most ONE in-flight payout per provider. This is the double-spend
-- backstop: the balance check in POST /practice/payouts is a read followed
-- by a write, so two concurrent withdrawals could both see sufficient funds
-- and both proceed. Serialising in-flight payouts per provider removes the
-- race entirely, and matches how migration 0013 used a partial unique index
-- to backstop the booking-collision check. Partial (not plain) so completed
-- and failed payouts don't block the next withdrawal.
CREATE UNIQUE INDEX IF NOT EXISTS payouts_one_in_flight_per_doctor
  ON payouts (doctor_id)
  WHERE status IN ('queued', 'processing');

ALTER TABLE earnings_ledger ADD COLUMN IF NOT EXISTS payout_id uuid REFERENCES payouts(id);

-- The ledger's status column had no CHECK constraint; adding 'failed' as a
-- valid value is a widening, so existing rows are unaffected.
ALTER TABLE earnings_ledger DROP CONSTRAINT IF EXISTS earnings_ledger_status_check;
ALTER TABLE earnings_ledger ADD CONSTRAINT earnings_ledger_status_check CHECK (status IN ('settled', 'pending', 'failed'));
