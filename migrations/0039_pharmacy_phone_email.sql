-- Pharmacies are reached by phone and email, not fax (client feedback, Dec 2026).
-- Adds phone/email to the directory and to patients' preferred-pharmacy rows.
-- The old `fax` columns stay (no data dropped); the app no longer writes them.
-- Every "fax" value so far was validated as a phone number (and approved
-- pharmacy applications already stored the applicant's phone there), so it is
-- copied into `phone`.
--
--   psql "$DATABASE_URL" -f migrations/0039_pharmacy_phone_email.sql
--
-- Idempotent: safe to re-run. Run BEFORE deploying the backend that reads
-- these columns.

ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS phone text NOT NULL DEFAULT '';
ALTER TABLE pharmacies ADD COLUMN IF NOT EXISTS email text;
UPDATE pharmacies SET phone = fax WHERE phone = '' AND fax <> '';

ALTER TABLE pharmacy_preferences ADD COLUMN IF NOT EXISTS phone text;
ALTER TABLE pharmacy_preferences ADD COLUMN IF NOT EXISTS email text;
UPDATE pharmacy_preferences SET phone = fax WHERE phone IS NULL AND fax IS NOT NULL AND fax <> '';
