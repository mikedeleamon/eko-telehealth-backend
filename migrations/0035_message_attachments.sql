-- Chat attachments — the "coming soon" paperclip on ChatScreen becomes real.
-- Stream itself stores and serves the file (its own CDN); these columns are
-- our server-owned transcript copy, populated from the message.new webhook's
-- `message.attachments[0]`, same reasoning as why `text` is persisted at all
-- (universal EMR + moderation, see the POST /webhooks/stream doc comment).
-- One flat set of columns, not a child table: this client only ever sends a
-- single attachment per message, even though Stream's own schema allows many.
--
--   psql "$DATABASE_URL" -f migrations/0035_message_attachments.sql

ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_url text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_name text;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS attachment_type text;

ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_attachment_type_check;
ALTER TABLE messages ADD CONSTRAINT messages_attachment_type_check
  CHECK (attachment_type IS NULL OR attachment_type IN ('image', 'file'));
