-- Read-only: reports which migrations in migrations/ look applied.
-- Nothing records applied migrations, so this checks one object each
-- migration creates (a table, column, or CHECK constraint value).
--
-- Run it in the Supabase SQL editor, or:
--   psql "$DATABASE_URL" -f scripts/check-migrations.sql
--
-- Any row with applied = false needs its migration run:
--   psql "$DATABASE_URL" -f migrations/<file>.sql
-- (every migration is written to be safe to run twice).
--
-- Caveat: if the database was built with `npm run db:push`, tables and
-- columns can exist without the migration's CHECK constraints or seed rows.
-- When unsure, re-running the migration does no harm.
--
-- When you add a migration, add a row here.
--
-- Order matters: run missing migrations in number order (0040 needs 0037).
-- Exception: 0038 drops agenda_items, which the backend deployed before the
-- scheduler work still reads. Run 0038 only AFTER deploying the new backend.

WITH col(t, c) AS (
  SELECT table_name, column_name FROM information_schema.columns
  WHERE table_schema = 'public'
),
con(name, def) AS (
  SELECT conname, pg_get_constraintdef(oid) FROM pg_constraint
)
SELECT migration, applied FROM (VALUES
  ('0001_rename_role_to_account_type',            EXISTS (SELECT 1 FROM col WHERE t='users' AND c='account_type')),
  ('0002_seven_feature_batch',                    EXISTS (SELECT 1 FROM col WHERE t='roster_patients' AND c='user_id')),
  ('0003_pricing_and_earnings',                   to_regclass('public.platform_settings') IS NOT NULL),
  ('0004_promo_codes',                            to_regclass('public.promo_codes') IS NOT NULL),
  ('0005_in_home_certification',                  EXISTS (SELECT 1 FROM col WHERE t='doctors' AND c='can_provide_in_home')),
  ('0006_spoken_languages',                       EXISTS (SELECT 1 FROM col WHERE t='doctors' AND c='spoken_languages')),
  ('0007_complaints',                             to_regclass('public.complaints') IS NOT NULL),
  ('0008_currencies',                             to_regclass('public.currencies') IS NOT NULL),
  ('0009_content_blocks',                         to_regclass('public.content_blocks') IS NOT NULL),
  ('0010_two_factor_auth',                        EXISTS (SELECT 1 FROM col WHERE t='users' AND c='two_factor_enabled')),
  ('0011_audit_log',                              to_regclass('public.audit_log') IS NOT NULL),
  ('0012_review_dimensions',                      EXISTS (SELECT 1 FROM col WHERE t='reviews' AND c='communication_rating')),
  ('0013_doctor_availability_and_start_at',       to_regclass('public.doctor_availability') IS NOT NULL),
  ('0014_appointment_status_checked_in_no_show',  EXISTS (SELECT 1 FROM con WHERE name='appointments_status_check' AND def LIKE '%no_show%')),
  ('0015_provider_account_type',                  EXISTS (SELECT 1 FROM con WHERE name='complaints_account_type_check' AND def LIKE '%Provider%')),
  ('0016_provider_application_documents',         EXISTS (SELECT 1 FROM col WHERE t='provider_applications' AND c='documents')),
  ('0017_doctor_provider_type',                   EXISTS (SELECT 1 FROM col WHERE t='doctors' AND c='provider_type')),
  ('0018_pharmacy_directory',                     to_regclass('public.pharmacies') IS NOT NULL),
  ('0019_phone_verification',                     EXISTS (SELECT 1 FROM col WHERE t='users' AND c='phone_verified')),
  ('0020_gov_id_verification',                    EXISTS (SELECT 1 FROM col WHERE t='users' AND c='gov_id_status')),
  ('0021_biometrics',                             to_regclass('public.biometrics') IS NOT NULL),
  ('0022_peer_review',                            EXISTS (SELECT 1 FROM col WHERE t='appointments' AND c='is_peer_review')),
  ('0023_case_conference',                        EXISTS (SELECT 1 FROM col WHERE t='appointments' AND c='is_case_conference')),
  ('0024_provider_payouts',                       to_regclass('public.payouts') IS NOT NULL),
  ('0025_prescription_fulfillment',               EXISTS (SELECT 1 FROM col WHERE t='prescriptions' AND c='fulfillment_status')),
  ('0026_message_redaction',                      EXISTS (SELECT 1 FROM col WHERE t='messages' AND c='redacted')),
  ('0027_dependent_clinical_records',             EXISTS (SELECT 1 FROM col WHERE t='medical_notes' AND c='dependent_id')),
  ('0028_support_conversations',                  to_regclass('public.support_messages') IS NOT NULL),
  ('0029_call_invites',                           to_regclass('public.call_invites') IS NOT NULL),
  ('0030_condition_uploads',                      EXISTS (SELECT 1 FROM col WHERE t='documents' AND c='appointment_id')),
  ('0031_icd10_diagnosis_coding',                 to_regclass('public.provider_code_favorites') IS NOT NULL),
  ('0032_patient_conditions',                     to_regclass('public.patient_conditions') IS NOT NULL),
  ('0033_symptom_logs',                           to_regclass('public.symptom_logs') IS NOT NULL),
  ('0034_user_avatar',                            EXISTS (SELECT 1 FROM col WHERE t='users' AND c='avatar')),
  ('0035_message_attachments',                    EXISTS (SELECT 1 FROM col WHERE t='messages' AND c='attachment_url')),
  ('0036_doctor_stats',                           EXISTS (SELECT 1 FROM col WHERE t='doctors' AND c='years_experience')),
  ('0037_scheduler_time_off',                     to_regclass('public.doctor_time_off') IS NOT NULL),
  ('0038_drop_agenda_items',                      to_regclass('public.agenda_items') IS NULL),
  ('0039_pharmacy_phone_email',                   EXISTS (SELECT 1 FROM col WHERE t='pharmacy_preferences' AND c='email')),
  ('0040_profile_details_and_patient_response',   EXISTS (SELECT 1 FROM col WHERE t='appointments' AND c='patient_response')),
  ('0041_doctor_flow_phase3',                     to_regclass('public.patient_blocks') IS NOT NULL
                                                  AND EXISTS (SELECT 1 FROM con WHERE name='audit_log_resource_type_check' AND def LIKE '%patient_block%')),
  ('0042_admin_catalogs_announcements_qa',        to_regclass('public.qa_reviews') IS NOT NULL
                                                  AND EXISTS (SELECT 1 FROM col WHERE t='notifications' AND c='read_at'))
) AS m(migration, applied)
ORDER BY migration;
