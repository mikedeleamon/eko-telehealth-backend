-- Patient problem list (ICD-10 integration, Phase 3). See
-- docs/icd10-integration-spec.md in eko_telehealth for the full plan.
--
-- Access control is enforced in route middleware (requireAuth + auditAccess),
-- consistent with every other clinical table here. No RLS policies.
--
--   psql "$DATABASE_URL" -f migrations/0032_patient_conditions.sql

CREATE TABLE IF NOT EXISTS patient_conditions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  patient_id      uuid NOT NULL,
  dependent_id    uuid REFERENCES dependents(id),
  code            text REFERENCES icd10_codes(code),
  description     text NOT NULL,
  label           text,
  code_system     text,
  clinical_status text NOT NULL DEFAULT 'active',
  onset_date      text,
  resolved_date   text,
  source_note_id  uuid REFERENCES medical_notes(id) ON DELETE SET NULL,
  added_by        uuid REFERENCES doctors(id),
  added_by_name   text NOT NULL DEFAULT '',
  notes           text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz
);

CREATE INDEX IF NOT EXISTS patient_conditions_patient_idx
  ON patient_conditions (patient_id, clinical_status);

-- One ACTIVE row per (patient, dependent, code): re-diagnosing something the
-- patient already has should update the existing entry, not duplicate it.
CREATE UNIQUE INDEX IF NOT EXISTS patient_conditions_active_uniq
  ON patient_conditions (patient_id, COALESCE(dependent_id, '00000000-0000-0000-0000-000000000000'::uuid), code)
  WHERE clinical_status = 'active' AND code IS NOT NULL;
