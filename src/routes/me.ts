import { Router } from 'express';
import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import {
  appointments,
  biometrics,
  dependents,
  documents,
  icd10Codes,
  insuranceInfo,
  labs,
  medicalNotes,
  patientConditions,
  payments,
  payoutMethods,
  pharmacies,
  pharmacyPreferences,
  prescriptions,
  symptomLogs,
  userSettings,
  users,
  type DependentRow,
  type DocumentRow,
  type PharmacyPreferenceRow,
  type UserSettingsRow,
} from '../db/schema';
import { env } from '../config/env';
import { HttpError } from '../lib/errors';
import {
  biometricsInputSchema,
  dependentNamesFor,
  insertLab,
  labInputSchema,
  ownedDependent,
  pharmacyNamesFor,
  toBiometrics,
  toCondition,
  toDocument,
  toLab,
  toPrescription,
  toSymptomLog,
  upsertBiometrics,
} from './practice';
import { asyncHandler, param } from '../lib/http';
import { auditAccess } from '../middleware/audit';
import { requireAuth } from '../middleware/auth';
import { resolveBankAccount } from '../services/payments/flutterwavePayout';

const router = Router();
router.use(requireAuth);

/**
 * Per-user records: dependents, insurance, pharmacy, settings.
 *
 * Every query is scoped to req.user.id — these are personal health details, so
 * an id in the URL is never enough on its own to reach a row.
 */

function toDependent(d: DependentRow) {
  return {
    id: d.id,
    firstName: d.firstName,
    lastName: d.lastName,
    dob: d.dob,
    relationship: d.relationship ?? undefined,
  };
}

// ── Dependents ──────────────────────────────────────────────────────────────

/** GET /me/dependents — people this user can book on behalf of. */
router.get(
  '/dependents',
  asyncHandler(async (req, res) => {
    const rows = await getDb()
      .select()
      .from(dependents)
      .where(eq(dependents.userId, req.user!.id))
      .orderBy(asc(dependents.createdAt));
    res.json(rows.map(toDependent));
  }),
);

/** POST /me/dependents */
router.post(
  '/dependents',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        firstName: z.string().min(1),
        lastName: z.string().min(1),
        dob: z.string().min(1),
        relationship: z.string().max(60).optional(),
      })
      .parse(req.body);

    const [row] = await getDb()
      .insert(dependents)
      .values({ ...input, userId: req.user!.id })
      .returning();
    res.status(201).json(toDependent(row!));
  }),
);

/** DELETE /me/dependents/:id */
router.delete(
  '/dependents/:id',
  asyncHandler(async (req, res) => {
    const [row] = await getDb()
      .delete(dependents)
      .where(and(eq(dependents.id, param(req, 'id')), eq(dependents.userId, req.user!.id)))
      .returning();
    if (!row) throw new HttpError(404, 'Dependent not found');
    res.json({ ok: true });
  }),
);

// ── Insurance ───────────────────────────────────────────────────────────────

/** GET /me/insurance — null when the user hasn't added one. */
router.get(
  '/insurance',
  asyncHandler(async (req, res) => {
    const [row] = await getDb().select().from(insuranceInfo).where(eq(insuranceInfo.userId, req.user!.id));
    res.json(
      row
        ? { provider: row.provider, memberId: row.memberId, groupNumber: row.groupNumber ?? undefined }
        : null,
    );
  }),
);

/** PUT /me/insurance — upsert; one record per user. */
router.put(
  '/insurance',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        provider: z.string().min(1),
        memberId: z.string().min(1),
        groupNumber: z.string().optional(),
      })
      .parse(req.body);

    // PUT replaces the record, so an omitted optional field must be cleared —
    // spreading `input` alone would leave a stale groupNumber behind and make
    // it impossible to remove one.
    const values = {
      provider: input.provider,
      memberId: input.memberId,
      groupNumber: input.groupNumber ?? null,
    };
    const [row] = await getDb()
      .insert(insuranceInfo)
      .values({ ...values, userId: req.user!.id })
      .onConflictDoUpdate({
        target: insuranceInfo.userId,
        set: { ...values, updatedAt: new Date() },
      })
      .returning();
    res.json({ provider: row!.provider, memberId: row!.memberId, groupNumber: row!.groupNumber ?? undefined });
  }),
);

