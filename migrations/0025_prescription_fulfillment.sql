-- Batch 4 — Provider-to-Provider Referrals (SOW 1.7): a doctor routes a
-- prescription to a pharmacy on the platform, and that pharmacy works it
-- through a fulfillment lifecycle the patient can watch.
--
-- prescriptions.pharmacy_id already exists (migration 0018, landed during
-- Batch 3 Phase 3 specifically so this batch wouldn't need its own FK
-- migration). This adds the lifecycle around it.
--
--   psql "$DATABASE_URL" -f migrations/0025_prescription_fulfillment.sql

ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS fulfillment_status text NOT NULL DEFAULT 'none';
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS fulfillment_note text;
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS referred_at timestamptz;

ALTER TABLE prescriptions DROP CONSTRAINT IF EXISTS prescriptions_fulfillment_status_check;
ALTER TABLE prescriptions ADD CONSTRAINT prescriptions_fulfillment_status_check
  CHECK (fulfillment_status IN ('none', 'sent', 'accepted', 'ready', 'collected', 'rejected'));

-- The pharmacy's queue reads by (pharmacy, status); every other read is by patient.
CREATE INDEX IF NOT EXISTS prescriptions_pharmacy_fulfillment_idx
  ON prescriptions (pharmacy_id, fulfillment_status)
  WHERE pharmacy_id IS NOT NULL;
