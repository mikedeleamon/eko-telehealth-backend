-- Anti-disintermediation filter — server-side masking of contact details in
-- chat (see src/lib/contactFilter.ts).
--
-- `text` holds what both participants actually see, already masked. The
-- unmasked original is kept separately so an admin investigating a complaint
-- can see what was really said; neither participant can reach it. Without the
-- original, moderating a dispute later is guesswork.
--
-- original_text is NULL for every message that was not redacted — we do not
-- keep a second copy of ordinary conversation.
--
--   psql "$DATABASE_URL" -f migrations/0026_message_redaction.sql

ALTER TABLE messages ADD COLUMN IF NOT EXISTS redacted boolean NOT NULL DEFAULT false;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS original_text text;
