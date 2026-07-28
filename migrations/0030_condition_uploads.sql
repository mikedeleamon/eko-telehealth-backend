-- Patient uploads of a medical condition (SOW/BRD 1.6 "Uploads").
--
-- The requirement is "patients attach pictures/documents of a medical
-- condition". What existed was two things that each covered part of it and
-- neither of them that: `documents` was a provider credential store (license,
-- certification, government ID, insurance — the app only ever reached it from
-- the provider Settings stack), and `labs.attachment_key` accepted a patient
-- file but framed it as a lab report, with a test name, specimen and reference
-- range attached to it. A photo of a rash fits neither.
--
-- Rather than a fourth clinical table, this widens `documents`, which already
-- has the R2 key plumbing, the owner scoping and the audit-log wiring. Three
-- additions:
--   category 'condition'  — no CHECK constraint exists on the column, so this
--                           is enforced in the zod schemas rather than here.
--   appointment_id        — the visit this was uploaded for, when the patient
--                           attached it at booking or from Appointment Details.
--                           Nullable: an upload can also just live on the chart.
--   description           — "itchy for 3 days, worse at night". The name field
--                           is a title; this is what the patient wants to say.
--
-- Visibility follows the existing clinical-record rule rather than a new
-- sharing model: a treating provider reads a patient's condition uploads the
-- same way they read prescriptions and labs, through
-- GET /practice/patients/:patientId/documents, and every read is audit-logged.
-- Credential categories are NOT exposed on that route — a doctor has no reason
-- to see a patient's insurance card scan, and the patient's own uploads of
-- their government ID were never meant for another user's eyes.
--
--   psql "$DATABASE_URL" -f migrations/0030_condition_uploads.sql

ALTER TABLE documents ADD COLUMN IF NOT EXISTS appointment_id uuid REFERENCES appointments(id) ON DELETE SET NULL;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS description text;

-- The provider-facing read filters on (user, category) and the patient's own
-- health view filters on category alone; both go through this.
CREATE INDEX IF NOT EXISTS documents_user_category_idx ON documents (user_id, category);
CREATE INDEX IF NOT EXISTS documents_appointment_idx ON documents (appointment_id);