// ── Preferred pharmacy ──────────────────────────────────────────────────────

/**
 * Resolve a saved preference to its display shape. When it references a
 * directory pharmacy (Batch 3 Phase 3), the client gets that pharmacy's
 * current name/address/phone/email — not a stale copy — plus `pharmacyId` so the UI
 * knows it's an in-network pick rather than free text.
 */
async function resolvePharmacyPreference(pref: PharmacyPreferenceRow) {
  if (pref.pharmacyId) {
    const [pharmacy] = await getDb().select().from(pharmacies).where(eq(pharmacies.id, pref.pharmacyId));
    if (pharmacy) {
      return {
        pharmacyId: pharmacy.id,
        name: pharmacy.name,
        address: pharmacy.address,
        phone: pharmacy.phone,
        email: pharmacy.email ?? undefined,
        fax: pharmacy.phone, // legacy alias for app builds released before phone/email
      };
    }
  }
  const phone = pref.phone ?? pref.fax ?? '';
  return {
    pharmacyId: null,
    name: pref.name ?? undefined,
    address: pref.address ?? '',
    phone,
    email: pref.email ?? undefined,
    fax: phone, // legacy alias
  };
}

/** GET /me/pharmacy — null when the user hasn't set one. */
router.get(
  '/pharmacy',
  asyncHandler(async (req, res) => {
    const [row] = await getDb()
      .select()
      .from(pharmacyPreferences)
      .where(eq(pharmacyPreferences.userId, req.user!.id));
    res.json(row ? await resolvePharmacyPreference(row) : null);
  }),
);

/**
 * PUT /me/pharmacy — upsert; one preference per user. Accepts either shape:
 * `{ pharmacyId }` to pick a directory pharmacy (in-network), or
 * `{ name?, address, phone, email? }` free text for one that isn't in the directory
 * (older app builds send `fax` instead of `phone`; it's accepted as the phone)
 * (out-of-network fallback — never blocked on a pharmacy being onboarded).
 */
const pharmacyInputSchema = z.union([
  z.object({ pharmacyId: z.string().min(1) }),
  z
    .object({
      name: z.string().optional(),
      address: z.string().min(1),
      phone: z.string().min(1).optional(),
      email: z.string().email().optional(),
      fax: z.string().min(1).optional(),
    })
    .refine((v) => !!(v.phone ?? v.fax), { message: 'phone is required', path: ['phone'] }),
]);

router.put(
  '/pharmacy',
  asyncHandler(async (req, res) => {
    const input = pharmacyInputSchema.parse(req.body);

    // Same as insurance: PUT replaces, so switching shapes clears the other.
    const values =
      'pharmacyId' in input
        ? { pharmacyId: input.pharmacyId, name: null, address: null, phone: null, email: null, fax: null }
        : {
            pharmacyId: null,
            name: input.name ?? null,
            address: input.address,
            phone: (input.phone ?? input.fax)!,
            email: input.email ?? null,
            fax: null,
          };

    const [row] = await getDb()
      .insert(pharmacyPreferences)
      .values({ ...values, userId: req.user!.id })
      .onConflictDoUpdate({
        target: pharmacyPreferences.userId,
        set: { ...values, updatedAt: new Date() },
      })
      .returning();
    res.json(await resolvePharmacyPreference(row!));
  }),
);

// ── Payout destination ──────────────────────────────────────────────────────

/**
 * Where this provider gets paid. Named "payout method", not "payment method":
 * it is strictly money-OUT. Patients pay through hosted gateway checkout, so
 * no card is ever stored here — accepting one would drag the platform into
 * PCI scope for a field nothing reads.
 */
