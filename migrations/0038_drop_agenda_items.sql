-- Drop the legacy doctor agenda table. "My Day" now reads real practice
-- appointments (GET /practice/appointments), and GET /practice/agenda was
-- removed, so nothing reads or writes agenda_items any more.
--
--   psql "$DATABASE_URL" -f migrations/0038_drop_agenda_items.sql
--
-- Idempotent — safe to re-run. Run AFTER the backend deploy that removes
-- the route, so no running instance still queries the table.

DROP TABLE IF EXISTS agenda_items;
