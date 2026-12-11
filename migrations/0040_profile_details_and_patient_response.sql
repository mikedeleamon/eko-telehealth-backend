-- Client feedback, Dec 2026 (Phase 2).
--
-- 1. About Me: self-reported profile details on the account holder.
--    Blood type / height / weight stay on `biometrics` (they're vitals).
-- 2. Doctor-scheduled visits: the patient must explicitly accept before
--    paying, and may decline. NULL = not answered yet.
--
--   psql "$DATABASE_URL" -f migrations/0040_profile_details_and_patient_response.sql
--
-- Idempotent: safe to re-run. Run BEFORE deploying the backend that reads
-- these columns. Requires 0037 (appointments.scheduled_by_doctor) first.

ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS address text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS eye_color text;
ALTER TABLE users ADD COLUMN IF NOT EXISTS hair_color text;

ALTER TABLE appointments ADD COLUMN IF NOT EXISTS patient_response text;

-- Doctor-scheduled visits the patient already paid for were accepted by
-- paying (the old rule), so record that rather than leave them unanswered.
UPDATE appointments
SET patient_response = 'accepted'
WHERE scheduled_by_doctor = true
  AND patient_response IS NULL
  AND status NOT IN ('pending_payment', 'cancelled', 'declined');
