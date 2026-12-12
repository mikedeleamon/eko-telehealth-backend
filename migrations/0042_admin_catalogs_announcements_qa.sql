-- Client feedback, Dec 2026 (Phase 4: admin console + backend).
--
-- 1. Announcements (A2): admin-written "What's new" / health tips, fanned out
--    as in-app notifications. Notifications gain read + dismissed state so
--    the app can show an unread badge and let people clear them.
-- 2. Insurance providers (A3): the Insurance dropdown's list moves from the
--    app's code into the database so admins can manage it.
-- 3. Patient copy (A4): a prescription can be given to the patient to take
--    to any pharmacy, instead of sent to a participating one.
-- 4. QA reviews (A5): a QA doctor reviews finished visits and either signs
--    them off or flags them back to the treating doctor. Admin-only.
--
--   psql "$DATABASE_URL" -f migrations/0042_admin_catalogs_announcements_qa.sql
--
-- Idempotent: safe to re-run. Run BEFORE deploying the backend that reads
-- these columns and tables.

-- ── Announcements ─────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS announcements (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title text NOT NULL,
  body text NOT NULL,
  audience text NOT NULL DEFAULT 'all',
  created_by_user_id uuid REFERENCES users(id),
  recipient_count integer NOT NULL DEFAULT 0,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE announcements DROP CONSTRAINT IF EXISTS announcements_audience_check;
ALTER TABLE announcements ADD CONSTRAINT announcements_audience_check
  CHECK (audience IN ('all', 'patients', 'doctors'));

-- Everything sent before read tracking existed counts as read, so nobody
-- opens the app to a badge for months-old reminders. Done only when the
-- column is first added, so re-running never clears real unread state.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = 'notifications' AND column_name = 'read_at'
  ) THEN
    ALTER TABLE notifications ADD COLUMN read_at timestamptz;
    UPDATE notifications SET read_at = created_at;
  END IF;
END $$;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS dismissed_at timestamptz;
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS announcement_id uuid
  REFERENCES announcements(id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS notifications_user_created_idx ON notifications (user_id, created_at DESC);

-- ── Insurance providers ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS insurance_providers (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS insurance_providers_name_uniq ON insurance_providers (lower(name));

-- The list the app shipped with (constants/index.ts INSURANCE_PROVIDER_OPTIONS).
INSERT INTO insurance_providers (name) VALUES
  ('AXA Mansard'), ('Hygeia HMO'), ('Reliance HMO'), ('Avon HMO'), ('Leadway Health'),
  ('Total Health Trust'), ('NHIS'), ('Blue Cross Blue Shield'), ('Aetna'), ('Cigna')
ON CONFLICT DO NOTHING;

-- ── Prescriptions: patient copy ───────────────────────────────────────────
ALTER TABLE prescriptions ADD COLUMN IF NOT EXISTS patient_copy_sent_at timestamptz;

-- ── QA reviews ────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS qa_reviews (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  reviewer_user_id uuid REFERENCES users(id),
  reviewer_name text NOT NULL,
  outcome text NOT NULL,
  comment text,
  created_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE qa_reviews DROP CONSTRAINT IF EXISTS qa_reviews_outcome_check;
ALTER TABLE qa_reviews ADD CONSTRAINT qa_reviews_outcome_check CHECK (outcome IN ('ok', 'flagged'));
CREATE INDEX IF NOT EXISTS qa_reviews_appointment_idx ON qa_reviews (appointment_id, created_at DESC);