function toPayoutMethod(row: typeof payoutMethods.$inferSelect | undefined) {
  if (!row) return null;
  return {
    rail: row.rail,
    accountName: row.accountName,
    bankCode: row.bankCode ?? undefined,
    bankName: row.bankName ?? undefined,
    // Masked on read — the full number is needed to send money, not to display it.
    accountNumberMasked: row.accountNumber ? `••••${row.accountNumber.slice(-4)}` : undefined,
    paypalEmail: row.paypalEmail ?? undefined,
  };
}

/** GET /me/payout-method — null when the provider hasn't set one. */
router.get(
  '/payout-method',
  asyncHandler(async (req, res) => {
    const [row] = await getDb().select().from(payoutMethods).where(eq(payoutMethods.userId, req.user!.id));
    res.json(toPayoutMethod(row));
  }),
);

const payoutMethodSchema = z.discriminatedUnion('rail', [
  z.object({
    rail: z.literal('flutterwave_bank'),
    bankCode: z.string().min(1),
    bankName: z.string().min(1),
    // NUBAN is 10 digits; rejecting anything else here saves a doomed
    // resolve call and a confusing gateway error.
    accountNumber: z.string().regex(/^\d{10}$/, 'Enter a valid 10-digit account number.'),
  }),
  z.object({ rail: z.literal('paypal'), paypalEmail: z.string().email() }),
]);

/**
 * PUT /me/payout-method — upsert; one destination per provider.
 *
 * For a bank destination the account is resolved with Flutterwave first and
 * the RESOLVED name is what gets stored, never a client-supplied one. A
 * mistyped NUBAN usually still resolves to a real stranger's account, so
 * this check is the difference between a rejected save and an irreversible
 * payment to the wrong person.
 */
router.put(
  '/payout-method',
  asyncHandler(async (req, res) => {
    const input = payoutMethodSchema.parse(req.body);

    let values: typeof payoutMethods.$inferInsert;
    if (input.rail === 'flutterwave_bank') {
      const { accountName } = await resolveBankAccount({
        accountNumber: input.accountNumber,
        bankCode: input.bankCode,
      });
      values = {
        userId: req.user!.id,
        rail: 'flutterwave_bank',
        accountName,
        bankCode: input.bankCode,
        bankName: input.bankName,
        accountNumber: input.accountNumber,
        paypalEmail: null,
      };
    } else {
      const [user] = await getDb().select().from(users).where(eq(users.id, req.user!.id));
      values = {
        userId: req.user!.id,
        rail: 'paypal',
        accountName: user ? `${user.firstName} ${user.lastName}` : input.paypalEmail,
        bankCode: null,
        bankName: null,
        accountNumber: null,
        paypalEmail: input.paypalEmail,
      };
    }

    const [row] = await getDb()
      .insert(payoutMethods)
      .values(values)
      .onConflictDoUpdate({ target: payoutMethods.userId, set: { ...values, updatedAt: new Date() } })
      .returning();
    res.json(toPayoutMethod(row));
  }),
);

// ── Government ID verification ──────────────────────────────────────────────

function govIdUrl(key: string | null): string | null {
  if (!key) return null;
  const base = env.r2.publicBaseUrl;
  return base ? `${base.replace(/\/$/, '')}/${key}` : key;
}

/** GET /me/gov-id — status of the signed-in user's own gov-ID verification. */
router.get(
  '/gov-id',
  asyncHandler(async (req, res) => {
    const [user] = await getDb().select().from(users).where(eq(users.id, req.user!.id));
    if (!user) throw new HttpError(401, 'Session expired or invalid');
    res.json({
      status: user.govIdStatus,
      fileName: user.govIdFileName ?? undefined,
      url: govIdUrl(user.govIdKey),
    });
  }),
);

/**
 * PUT /me/gov-id — submit (or resubmit after a rejection) a government-ID
 * document for review. Always resets status to 'pending' — not a booking
 * gate, so there's no reason to block a resubmit.
 */
