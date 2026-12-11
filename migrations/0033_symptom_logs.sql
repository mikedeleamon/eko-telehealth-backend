-- Patient symptom logging (ICD-10 integration, Phase 4). See
-- docs/icd10-integration-spec.md in eko_telehealth for the full plan.
--
-- Deliberately NOT a diagnosis table (D4): suggested_code is a search hint
-- for the provider's DiagnosisPicker, never shown to the patient as a finding.
--
--   psql "$DATABASE_URL" -f migrations/0033_symptom_logs.sql

CREATE TABLE IF NOT EXISTS symptom_logs (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dependent_id   uuid REFERENCES dependents(id),
  symptom_key    text NOT NULL,
  suggested_code text REFERENCES icd10_codes(code),
  severity       integer,
  started_at     text NOT NULL,
  appointment_id uuid REFERENCES appointments(id) ON DELETE SET NULL,
  notes          text,
  resolved_at    timestamptz,
  created_at     timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS symptom_logs_user_idx ON symptom_logs (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS symptom_logs_appointment_idx ON symptom_logs (appointment_id);
