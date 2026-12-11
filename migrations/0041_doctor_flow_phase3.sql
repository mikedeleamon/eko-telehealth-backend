-- Client feedback, Dec 2026 (Phase 3: doctor flow).
--
-- 1. Prescription tracking: count fills so refills can run down and the
--    prescription can go inactive once none are left.
-- 2. Vitals audit trail: who changed height/weight/BMI, when, and why.
-- 3. Patient blocks: a provider can block an abusive patient from booking
--    or messaging them.
--
--   psql "$DATABASE_URL" -f migrations/0041_doctor_flow_phase3.sql
--
-- Idempotent: safe to re-run. Run BEFORE deploying the backend that reads
-- these columns and tables.

ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS fill_count integer NOT NULL DEFAULT 0;
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS last_filled_at timestamptz;

-- Prescriptions already collected count as filled once.
UPDATE prescriptions SET fill_count = 1 WHERE fulfillment_status = 'collected' AND fill_count = 0;

CREATE TABLE IF NOT EXISTS vitals_changes (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id uuid NOT NULL,
  field text NOT NULL,
  old_value text,
  new_value text,
  reason text NOT NULL,
  note text,
  changed_by_user_id uuid REFERENCES users(id),
  changed_by_name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS vitals_changes_patient_idx ON vitals_changes (patient_id, created_at DESC);

CREATE TABLE IF NOT EXISTS patient_blocks (
  doctor_id uuid NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
  patient_user_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (doctor_id, patient_user_id)
);

-- Audit log: allow the new 'patient_block' resource. This also adds
-- 'patient_condition', which the app has been writing since the conditions
-- work but the original constraint (0011) never allowed, so those audit rows
-- were being rejected.
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_resource_type_check;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_resource_type_check
  CHECK (resource_type IN ('document', 'prescription', 'lab', 'medical_note', 'patient_condition', 'patient_block'));

-- Same gap for actor_account_type: 'Provider' accounts exist (lib/jwt.ts)
-- but were never allowed, so their audit rows were rejected too.
ALTER TABLE audit_log DROP CONSTRAINT IF EXISTS audit_log_actor_account_type_check;
ALTER TABLE audit_log ADD CONSTRAINT audit_log_actor_account_type_check
  CHECK (actor_account_type IN ('Patient', 'Doctor', 'Provider', 'Admin'));