router.put(
  '/gov-id',
  asyncHandler(async (req, res) => {
    const { key, fileName } = z.object({ key: z.string().min(1), fileName: z.string().min(1) }).parse(req.body);
    const [user] = await getDb()
      .update(users)
      .set({ govIdStatus: 'pending', govIdKey: key, govIdFileName: fileName })
      .where(eq(users.id, req.user!.id))
      .returning();
    if (!user) throw new HttpError(401, 'Session expired or invalid');
    res.json({ status: user.govIdStatus, fileName: user.govIdFileName ?? undefined, url: govIdUrl(user.govIdKey) });
  }),
);

// ── Documents: provider credentials + patient condition uploads ─────────────

/**
 * GET /me/documents — the signed-in user's own uploads, newest first.
 *
 * Two populations share this route because they share an owner: a provider's
 * credentials and a patient's condition photos (SOW 1.6). `?category=` narrows
 * to one — the patient's My Health screen asks for 'condition', the provider's
 * credential screen omits it and gets everything they uploaded.
 */
router.get(
  '/documents',
  auditAccess('document'),
  asyncHandler(async (req, res) => {
    const { category } = z
      .object({ category: z.enum(['license', 'certification', 'government-id', 'insurance', 'condition', 'other']).optional() })
      .parse(req.query);

    const rows = await getDb()
      .select()
      .from(documents)
      .where(category ? and(eq(documents.userId, req.user!.id), eq(documents.category, category)) : eq(documents.userId, req.user!.id))
      .orderBy(desc(documents.createdAt));
    res.json(rows.map(toDocument));
  }),
);

/**
 * POST /me/documents — record a document already uploaded to R2 via
 * /uploads/presign. The client sends the returned object key plus metadata;
 * the backend never sees the bytes.
 *
 * `appointmentId` (condition uploads only) links the file to a visit so the
 * treating provider sees it in the context it was sent for. It's validated as
 * the caller's own appointment: accepting any id would let a patient staple a
 * photo onto someone else's consultation.
 */
router.post(
  '/documents',
  auditAccess('document'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        name: z.string().min(1).max(120),
        category: z.enum(['license', 'certification', 'government-id', 'insurance', 'condition', 'other']),
        fileName: z.string().min(1).max(200),
        mimeType: z.string().min(1).max(120),
        sizeBytes: z.number().int().nonnegative(),
        key: z.string().min(1).optional(),
        appointmentId: z.string().uuid().optional(),
        description: z.string().max(1000).optional(),
      })
      .parse(req.body);

    if (input.appointmentId) {
      const [visit] = await getDb().select().from(appointments).where(eq(appointments.id, input.appointmentId));
      if (!visit || visit.patientId !== req.user!.id) throw new HttpError(404, 'Appointment not found');
    }

    const uploadedAt = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const [row] = await getDb()
      .insert(documents)
      .values({
        userId: req.user!.id,
        name: input.name,
        category: input.category,
        fileName: input.fileName,
        mimeType: input.mimeType,
        sizeBytes: input.sizeBytes,
        storageKey: input.key ?? null,
        appointmentId: input.appointmentId ?? null,
        description: input.description?.trim() || null,
        uploadedAt,
      })
      .returning();
    res.status(201).json(toDocument(row!));
  }),
);

/** DELETE /me/documents/:id — scoped to the owner. */
router.delete(
  '/documents/:id',
  auditAccess('document'),
  asyncHandler(async (req, res) => {
    const [row] = await getDb()
      .delete(documents)
      .where(and(eq(documents.id, param(req, 'id')), eq(documents.userId, req.user!.id)))
      .returning();
    if (!row) throw new HttpError(404, 'Document not found');
    res.json({ ok: true });
  }),
);

// ── Biometrics (vitals, patient self-view/report) ───────────────────────────

/** GET /me/biometrics — the signed-in patient's own current vitals, or null. */
router.get(
  '/biometrics',
  asyncHandler(async (req, res) => {
    const [row] = await getDb().select().from(biometrics).where(eq(biometrics.patientId, req.user!.id));
    res.json(toBiometrics(row));
  }),
);

