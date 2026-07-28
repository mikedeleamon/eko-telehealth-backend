-- Dependent-scoped clinical records (BRD 1.2 "Proxies").
--
-- Today prescriptions/labs/medical_notes carry only `patient_id`, which for a
-- proxy's dependent is always the ACCOUNT HOLDER's id — a dependent has no
-- login of their own to own a row. That means a visit a doctor logs for a
-- proxy's child currently lands on the parent's own medication/lab/note
-- history with no way to tell them apart.
--
-- `dependent_id` disambiguates without changing who "owns" the row: patient_id
-- stays the account (billing/audit stays simple), dependent_id says whose body
-- the record is actually about. NULL means it's the account holder's own
-- record, same as every row written before this migration.
--
-- Not applied to `documents` — those are identity/credential uploads
-- (license, government-id, insurance) scoped to a user's own account; a
-- dependent has no account to hold credentials for.
--
--   psql "$DATABASE_URL" -f migrations/0027_dependent_clinical_records.sql

ALTER TABLE prescriptions  ADD COLUMN IF NOT EXISTS dependent_id uuid REFERENCES dependents(id);
ALTER TABLE labs           ADD COLUMN IF NOT EXISTS dependent_id uuid REFERENCES dependents(id);
ALTER TABLE medical_notes  ADD COLUMN IF NOT EXISTS dependent_id uuid REFERENCES dependents(id);
