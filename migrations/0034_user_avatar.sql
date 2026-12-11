-- Self-service profile photo for any account (patient or provider) — the
-- "coming soon" avatar tap on EditProfileScreen becomes real. Mirrors
-- users.gov_id_key: an R2 object key, resolved to a URL at read time (see
-- avatarUrl in routes/auth.ts), not a full URL stored in the column.
--
-- For a Doctor/Provider account this is kept in sync onto doctors.avatar at
-- write time (PATCH /auth/me) — that's the column patients actually see when
-- browsing/searching, so there's deliberately no second, separate "provider
-- photo" upload flow to keep consistent by hand.
--
--   psql "$DATABASE_URL" -f migrations/0034_user_avatar.sql

ALTER TABLE users ADD COLUMN IF NOT EXISTS avatar text;
