-- Real profile stats for DoctorOverviewScreen's "X patients" / "Y years
-- experience" cards — these were hardcoded client-side placeholders (10K /
-- 3 Years) shown identically for every provider. Self-reported and
-- admin-editable, same additive spirit as canProvideInHome; not a computed
-- count, since there is no ledger "patients treated" could be derived from.
--
--   psql "$DATABASE_URL" -f migrations/0036_doctor_stats.sql

ALTER TABLE doctors ADD COLUMN IF NOT EXISTS patient_count integer NOT NULL DEFAULT 0;
ALTER TABLE doctors ADD COLUMN IF NOT EXISTS years_experience integer NOT NULL DEFAULT 0;