/** PUT /me/biometrics — self-report vitals (e.g. from a home cuff/scale). */
router.put(
  '/biometrics',
  asyncHandler(async (req, res) => {
    const input = biometricsInputSchema.parse(req.body);
    const row = await upsertBiometrics(req.user!.id, input);
    res.status(201).json(toBiometrics(row));
  }),
);

// ── Prescriptions (patient self-view) ───────────────────────────────────────

/**
 * GET /me/prescriptions — the signed-in patient's own medication record
 * (current + historical), read-only. Scoped to req.user.id; only a prescriber
 * can add to it (via /practice/patients/:id/prescriptions).
 *
 * Excludes anything tagged with a dependentId: those are a DEPENDENT's
 * medications, not the account holder's own — see GET /me/dependents/:id/prescriptions.
 * Without this filter, a proxy's own "current medications" list would include
 * their child's amoxicillin as if it were their own.
 */
router.get(
  '/prescriptions',
  auditAccess('prescription'),
  asyncHandler(async (req, res) => {
    const rows = await getDb()
      .select()
      .from(prescriptions)
      .where(and(eq(prescriptions.patientId, req.user!.id), isNull(prescriptions.dependentId)))
      .orderBy(desc(prescriptions.createdAt));
    // Resolve referred-pharmacy names in one query — a bare rows.map(toPrescription)
    // would hand Array.map's index in as the pharmacy name.
    const names = await pharmacyNamesFor(rows);
    res.json(rows.map((r) => toPrescription(r, r.pharmacyId ? names.get(r.pharmacyId) : undefined)));
  }),
);

/**
 * GET /me/dependents/:id/prescriptions — the same self-view, scoped to one of
 * the signed-in proxy's dependents instead of the account holder.
 */
router.get(
  '/dependents/:id/prescriptions',
  auditAccess('prescription'),
  asyncHandler(async (req, res) => {
    const dependentId = param(req, 'id');
    await ownedDependent(req.user!.id, dependentId);
    const rows = await getDb()
      .select()
      .from(prescriptions)
      .where(and(eq(prescriptions.patientId, req.user!.id), eq(prescriptions.dependentId, dependentId)))
      .orderBy(desc(prescriptions.createdAt));
    const names = await pharmacyNamesFor(rows);
    res.json(rows.map((r) => toPrescription(r, r.pharmacyId ? names.get(r.pharmacyId) : undefined)));
  }),
);

/**
 * Project a medical note down to the fields a non-clinician (the patient
 * themselves, or a proxy standing in for their dependent) is allowed to see.
 *
 * Deliberately NOT the whole SOAP note. The reader sees the parts written to
 * be acted on — why they came, what was diagnosed, and what to do next —
 * while `subjective`, `objective`, `assessment` and the amendment trail stay
 * provider-only. Those carry working clinical shorthand and provisional
 * reasoning; exposing them changes how clinicians write notes, which is a
 * decision to take deliberately rather than by leaving a field in a serializer.
 */
function toPatientVisitNote(n: typeof medicalNotes.$inferSelect) {
  return {
    id: n.id,
    /** The visit this note documents — lets Appointment Details show its outcome. */
    appointmentId: n.appointmentId ?? undefined,
    date: n.date,
    visitType: n.visitType ?? undefined,
    doctorName: n.doctorName,
    doctorSpecialty: n.doctorSpecialty,
    reason: n.reason,
    primaryDiagnosis: n.primaryDiagnosis ?? undefined,
    secondaryDiagnoses: n.secondaryDiagnoses ?? [],
    plan: n.plan,
    createdAt: n.createdAt.toISOString(),
  };
}

/**
 * GET /me/notes — the signed-in patient's own visit notes, read-only.
 * Drafts are excluded outright: an unfinished note is not a record yet.
 * Excludes anything tagged with a dependentId — see the /prescriptions note
 * above on why records about someone else must not surface in a self view.
 */
