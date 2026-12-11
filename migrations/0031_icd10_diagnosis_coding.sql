-- ICD-10 diagnosis coding, Phases 1-2 (foundation + provider coding).
-- See docs/icd10-integration-spec.md in eko_telehealth for the full plan;
-- patient_conditions and symptom_logs (Phases 3-4) are not created here.
--
-- Three things happen here:
--   1. Reference data (icd10_codes) with a tsvector index, seeded separately
--      by scripts/seed-icd10.ts — this migration creates the shape, not the rows.
--   2. medical_notes.primary_diagnosis / secondary_diagnoses convert from
--      text/text[] to jsonb CodedDiagnosis. Existing free-text values are
--      preserved as { description } with NO code — they display normally and
--      report as uncoded. Nothing is discarded and nothing is guessed.
--   3. provider_code_favorites — the per-provider recents/pins shortlist.
--
-- Access control is enforced in route middleware (requireAuth + auditAccess),
-- consistent with every other clinical table here. No RLS policies.
--
--   psql "$DATABASE_URL" -f migrations/0031_icd10_diagnosis_coding.sql

-- ── 1. Reference data ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS icd10_codes (
  code        text PRIMARY KEY,
  description text NOT NULL,
  chapter     text,
  category    text,
  is_billable boolean NOT NULL DEFAULT true,
  synonyms    text NOT NULL DEFAULT '',
  retired_at  timestamptz
);

ALTER TABLE icd10_codes
  ADD COLUMN IF NOT EXISTS search_vector tsvector
  GENERATED ALWAYS AS (
    setweight(to_tsvector('simple', code), 'A') ||
    setweight(to_tsvector('english', description), 'B') ||
    setweight(to_tsvector('english', synonyms), 'C')
  ) STORED;

CREATE INDEX IF NOT EXISTS icd10_codes_search_idx ON icd10_codes USING gin (search_vector);
-- Prefix match on the code itself ('J06' → J06.9) needs its own index; the
-- tsvector handles whole tokens, not prefixes.
CREATE INDEX IF NOT EXISTS icd10_codes_code_prefix_idx ON icd10_codes (code text_pattern_ops);

-- ── 2. Convert existing diagnoses to jsonb ────────────────────────────────
ALTER TABLE medical_notes
  ALTER COLUMN primary_diagnosis TYPE jsonb
  USING CASE
    WHEN primary_diagnosis IS NULL OR btrim(primary_diagnosis) = '' THEN NULL
    ELSE jsonb_build_object('description', primary_diagnosis)
  END;

-- ALTER COLUMN ... TYPE ... USING can't contain a subquery (Postgres 0A000),
-- so the text[] -> jsonb rewrite happens in two steps: a plain cast, then an
-- UPDATE to fold each element into a { description } object.
ALTER TABLE medical_notes
  ALTER COLUMN secondary_diagnoses TYPE jsonb
  USING to_jsonb(secondary_diagnoses);

UPDATE medical_notes
   SET secondary_diagnoses = COALESCE(
    (SELECT jsonb_agg(jsonb_build_object('description', d))
       FROM jsonb_array_elements_text(secondary_diagnoses) AS d
      WHERE btrim(d) <> ''),
    '[]'::jsonb
  );

ALTER TABLE medical_notes ALTER COLUMN secondary_diagnoses SET DEFAULT '[]'::jsonb;

-- ── 3. Provider code favorites ─────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS provider_code_favorites (
  doctor_id    uuid NOT NULL REFERENCES doctors(id) ON DELETE CASCADE,
  code         text NOT NULL REFERENCES icd10_codes(code),
  use_count    integer NOT NULL DEFAULT 0,
  last_used_at timestamptz NOT NULL DEFAULT now(),
  pinned       boolean NOT NULL DEFAULT false,
  PRIMARY KEY (doctor_id, code)
);
CREATE INDEX IF NOT EXISTS provider_code_favorites_rank_idx
  ON provider_code_favorites (doctor_id, pinned DESC, last_used_at DESC);
