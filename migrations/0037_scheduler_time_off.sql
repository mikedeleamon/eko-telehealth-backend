-- Scheduler: date-specific blocked time, per-appointment duration, and
-- doctor-scheduled visits (client feedback, Oct 2026).
--
--   psql "$DATABASE_URL" -f migrations/0037_scheduler_time_off.sql
--
-- Idempotent — safe to re-run.

-- "Block out availability": a vacation, conference or long lunch on specific
-- dates, layered over the recurring weekly hours in doctor_availability.
-- getAvailableSlots subtracts any overlapping row. Existing appointments
-- inside a new block are deliberately left alone (some are paid, and there is
-- no refund / doctor-cancel path yet) — the API reports them as conflicts.
CREATE TABLE IF NOT EXISTS doctor_time_off (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  doctor_id uuid NOT NULL REFERENCES doctors(id),
  start_at timestamptz NOT NULL,
  end_at timestamptz NOT NULL,
  all_day boolean NOT NULL DEFAULT false,
  reason text,
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE doctor_time_off DROP CONSTRAINT IF EXISTS doctor_time_off_range_check;
ALTER TABLE doctor_time_off ADD CONSTRAINT doctor_time_off_range_check CHECK (end_at > start_at);

CREATE INDEX IF NOT EXISTS doctor_time_off_doctor_start_idx
  ON doctor_time_off (doctor_id, start_at);

-- How long a visit holds the doctor's time. NULL for rows booked before this
-- column existed: slot math falls back to the generating block's slot length,
-- which is exactly what those bookings occupied. No backfill needed.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS duration_minutes integer;
ALTER TABLE appointments DROP CONSTRAINT IF EXISTS appointments_duration_minutes_check;
ALTER TABLE appointments ADD CONSTRAINT appointments_duration_minutes_check
  CHECK (duration_minutes IS NULL OR duration_minutes > 0);

-- Booked by the doctor for the patient (POST /practice/appointments) rather
-- than requested by the patient. DEFAULT false is the correct value for every
-- existing row — none of them were doctor-scheduled, since that path is new.
ALTER TABLE appointments ADD COLUMN IF NOT EXISTS scheduled_by_doctor boolean NOT NULL DEFAULT false;