router.get(
  '/notes',
  auditAccess('medical_note'),
  asyncHandler(async (req, res) => {
    const rows = await getDb()
      .select()
      .from(medicalNotes)
      .where(
        and(eq(medicalNotes.patientId, req.user!.id), eq(medicalNotes.status, 'final'), isNull(medicalNotes.dependentId)),
      )
      .orderBy(desc(medicalNotes.createdAt));
    res.json(rows.map(toPatientVisitNote));
  }),
);

/** GET /me/dependents/:id/notes — the same view, scoped to one dependent. */
router.get(
  '/dependents/:id/notes',
  auditAccess('medical_note'),
  asyncHandler(async (req, res) => {
    const dependentId = param(req, 'id');
    await ownedDependent(req.user!.id, dependentId);
    const rows = await getDb()
      .select()
      .from(medicalNotes)
      .where(
        and(
          eq(medicalNotes.patientId, req.user!.id),
          eq(medicalNotes.dependentId, dependentId),
          eq(medicalNotes.status, 'final'),
        ),
      )
      .orderBy(desc(medicalNotes.createdAt));
    res.json(rows.map(toPatientVisitNote));
  }),
);

// ── Labs (patient self) ─────────────────────────────────────────────────────

/**
 * GET /me/labs — the signed-in patient's own lab results.
 * Excludes anything tagged with a dependentId — see the /prescriptions note
 * above on why records about someone else must not surface in a self view.
 */
router.get(
  '/labs',
  auditAccess('lab'),
  asyncHandler(async (req, res) => {
    const rows = await getDb()
      .select()
      .from(labs)
      .where(and(eq(labs.patientId, req.user!.id), isNull(labs.dependentId)))
      .orderBy(desc(labs.createdAt));
    res.json(rows.map((r) => toLab(r)));
  }),
);

/** GET /me/dependents/:id/labs — the same self-view, scoped to one dependent. */
router.get(
  '/dependents/:id/labs',
  auditAccess('lab'),
  asyncHandler(async (req, res) => {
    const dependentId = param(req, 'id');
    await ownedDependent(req.user!.id, dependentId);
    const rows = await getDb()
      .select()
      .from(labs)
      .where(and(eq(labs.patientId, req.user!.id), eq(labs.dependentId, dependentId)))
      .orderBy(desc(labs.createdAt));
    res.json(rows.map((r) => toLab(r)));
  }),
);

/**
 * POST /me/labs — patient logs their own result (e.g. an outside test), or a
 * proxy logs one for a dependent by including dependentId — validated against
 * the caller's own dependents, so nobody can tag a result onto someone else's.
 */
router.post(
  '/labs',
  auditAccess('lab'),
  asyncHandler(async (req, res) => {
    const input = labInputSchema.parse(req.body);
    if (input.dependentId) await ownedDependent(req.user!.id, input.dependentId);
    const row = await insertLab(req.user!.id, input);
    const depName = row.dependentId ? (await dependentNamesFor([row.dependentId])).get(row.dependentId) : undefined;
    res.status(201).json(toLab(row, depName));
  }),
);

/** DELETE /me/labs/:id — scoped to the owner. */
router.delete(
  '/labs/:id',
  auditAccess('lab'),
  asyncHandler(async (req, res) => {
    const [row] = await getDb()
      .delete(labs)
      .where(and(eq(labs.id, param(req, 'id')), eq(labs.patientId, req.user!.id)))
      .returning();
    if (!row) throw new HttpError(404, 'Lab result not found');
    res.json({ ok: true });
  }),
);

// ── Conditions (patient self, read-only) ────────────────────────────────────
//
// Patients cannot write conditions — the problem list is provider-authored.
// The "this looks wrong" affordance opens the existing support/message flow;
// it does not mutate the chart.

/** GET /me/conditions — the signed-in patient's own problem list. */
router.get(
  '/conditions',
  auditAccess('patient_condition'),
  asyncHandler(async (req, res) => {
    const rows = await getDb()
      .select()
      .from(patientConditions)
      .where(and(eq(patientConditions.patientId, req.user!.id), isNull(patientConditions.dependentId)))
      .orderBy(desc(patientConditions.createdAt));
    res.json(rows.map((r) => toCondition(r)));
  }),
);

