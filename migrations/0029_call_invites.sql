-- Conference: a third party joining a visit (patient-feedback item 10, BRD 1.2).
--
-- Until now a visit room had exactly two possible occupants — the patient who
-- booked it and the user account behind the treating provider — and
-- POST /calls/token derived that pair straight from the appointment row.
-- A guardian who wanted to sit in on their parent's consultation, or a
-- colleague the doctor wanted a second look from, had no way in at all.
--
-- The locked product decision (2026-07-27): a guest joins the SAME paid
-- encounter and is not billed. One visit, one fee, regardless of headcount.
-- Paid multi-party consultations already exist as their own products and are
-- untouched by this — appointments.is_case_conference (a proxy buying time to
-- discuss a dependent) and is_peer_review (a paid second opinion). This is the
-- ad-hoc "get my daughter on the call" case, which is not a separate purchase.
--
-- Two gates, deliberately both required:
--   1. invited  — a party to the visit names a specific existing account.
--      There is no shareable link or code: a URL that admits its bearer is a
--      PHI leak waiting to be forwarded, and an anonymous joiner cannot be
--      attributed in the audit log.
--   2. admitted — the guest asks to come in (knocked_at) and the OTHER party
--      lets them (admitted_at). An invite alone is not entry, so a patient
--      cannot drop an observer into a consultation the doctor never agreed
--      to, and vice versa.
--
-- Status is stored, not derived from the timestamps, so a revoked invite stays
-- revoked even though knocked_at/admitted_at may already be set.
--
--   psql "$DATABASE_URL" -f migrations/0029_call_invites.sql

CREATE TABLE IF NOT EXISTS call_invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  appointment_id uuid NOT NULL REFERENCES appointments(id) ON DELETE CASCADE,
  -- The party to the visit who issued this invite. Kept for the audit trail:
  -- "who let this person into the room" must survive the call ending.
  invited_by uuid NOT NULL REFERENCES users(id),
  invitee_id uuid NOT NULL REFERENCES users(id),
  -- invited → knocking → admitted, or revoked/declined at any point.
  status text NOT NULL DEFAULT 'invited',
  -- When the guest asked to be let in, and when the other party allowed it.
  knocked_at timestamptz,
  admitted_at timestamptz,
  admitted_by uuid REFERENCES users(id),
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS call_invites_appointment_idx ON call_invites (appointment_id);
CREATE INDEX IF NOT EXISTS call_invites_invitee_idx ON call_invites (invitee_id, status);

-- One live invite per person per visit. Re-inviting someone reuses the row
-- rather than stacking duplicates the admit prompt would show twice.
CREATE UNIQUE INDEX IF NOT EXISTS call_invites_unique_active
  ON call_invites (appointment_id, invitee_id);
