/**
 * Database schema (Drizzle ORM → Supabase Postgres).
 *
 * Columns intentionally keep the display-ready strings the client contracts
 * expect (fee "₦15,000", date "Mon, Jun 29, 2026") alongside real foreign
 * keys, so the mobile app and admin console work unchanged. Run
 * `npm run db:push` to apply this to your Supabase database.
 */
import { boolean, doublePrecision, integer, jsonb, pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';

/** An append-only addendum stored in medical_notes.amendments (jsonb array). */
export interface NoteAmendment {
  id: string;
  text: string;
  authorId: string;
  authorName: string;
  createdAt: string;
}

/** Terminology a coded value came from. Only ICD-10-CM ships in v1. */
export type CodeSystem = 'icd10cm';

/**
 * A diagnosis as recorded on a clinical record — mirrors the client's
 * CodedDiagnosis (src/api/types.ts). `description` is copied at write time
 * from icd10_codes and must never change when the reference table is later
 * revised (see icd10Codes doc comment). `code` is optional: a diagnosis can
 * be finalized uncoded.
 */
export interface CodedDiagnosis {
  code?: string;
  description: string;
  label?: string;
  codeSystem?: CodeSystem;
  status?: 'confirmed' | 'provisional' | 'ruled_out';
}

export const users = pgTable('users', {
  id: uuid('id').defaultRandom().primaryKey(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name').notNull(),
  email: text('email').notNull().unique(),
  // Normalized MSISDN (e.g. 2348012345678) — see normalizeMsisdn in
  // services/sms.ts. Stored normalized so SMS password reset resolves the
  // account however the number was typed. Nullable: seeded and admin accounts
  // predate phone capture and reset by email instead.
  phone: text('phone').unique(),
  passwordHash: text('password_hash').notNull(),
  /**
   * The account's permission type. Resolved from this column at login; the
   * client never sends it. Admins sign in through the admin console only.
   *
   * 'Provider' is the generic bucket for every non-Doctor provider type
   * (Therapist, Nurse, Pharmacy, ...) — the SPECIFIC domain type lives on
   * `providerApplications.type` and, once approved, the entity created for
   * it (e.g. `doctors.providerType`). This enum deliberately does NOT grow
   * one value per provider type — 'Doctor' is kept only as a legacy alias
   * for accounts created before this existed; new provider signups all use
   * 'Provider'. See lib/providerAccess.ts's isProviderAccountType().
   */
  accountType: text('account_type').$type<'Patient' | 'Doctor' | 'Provider' | 'Admin'>().notNull().default('Patient'),
  status: text('status').$type<'active' | 'suspended'>().notNull().default('active'),
  // True for every row by construction: accounts are only created by
  // /auth/verify promoting a pending_signups row, so a user cannot exist
  // without a verified email. Kept as an explicit record of that.
  emailVerified: boolean('email_verified').notNull().default(false),
  /**
   * Set by /auth/verify (sms channel) once the account holder's phone number
   * has been OTP-checked. Defaults true — safe for accounts created outside
   * the self-service signup flow (seeds, legacy rows, any future admin-
   * created account) that never needed the OTP gate. The ONE place that
   * actually needs the unverified starting state is promotePendingSignup
   * (routes/auth.ts), which explicitly overrides this to false for every
   * fresh signup, kicking off the mandatory post-signup phone-verify step.
   */
  phoneVerified: boolean('phone_verified').notNull().default(true),
  /**
   * Government-ID verification (SOW 1.9 — previously only enforced for
   * providers via provider_applications.checkGovId; patients had no
   * equivalent). Self-service submit (PUT /me/gov-id), admin-reviewed
   * (PATCH /admin/users/:id/gov-id) — not a booking gate, purely a trust
   * signal, same additive spirit as canProvideInHome/pharmacies.active.
   * 'none' until a document is submitted.
   */
  govIdStatus: text('gov_id_status').$type<'none' | 'pending' | 'verified' | 'rejected'>().notNull().default('none'),
  govIdKey: text('gov_id_key'),
  govIdFileName: text('gov_id_file_name'),
  /**
   * R2 object key for this account holder's own profile photo (self-service,
   * PATCH /auth/me), resolved to a URL the same way govIdKey is (see
   * govIdUrl in routes/auth.ts). For a Doctor/Provider account this is kept
   * in sync onto `doctors.avatar` at write time — that column is what
   * patients actually see when browsing, so there is deliberately no
   * separate "provider avatar" upload flow to keep in sync by hand.
   */
  avatar: text('avatar'),
  joinedAt: timestamp('joined_at', { withTimezone: true }).defaultNow().notNull(),
  /**
   * Languages this account holder speaks (task 2.5) — personal, editable
   * anytime from EditProfileScreen (PATCH /auth/me). Distinct from the app's
   * own display language (i18n, store/localeStore.ts) — this is about who
   * they can communicate with, not which language the UI renders in.
   */
  spokenLanguages: jsonb('spoken_languages').$type<string[]>().notNull().default([]),
  /**
   * Display currency preference (task 2.4) — NGN converted to this for
   * browsing/checkout preview only. The platform's canonical pricing and
   * settlement currency is always NGN (see lib/pricing.ts); this never
   * changes what's actually charged, only what a patient sees it as.
   */
  preferredCurrency: text('preferred_currency').notNull().default('NGN'),
  /**
   * Login 2FA opt-in. When true, /auth/login sends an email code and returns
   * a challenge instead of a session — /auth/login/verify-2fa completes it.
   * Reuses the same verificationCodes/issueCode/checkCode machinery signup
   * and password reset already use.
   */
  twoFactorEnabled: boolean('two_factor_enabled').notNull().default(false),
  /**
   * Self-reported "About Me" details (client feedback, Dec 2026), editable
   * from the patient's profile via PATCH /auth/me. Free text; dateOfBirth is
   * DD-MM-YYYY, the same convention dependents.dob uses. Blood type, height
   * and weight are NOT here — they're vitals, kept on `biometrics`.
   */
  dateOfBirth: text('date_of_birth'),
  address: text('address'),
  eyeColor: text('eye_color'),
  hairColor: text('hair_color'),
});

export const doctors = pgTable('doctors', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').references(() => users.id),
  name: text('name').notNull(),
  specialty: text('specialty').notNull(),
  category: text('category').notNull(),
  rating: doublePrecision('rating').notNull().default(0),
  reviews: integer('reviews').notNull().default(0),
  location: text('location').notNull(),
  fee: text('fee').notNull(),
  available: boolean('available').notNull().default(true),
  nextAvailable: text('next_available').notNull().default(''),
  avatar: text('avatar'),
  /**
   * Admin-managed privilege (task 2.3) — a provider can only be booked for a
   * Home Visit once this is on. Defaults false: in-home care is an
   * explicitly granted privilege, not something every approved provider gets
   * automatically. Enforced server-side in routes/appointments.ts, not just
   * hidden client-side.
   */
  canProvideInHome: boolean('can_provide_in_home').notNull().default(false),
  /**
   * Languages this provider consults in (task 2.5) — what FilterScreen's
   * language chips actually search against. Captured once at application
   * (providerApplications.spokenLanguages) and carried onto this row on
   * approval. Since Dec 2026 the provider can also edit this and `specialty`
   * from Edit Profile (PATCH /auth/me keeps this row in step); fee and
   * location stay admin-managed.
   */
  spokenLanguages: jsonb('spoken_languages').$type<string[]>().notNull().default([]),
  /**
   * Batch 3 Phase 2 — which appointment-based provider this row actually is.
   * Everything else about this table (availability, appointments, earnings,
   * chat, discovery) is shared as-is across all three; only clinical-
   * authoring capability (prescribe/order labs/author notes) forks on this,
   * via lib/providerCapabilities.ts. Pharmacy/Lab/Clinic never land here —
   * they're fulfillment/location entities, not appointment-based (see the
   * Batch 3 scoping memo's 3-way domain split).
   */
  providerType: text('provider_type').$type<'Doctor' | 'Nurse' | 'Therapist'>().notNull().default('Doctor'),
  /**
   * Profile stats shown on DoctorOverviewScreen ("X patients", "Y years
   * experience") — previously hardcoded client-side placeholders (10K / 3
   * Years) for every provider regardless of who they actually were.
   * Self-reported at application time, admin-editable afterward via the same
   * narrow PATCH /admin/doctors/:id this table's other admin-managed fields
   * (canProvideInHome) already use — not a computed/derived count, since
   * "patients treated" has no real ledger to derive it from.
   */
  patientCount: integer('patient_count').notNull().default(0),
  yearsExperience: integer('years_experience').notNull().default(0),
});

/**
 * A doctor's recurring weekly working hours (task: scheduling foundation).
 * Multiple rows per weekday are allowed (e.g. 9-12 and 2-6 for a split
 * shift) — there's deliberately no unique constraint on (doctorId, weekday).
 * Minutes are plain integers (minutes since midnight, Africa/Lagos local —
 * see lib/timezone.ts) rather than a Postgres `time` column: the whole
 * platform is hardcoded to one timezone, so slot generation is pure
 * arithmetic and doesn't need a temporal column type.
 */
export const doctorAvailability = pgTable('doctor_availability', {
  id: uuid('id').defaultRandom().primaryKey(),
  doctorId: uuid('doctor_id')
    .references(() => doctors.id)
    .notNull(),
  /** 0 = Sunday, matching JS Date.getDay(). */
  weekday: integer('weekday').notNull(),
  startMinute: integer('start_minute').notNull(),
  endMinute: integer('end_minute').notNull(),
  slotMinutes: integer('slot_minutes').notNull().default(60),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Date-specific blocked time ("block out availability") — the exception layer
 * on top of the recurring weekly hours above. A vacation, a conference, a
 * long lunch: getAvailableSlots subtracts any overlapping row, so nobody can
 * book into it.
 *
 * Stored as a real [startAt, endAt) instant range rather than date + minutes,
 * so a multi-day block is one row and overlap is a plain range comparison.
 * `allDay` only records how the doctor entered it (whole Lagos days vs a time
 * window), for display — the range is the source of truth either way.
 *
 * Blocking never touches appointments already booked inside the window: some
 * are paid, and there's no refund or doctor-side cancellation path yet. The
 * create route reports them back as conflicts instead.
 */
export const doctorTimeOff = pgTable('doctor_time_off', {
  id: uuid('id').defaultRandom().primaryKey(),
  doctorId: uuid('doctor_id')
    .references(() => doctors.id)
    .notNull(),
  startAt: timestamp('start_at', { withTimezone: true }).notNull(),
  endAt: timestamp('end_at', { withTimezone: true }).notNull(),
  allDay: boolean('all_day').notNull().default(false),
  /** Optional, doctor-facing only ("Vacation", "Conference") — never shown to patients. */
  reason: text('reason'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const appointments = pgTable('appointments', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .references(() => users.id)
    .notNull(),
  doctorId: uuid('doctor_id').references(() => doctors.id),
  doctorName: text('doctor_name').notNull(),
  specialty: text('specialty').notNull(),
  /**
   * Display-ready strings, server-computed from `startAt` below — kept so
   * every existing screen that renders `appointment.date`/`.time` as text
   * works unchanged. NULL `startAt` (legacy/seeded rows, or the pre-slot-model
   * era) means these were the client-supplied free text instead.
   */
  date: text('date').notNull(),
  time: text('time').notNull(),
  /**
   * Real source of truth for the visit's start (task: scheduling foundation).
   * Nullable — legacy rows booked before this shipped have no reliable way to
   * backfill it (the old `time` format, e.g. '01-02:00', has no AM/PM) and are
   * simply excluded from slot-collision checks. Every new booking sets this.
   */
  startAt: timestamp('start_at', { withTimezone: true }),
  /**
   * How long the visit holds the doctor's time, from `startAt`. Set at booking
   * from the availability block the slot came from (a doctor-scheduled visit
   * may span several consecutive slots). Nullable for rows booked before this
   * existed — slot math falls back to the generating block's slot length.
   */
  durationMinutes: integer('duration_minutes'),
  type: text('type').$type<'Video Visit' | 'Clinic Visit' | 'Home Visit'>().notNull(),
  /**
   * The doctor booked this for the patient (POST /practice/appointments)
   * rather than the patient requesting it. Such a visit skips approval and
   * starts at 'pending_payment' — the patient paying is what confirms it.
   */
  scheduledByDoctor: boolean('scheduled_by_doctor').notNull().default(false),
  /**
   * The patient's answer to a doctor-scheduled visit (client feedback, Dec
   * 2026): they must explicitly accept before paying, and may decline. NULL
   * means not answered yet — and is the only value a patient-requested visit
   * ever has, since asking for it already was the acceptance.
   */
  patientResponse: text('patient_response').$type<'accepted' | 'declined'>(),
  /**
   * Booking lifecycle:
   *   pending_approval → the doctor has not accepted yet (initial state)
   *   pending_payment  → accepted (or doctor-scheduled); awaiting the patient's payment
   *   upcoming         → paid + confirmed (set only by a verified payment webhook)
   *   checked_in       → the patient marked themselves present/ready ahead of the visit
   *   declined         → the doctor rejected the request, or the patient
   *                      declined a doctor-scheduled visit (patientResponse)
   *   cancelled        → the patient cancelled
   *   no_show          → the doctor marked the patient as not attending
   *   past             → the visit happened
   */
  status: text('status')
    .$type<
      | 'pending_approval'
      | 'pending_payment'
      | 'upcoming'
      | 'checked_in'
      | 'declined'
      | 'cancelled'
      | 'no_show'
      | 'past'
    >()
    .notNull()
    .default('pending_approval'),
  reason: text('reason'),
  /**
   * A paid 2nd-opinion request (BRD 1.4 "Peer Reviews") rather than an
   * ordinary visit — same booking/payment/appointment machinery end to end,
   * just flagged so the UI can frame it differently. `reason` carries what
   * the patient wants reviewed (there's no structured link to a prior
   * diagnosis record — patients have no browsable view of their own EMR
   * today, so free text is what's actually usable here).
   */
  isPeerReview: boolean('is_peer_review').notNull().default(false),
  /**
   * A proxy's paid case-conference request (BRD 1.2 "Proxies") to discuss a
   * dependent's overall treatment with one of their treating doctors —
   * always booked with `dependentId` set. Same booking pipeline as any
   * other visit, just flagged for framing, exactly like isPeerReview above.
   */
  isCaseConference: boolean('is_case_conference').notNull().default(false),
  /** Set when booking on behalf of a dependent (proxy access). */
  dependentId: uuid('dependent_id'),
  fee: text('fee'),
  /** Why the doctor declined — shown to the patient. */
  declineReason: text('decline_reason'),
  /** When the doctor accepted; starts the payment window. */
  acceptedAt: timestamp('accepted_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const conversations = pgTable('conversations', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id')
    .references(() => users.id)
    .notNull(),
  doctorId: uuid('doctor_id')
    .references(() => doctors.id)
    .notNull(),
  lastMessage: text('last_message').notNull().default(''),
  unread: integer('unread').notNull().default(0),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

export const messages = pgTable('messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  conversationId: uuid('conversation_id')
    .references(() => conversations.id)
    .notNull(),
  senderId: uuid('sender_id')
    .references(() => users.id)
    .notNull(),
  text: text('text').notNull(),
  /**
   * Stream's own message id. Stream ids are arbitrary strings, so they cannot
   * live in the uuid PK above — the webhook used to write them there and every
   * insert threw. Unique so webhook retries dedupe on it instead.
   */
  streamId: text('stream_id').unique(),
  /**
   * The anti-disintermediation filter masked contact details out of `text`
   * (src/lib/contactFilter.ts). We redact on the message.new webhook and then
   * overwrite the message in Stream, so there is a brief window in which the
   * recipient's client still shows the original.
   */
  redacted: boolean('redacted').notNull().default(false),
  /**
   * The unmasked original, kept ONLY when redacted — so an admin investigating
   * a complaint can see what was actually said. Never served to either
   * participant.
   */
  originalText: text('original_text'),
  /**
   * A single image/file attachment (Stream supports multiple per message; we
   * only ever send one from this client, so one flat set of columns is
   * enough — no need for a child table). Populated from the Stream webhook's
   * `message.attachments[0]`. All null for a text-only message.
   */
  attachmentUrl: text('attachment_url'),
  attachmentName: text('attachment_name'),
  attachmentType: text('attachment_type').$type<'image' | 'file'>(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export const notifications = pgTable('notifications', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  /** Null = unread. Drives the app's bell badge. */
  readAt: timestamp('read_at', { withTimezone: true }),
  /** Set when the user clears it; hidden from GET /notifications after. */
  dismissedAt: timestamp('dismissed_at', { withTimezone: true }),
  /** Set when this row is one recipient's copy of an admin announcement. */
  announcementId: uuid('announcement_id').references(() => announcements.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Admin-written "What's new" / health tip (client feedback Dec 2026, A2).
 * Publishing fans out one `notifications` row per recipient; this row is the
 * record of what was sent, to whom, and how many people got it.
 */
export const announcements = pgTable('announcements', {
  id: uuid('id').defaultRandom().primaryKey(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  audience: text('audience').$type<'all' | 'patients' | 'doctors'>().notNull().default('all'),
  createdByUserId: uuid('created_by_user_id').references(() => users.id),
  recipientCount: integer('recipient_count').notNull().default(0),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** Doctor-side patient roster (GET /practice/patients). */
export const rosterPatients = pgTable('roster_patients', {
  id: uuid('id').defaultRandom().primaryKey(),
  doctorId: uuid('doctor_id')
    .references(() => doctors.id)
    .notNull(),
  name: text('name').notNull(),
  age: integer('age').notNull(),
  gender: text('gender').notNull(),
  condition: text('condition').notNull(),
  lastVisit: text('last_visit').notNull(),
  /**
   * The real account this roster entry belongs to, when the patient has one.
   * Nullable — many roster entries are walk-ins or demo-only names with no
   * app account. When set, doctor-authored records (prescriptions, labs,
   * medical notes) are stored against THIS id instead of the roster row's own
   * id, so they surface in the patient's own self-view (/me/*). See
   * resolvePatientId in routes/practice.ts.
   */
  userId: uuid('user_id').references(() => users.id),
});

export const payments = pgTable('payments', {
  id: uuid('id').defaultRandom().primaryKey(),
  appointmentId: uuid('appointment_id').references(() => appointments.id),
  provider: text('provider').$type<'flutterwave' | 'paypal'>().notNull(),
  // doublePrecision (not integer) so PayPal amounts can carry cents (e.g. 9.38).
  // What was actually charged at the gateway — patientTotal in NGN for
  // Flutterwave, or its USD conversion for PayPal. See the breakdown columns
  // below for the canonical-NGN fee split amount/currency is derived from.
  amount: doublePrecision('amount').notNull(),
  currency: text('currency').notNull().default('NGN'),
  checkoutRef: text('checkout_ref').notNull().default(''),
  status: text('status').$type<'pending' | 'succeeded' | 'failed'>().notNull().default('pending'),
  /**
   * Fee breakdown, in canonical NGN (see lib/pricing.ts computeFeeBreakdown),
   * independent of amount/currency above. Nullable: rows created before the
   * pricing engine (migrations/0003_pricing_and_earnings.sql) predate the
   * split — that migration backfills them (amount as consultationFee,
   * nothing withheld) instead of leaving them null.
   */
  consultationFee: doublePrecision('consultation_fee'),
  serviceCharge: doublePrecision('service_charge'),
  /**
   * Patient-borne VAT, added to patientTotal on top of the fee — never
   * withheld from the provider. Zero for Clinic Visit / Home Visit; only
   * Video Visit is VAT-able. See lib/pricing.ts.
   */
  vat: doublePrecision('vat'),
  /** Discount from a promo code (task 0.2). Only ever eats into the platform's own share — never VAT or provider payout. */
  discount: doublePrecision('discount').notNull().default(0),
  /** The promo code applied at checkout (uppercased), if any — see services/promos.ts. Null when discount is 0. */
  promoCode: text('promo_code'),
  providerCommission: doublePrecision('provider_commission'),
  /** consultationFee − providerCommission. What routes/webhooks.ts credits to earnings_ledger. */
  providerPayout: doublePrecision('provider_payout'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Admin-managed discount codes (task 0.2). `value` is a fraction (0.20) for
 * kind:'percent' or a flat NGN amount for kind:'flat'. Redemption counts are
 * NOT stored here — they're derived by counting promo_redemptions rows (the
 * same "sum the ledger" pattern as earningsLedger), so a count can never
 * drift from reality.
 */
export const promoCodes = pgTable('promo_codes', {
  id: uuid('id').defaultRandom().primaryKey(),
  /** Stored uppercased; matched case-insensitively by uppercasing the input. */
  code: text('code').notNull().unique(),
  kind: text('kind').$type<'percent' | 'flat'>().notNull(),
  value: doublePrecision('value').notNull(),
  /** Minimum consultationFee + serviceCharge (pre-VAT) to qualify. */
  minSpend: doublePrecision('min_spend').notNull().default(0),
  /** Total redemptions allowed across all patients. Null = unlimited. */
  maxRedemptions: integer('max_redemptions'),
  /** Redemptions allowed per patient. */
  perUserLimit: integer('per_user_limit').notNull().default(1),
  expiresAt: timestamp('expires_at', { withTimezone: true }),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * One row per SETTLED redemption — never written for an abandoned checkout
 * (see services/promos.ts recordPromoRedemption, called only from
 * webhooks.ts once a payment has actually succeeded). This is what
 * maxRedemptions/perUserLimit are checked against, so browsing with a code
 * applied can never exhaust a limited code's supply.
 */
export const promoRedemptions = pgTable('promo_redemptions', {
  id: uuid('id').defaultRandom().primaryKey(),
  promoId: uuid('promo_id')
    .references(() => promoCodes.id)
    .notNull(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull(),
  paymentId: uuid('payment_id')
    .references(() => payments.id)
    .notNull(),
  discount: doublePrecision('discount').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Single-row table of the platform's fee-schedule rates (service charge /
 * commission / VAT — see lib/pricing.ts). Admin-managed (GET/PATCH
 * /admin/settings, task 0.1.f). Read via services/platformSettings.ts, which
 * seeds this row with defaults on first read if it's ever found empty.
 */
export const platformSettings = pgTable('platform_settings', {
  id: uuid('id').defaultRandom().primaryKey(),
  serviceChargePct: doublePrecision('service_charge_pct').notNull().default(0),
  commissionPct: doublePrecision('commission_pct').notNull().default(0.175),
  vatPct: doublePrecision('vat_pct').notNull().default(0.075),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Display currencies (task 2.4) — admin-managed exchange rates used ONLY to
 * convert a canonical-NGN fee into a patient's preferred display currency
 * (browsing + payment preview). This is display, not settlement: what's
 * actually charged is always computed in NGN by lib/pricing.ts, or converted
 * to PayPal's configured currency at env.paypal.ngnRate — this table and
 * that rate are deliberately separate, since a checkout in flight must not
 * shift value if an admin edits a display rate mid-session.
 *
 * NGN itself is a row here (rate 1) so the currency picker has one uniform
 * list instead of special-casing the base currency everywhere it's shown.
 */
export const currencies = pgTable('currencies', {
  id: uuid('id').defaultRandom().primaryKey(),
  /** ISO 4217, e.g. 'USD'. */
  code: text('code').notNull().unique(),
  symbol: text('symbol').notNull(),
  /** NGN per 1 unit of this currency, e.g. USD → 1600 (matches env.paypal.ngnRate's convention: convert with amountNgn / ngnRate). NGN's own row is 1. */
  ngnRate: doublePrecision('ngn_rate').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Admin-editable prose content (task 2.2) — a curated set of blocks (About Us
 * mission/contact, Terms of Service, Privacy Policy), not a general-purpose
 * page builder. `key` is a fixed, code-referenced slug (see seed.ts for the
 * full set) — the admin editor can update a key's text but not invent new
 * ones the app doesn't already render somewhere.
 */
export const contentBlocks = pgTable('content_blocks', {
  id: uuid('id').defaultRandom().primaryKey(),
  key: text('key').notNull().unique(),
  title: text('title').notNull(),
  body: text('body').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * The doctor wallet: one row per earning (a visit's payout, credited when
 * webhooks.ts confirms payment) or withdrawal (routes/practice.ts POST
 * /payouts). GET /practice/earnings derives balance/pending/thisMonth from
 * this table — see summarizeEarnings in routes/practice.ts, which mirrors
 * the app's mock (mockApi.ts) so the client contract is unchanged.
 *
 * date/time are display strings (not derived from createdAt) so an earning
 * row shows the visit's own date/time rather than the moment it settled —
 * consistent with how appointments.date/time and doctors.fee are stored:
 * display-ready strings alongside the real foreign keys (see the note at the
 * top of this file).
 */
export const earningsLedger = pgTable('earnings_ledger', {
  id: uuid('id').defaultRandom().primaryKey(),
  doctorId: uuid('doctor_id')
    .references(() => doctors.id)
    .notNull(),
  kind: text('kind').$type<'earning' | 'withdrawal'>().notNull(),
  /** Patient name for an earning, or a withdrawal label — mirrors EarningItem.title on the client. */
  title: text('title').notNull(),
  date: text('date').notNull(),
  time: text('time').notNull(),
  /** Positive NGN amount; `kind` decides the sign shown. */
  amount: doublePrecision('amount').notNull(),
  /**
   * 'failed' applies only to withdrawals whose payout the rail rejected —
   * summarizeEarnings deliberately excludes those from the balance, so a
   * failed transfer returns the money to the provider's spendable balance
   * instead of silently swallowing it.
   */
  status: text('status').$type<'settled' | 'pending' | 'failed'>().notNull().default('settled'),
  /** The visit this earning was credited for. Null for withdrawals. */
  appointmentId: uuid('appointment_id').references(() => appointments.id),
  /** The payout this withdrawal row belongs to. Null for earnings. */
  payoutId: uuid('payout_id'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Where a provider gets paid. One row per user, upserted.
 *
 * Deliberately NOT a general "payment method" store: cards are absent on
 * purpose. Patients pay through hosted gateway checkout, so no card ever
 * needs to touch our database, and storing PANs would drag the whole
 * platform into PCI scope for no benefit. A bank account number IS stored,
 * because sending money to it is the entire point — it can't be tokenized
 * away the way a charge instrument can.
 */
export const payoutMethods = pgTable('payout_methods', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull()
    .unique(),
  rail: text('rail').$type<'flutterwave_bank' | 'paypal'>().notNull(),
  /** Account holder name, as it appears at the bank / on the PayPal account. */
  accountName: text('account_name').notNull(),
  /** Flutterwave bank transfers: NUBAN + the bank's Flutterwave code (see GET /banks). */
  bankCode: text('bank_code'),
  bankName: text('bank_name'),
  accountNumber: text('account_number'),
  /** PayPal Payouts: the recipient email. */
  paypalEmail: text('paypal_email'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * A single provider withdrawal and its state on the payment rail.
 *
 * Split from earningsLedger on purpose: the ledger is the money record the
 * wallet balance is computed from and must stay simple, while a payout
 * carries rail concerns (references, retries, failure reasons, currency
 * conversion) that would pollute it. Each payout writes exactly one
 * 'withdrawal' ledger row, linked by earningsLedger.payoutId.
 */
export const payouts = pgTable('payouts', {
  id: uuid('id').defaultRandom().primaryKey(),
  doctorId: uuid('doctor_id')
    .references(() => doctors.id)
    .notNull(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull(),
  /** Always NGN — the canonical currency the ledger and balance are denominated in. */
  amount: doublePrecision('amount').notNull(),
  rail: text('rail').$type<'flutterwave_bank' | 'paypal'>().notNull(),
  /**
   *   queued     → created, not yet handed to the rail
   *   processing → accepted by the rail, awaiting its webhook
   *   paid       → rail confirmed settlement
   *   failed     → rail rejected or reversed it; the ledger row is marked
   *                'failed' too so the balance comes back
   */
  status: text('status').$type<'queued' | 'processing' | 'paid' | 'failed'>().notNull().default('queued'),
  /**
   * Masked destination captured AT PAYOUT TIME (e.g. "GTBank ••••4321").
   * Snapshotted rather than joined so payout history stays truthful after a
   * provider changes their bank details.
   */
  destinationLabel: text('destination_label').notNull(),
  /** Our idempotency key, sent to the rail so a retry can never double-pay. */
  reference: text('reference').notNull().unique(),
  /** The rail's own id (Flutterwave transfer id / PayPal payout batch id). */
  providerReference: text('provider_reference'),
  /** Rail-supplied reason when status is 'failed' — shown to the admin, not the provider. */
  failureReason: text('failure_reason'),
  /** What actually left the account. Differs from `amount` on PayPal, which can't settle NGN. */
  sentAmount: doublePrecision('sent_amount'),
  sentCurrency: text('sent_currency'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/** Admin verification queue (GET /admin/providers/applications). */
export const providerApplications = pgTable('provider_applications', {
  id: uuid('id').defaultRandom().primaryKey(),
  /**
   * The applicant's account. Nullable because seeded/back-office applications
   * predate self-service; approval can only create a linked doctors row when
   * this is set.
   */
  userId: uuid('user_id').references(() => users.id),
  name: text('name').notNull(),
  type: text('type').$type<'Doctor' | 'Nurse' | 'Pharmacy' | 'Lab' | 'Therapist' | 'Clinic'>().notNull(),
  specialty: text('specialty').notNull(),
  /** Search bucket for the doctors row created on approval (e.g. "Cardiology"). */
  category: text('category'),
  /** Display fee carried onto the doctors row, e.g. "₦15,000". */
  fee: text('fee'),
  location: text('location').notNull(),
  /** Carried onto the doctors row on approval (task 2.5) — see doctors.spokenLanguages. */
  spokenLanguages: jsonb('spoken_languages').$type<string[]>().notNull().default([]),
  submittedAt: text('submitted_at').notNull(),
  checkGovId: boolean('check_gov_id').notNull().default(false),
  checkEmail: boolean('check_email').notNull().default(false),
  checkPhone: boolean('check_phone').notNull().default(false),
  /**
   * Verification documents (license, gov ID scan, ...) the applicant
   * uploaded to R2 — presigned via POST /uploads/presign kind:'provider-doc'
   * (see routes/uploads.ts), then attached here at submit time. Not required
   * to submit — the admin still makes the approve/reject call either way,
   * same as the three check booleans above; documents just give them
   * something real to look at instead of only self-reported checkboxes.
   */
  documents: jsonb('documents')
    .$type<{ key: string; fileName: string; mimeType: string; sizeBytes: number; uploadedAt: string }[]>()
    .notNull()
    .default([]),
  status: text('status').$type<'pending' | 'approved' | 'rejected'>().notNull().default('pending'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * A pharmacy in the admin-curated directory (Batch 3 Phase 3). Directory
 * entity first, not a dashboard — created the same way Doctor/Nurse/
 * Therapist entities are, by approving a `providerApplications` row of type
 * 'Pharmacy' (see routes/admin.ts's createEntityForApproval). No self-service
 * login/dispense UI this batch; `active` is the only admin-editable field,
 * mirroring doctors.canProvideInHome's toggle-not-full-CRUD scope.
 */
export const pharmacies = pgTable('pharmacies', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').references(() => users.id),
  name: text('name').notNull(),
  address: text('address').notNull(),
  /** Phone + email are how Nigerian pharmacies are reached (client, Dec 2026). */
  phone: text('phone').notNull().default(''),
  email: text('email'),
  /** Legacy, superseded by `phone`. Kept so no data is dropped; no longer written. */
  fax: text('fax').notNull().default(''),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Insurers/HMOs offered in the app's Insurance dropdown (A3). Admin-managed;
 * only active rows are served to the app. Name is unique case-insensitively
 * (see migration 0042).
 */
export const insuranceProviders = pgTable('insurance_providers', {
  id: uuid('id').defaultRandom().primaryKey(),
  name: text('name').notNull(),
  active: boolean('active').notNull().default(true),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * A QA doctor's review of a finished visit (A5). Admin-only, never shown to
 * patients. A visit can be reviewed more than once; the newest row is its
 * current state. 'flagged' notifies the treating doctor.
 */
export const qaReviews = pgTable('qa_reviews', {
  id: uuid('id').defaultRandom().primaryKey(),
  appointmentId: uuid('appointment_id')
    .notNull()
    .references(() => appointments.id, { onDelete: 'cascade' }),
  reviewerUserId: uuid('reviewer_user_id').references(() => users.id),
  reviewerName: text('reviewer_name').notNull(),
  outcome: text('outcome').$type<'ok' | 'flagged'>().notNull(),
  comment: text('comment'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** Admin two-way review moderation queue (GET /admin/reviews). */
export const reviews = pgTable('reviews', {
  id: uuid('id').defaultRandom().primaryKey(),
  author: text('author').notNull(),
  subject: text('subject').notNull(),
  direction: text('direction').$type<'patient→provider' | 'provider→patient'>().notNull(),
  /** Overall score — the rounded average of the three dimensions below. Drives distribution/average in /reviews/summary. */
  rating: integer('rating').notNull(),
  /**
   * Per-dimension ratings (task: multi-dimension ratings) — Communication,
   * Experience, Speedy Response, restoring categories the patient-feedback
   * memo flagged as dropped from the mockups. Nullable: reviews submitted
   * before this shipped have none.
   */
  communicationRating: integer('communication_rating'),
  experienceRating: integer('experience_rating'),
  speedyResponseRating: integer('speedy_response_rating'),
  /** Optional App Store-style headline for the review. */
  title: text('title'),
  text: text('text').notNull(),
  /** The author completed a consultation with the subject (badge on the card). */
  verified: boolean('verified').notNull().default(false),
  /** Display-only count of comments/replies on the review. */
  commentsCount: integer('comments_count').notNull().default(0),
  submittedAt: text('submitted_at').notNull(),
  status: text('status').$type<'pending' | 'published' | 'removed'>().notNull().default('pending'),
  // submittedAt is a display string; this is the real sort key.
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Complaint / support-issue tracking (task 2.1). A trackable alternative to
 * the static "Contact Us" text on AboutUsScreen — this has a real lifecycle
 * an admin manages and the filer can see resolve.
 *
 * Author identity (userId/authorName/accountType) is always resolved
 * server-side from the session, mirroring `reviews` — never trusted from the
 * request body, so a complaint can't be filed on someone else's behalf.
 */
export const complaints = pgTable('complaints', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull(),
  authorName: text('author_name').notNull(),
  accountType: text('account_type').$type<'Patient' | 'Doctor' | 'Provider'>().notNull(),
  category: text('category').$type<'complaint' | 'billing' | 'appointment' | 'provider' | 'vendor' | 'technical' | 'other'>().notNull(),
  subject: text('subject').notNull(),
  description: text('description').notNull(),
  /** The visit this concerns, if any — not collected by the current submit form, but here for a future "Report a problem" button on a specific appointment. */
  appointmentId: uuid('appointment_id').references(() => appointments.id),
  status: text('status').$type<'pending' | 'resolved' | 'dismissed'>().notNull().default('pending'),
  /** Admin's note, shown back to the filer once resolved/dismissed. */
  resolutionNote: text('resolution_note'),
  submittedAt: text('submitted_at').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  /**
   * Support-thread state (migration 0028). A complaint is also a conversation
   * with the platform — these three drive ordering and the unread badges on
   * both sides. `lastMessageAt` is null until someone replies.
   */
  lastMessageAt: timestamp('last_message_at', { withTimezone: true }),
  unreadForUser: integer('unread_for_user').notNull().default(0),
  unreadForAdmin: integer('unread_for_admin').notNull().default(0),
});

/**
 * One message in a support thread (migration 0028) — the reply channel that
 * turns the complaint queue into an actual conversation with the platform.
 *
 * Note there is deliberately no anti-disintermediation filtering here (unlike
 * chat messages and reviews): this conversation IS with the platform, so a
 * user giving support a phone number to call them back on is the system
 * working, not a leak to route around.
 */
export const supportMessages = pgTable('support_messages', {
  id: uuid('id').defaultRandom().primaryKey(),
  complaintId: uuid('complaint_id')
    .references(() => complaints.id, { onDelete: 'cascade' })
    .notNull(),
  authorId: uuid('author_id')
    .references(() => users.id)
    .notNull(),
  /**
   * Which side wrote this. Stored rather than derived from the author's
   * current account type — an admin's role could change later, and the
   * transcript must keep reading the way it did when it was written.
   */
  authorRole: text('author_role').$type<'user' | 'admin'>().notNull(),
  authorName: text('author_name').notNull(),
  body: text('body').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Signups awaiting email verification.
 *
 * Deliberately NOT in `users`: an unfinished signup must not create a real
 * account. Keeping it here means a half-finished signup holds no session and no
 * data, and re-submitting one (the user went back to fix a field) replaces this
 * row instead of colliding with a real account. /auth/verify promotes a row
 * here into `users` and deletes it — the only path that creates an account.
 */
export const pendingSignups = pgTable('pending_signups', {
  id: uuid('id').defaultRandom().primaryKey(),
  /** Lowercased, matching users.email. Unique so a resubmit upserts. */
  email: text('email').notNull().unique(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name').notNull(),
  /**
   * Normalized MSISDN. NOT unique (unlike users.phone): two abandoned signups
   * may share a number, and blocking that would let anyone permanently reserve
   * someone else's phone. Uniqueness is re-checked when promoting to `users`.
   */
  phone: text('phone'),
  passwordHash: text('password_hash').notNull(),
  accountType: text('account_type').$type<'Patient' | 'Doctor' | 'Provider'>().notNull().default('Patient'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** Short-lived OTP / reset codes for /auth/{verify,forgot-password,send-code}. */
export const verificationCodes = pgTable('verification_codes', {
  id: uuid('id').defaultRandom().primaryKey(),
  // Email address or normalized phone the code was sent to, per channel.
  destination: text('destination').notNull(),
  channel: text('channel').$type<'email' | 'sms'>().notNull(),
  code: text('code').notNull(),
  // Failed guesses against this destination. A 6-digit code is only a million
  // possibilities, so without a cap it is brute-forceable inside the 15-minute
  // window; codes are burned once this hits MAX_CODE_ATTEMPTS.
  attempts: integer('attempts').notNull().default(0),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * People a patient can book on behalf of (proxy access). appointments
 * .dependentId points here; the visit still belongs to the account holder.
 */
export const dependents = pgTable('dependents', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull(),
  firstName: text('first_name').notNull(),
  lastName: text('last_name').notNull(),
  /** Display string, matching how the app collects it (DD-MM-YYYY). */
  dob: text('dob').notNull(),
  relationship: text('relationship'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/** One insurance record per user (GET/PUT /me/insurance). */
export const insuranceInfo = pgTable('insurance_info', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull()
    .unique(),
  provider: text('provider').notNull(),
  memberId: text('member_id').notNull(),
  groupNumber: text('group_number'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * One preferred pharmacy per user (GET/PUT /me/pharmacy). Batch 3 Phase 3:
 * can now reference a real directory `pharmacies` row (in-network) instead
 * of only free text — `name`/`address`/`phone`/`email` stay as the out-of-network
 * fallback for a pharmacy that isn't in the directory, so a patient's own
 * pharmacy is never blocked on it being onboarded first. Exactly one of
 * `pharmacyId` or `address`+`phone` is set, enforced client-side (PUT /me/
 * pharmacy accepts either shape) — not worth a DB constraint for a
 * single-row-per-user preference.
 */
export const pharmacyPreferences = pgTable('pharmacy_preferences', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull()
    .unique(),
  pharmacyId: uuid('pharmacy_id').references(() => pharmacies.id),
  name: text('name'),
  address: text('address'),
  phone: text('phone'),
  email: text('email'),
  /** Legacy, superseded by `phone`. Kept so no data is dropped; no longer written. */
  fax: text('fax'),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Per-user preferences (GET/PATCH /me/settings). Notification flags are
 * advisory for future push/email fan-out — OTP and other transactional
 * messages are always delivered regardless of these.
 */
export const userSettings = pgTable('user_settings', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull()
    .unique(),
  pushNotifications: boolean('push_notifications').notNull().default(true),
  emailNotifications: boolean('email_notifications').notNull().default(true),
  smsNotifications: boolean('sms_notifications').notNull().default(false),
  darkMode: boolean('dark_mode').notNull().default(false),
  locationAccess: boolean('location_access').notNull().default(true),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Uploaded files, in two distinct populations that share this one table
 * because they share the same R2-key plumbing, owner scoping and audit wiring:
 *
 *   - a provider's credentials (license, certification, government ID,
 *     insurance) — "Documents & Certifications", the original purpose;
 *   - a patient's pictures/documents of a medical condition, category
 *     'condition' (SOW 1.6, migration 0030).
 *
 * `category` is what separates them, and it is load-bearing: the
 * provider-facing read (GET /practice/patients/:patientId/documents) returns
 * ONLY 'condition' rows, so a doctor viewing a chart never sees the patient's
 * own ID scan or insurance card. Scoped to the uploading user either way.
 */
export const documents = pgTable('documents', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id')
    .references(() => users.id)
    .notNull(),
  name: text('name').notNull(),
  category: text('category')
    .$type<'license' | 'certification' | 'government-id' | 'insurance' | 'condition' | 'other'>()
    .notNull()
    .default('other'),
  fileName: text('file_name').notNull(),
  mimeType: text('mime_type').notNull(),
  sizeBytes: integer('size_bytes').notNull().default(0),
  /** R2 object key returned by the presign step; null in unusual states. */
  storageKey: text('storage_key'),
  /**
   * The visit a condition upload was attached to (at booking, or later from
   * Appointment Details). Null for a credential, and null for a condition
   * photo the patient added to their record without a visit in mind.
   */
  appointmentId: uuid('appointment_id').references(() => appointments.id),
  /** What the patient wants to say about it — `name` is only a title. */
  description: text('description'),
  uploadedAt: text('uploaded_at').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * A third party invited into a visit's call (patient-feedback item 10).
 *
 * Entry needs both an invite from a party to the visit AND admission by the
 * other party — see migrations/0029_call_invites.sql for why neither alone is
 * enough. The guest is not billed: they join the same paid encounter, which is
 * the locked product decision. Paid multi-party consultations remain their own
 * products (appointments.isCaseConference / isPeerReview) and don't use this.
 */
export const callInvites = pgTable('call_invites', {
  id: uuid('id').defaultRandom().primaryKey(),
  appointmentId: uuid('appointment_id')
    .references(() => appointments.id)
    .notNull(),
  invitedBy: uuid('invited_by')
    .references(() => users.id)
    .notNull(),
  inviteeId: uuid('invitee_id')
    .references(() => users.id)
    .notNull(),
  status: text('status').$type<'invited' | 'knocking' | 'admitted' | 'declined' | 'revoked'>().notNull().default('invited'),
  knockedAt: timestamp('knocked_at', { withTimezone: true }),
  admittedAt: timestamp('admitted_at', { withTimezone: true }),
  admittedBy: uuid('admitted_by').references(() => users.id),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * A patient's current vitals — one row per patient, upserted, not a history
 * (no chart/trend UI exists to consume a time series, so there's nothing to
 * gain from storing one). `patientId` follows the same dual-space rule as
 * prescriptions/labs: a roster id when a doctor records it, a user id when
 * the patient self-reports via /me/biometrics — no FK, see rosterPatients.
 */
export const biometrics = pgTable('biometrics', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id').notNull().unique(),
  bloodPressure: text('blood_pressure'),
  heartRate: text('heart_rate'),
  temperature: text('temperature'),
  weight: text('weight'),
  height: text('height'),
  bmi: text('bmi'),
  bloodType: text('blood_type'),
  /** Display date, e.g. "Jul 23, 2026" — matches every other "recorded on" field in this schema. */
  recordedAt: text('recorded_at').notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Audit trail for doctor edits to height, weight and BMI (client feedback,
 * Dec 2026). The client wanted who, when and a required reason, because the
 * reason ("lost weight", "first measurement was wrong") is what makes a
 * changed number trustworthy. Same dual-space patientId rule as biometrics.
 */
export const vitalsChanges = pgTable('vitals_changes', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id').notNull(),
  field: text('field').$type<'height' | 'weight' | 'bmi'>().notNull(),
  oldValue: text('old_value'),
  newValue: text('new_value'),
  reason: text('reason').$type<'initial' | 'lost_weight' | 'gained_weight' | 'inaccurate' | 'other'>().notNull(),
  note: text('note'),
  changedByUserId: uuid('changed_by_user_id').references(() => users.id),
  changedByName: text('changed_by_name').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * A provider blocking a patient account (client feedback, Dec 2026), for
 * abusive patients. Blocks booking and starting conversations with that
 * provider only; the patient can still use the rest of the platform.
 */
export const patientBlocks = pgTable(
  'patient_blocks',
  {
    doctorId: uuid('doctor_id').notNull().references(() => doctors.id, { onDelete: 'cascade' }),
    patientUserId: uuid('patient_user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
    reason: text('reason'),
    createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.doctorId, t.patientUserId] }) }),
);

/**
 * A prescription on a patient's medication record. `patientId` holds a roster
 * patient id when written by a doctor (practice routes) or a user id for a
 * patient's own record (/me/prescriptions) — two different id spaces, so no FK.
 * See the roster/users split noted on rosterPatients.
 */
export const prescriptions = pgTable('prescriptions', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id').notNull(),
  /**
   * Set when this prescription is for the patient's DEPENDENT, not the patient
   * themselves — `patientId` stays the account holder either way (billing and
   * the dual-space rule above don't change); this only says whose body the
   * drug is actually for. NULL means it's the account holder's own.
   */
  dependentId: uuid('dependent_id').references(() => dependents.id),
  drug: text('drug').notNull(),
  strength: text('strength').notNull(),
  form: text('form').notNull(),
  route: text('route').notNull(),
  frequency: text('frequency').notNull(),
  duration: text('duration').notNull(),
  quantity: text('quantity').notNull(),
  refills: text('refills').notNull(),
  instructions: text('instructions'),
  status: text('status').$type<'active' | 'completed' | 'discontinued'>().notNull().default('active'),
  doctorId: uuid('doctor_id').references(() => doctors.id),
  doctorName: text('doctor_name').notNull(),
  datePrescribed: text('date_prescribed').notNull(),
  /**
   * Which directory pharmacy this prescription was routed to (Batch 4).
   * Null means it wasn't referred anywhere — the patient takes it to a
   * pharmacy of their own choosing, which stays a legitimate outcome and is
   * why this is nullable rather than required.
   */
  pharmacyId: uuid('pharmacy_id').references(() => pharmacies.id),
  /**
   * Fulfillment lifecycle, meaningful only once pharmacyId is set:
   *   sent      → referred to the pharmacy, not yet acknowledged
   *   accepted  → pharmacy confirmed it can fill this
   *   ready     → ready for pickup / dispatched
   *   collected → the patient has it
   *   rejected  → pharmacy can't fill it (out of stock, etc.) — reason below
   * 'none' is the resting state for an un-referred prescription, so the
   * column is never null and every read has a defined value.
   */
  fulfillmentStatus: text('fulfillment_status')
    .$type<'none' | 'sent' | 'accepted' | 'ready' | 'collected' | 'rejected'>()
    .notNull()
    .default('none'),
  /** Why the pharmacy rejected it — shown to the prescribing doctor and the patient. */
  fulfillmentNote: text('fulfillment_note'),
  /** When it was routed, for the pharmacy's own queue ordering. */
  referredAt: timestamp('referred_at', { withTimezone: true }),
  /**
   * How many times a pharmacy has marked this collected (client feedback,
   * Dec 2026). The first fill doesn't use a refill; each later one does, so
   * refills left = refills - max(0, fillCount - 1). When a fill leaves none,
   * the prescription moves to 'completed' (shown as Inactive).
   */
  fillCount: integer('fill_count').notNull().default(0),
  lastFilledAt: timestamp('last_filled_at', { withTimezone: true }),
  /** Last time the patient was emailed a copy to take to any pharmacy (A4). */
  patientCopySentAt: timestamp('patient_copy_sent_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Lab results on a patient's record. Like prescriptions, `patientId` holds a
 * roster-patient id (doctor-entered) or a user id (patient self-entered) — no
 * FK. Fields follow lab record-keeping best practice.
 */
export const labs = pgTable('labs', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id').notNull(),
  /** Set when this result is the patient's DEPENDENT's, not their own. See prescriptions.dependentId. */
  dependentId: uuid('dependent_id').references(() => dependents.id),
  testName: text('test_name').notNull(),
  loincCode: text('loinc_code'),
  specimen: text('specimen').notNull(),
  value: text('value').notNull(),
  unit: text('unit'),
  referenceRange: text('reference_range'),
  flag: text('flag').$type<'normal' | 'low' | 'high' | 'critical' | 'abnormal'>().notNull().default('normal'),
  status: text('status').$type<'ordered' | 'collected' | 'resulted'>().notNull().default('resulted'),
  orderedBy: text('ordered_by'),
  performingLab: text('performing_lab'),
  collectedDate: text('collected_date').notNull(),
  resultedDate: text('resulted_date'),
  notes: text('notes'),
  /** R2 object key + original file name for an attached report, when present. */
  attachmentKey: text('attachment_key'),
  attachmentName: text('attachment_name'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * ICD-10-CM reference data. Read-only to every client; written only by
 * scripts/seed-icd10.ts. Not user data — no audit logging, no per-user scoping.
 */
export const icd10Codes = pgTable('icd10_codes', {
  code: text('code').primaryKey(),
  description: text('description').notNull(),
  chapter: text('chapter'),
  category: text('category'),
  /** Leaf codes are billable; parent/header codes are not. */
  isBillable: boolean('is_billable').notNull().default(true),
  /** Lay terms folded into search: 'sore throat, head cold, chest infection'. */
  synonyms: text('synonyms').notNull().default(''),
  /** Set when a code is retired by an annual revision. Retired codes remain
   *  readable (old notes reference them) but are excluded from search. */
  retiredAt: timestamp('retired_at', { withTimezone: true }),
});

/**
 * Per-provider code shortlist. `useCount` and `lastUsedAt` drive the recents
 * ranking; `pinned` overrides it. Written on every note finalize.
 */
export const providerCodeFavorites = pgTable(
  'provider_code_favorites',
  {
    doctorId: uuid('doctor_id').notNull().references(() => doctors.id, { onDelete: 'cascade' }),
    code: text('code').notNull().references(() => icd10Codes.code),
    useCount: integer('use_count').notNull().default(0),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }).defaultNow().notNull(),
    pinned: boolean('pinned').notNull().default(false),
  },
  (t) => ({ pk: primaryKey({ columns: [t.doctorId, t.code] }) }),
);

/**
 * SOAP-format medical records, shared across a patient's treating doctors.
 * A 'final' record is immutable — corrections are appended to `amendments`,
 * never edited in place. A 'draft' record is still editable by its author.
 * `patientId` holds a roster-patient id (no FK, like prescriptions/labs).
 */
export const medicalNotes = pgTable('medical_notes', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id').notNull(),
  /**
   * Set when this note documents the patient's DEPENDENT's visit, not their
   * own. Derived automatically from the linked appointment's dependentId at
   * write time (see POST /practice/patients/:patientId/notes) — never asked
   * for on the authoring form. See prescriptions.dependentId.
   */
  dependentId: uuid('dependent_id').references(() => dependents.id),
  appointmentId: text('appointment_id').notNull(),
  date: text('date').notNull(),
  visitType: text('visit_type'),
  doctorId: uuid('doctor_id').references(() => doctors.id),
  doctorName: text('doctor_name').notNull(),
  doctorSpecialty: text('doctor_specialty').notNull().default(''),
  reason: text('reason').notNull(),
  subjective: text('subjective').notNull().default(''),
  objective: text('objective').notNull().default(''),
  assessment: text('assessment').notNull().default(''),
  primaryDiagnosis: jsonb('primary_diagnosis').$type<CodedDiagnosis | null>(),
  secondaryDiagnoses: jsonb('secondary_diagnoses').$type<CodedDiagnosis[]>().notNull().default([]),
  plan: text('plan').notNull().default(''),
  status: text('status').$type<'draft' | 'final'>().notNull().default('final'),
  amendments: jsonb('amendments').$type<NoteAmendment[]>().notNull().default([]),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
});

/**
 * Clinical status of an entry on the patient's problem list.
 */
export type ConditionStatus = 'active' | 'resolved' | 'inactive';

/**
 * The patient problem list — coded conditions that persist across visits, as
 * opposed to a diagnosis recorded on one note. `patientId` holds a
 * roster-patient id (no FK), matching medicalNotes/prescriptions/labs.
 * `PATCH /practice/conditions/:id` is the only mutation and cannot change
 * `code` — a wrong code is resolved and a new condition added instead,
 * preserving the record of what was believed and when.
 */
export const patientConditions = pgTable('patient_conditions', {
  id: uuid('id').defaultRandom().primaryKey(),
  patientId: uuid('patient_id').notNull(),
  /** Set when the condition belongs to the account holder's DEPENDENT — see medicalNotes.dependentId. */
  dependentId: uuid('dependent_id').references(() => dependents.id),
  code: text('code').references(() => icd10Codes.code),
  /** Denormalized at write time (D2) — required even when code is null. */
  description: text('description').notNull(),
  label: text('label'),
  codeSystem: text('code_system').$type<CodeSystem>(),
  clinicalStatus: text('clinical_status').$type<ConditionStatus>().notNull().default('active'),
  onsetDate: text('onset_date'),
  resolvedDate: text('resolved_date'),
  /** Provenance — which note introduced it. Nullable: a provider can add a historical condition outside a visit. */
  sourceNoteId: uuid('source_note_id').references(() => medicalNotes.id, { onDelete: 'set null' }),
  addedBy: uuid('added_by').references(() => doctors.id),
  addedByName: text('added_by_name').notNull().default(''),
  notes: text('notes'),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp('updated_at', { withTimezone: true }),
});

/**
 * Patient-reported symptoms. Deliberately NOT a diagnosis table (spec D4): a
 * symptom the patient logged must never silently become a diagnosis on their
 * chart. `suggestedCode` is a search hint for the provider's DiagnosisPicker
 * (the "For this patient" candidates band) and is never shown to the patient
 * as a finding — see GET /me/symptoms vs GET /practice/patients/:id/symptoms.
 */
export const symptomLogs = pgTable('symptom_logs', {
  id: uuid('id').defaultRandom().primaryKey(),
  userId: uuid('user_id').notNull().references(() => users.id, { onDelete: 'cascade' }),
  dependentId: uuid('dependent_id').references(() => dependents.id),
  /** Key into the curated catalog shipped in the app (src/constants/symptoms.ts). */
  symptomKey: text('symptom_key').notNull(),
  suggestedCode: text('suggested_code').references(() => icd10Codes.code),
  severity: integer('severity'), // 1..5
  startedAt: text('started_at').notNull(),
  appointmentId: uuid('appointment_id').references(() => appointments.id, { onDelete: 'set null' }),
  notes: text('notes'),
  resolvedAt: timestamp('resolved_at', { withTimezone: true }),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

/**
 * Who touched a clinical record and when — every read and write of
 * medical_notes/prescriptions/labs/documents, written by the auditAccess
 * middleware (see middleware/audit.ts). Write-only for v1: no admin viewer,
 * queried directly for a compliance audit.
 */
export const auditLog = pgTable('audit_log', {
  id: uuid('id').defaultRandom().primaryKey(),
  actorId: uuid('actor_id').notNull().references(() => users.id),
  actorAccountType: text('actor_account_type').notNull(),
  action: text('action').$type<'read' | 'create' | 'update' | 'delete'>().notNull(),
  resourceType: text('resource_type')
    .$type<'document' | 'prescription' | 'lab' | 'medical_note' | 'patient_condition' | 'patient_block'>()
    .notNull(),
  // Best-effort — a specific record id when the route has one, null for a
  // list read (e.g. GET /me/labs has no single record to name).
  resourceId: text('resource_id'),
  // The patient the record concerns, when known from the route.
  subjectId: text('subject_id'),
  statusCode: integer('status_code').notNull(),
  createdAt: timestamp('created_at', { withTimezone: true }).defaultNow().notNull(),
});

export type UserRow = typeof users.$inferSelect;
export type DoctorRow = typeof doctors.$inferSelect;
export type DoctorAvailabilityRow = typeof doctorAvailability.$inferSelect;
export type DoctorTimeOffRow = typeof doctorTimeOff.$inferSelect;
export type AppointmentRow = typeof appointments.$inferSelect;
export type DependentRow = typeof dependents.$inferSelect;
export type UserSettingsRow = typeof userSettings.$inferSelect;
export type DocumentRow = typeof documents.$inferSelect;
export type CallInviteRow = typeof callInvites.$inferSelect;
export type BiometricsRow = typeof biometrics.$inferSelect;
export type PrescriptionRow = typeof prescriptions.$inferSelect;
export type LabRow = typeof labs.$inferSelect;
export type MedicalNoteRow = typeof medicalNotes.$inferSelect;
export type AuditLogRow = typeof auditLog.$inferSelect;
export type Icd10CodeRow = typeof icd10Codes.$inferSelect;
export type ProviderCodeFavoriteRow = typeof providerCodeFavorites.$inferSelect;
export type PatientConditionRow = typeof patientConditions.$inferSelect;
export type SymptomLogRow = typeof symptomLogs.$inferSelect;
export type PaymentRow = typeof payments.$inferSelect;
export type PlatformSettingsRow = typeof platformSettings.$inferSelect;
export type EarningsLedgerRow = typeof earningsLedger.$inferSelect;
export type PayoutMethodRow = typeof payoutMethods.$inferSelect;
export type PayoutRow = typeof payouts.$inferSelect;
export type PromoCodeRow = typeof promoCodes.$inferSelect;
export type PromoRedemptionRow = typeof promoRedemptions.$inferSelect;
export type ComplaintRow = typeof complaints.$inferSelect;
export type SupportMessageRow = typeof supportMessages.$inferSelect;
export type CurrencyRow = typeof currencies.$inferSelect;
export type ContentBlockRow = typeof contentBlocks.$inferSelect;
export type PharmacyRow = typeof pharmacies.$inferSelect;
export type PharmacyPreferenceRow = typeof pharmacyPreferences.$inferSelect;
export type VitalsChangeRow = typeof vitalsChanges.$inferSelect;
export type AnnouncementRow = typeof announcements.$inferSelect;
export type InsuranceProviderRow = typeof insuranceProviders.$inferSelect;
export type QaReviewRow = typeof qaReviews.$inferSelect;