/** GET /me/dependents/:id/conditions — the same self-view, scoped to one dependent. */
router.get(
  '/dependents/:id/conditions',
  auditAccess('patient_condition'),
  asyncHandler(async (req, res) => {
    const dependentId = param(req, 'id');
    await ownedDependent(req.user!.id, dependentId);
    const rows = await getDb()
      .select()
      .from(patientConditions)
      .where(and(eq(patientConditions.patientId, req.user!.id), eq(patientConditions.dependentId, dependentId)))
      .orderBy(desc(patientConditions.createdAt));
    res.json(rows.map((r) => toCondition(r)));
  }),
);

// ── Symptom logs (patient self) ──────────────────────────────────────────────
//
// Wellness data the patient owns outright — like /me/dependents, not
// auditAccess-wrapped (that's reserved for clinical records a provider
// touches). `suggestedCode` is never taken from the client at face value:
// it's re-validated against icd10_codes and silently dropped if unknown,
// since it's a search hint for the provider's picker, not a clinical fact.

const symptomLogInputSchema = z.object({
  symptomKey: z.string().min(1).max(80),
  suggestedCode: z.string().max(10).optional(),
  severity: z.number().int().min(1).max(5).optional(),
  startedAt: z.string().min(1).max(40),
  appointmentId: z.string().uuid().optional(),
  notes: z.string().max(1000).optional(),
});

const symptomLogUpdateSchema = z.object({
  severity: z.number().int().min(1).max(5).optional(),
  notes: z.string().max(1000).optional(),
  resolvedAt: z.string().datetime().optional(),
});

/** GET /me/symptoms — the signed-in patient's own symptom log. */
router.get(
  '/symptoms',
  asyncHandler(async (req, res) => {
    const rows = await getDb()
      .select()
      .from(symptomLogs)
      .where(eq(symptomLogs.userId, req.user!.id))
      .orderBy(desc(symptomLogs.createdAt));
    res.json(rows.map(toSymptomLog));
  }),
);

/** POST /me/symptoms */
router.post(
  '/symptoms',
  asyncHandler(async (req, res) => {
    const input = symptomLogInputSchema.parse(req.body);
    const db = getDb();
    if (input.appointmentId) {
      const [visit] = await db.select().from(appointments).where(eq(appointments.id, input.appointmentId));
      if (!visit || visit.patientId !== req.user!.id) throw new HttpError(404, 'Appointment not found');
    }
    let suggestedCode: string | null = null;
    if (input.suggestedCode) {
      const [code] = await db.select().from(icd10Codes).where(eq(icd10Codes.code, input.suggestedCode));
      if (code) suggestedCode = code.code;
    }
    const [row] = await db
      .insert(symptomLogs)
      .values({
        userId: req.user!.id,
        symptomKey: input.symptomKey,
        suggestedCode,
        severity: input.severity ?? null,
        startedAt: input.startedAt,
        appointmentId: input.appointmentId ?? null,
        notes: input.notes ?? null,
      })
      .returning();
    res.status(201).json(toSymptomLog(row!));
  }),
);

/** PATCH /me/symptoms/:id — severity, notes, resolvedAt only; the symptom itself can't change. */
router.patch(
  '/symptoms/:id',
  asyncHandler(async (req, res) => {
    const input = symptomLogUpdateSchema.parse(req.body);
    const db = getDb();
    const [existing] = await db
      .select()
      .from(symptomLogs)
      .where(and(eq(symptomLogs.id, param(req, 'id')), eq(symptomLogs.userId, req.user!.id)));
    if (!existing) throw new HttpError(404, 'Symptom log not found');
    const [row] = await db
      .update(symptomLogs)
      .set({
        severity: input.severity ?? existing.severity,
        notes: input.notes ?? existing.notes,
        resolvedAt: input.resolvedAt ? new Date(input.resolvedAt) : existing.resolvedAt,
      })
      .where(eq(symptomLogs.id, existing.id))
      .returning();
    res.json(toSymptomLog(row!));
  }),
);

