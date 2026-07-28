-- Support conversations (patient/provider ↔ platform).
--
-- Chat until now was strictly provider↔patient (Stream channels keyed by a
-- conversation row with a doctor_id), so someone with a billing or account
-- problem had nowhere to talk to US. Complaints already carried the queue,
-- the categories, the resolution lifecycle and the notifications — what they
-- lacked was a reply. This turns each complaint into a thread.
--
-- Deliberately NOT built on Stream: that would mean provisioning admin staff
-- as Stream users and adding a chat client to the Next.js console, to carry
-- low-volume text that the admin queue already surfaces. The complaint row
-- stays the source of truth and the transcript lives in our own DB.
--
-- Unread is a per-side counter rather than a read-receipt table, mirroring
-- conversations.unread which already works that way in this schema.
--
--   psql "$DATABASE_URL" -f migrations/0028_support_conversations.sql

CREATE TABLE IF NOT EXISTS support_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  complaint_id uuid NOT NULL REFERENCES complaints(id) ON DELETE CASCADE,
  author_id uuid NOT NULL REFERENCES users(id),
  -- Which side of the conversation wrote this. Stored rather than derived from
  -- the author's account type: an admin's role could change later, and the
  -- transcript must keep reading the way it did when it was written.
  author_role text NOT NULL,
  author_name text NOT NULL,
  body text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS support_messages_complaint_idx
  ON support_messages (complaint_id, created_at);

-- Sort key for both queues: a thread with a new reply floats to the top.
ALTER TABLE complaints ADD COLUMN IF NOT EXISTS last_message_at timestamptz;
ALTER TABLE complaints ADD COLUMN IF NOT EXISTS unread_for_user integer NOT NULL DEFAULT 0;
ALTER TABLE complaints ADD COLUMN IF NOT EXISTS unread_for_admin integer NOT NULL DEFAULT 0;