/** DELETE /me/symptoms/:id — scoped to the owner. */
router.delete(
  '/symptoms/:id',
  asyncHandler(async (req, res) => {
    const [row] = await getDb()
      .delete(symptomLogs)
      .where(and(eq(symptomLogs.id, param(req, 'id')), eq(symptomLogs.userId, req.user!.id)))
      .returning();
    if (!row) throw new HttpError(404, 'Symptom log not found');
    res.status(204).send();
  }),
);

// ── Settings ────────────────────────────────────────────────────────────────

function toSettings(s: UserSettingsRow) {
  return {
    pushNotifications: s.pushNotifications,
    emailNotifications: s.emailNotifications,
    smsNotifications: s.smsNotifications,
    darkMode: s.darkMode,
    locationAccess: s.locationAccess,
  };
}

/** The defaults a user gets before they've ever saved settings. */
const DEFAULT_SETTINGS = {
  pushNotifications: true,
  emailNotifications: true,
  smsNotifications: false,
  darkMode: false,
  locationAccess: true,
};

/** GET /me/settings — defaults (not 404) when no row exists yet. */
router.get(
  '/settings',
  asyncHandler(async (req, res) => {
    const [row] = await getDb().select().from(userSettings).where(eq(userSettings.userId, req.user!.id));
    res.json(row ? toSettings(row) : DEFAULT_SETTINGS);
  }),
);

/**
 * PATCH /me/settings — partial update, upserting on first save.
 *
 * These flags are advisory for future push/email fan-out. Transactional
 * messages (OTP codes, password resets) are always delivered regardless —
 * they're not marketing, and silencing them would lock people out.
 */
router.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        pushNotifications: z.boolean().optional(),
        emailNotifications: z.boolean().optional(),
        smsNotifications: z.boolean().optional(),
        darkMode: z.boolean().optional(),
        locationAccess: z.boolean().optional(),
      })
      .parse(req.body);
    if (!Object.keys(input).length) throw new HttpError(400, 'Nothing to update.');

    const [row] = await getDb()
      .insert(userSettings)
      .values({ ...DEFAULT_SETTINGS, ...input, userId: req.user!.id })
      .onConflictDoUpdate({
        target: userSettings.userId,
        set: { ...input, updatedAt: new Date() },
      })
      .returning();
    res.json(toSettings(row!));
  }),
);

// ── Payment history ─────────────────────────────────────────────────────────

/**
 * GET /me/payments — every settled payment this patient made, newest first.
 *
 * `amount`/`currency` are what was actually charged at the gateway (USD for
 * PayPal, NGN for Flutterwave) — do not sum these across rows, they mix
 * currencies. The breakdown fields (consultationFee/serviceCharge/vat/
 * discount) are always canonical NGN regardless of gateway, so summable
 * client-side for a "total spent" figure (same reasoning as
 * routes/admin.ts's revenue stat).
 */
router.get(
  '/payments',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const rows = await db
      .select({ payment: payments, appt: appointments })
      .from(payments)
      .innerJoin(appointments, eq(payments.appointmentId, appointments.id))
      .where(and(eq(appointments.patientId, req.user!.id), eq(payments.status, 'succeeded')))
      .orderBy(desc(payments.createdAt));

    res.json(
      rows.map(({ payment, appt }) => ({
        id: payment.id,
        doctorName: appt.doctorName,
        specialty: appt.specialty,
        visitType: appt.type,
        date: appt.date,
        time: appt.time,
        provider: payment.provider,
        amount: payment.amount,
        currency: payment.currency,
        consultationFee: payment.consultationFee ?? undefined,
        serviceCharge: payment.serviceCharge ?? undefined,
        vat: payment.vat ?? undefined,
        discount: payment.discount,
        promoCode: payment.promoCode ?? undefined,
        createdAt: payment.createdAt.toISOString(),
      })),
    );
  }),
);

export default router;
