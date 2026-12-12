import { Router } from 'express';
import { and, desc, eq, gte, inArray, isNull, lt, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import {
  appointments,
  biometrics,
  conversations,
  dependents,
  doctors,
  documents,
  earningsLedger,
  icd10Codes,
  labs,
  medicalNotes,
  patientBlocks,
  patientConditions,
  payments,
  payouts,
  pharmacies,
  pharmacyPreferences,
  prescriptions,
  providerCodeFavorites,
  rosterPatients,
  symptomLogs,
  users,
  vitalsChanges,
  type AppointmentRow,
  type BiometricsRow,
  type CodedDiagnosis,
  type DoctorTimeOffRow,
  type DocumentRow,
  type EarningsLedgerRow,
  type LabRow,
  type MedicalNoteRow,
  type NoteAmendment,
  type PatientConditionRow,
  type PrescriptionRow,
  type SymptomLogRow,
  type VitalsChangeRow,
} from '../db/schema';
import { randomUUID } from 'node:crypto';
import { configured, env } from '../config/env';
import { isBlocked } from '../lib/blocks';
import { setChannelFrozen } from '../services/stream';
import { HttpError } from '../lib/errors';
import { refillsLeft } from '../lib/prescriptions';
import { asyncHandler, param } from '../lib/http';
import { formatClockTime, formatJoined, formatNaira } from '../lib/format';
import { auditAccess } from '../middleware/audit';
import { requireAuth, requireAccountType } from '../middleware/auth';
import {
  addTimeOff,
  contiguousDurations,
  findOpenSlot,
  getAvailableSlots,
  getDoctorAvailability,
  getTimeOff,
  liveAppointmentsOverlapping,
  removeTimeOff,
  setDoctorAvailability,
} from '../services/availability';
import { formatLagosClockTime, formatLagosDate, lagosDateTimeToUtc } from '../lib/timezone';
import { createAndDispatchPayout } from '../services/payouts';
import { bucketKey, bucketLabel, bucketsIn, pctChange, resolveRange } from '../services/revenue';
import { notify } from '../services/notify';
import { emailPatientCopy, emailPharmacyReferral, prescriptionPatient } from '../services/prescriptionEmail';
import { patientNameFor, patientNamesFor, toAppointment } from './appointments';
import { capabilitiesFor } from '../lib/providerCapabilities';

const router = Router();
// 'Provider' covers Nurse/Therapist accounts too (Batch 3 Phase 2) — capability
// (can this specific provider prescribe/order labs) is a narrower, per-route
// check below, not an account-type gate.
router.use(requireAuth, requireAccountType('Doctor', 'Provider', 'Admin'));

/** Resolve the doctor profile linked to the signed-in doctor user (if any). */
async function doctorIdFor(userId: string): Promise<string | null> {
  const db = getDb();
  const [row] = await db.select().from(doctors).where(eq(doctors.userId, userId));
  return row?.id ?? null;
}

/**
 * Resolve a roster-patient id (what doctor-facing screens pass in the URL) to
 * the real account id doctor-authored records should be stored/queried
 * against — so a patient with an app account sees them in their own self-view
 * (/me/prescriptions, /me/labs). Unlinked roster entries (walk-ins, demo-only
 * names) resolve to themselves, exactly as before this link existed.
 *
 * Self-healing: when not yet linked, tries a one-shot match — a patient user
 * who has a real appointment with this doctor AND whose name matches the
 * roster entry exactly (case-insensitive). The appointment is the proof the
 * two rows are the same person; ambiguous or no match is left unlinked rather
 * than guessing wrong. Once linked, the match is persisted and skipped next
 * time.
 */
async function resolvePatientId(rosterId: string): Promise<string> {
  const db = getDb();
  const [roster] = await db.select().from(rosterPatients).where(eq(rosterPatients.id, rosterId));
  if (!roster) return rosterId; // not a roster row — use as-is (defensive, shouldn't happen)
  if (roster.userId) return roster.userId;

  const patientIds = [
    ...new Set(
      (
        await db
          .select({ patientId: appointments.patientId })
          .from(appointments)
          .where(eq(appointments.doctorId, roster.doctorId))
      ).map((a) => a.patientId),
    ),
  ];
  if (!patientIds.length) return rosterId;

  const candidates = await db.select().from(users).where(inArray(users.id, patientIds));
  const target = roster.name.trim().toLowerCase();
  const matches = candidates.filter((u) => `${u.firstName} ${u.lastName}`.trim().toLowerCase() === target);
  if (matches.length !== 1) return rosterId; // no match or ambiguous — stay unlinked

  await db.update(rosterPatients).set({ userId: matches[0].id }).where(eq(rosterPatients.id, rosterId));
  return matches[0].id;
}

/**
 * Resolve dependent names for a batch of clinical rows in one query — the
 * same shape as pharmacyNamesFor below, so an N-row list doesn't become N+1
 * lookups just to show "for Chidi" instead of a bare id.
 */
export async function dependentNamesFor(ids: (string | null | undefined)[]): Promise<Map<string, string>> {
  const uniq = [...new Set(ids.filter((id): id is string => !!id))];
  if (!uniq.length) return new Map();
  const rows = await getDb().select().from(dependents).where(inArray(dependents.id, uniq));
  return new Map(rows.map((d) => [d.id, `${d.firstName} ${d.lastName}`.trim()]));
}

/**
 * Validate that `dependentId` actually belongs to `patientId` (a real account,
 * not a roster id) before letting a doctor tag a clinical record with it — a
 * doctor should not be able to attribute a record to someone else's dependent
 * by guessing an id. Mirrors the ownership check in POST /appointments,
 * checked against the resolved patient rather than req.user since the caller
 * here is the doctor, not the account holder.
 */
export async function ownedDependent(patientId: string, dependentId: string): Promise<void> {
  const [dep] = await getDb()
    .select()
    .from(dependents)
    .where(and(eq(dependents.id, dependentId), eq(dependents.userId, patientId)));
  if (!dep) throw new HttpError(404, 'Dependent not found');
}

/**
 * Load an appointment that belongs to the signed-in doctor's practice.
 * Ownership is enforced here so accept/decline can never touch someone
 * else's appointment.
 */
async function ownedAppointment(userId: string, appointmentId: string) {
  const db = getDb();
  const docId = await doctorIdFor(userId);
  if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
  const [row] = await db
    .select()
    .from(appointments)
    .where(and(eq(appointments.id, appointmentId), eq(appointments.doctorId, docId)));
  if (!row) throw new HttpError(404, 'Appointment not found');
  return row;
}

/** GET /practice/patients — the doctor's patient roster. */
router.get(
  '/patients',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    const rows = docId
      ? await db.select().from(rosterPatients).where(eq(rosterPatients.doctorId, docId))
      : await db.select().from(rosterPatients);

    // Roster entries linked to a real account (rosterPatients.userId — set by
    // resolvePatientId once a name match succeeds) may have their own
    // dependents; surfaced here so the prescribe/lab-add screens can offer
    // "who is this for" instead of always attributing to the account holder.
    // Unlinked rows (no real account yet) can't have dependents to show.
    const linkedIds = [...new Set(rows.map((p) => p.userId).filter((id): id is string => !!id))];
    const depRows = linkedIds.length
      ? await db.select().from(dependents).where(inArray(dependents.userId, linkedIds))
      : [];
    const depsByUser = new Map<string, { id: string; firstName: string; lastName: string }[]>();
    for (const d of depRows) {
      const list = depsByUser.get(d.userId) ?? [];
      list.push({ id: d.id, firstName: d.firstName, lastName: d.lastName });
      depsByUser.set(d.userId, list);
    }

    res.json(
      rows.map((p) => ({
        id: p.id,
        name: p.name,
        age: p.age,
        gender: p.gender,
        condition: p.condition,
        lastVisit: p.lastVisit,
        dependents: p.userId ? (depsByUser.get(p.userId) ?? []) : [],
        // The real account behind this roster entry, when linked. Roster ids
        // and user ids are separate spaces (see rosterPatients.userId), so
        // this is the only way to match a roster patient to their own
        // appointments — which starting a call requires.
        userId: p.userId ?? undefined,
      })),
    );
  }),
);

// ── Biometrics (vitals) ─────────────────────────────────────────────────────

export function toBiometrics(b: BiometricsRow | undefined) {
  if (!b) return null;
  return {
    bloodPressure: b.bloodPressure ?? undefined,
    heartRate: b.heartRate ?? undefined,
    temperature: b.temperature ?? undefined,
    weight: b.weight ?? undefined,
    height: b.height ?? undefined,
    bmi: b.bmi ?? undefined,
    bloodType: b.bloodType ?? undefined,
    recordedAt: b.recordedAt,
  };
}

export const biometricsInputSchema = z.object({
  bloodPressure: z.string().max(20).optional(),
  heartRate: z.string().max(20).optional(),
  temperature: z.string().max(20).optional(),
  weight: z.string().max(20).optional(),
  height: z.string().max(20).optional(),
  bmi: z.string().max(20).optional(),
  bloodType: z.string().max(10).optional(),
});

/** Upsert the one vitals row for `patientId` — shared by both the doctor and patient-self-service routes below. */
export async function upsertBiometrics(patientId: string, input: z.infer<typeof biometricsInputSchema>): Promise<BiometricsRow> {
  const values = {
    patientId,
    bloodPressure: input.bloodPressure ?? null,
    heartRate: input.heartRate ?? null,
    temperature: input.temperature ?? null,
    weight: input.weight ?? null,
    height: input.height ?? null,
    bmi: input.bmi ?? null,
    bloodType: input.bloodType ?? null,
    recordedAt: new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }),
  };
  const [row] = await getDb()
    .insert(biometrics)
    .values(values)
    .onConflictDoUpdate({ target: biometrics.patientId, set: { ...values, updatedAt: new Date() } })
    .returning();
  return row!;
}

/** GET /practice/patients/:patientId/biometrics — a roster patient's current vitals, or null if none recorded. */
router.get(
  '/patients/:patientId/biometrics',
  asyncHandler(async (req, res) => {
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const [row] = await getDb().select().from(biometrics).where(eq(biometrics.patientId, patientId));
    res.json(toBiometrics(row));
  }),
);

/** The vitals whose changes are audited (client feedback, Dec 2026). */
const AUDITED_VITALS = ['height', 'weight', 'bmi'] as const;
const VITALS_CHANGE_REASONS = ['lost_weight', 'gained_weight', 'inaccurate', 'other'] as const;

function toVitalsChange(c: VitalsChangeRow) {
  return {
    id: c.id,
    field: c.field,
    oldValue: c.oldValue ?? undefined,
    newValue: c.newValue ?? undefined,
    reason: c.reason,
    note: c.note ?? undefined,
    changedByName: c.changedByName,
    createdAt: c.createdAt.toISOString(),
  };
}

/**
 * PUT /practice/patients/:patientId/biometrics — record/update a roster
 * patient's vitals.
 *
 * Changing a height, weight or BMI that was already recorded needs a reason
 * (client feedback, Dec 2026): who and when come from the session, but only
 * the doctor knows why the number moved. First-time values are logged as
 * 'initial' without asking.
 */
router.put(
  '/patients/:patientId/biometrics',
  asyncHandler(async (req, res) => {
    const { reason, reasonNote, ...input } = biometricsInputSchema
      .extend({
        reason: z.enum(VITALS_CHANGE_REASONS).optional(),
        reasonNote: z.string().max(300).optional(),
      })
      .parse(req.body);
    const db = getDb();
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const [before] = await db.select().from(biometrics).where(eq(biometrics.patientId, patientId));

    const clean = (v: string | null | undefined) => v?.trim() || null;
    const changes = AUDITED_VITALS.map((field) => ({ field, oldValue: clean(before?.[field]), newValue: clean(input[field]) }))
      .filter((c) => c.oldValue !== c.newValue);
    const corrections = changes.filter((c) => c.oldValue !== null);
    if (corrections.length) {
      if (!reason) throw new HttpError(400, 'Give a reason for changing height, weight or BMI.');
      if (reason === 'other' && !reasonNote?.trim()) throw new HttpError(400, 'Describe the reason for this change.');
    }

    const row = await upsertBiometrics(patientId, input);
    if (changes.length) {
      const docId = await doctorIdFor(req.user!.id);
      const [doc] = docId ? await db.select().from(doctors).where(eq(doctors.id, docId)) : [];
      await db.insert(vitalsChanges).values(
        changes.map((c) => ({
          patientId,
          field: c.field,
          oldValue: c.oldValue,
          newValue: c.newValue,
          reason: c.oldValue === null ? ('initial' as const) : reason!,
          note: c.oldValue === null ? null : reasonNote?.trim() || null,
          changedByUserId: req.user!.id,
          changedByName: doc?.name ?? req.user!.email,
        })),
      );
    }
    res.status(201).json(toBiometrics(row));
  }),
);

/** GET /practice/patients/:patientId/vitals-history — who changed height/weight/BMI, when and why, newest first. */
router.get(
  '/patients/:patientId/vitals-history',
  asyncHandler(async (req, res) => {
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const rows = await getDb()
      .select()
      .from(vitalsChanges)
      .where(eq(vitalsChanges.patientId, patientId))
      .orderBy(desc(vitalsChanges.createdAt))
      .limit(50);
    res.json(rows.map(toVitalsChange));
  }),
);

// ── Patient blocks ──────────────────────────────────────────────────────────

/**
 * Freeze (or thaw) the existing thread between this provider and patient, so
 * a block also stops messages in a conversation that already exists. Best
 * effort: the block itself is already saved and enforced on new threads.
 */
async function freezeThread(doctorId: string, patientUserId: string, frozen: boolean): Promise<void> {
  if (!configured.stream()) return;
  const [conv] = await getDb()
    .select({ id: conversations.id })
    .from(conversations)
    .where(and(eq(conversations.doctorId, doctorId), eq(conversations.patientId, patientUserId)));
  if (!conv) return;
  try {
    await setChannelFrozen(conv.id, frozen);
  } catch (err) {
    console.error('[stream] setChannelFrozen failed:', err instanceof Error ? err.message : err);
  }
}

/** GET /practice/patients/:patientId/block — whether the signed-in provider has blocked this patient. */
router.get(
  '/patients/:patientId/block',
  asyncHandler(async (req, res) => {
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) return void res.json({ blocked: false });
    const db = getDb();
    const patientUserId = await resolvePatientId(param(req, 'patientId'));
    const [row] = await db
      .select()
      .from(patientBlocks)
      .where(and(eq(patientBlocks.doctorId, docId), eq(patientBlocks.patientUserId, patientUserId)));
    res.json(row ? { blocked: true, reason: row.reason ?? undefined, since: row.createdAt.toISOString() } : { blocked: false });
  }),
);

/**
 * POST /practice/patients/:patientId/block — stop this patient booking or
 * starting conversations with the signed-in provider. Existing visits are
 * left alone: cancelling them is a separate, deliberate step.
 */
router.post(
  '/patients/:patientId/block',
  auditAccess('patient_block'),
  asyncHandler(async (req, res) => {
    const { reason } = z.object({ reason: z.string().max(300).optional() }).parse(req.body ?? {});
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'Only providers can block patients.');
    const db = getDb();
    const patientUserId = await resolvePatientId(param(req, 'patientId'));
    const [user] = await db.select({ id: users.id }).from(users).where(eq(users.id, patientUserId));
    if (!user) throw new HttpError(409, "This patient doesn't have an app account, so there's nothing to block.");
    const [row] = await db
      .insert(patientBlocks)
      .values({ doctorId: docId, patientUserId, reason: reason?.trim() || null })
      .onConflictDoUpdate({ target: [patientBlocks.doctorId, patientBlocks.patientUserId], set: { reason: reason?.trim() || null } })
      .returning();
    await freezeThread(docId, patientUserId, true);
    res.status(201).json({ blocked: true, reason: row!.reason ?? undefined, since: row!.createdAt.toISOString() });
  }),
);

/** DELETE /practice/patients/:patientId/block — lift the block. */
router.delete(
  '/patients/:patientId/block',
  auditAccess('patient_block'),
  asyncHandler(async (req, res) => {
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'Only providers can block patients.');
    const patientUserId = await resolvePatientId(param(req, 'patientId'));
    await getDb()
      .delete(patientBlocks)
      .where(and(eq(patientBlocks.doctorId, docId), eq(patientBlocks.patientUserId, patientUserId)));
    await freezeThread(docId, patientUserId, false);
    res.json({ blocked: false });
  }),
);

/** Shape returned/accepted for a single availability block. */
function toAvailabilityBlock(b: { id: string; weekday: number; startMinute: number; endMinute: number; slotMinutes: number }) {
  return { id: b.id, weekday: b.weekday, startMinute: b.startMinute, endMinute: b.endMinute, slotMinutes: b.slotMinutes };
}

/** GET /practice/availability — the signed-in doctor's recurring weekly working hours. */
router.get(
  '/availability',
  asyncHandler(async (req, res) => {
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) {
      res.json([]); // no linked profile yet
      return;
    }
    const blocks = await getDoctorAvailability(docId);
    res.json(blocks.map(toAvailabilityBlock));
  }),
);

const availabilityBlockInputSchema = z
  .object({
    weekday: z.number().int().min(0).max(6),
    startMinute: z.number().int().min(0).max(1439),
    endMinute: z.number().int().min(1).max(1440),
    slotMinutes: z.number().int().positive().default(60),
  })
  .refine((b) => b.endMinute > b.startMinute, { message: 'End time must be after start time.' });

/**
 * PUT /practice/availability — replace the signed-in doctor's whole weekly
 * schedule in one call, matching the "set my hours" screen's single Save
 * button rather than editing one block at a time.
 */
router.put(
  '/availability',
  asyncHandler(async (req, res) => {
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    const { blocks } = z.object({ blocks: z.array(availabilityBlockInputSchema) }).parse(req.body);
    const saved = await setDoctorAvailability(docId, blocks);
    res.json(saved.map(toAvailabilityBlock));
  }),
);

/**
 * GET /practice/appointments — the doctor's own appointments.
 *
 * Separate from GET /appointments, which is scoped to the signed-in *patient*.
 * The patient's name replaces doctorName in the `doctor` field so the shared
 * appointment card always shows the counterparty.
 */
router.get(
  '/appointments',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) {
      res.json([]); // no linked profile yet — an empty practice, not an error
      return;
    }

    const rows = await db
      .select()
      .from(appointments)
      .where(eq(appointments.doctorId, docId))
      .orderBy(desc(appointments.createdAt));

    res.json(await toPracticeAppointments(docId, rows));
  }),
);

/** Whole years since a DD-MM-YYYY date of birth (how dependents.dob is stored), or undefined if unparseable. */
function ageFromDmy(dob: string): number | undefined {
  const m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(dob.trim());
  if (!m) return undefined;
  const [day, month, year] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const now = new Date();
  let age = now.getFullYear() - year;
  if (now.getMonth() + 1 < month || (now.getMonth() + 1 === month && now.getDate() < day)) age -= 1;
  return age >= 0 && age < 150 ? age : undefined;
}

/**
 * Map appointment rows to the doctor-scoped contract — the shape GET
 * /practice/appointments has always returned, plus `patientAge` for the
 * scheduler card. Every lookup is batched, so a list costs a fixed handful of
 * queries rather than one per row.
 *
 * `doctor` is the counterparty label — the account the doctor deals with.
 * `patientName` is who the visit is actually FOR, which differs on a proxy
 * booking (the dependent, not the account holder who booked it); the age
 * follows the same person.
 */
async function toPracticeAppointments(docId: string, rows: AppointmentRow[]) {
  const db = getDb();
  const patientIds = [...new Set(rows.map((r) => r.patientId))];
  const patients = patientIds.length ? await db.select().from(users).where(inArray(users.id, patientIds)) : [];
  const nameById = new Map(patients.map((p) => [p.id, `${p.firstName} ${p.lastName}`]));

  // Ages come from the doctor's own roster (the only place an account holder's
  // age is recorded) and from a dependent's date of birth.
  const roster = patientIds.length
    ? await db
        .select({ userId: rosterPatients.userId, age: rosterPatients.age })
        .from(rosterPatients)
        .where(and(eq(rosterPatients.doctorId, docId), inArray(rosterPatients.userId, patientIds)))
    : [];
  const ageByUser = new Map(roster.map((r) => [r.userId!, r.age]));
  const dependentIds = [...new Set(rows.map((r) => r.dependentId).filter((id): id is string => !!id))];
  const deps = dependentIds.length ? await db.select().from(dependents).where(inArray(dependents.id, dependentIds)) : [];
  const ageByDependent = new Map(deps.map((d) => [d.id, ageFromDmy(d.dob)]));

  const patientNames = await patientNamesFor(rows);
  return rows.map((r) => ({
    ...toAppointment(r, patientNames.get(r.id)),
    doctor: nameById.get(r.patientId) ?? 'Patient',
    // The account this visit belongs to. Doctor-scoped only, and the
    // Appointment contract has always documented it as required here —
    // without it a schedule entry can only be matched to a patient by
    // display name, and starting a call needs an exact match.
    patientId: r.patientId,
    patientAge: r.dependentId ? ageByDependent.get(r.dependentId) : ageByUser.get(r.patientId),
  }));
}

const YMD = /^\d{4}-\d{2}-\d{2}$/;

/**
 * GET /practice/slots?date=YYYY-MM-DD — the signed-in doctor's own open slots
 * for a day: the same list patients book from (working hours, minus bookings,
 * minus blocked time), so a doctor-scheduled visit can never land somewhere a
 * patient couldn't.
 */
router.get(
  '/slots',
  asyncHandler(async (req, res) => {
    const { date } = z.object({ date: z.string().regex(YMD) }).parse(req.query);
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    res.json({ date, slots: await getAvailableSlots(docId, date) });
  }),
);

/**
 * POST /practice/appointments — the doctor books a visit for one of their
 * patients.
 *
 * Skips the approval step (the doctor IS the approver) and starts at
 * 'pending_payment': the patient is notified and pays through the normal
 * checkout, and only the verified payment webhook confirms it — the same
 * money path as a patient-requested visit, so earnings, receipts and payouts
 * need nothing new.
 *
 * Only a patient with a real account can be booked: `patientId` is the
 * doctor's roster id, which must resolve to an app user. A walk-in roster
 * entry has nobody to notify or bill.
 *
 * The visit must start on one of the doctor's open slots and may run across
 * consecutive open slots (see contiguousDurations) — never past working
 * hours, into blocked time, or over another booking.
 */
router.post(
  '/appointments',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        /** The doctor's roster id for the patient (what the Patients tab carries). */
        patientId: z.string().min(1),
        /** ISO instant — one of GET /practice/slots, re-validated below. */
        startAt: z.string().min(1),
        type: z.enum(['Video Visit', 'Clinic Visit', 'Home Visit']),
        reason: z.string().trim().max(500).optional(),
        /** Defaults to the starting slot's length. */
        durationMinutes: z.number().int().positive().max(12 * 60).optional(),
        /** Book it for one of the patient's dependents (proxy care). */
        dependentId: z.string().uuid().optional(),
      })
      .parse(req.body);

    const startAt = new Date(input.startAt);
    if (Number.isNaN(startAt.getTime())) throw new HttpError(400, 'Invalid start time.');

    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    const [doctor] = await db.select().from(doctors).where(eq(doctors.id, docId));
    if (!doctor) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    if (input.type === 'Home Visit' && !doctor.canProvideInHome) {
      throw new HttpError(409, 'You are not certified for home visits.');
    }

    // The roster entry must be this doctor's own — resolvePatientId alone
    // would happily resolve another practice's roster id.
    const [roster] = await db
      .select()
      .from(rosterPatients)
      .where(and(eq(rosterPatients.id, input.patientId), eq(rosterPatients.doctorId, docId)));
    if (!roster) throw new HttpError(404, 'Patient not found');
    const patientUserId = await resolvePatientId(roster.id);
    const [patient] = patientUserId === roster.id ? [] : await db.select().from(users).where(eq(users.id, patientUserId));
    if (!patient) {
      throw new HttpError(422, `${roster.name} doesn't have an Eko account yet, so a visit can't be booked or billed for them in the app.`);
    }
    if (await isBlocked(docId, patient.id)) {
      throw new HttpError(409, `You've blocked ${roster.name}. Unblock them first to book a visit.`);
    }
    if (input.dependentId) await ownedDependent(patient.id, input.dependentId);

    const slot = await findOpenSlot(docId, startAt);
    if (!slot) throw new HttpError(409, 'That time is no longer open. Pick another slot.');
    const durationMinutes = input.durationMinutes ?? slot.durationMinutes;
    if (durationMinutes !== slot.durationMinutes) {
      const daySlots = await getAvailableSlots(docId, startAt.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }));
      if (!contiguousDurations(daySlots, slot.startAt).includes(durationMinutes)) {
        // Shorter than one slot is refused too: it would strand the rest of the
        // slot, which nobody else could book on the fixed slot grid.
        throw new HttpError(409, "That visit length doesn't fit your open time from this start. Pick one of the offered lengths.");
      }
    }

    const date = formatLagosDate(startAt);
    const time = formatLagosClockTime(startAt);
    let row: AppointmentRow;
    try {
      [row] = await db
        .insert(appointments)
        .values({
          patientId: patient.id,
          doctorId: doctor.id,
          doctorName: doctor.name,
          specialty: doctor.category,
          date,
          time,
          startAt,
          durationMinutes,
          type: input.type,
          reason: input.reason || null,
          dependentId: input.dependentId,
          fee: doctor.fee,
          status: 'pending_payment',
          // Starts the same payment window an accepted request gets.
          acceptedAt: new Date(),
          scheduledByDoctor: true,
        })
        .returning();
    } catch (err) {
      // Exact-start collisions are caught by the partial unique index
      // (migrations/0013). A different-start overlap racing this insert isn't
      // — the same narrow check-then-insert window patient bookings have.
      if ((err as { code?: string }).code === '23505') {
        throw new HttpError(409, 'That slot was just booked — pick another.');
      }
      throw err;
    }

    await notify(
      patient.id,
      'Visit Scheduled — Payment Required',
      `${doctor.name} scheduled a ${input.type.toLowerCase()} for you on ${date} at ${time}. Pay ${doctor.fee} to confirm it.`,
    );

    const [mapped] = await toPracticeAppointments(docId, [row!]);
    res.status(201).json(mapped);
  }),
);

// ── Blocked time ("block out availability") ────────────────────────────────

function toTimeOff(t: DoctorTimeOffRow) {
  return {
    id: t.id,
    startAt: t.startAt.toISOString(),
    endAt: t.endAt.toISOString(),
    allDay: t.allDay,
    reason: t.reason ?? undefined,
  };
}

/** Adds whole days to a 'YYYY-MM-DD' Lagos date (calendar arithmetic — no time-of-day involved). */
function addDaysYmd(date: string, days: number): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

/**
 * GET /practice/time-off?from=YYYY-MM-DD&to=YYYY-MM-DD — the signed-in
 * doctor's blocked time overlapping that inclusive range of Lagos dates.
 * Defaults to yesterday through a year out.
 */
router.get(
  '/time-off',
  asyncHandler(async (req, res) => {
    const query = z.object({ from: z.string().regex(YMD).optional(), to: z.string().regex(YMD).optional() }).parse(req.query);
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) {
      res.json([]); // no linked profile yet
      return;
    }
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' });
    const from = lagosDateTimeToUtc(query.from ?? addDaysYmd(today, -1), 0);
    const to = lagosDateTimeToUtc(addDaysYmd(query.to ?? addDaysYmd(today, 365), 1), 0);
    const rows = await getTimeOff(docId, from, to);
    res.json(rows.map(toTimeOff));
  }),
);

/**
 * POST /practice/time-off — block out time. Either whole days (startDate
 * through endDate, inclusive) or a window on a single day (startMinute to
 * endMinute, Lagos local). Returns the block plus any still-live visits
 * already booked inside it: blocking stops NEW bookings but never cancels
 * existing ones (some are paid; there's no refund or doctor-cancel path), so
 * the doctor is shown what they still need to handle.
 */
router.post(
  '/time-off',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        startDate: z.string().regex(YMD),
        endDate: z.string().regex(YMD).optional(),
        startMinute: z.number().int().min(0).max(1439).optional(),
        endMinute: z.number().int().min(1).max(1440).optional(),
        reason: z.string().trim().max(120).optional(),
      })
      .parse(req.body);

    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');

    const endDate = input.endDate ?? input.startDate;
    if (endDate < input.startDate) throw new HttpError(400, 'The end date must be on or after the start date.');
    if (addDaysYmd(input.startDate, 366) < endDate) throw new HttpError(400, 'Block at most a year at a time.');

    const hasWindow = input.startMinute != null || input.endMinute != null;
    let startAt: Date;
    let endAt: Date;
    if (hasWindow) {
      if (input.startMinute == null || input.endMinute == null) {
        throw new HttpError(400, 'Give both a start and an end time, or block the whole day.');
      }
      if (endDate !== input.startDate) throw new HttpError(400, 'A time window can only cover a single day.');
      if (input.endMinute <= input.startMinute) throw new HttpError(400, 'The end time must be after the start time.');
      startAt = lagosDateTimeToUtc(input.startDate, input.startMinute);
      endAt = lagosDateTimeToUtc(input.startDate, input.endMinute);
    } else {
      startAt = lagosDateTimeToUtc(input.startDate, 0);
      endAt = lagosDateTimeToUtc(addDaysYmd(endDate, 1), 0);
    }
    if (endAt <= new Date()) throw new HttpError(400, 'That time has already passed.');
    // Overlapping blocks are fine (a lunch inside a vacation), but one that's
    // already wholly covered adds nothing — and a double-tapped Save would
    // otherwise leave two identical rows to reopen separately.
    const existing = await getTimeOff(docId, startAt, endAt);
    if (existing.some((t) => t.startAt <= startAt && t.endAt >= endAt)) {
      throw new HttpError(409, 'That time is already blocked.');
    }

    const block = await addTimeOff(docId, { startAt, endAt, allDay: !hasWindow, reason: input.reason || undefined });
    const conflicts = await liveAppointmentsOverlapping(docId, startAt, endAt);
    res.status(201).json({ block: toTimeOff(block), conflicts: await toPracticeAppointments(docId, conflicts) });
  }),
);

/** DELETE /practice/time-off/:id — reopen blocked time. 404 unless it's the caller's own. */
router.delete(
  '/time-off/:id',
  asyncHandler(async (req, res) => {
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    const id = param(req, 'id');
    if (!UUID_RE.test(id) || !(await removeTimeOff(docId, id))) throw new HttpError(404, 'Blocked time not found');
    res.status(204).end();
  }),
);

/**
 * POST /practice/appointments/:id/accept — accept a request.
 * Moves it to 'pending_payment': accepting reserves the slot but does not
 * confirm the visit; only a verified payment webhook does that.
 */
router.post(
  '/appointments/:id/accept',
  asyncHandler(async (req, res) => {
    const existing = await ownedAppointment(req.user!.id, param(req, 'id'));
    if (existing.status !== 'pending_approval') {
      throw new HttpError(409, `Only a pending request can be accepted (this one is ${existing.status}).`);
    }

    const db = getDb();
    const [row] = await db
      .update(appointments)
      .set({ status: 'pending_payment', acceptedAt: new Date() })
      .where(eq(appointments.id, existing.id))
      .returning();

    await notify(
      existing.patientId,
      'Appointment Accepted — Payment Required',
      `${existing.doctorName} accepted your ${existing.date} ${existing.time} request. Pay ${existing.fee ?? 'the fee'} to confirm it.`,
    );
    res.json(toAppointment(row!, await patientNameFor(row!)));
  }),
);

/**
 * POST /practice/appointments/:id/no-show — doctor marks the patient as not
 * attending. Manual only this batch — no automatic detection, since that
 * needs a scheduler that doesn't exist yet. Guarded to only fire once the
 * visit's start time has actually passed, so a doctor can't jump the gun.
 */
router.post(
  '/appointments/:id/no-show',
  asyncHandler(async (req, res) => {
    const existing = await ownedAppointment(req.user!.id, param(req, 'id'));
    if (!['upcoming', 'checked_in'].includes(existing.status)) {
      throw new HttpError(409, `This appointment can't be marked no-show (it is ${existing.status}).`);
    }
    if (!existing.startAt || existing.startAt > new Date()) {
      throw new HttpError(409, "This appointment hasn't started yet.");
    }

    const db = getDb();
    const [row] = await db
      .update(appointments)
      .set({ status: 'no_show' })
      .where(eq(appointments.id, existing.id))
      .returning();

    await notify(
      existing.patientId,
      'Marked as No-Show',
      `You were marked as not attending your ${existing.date} ${existing.time} appointment with ${existing.doctorName}.`,
    );
    res.json(toAppointment(row!, await patientNameFor(row!)));
  }),
);

/**
 * GET /practice/appointments/:id/breakdown — a doctor's take-home detail for
 * a paid visit (what AppointmentDetailsScreen shows instead of the raw fee).
 * 404s until a payment has actually settled — there's nothing to break down
 * before that, and the breakdown belongs to the settled payment, not the
 * appointment's display fee.
 */
router.get(
  '/appointments/:id/breakdown',
  asyncHandler(async (req, res) => {
    const existing = await ownedAppointment(req.user!.id, param(req, 'id'));
    const db = getDb();
    const [payment] = await db
      .select()
      .from(payments)
      .where(and(eq(payments.appointmentId, existing.id), eq(payments.status, 'succeeded')))
      .orderBy(desc(payments.createdAt))
      .limit(1);
    if (!payment || payment.consultationFee == null) {
      throw new HttpError(404, 'No settled payment for this appointment yet.');
    }
    res.json({
      consultationFee: payment.consultationFee,
      serviceCharge: payment.serviceCharge ?? 0,
      vat: payment.vat ?? 0,
      discount: payment.discount,
      providerCommission: payment.providerCommission ?? 0,
      providerPayout: payment.providerPayout ?? 0,
    });
  }),
);

// ── Medical notes (SOAP records) ────────────────────────────────────────────

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Best-effort: if `appointmentId` is a real appointments row booked for a
 * dependent, return that dependent's id so a note can be tagged automatically
 * — no field on the authoring form, no provider UI change. `appointmentId` on
 * a note is free text with no FK (see medicalNotes.appointmentId), so this
 * silently returns null for anything that isn't a real appointment id rather
 * than throwing.
 */
async function dependentIdForAppointment(appointmentId: string): Promise<string | null> {
  if (!UUID_RE.test(appointmentId)) return null;
  const [appt] = await getDb().select().from(appointments).where(eq(appointments.id, appointmentId));
  return appt?.dependentId ?? null;
}

function toNote(n: MedicalNoteRow, dependentName?: string) {
  return {
    id: n.id,
    patientId: n.patientId,
    // Set only when this note documents the account holder's dependent's
    // visit — derived from the linked appointment at write time, never asked
    // for on the authoring form.
    dependentId: n.dependentId ?? undefined,
    dependentName,
    appointmentId: n.appointmentId,
    date: n.date,
    visitType: n.visitType ?? undefined,
    doctorId: n.doctorId ?? '',
    doctorName: n.doctorName,
    doctorSpecialty: n.doctorSpecialty,
    reason: n.reason,
    subjective: n.subjective,
    objective: n.objective,
    assessment: n.assessment,
    primaryDiagnosis: n.primaryDiagnosis ?? undefined,
    secondaryDiagnoses: n.secondaryDiagnoses ?? [],
    plan: n.plan,
    status: n.status,
    amendments: n.amendments ?? [],
    createdAt: n.createdAt.toISOString(),
    updatedAt: n.updatedAt?.toISOString(),
  };
}

const codedDiagnosisSchema = z.object({
  code: z.string().max(10).optional(),
  description: z.string().min(1).max(300),
  label: z.string().max(300).optional(),
  codeSystem: z.literal('icd10cm').optional(),
  status: z.enum(['confirmed', 'provisional', 'ruled_out']).optional(),
});

const noteInputSchema = z.object({
  appointmentId: z.string().min(1),
  date: z.string().min(1),
  visitType: z.string().optional(),
  reason: z.string().min(1),
  subjective: z.string().default(''),
  objective: z.string().default(''),
  assessment: z.string().default(''),
  primaryDiagnosis: codedDiagnosisSchema.optional(),
  secondaryDiagnoses: z.array(codedDiagnosisSchema).max(12).optional(),
  plan: z.string().default(''),
  status: z.enum(['draft', 'final']).default('final'),
});

/**
 * The client never gets to define what a code means: when `code` is present,
 * resolve it against icd10_codes and overwrite description/codeSystem from
 * there. Unknown code → 422. Uncoded diagnoses (D3) pass through as-is.
 */
async function resolveDiagnosis(
  dx: z.infer<typeof codedDiagnosisSchema> | undefined,
  db: ReturnType<typeof getDb>,
): Promise<CodedDiagnosis | undefined> {
  if (!dx) return undefined;
  if (!dx.code) return { description: dx.description, label: dx.label, status: dx.status };
  const [row] = await db.select().from(icd10Codes).where(eq(icd10Codes.code, dx.code));
  if (!row) throw new HttpError(422, `Unknown ICD-10 code: ${dx.code}`);
  return { code: row.code, description: row.description, codeSystem: 'icd10cm', label: dx.label, status: dx.status };
}

async function resolveDiagnoses(
  input: z.infer<typeof noteInputSchema>,
  db: ReturnType<typeof getDb>,
): Promise<{ primaryDiagnosis?: CodedDiagnosis; secondaryDiagnoses: CodedDiagnosis[] }> {
  const primaryDiagnosis = await resolveDiagnosis(input.primaryDiagnosis, db);
  const secondaryDiagnoses = (
    await Promise.all((input.secondaryDiagnoses ?? []).map((dx) => resolveDiagnosis(dx, db)))
  ).filter((dx): dx is CodedDiagnosis => !!dx);
  return { primaryDiagnosis, secondaryDiagnoses };
}

/** Every code used on a finalized note bumps the author's shortlist. */
async function bumpCodeFavorites(doctorId: string | null, diagnoses: (CodedDiagnosis | undefined)[], db: ReturnType<typeof getDb>): Promise<void> {
  if (!doctorId) return;
  for (const dx of diagnoses) {
    if (!dx?.code) continue;
    await db
      .insert(providerCodeFavorites)
      .values({ doctorId, code: dx.code, useCount: 1 })
      .onConflictDoUpdate({
        target: [providerCodeFavorites.doctorId, providerCodeFavorites.code],
        set: { useCount: sql`${providerCodeFavorites.useCount} + 1`, lastUsedAt: new Date() },
      });
  }
}

/**
 * GET /practice/patients/:patientId/notes — every note for the patient, shared
 * across treating doctors. Drafts are private: only their author sees them.
 */
router.get(
  '/patients/:patientId/notes',
  auditAccess('medical_note'),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const myDocId = await doctorIdFor(req.user!.id);
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const rows = await db
      .select()
      .from(medicalNotes)
      .where(eq(medicalNotes.patientId, patientId))
      .orderBy(desc(medicalNotes.createdAt));
    const visible = rows.filter((n) => n.status === 'final' || (myDocId && n.doctorId === myDocId));
    const depNames = await dependentNamesFor(visible.map((n) => n.dependentId));
    res.json(visible.map((n) => toNote(n, n.dependentId ? depNames.get(n.dependentId) : undefined)));
  }),
);

/**
 * POST /practice/patients/:patientId/notes — create a record (draft or final).
 * Author identity is stamped from the signed-in doctor, never sent by the client.
 */
router.post(
  '/patients/:patientId/notes',
  auditAccess('medical_note'),
  asyncHandler(async (req, res) => {
    const input = noteInputSchema.parse(req.body);
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    const [doc] = docId ? await db.select().from(doctors).where(eq(doctors.id, docId)) : [];
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const dependentId = await dependentIdForAppointment(input.appointmentId);
    const { primaryDiagnosis, secondaryDiagnoses } = await resolveDiagnoses(input, db);
    const [row] = await db
      .insert(medicalNotes)
      .values({
        patientId,
        dependentId,
        appointmentId: input.appointmentId,
        date: input.date,
        visitType: input.visitType ?? null,
        doctorId: docId,
        doctorName: doc?.name ?? req.user!.email,
        doctorSpecialty: doc?.specialty ?? '',
        reason: input.reason,
        subjective: input.subjective,
        objective: input.objective,
        assessment: input.assessment,
        primaryDiagnosis: primaryDiagnosis ?? null,
        secondaryDiagnoses,
        plan: input.plan,
        status: input.status,
      })
      .returning();
    if (input.status === 'final') await bumpCodeFavorites(docId, [primaryDiagnosis, ...secondaryDiagnoses], db);
    const depName = row!.dependentId ? (await dependentNamesFor([row!.dependentId])).get(row!.dependentId) : undefined;
    res.status(201).json(toNote(row!, depName));
  }),
);

/**
 * PATCH /practice/notes/:noteId — update a DRAFT (save-draft-again or finalize
 * by sending status:'final'). Only the author can edit, and only while it's a
 * draft: a finalized record is immutable (amend it instead).
 */
router.patch(
  '/notes/:noteId',
  auditAccess('medical_note'),
  asyncHandler(async (req, res) => {
    const input = noteInputSchema.parse(req.body);
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    const [existing] = await db.select().from(medicalNotes).where(eq(medicalNotes.id, param(req, 'noteId')));
    if (!existing) throw new HttpError(404, 'Record not found');
    if (!docId || existing.doctorId !== docId) throw new HttpError(404, 'Record not found');
    if (existing.status === 'final') throw new HttpError(409, 'A finalized record cannot be edited. Add an amendment instead.');

    // Re-derive rather than reuse existing.dependentId: a draft can have its
    // appointmentId corrected before finalizing, and the dependent tag should
    // follow whichever appointment the note actually documents.
    const dependentId = await dependentIdForAppointment(input.appointmentId);
    const { primaryDiagnosis, secondaryDiagnoses } = await resolveDiagnoses(input, db);
    const [row] = await db
      .update(medicalNotes)
      .set({
        dependentId,
        appointmentId: input.appointmentId,
        date: input.date,
        visitType: input.visitType ?? null,
        reason: input.reason,
        subjective: input.subjective,
        objective: input.objective,
        assessment: input.assessment,
        primaryDiagnosis: primaryDiagnosis ?? null,
        secondaryDiagnoses,
        plan: input.plan,
        status: input.status,
        updatedAt: new Date(),
      })
      .where(eq(medicalNotes.id, existing.id))
      .returning();
    if (input.status === 'final') await bumpCodeFavorites(docId, [primaryDiagnosis, ...secondaryDiagnoses], db);
    const depName = row!.dependentId ? (await dependentNamesFor([row!.dependentId])).get(row!.dependentId) : undefined;
    res.json(toNote(row!, depName));
  }),
);

/**
 * POST /practice/notes/:noteId/amendments — append an amendment to a locked
 * record. The SOAP body is never touched. Author is stamped server-side.
 */
router.post(
  '/notes/:noteId/amendments',
  auditAccess('medical_note'),
  asyncHandler(async (req, res) => {
    const { text } = z.object({ text: z.string().min(1).max(2000) }).parse(req.body);
    const db = getDb();
    const [existing] = await db.select().from(medicalNotes).where(eq(medicalNotes.id, param(req, 'noteId')));
    if (!existing) throw new HttpError(404, 'Record not found');

    const [author] = await db.select().from(users).where(eq(users.id, req.user!.id));
    const amendment: NoteAmendment = {
      id: randomUUID(),
      text,
      authorId: req.user!.id,
      authorName: author ? `${author.firstName} ${author.lastName}` : req.user!.email,
      createdAt: new Date().toISOString(),
    };
    const [row] = await db
      .update(medicalNotes)
      .set({ amendments: [...(existing.amendments ?? []), amendment], updatedAt: new Date() })
      .where(eq(medicalNotes.id, existing.id))
      .returning();
    const depName = row!.dependentId ? (await dependentNamesFor([row!.dependentId])).get(row!.dependentId) : undefined;
    res.json(toNote(row!, depName));
  }),
);

// ── ICD-10 code favorites ───────────────────────────────────────────────────

/**
 * GET /practice/icd10/favorites — the signed-in doctor's coding shortlist,
 * ranked pinned-first, then recency-decayed frequency. Not auditAccess-wrapped
 * — this is the doctor's own usage stats, not patient data.
 */
router.get(
  '/icd10/favorites',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) {
      res.json([]);
      return;
    }
    const rows = await db
      .select({
        code: icd10Codes.code,
        description: icd10Codes.description,
        chapter: icd10Codes.chapter,
        category: icd10Codes.category,
        isBillable: icd10Codes.isBillable,
        pinned: providerCodeFavorites.pinned,
        useCount: providerCodeFavorites.useCount,
        lastUsedAt: providerCodeFavorites.lastUsedAt,
      })
      .from(providerCodeFavorites)
      .innerJoin(icd10Codes, eq(providerCodeFavorites.code, icd10Codes.code))
      .where(eq(providerCodeFavorites.doctorId, docId))
      .orderBy(
        desc(providerCodeFavorites.pinned),
        desc(sql`${providerCodeFavorites.useCount} * exp(-extract(epoch from (now() - ${providerCodeFavorites.lastUsedAt})) / 86400.0 / 60)`),
      );
    res.json(rows.map((r) => ({ code: r.code, description: r.description, chapter: r.chapter ?? undefined, category: r.category ?? undefined, isBillable: r.isBillable, pinned: r.pinned })));
  }),
);

/** POST /practice/icd10/favorites/:code/pin */
router.post(
  '/icd10/favorites/:code/pin',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'Only doctors have a code shortlist.');
    const code = param(req, 'code');
    await db
      .insert(providerCodeFavorites)
      .values({ doctorId: docId, code, pinned: true })
      .onConflictDoUpdate({
        target: [providerCodeFavorites.doctorId, providerCodeFavorites.code],
        set: { pinned: true },
      });
    res.status(204).send();
  }),
);

/** DELETE /practice/icd10/favorites/:code/pin */
router.delete(
  '/icd10/favorites/:code/pin',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'Only doctors have a code shortlist.');
    await db
      .update(providerCodeFavorites)
      .set({ pinned: false })
      .where(and(eq(providerCodeFavorites.doctorId, docId), eq(providerCodeFavorites.code, param(req, 'code'))));
    res.status(204).send();
  }),
);

// ── Patient conditions (problem list) ───────────────────────────────────────

/** Map a patient_conditions row to the client PatientCondition shape. */
export function toCondition(row: PatientConditionRow, dependentName?: string) {
  return {
    id: row.id,
    patientId: row.patientId,
    dependentId: row.dependentId ?? undefined,
    dependentName,
    diagnosis: {
      code: row.code ?? undefined,
      description: row.description,
      label: row.label ?? undefined,
      codeSystem: row.codeSystem ?? undefined,
    },
    clinicalStatus: row.clinicalStatus,
    onsetDate: row.onsetDate ?? undefined,
    resolvedDate: row.resolvedDate ?? undefined,
    sourceNoteId: row.sourceNoteId ?? undefined,
    addedByName: row.addedByName,
    notes: row.notes ?? undefined,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt?.toISOString(),
  };
}

const conditionInputSchema = z.object({
  diagnosis: codedDiagnosisSchema,
  clinicalStatus: z.enum(['active', 'resolved', 'inactive']).optional(),
  onsetDate: z.string().max(40).optional(),
  sourceNoteId: z.string().uuid().optional(),
  notes: z.string().max(1000).optional(),
});

const conditionUpdateSchema = z.object({
  clinicalStatus: z.enum(['active', 'resolved', 'inactive']).optional(),
  resolvedDate: z.string().max(40).optional(),
  onsetDate: z.string().max(40).optional(),
  notes: z.string().max(1000).optional(),
});

/**
 * GET /practice/patients/:patientId/conditions — the patient's problem list,
 * active and resolved together (the client splits them for display).
 */
router.get(
  '/patients/:patientId/conditions',
  auditAccess('patient_condition'),
  asyncHandler(async (req, res) => {
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const rows = await getDb()
      .select()
      .from(patientConditions)
      .where(eq(patientConditions.patientId, patientId))
      .orderBy(desc(patientConditions.createdAt));
    const depNames = await dependentNamesFor(rows.map((r) => r.dependentId));
    res.json(rows.map((r) => toCondition(r, r.dependentId ? depNames.get(r.dependentId) : undefined)));
  }),
);

/**
 * POST /practice/patients/:patientId/conditions — add a condition to the
 * problem list. Idempotent on (patient, code): if an active condition for
 * this code already exists, it is returned as-is rather than duplicated —
 * the DB's partial unique index (migration 0032) is the hard backstop.
 */
router.post(
  '/patients/:patientId/conditions',
  auditAccess('patient_condition'),
  asyncHandler(async (req, res) => {
    const input = conditionInputSchema.parse(req.body);
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    const [doc] = docId ? await db.select().from(doctors).where(eq(doctors.id, docId)) : [];
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const diagnosis = await resolveDiagnosis(input.diagnosis, db);

    if (diagnosis?.code) {
      const [existing] = await db
        .select()
        .from(patientConditions)
        .where(
          and(
            eq(patientConditions.patientId, patientId),
            eq(patientConditions.code, diagnosis.code),
            eq(patientConditions.clinicalStatus, 'active'),
            isNull(patientConditions.dependentId),
          ),
        );
      if (existing) {
        res.status(200).json(toCondition(existing));
        return;
      }
    }

    const [row] = await db
      .insert(patientConditions)
      .values({
        patientId,
        code: diagnosis?.code ?? null,
        description: diagnosis!.description,
        label: diagnosis?.label ?? null,
        codeSystem: diagnosis?.codeSystem ?? null,
        clinicalStatus: input.clinicalStatus ?? 'active',
        onsetDate: input.onsetDate ?? null,
        sourceNoteId: input.sourceNoteId ?? null,
        addedBy: docId,
        addedByName: doc?.name ?? req.user!.email,
        notes: input.notes ?? null,
      })
      .returning();
    res.status(201).json(toCondition(row!));
  }),
);

/**
 * PATCH /practice/conditions/:id — the only mutation on an existing
 * condition. Cannot change `code` or `description` (spec D-condition): a
 * wrong code is resolved and a new condition added, preserving the record of
 * what was believed and when.
 */
router.patch(
  '/conditions/:id',
  auditAccess('patient_condition'),
  asyncHandler(async (req, res) => {
    const input = conditionUpdateSchema.parse(req.body);
    const db = getDb();
    const [existing] = await db.select().from(patientConditions).where(eq(patientConditions.id, param(req, 'id')));
    if (!existing) throw new HttpError(404, 'Condition not found');
    const [row] = await db
      .update(patientConditions)
      .set({
        clinicalStatus: input.clinicalStatus ?? existing.clinicalStatus,
        resolvedDate: input.resolvedDate ?? existing.resolvedDate,
        onsetDate: input.onsetDate ?? existing.onsetDate,
        notes: input.notes ?? existing.notes,
        updatedAt: new Date(),
      })
      .where(eq(patientConditions.id, existing.id))
      .returning();
    const depName = row!.dependentId ? (await dependentNamesFor([row!.dependentId])).get(row!.dependentId) : undefined;
    res.json(toCondition(row!, depName));
  }),
);

// ── Symptom logs (provider read) ────────────────────────────────────────────

/** Map a symptom_logs row to the client SymptomLog shape (minus `label` — resolved client-side from the bundled catalog by symptomKey). */
export function toSymptomLog(row: SymptomLogRow) {
  return {
    id: row.id,
    symptomKey: row.symptomKey,
    suggestedCode: row.suggestedCode ?? undefined,
    severity: row.severity ?? undefined,
    startedAt: row.startedAt,
    appointmentId: row.appointmentId ?? undefined,
    notes: row.notes ?? undefined,
    resolvedAt: row.resolvedAt?.toISOString(),
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * GET /practice/patients/:patientId/symptoms — every symptom log tied to this
 * patient, for the DiagnosisPicker's "For this patient" candidates band (spec
 * §7.2). Returns everything; the client narrows to the last 30 days / this
 * appointment, since that's a display concern, not an access concern.
 */
router.get(
  '/patients/:patientId/symptoms',
  asyncHandler(async (req, res) => {
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const rows = await getDb()
      .select()
      .from(symptomLogs)
      .where(eq(symptomLogs.userId, patientId))
      .orderBy(desc(symptomLogs.createdAt));
    res.json(rows.map(toSymptomLog));
  }),
);

// ── Prescriptions ───────────────────────────────────────────────────────────

/** Map a prescription row to the client shape. */
export function toPrescription(p: PrescriptionRow, pharmacyName?: string, dependentName?: string) {
  return {
    id: p.id,
    patientId: p.patientId,
    // Set only when this prescription is for the account holder's dependent —
    // see schema.ts's dependentId doc comment on this table.
    dependentId: p.dependentId ?? undefined,
    dependentName,
    drug: p.drug,
    strength: p.strength,
    form: p.form,
    route: p.route,
    frequency: p.frequency,
    duration: p.duration,
    quantity: p.quantity,
    refills: p.refills,
    instructions: p.instructions ?? undefined,
    status: p.status,
    doctorId: p.doctorId ?? '',
    doctorName: p.doctorName,
    datePrescribed: p.datePrescribed,
    // Referral / fulfillment (Batch 4). pharmacyId null = not referred, which
    // is a normal outcome: the patient just takes it to a pharmacy themselves.
    pharmacyId: p.pharmacyId ?? undefined,
    pharmacyName,
    fulfillmentStatus: p.fulfillmentStatus,
    fulfillmentNote: p.fulfillmentNote ?? undefined,
    // Tracking (client feedback, Dec 2026): when it was sent, separate from
    // the prescribed date, and how the refills are running down.
    referredAt: p.referredAt?.toISOString(),
    fillCount: p.fillCount,
    refillsRemaining: refillsLeft(p),
    lastFilledAt: p.lastFilledAt?.toISOString(),
    patientCopySentAt: p.patientCopySentAt?.toISOString(),
    createdAt: p.createdAt.toISOString(),
  };
}

/**
 * Resolve pharmacy names for a batch of prescriptions in one query, so a list
 * of N referred prescriptions doesn't become N+1 lookups.
 */
export async function pharmacyNamesFor(rows: PrescriptionRow[]): Promise<Map<string, string>> {
  const ids = [...new Set(rows.map((r) => r.pharmacyId).filter((id): id is string => !!id))];
  if (!ids.length) return new Map();
  const found = await getDb().select().from(pharmacies).where(inArray(pharmacies.id, ids));
  return new Map(found.map((ph) => [ph.id, ph.name]));
}

/**
 * GET /practice/patients/:patientId/prescriptions — the patient's full
 * medication record (current + historical), shared across treating doctors.
 */
router.get(
  '/patients/:patientId/prescriptions',
  auditAccess('prescription'),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const rows = await db
      .select()
      .from(prescriptions)
      .where(eq(prescriptions.patientId, patientId))
      .orderBy(desc(prescriptions.createdAt));
    const names = await pharmacyNamesFor(rows);
    const depNames = await dependentNamesFor(rows.map((r) => r.dependentId));
    res.json(
      rows.map((r) =>
        toPrescription(
          r,
          r.pharmacyId ? names.get(r.pharmacyId) : undefined,
          r.dependentId ? depNames.get(r.dependentId) : undefined,
        ),
      ),
    );
  }),
);

/**
 * POST /practice/patients/:patientId/prescriptions — write a new prescription
 * (becomes a current medication). The prescriber is stamped server-side from
 * the signed-in doctor, never sent by the client.
 */
router.post(
  '/patients/:patientId/prescriptions',
  auditAccess('prescription'),
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        drug: z.string().min(1),
        strength: z.string().min(1),
        form: z.string().min(1),
        route: z.string().min(1),
        frequency: z.string().min(1),
        duration: z.string().min(1),
        quantity: z.string().min(1),
        refills: z.string().min(1),
        instructions: z.string().max(500).optional(),
        /** Refer straight to a directory pharmacy at prescribe time (Batch 4). */
        pharmacyId: z.string().uuid().optional(),
        /** This prescription is for the patient's dependent, not the patient themselves. */
        dependentId: z.string().uuid().optional(),
      })
      .parse(req.body);

    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    const [doc] = docId ? await db.select().from(doctors).where(eq(doctors.id, docId)) : [];
    if (doc && !capabilitiesFor(doc.providerType).canPrescribe) {
      throw new HttpError(403, `${doc.providerType}s aren't able to write prescriptions.`);
    }
    const doctorName = doc?.name ?? `${req.user!.email}`;
    const datePrescribed = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
    const patientId = await resolvePatientId(param(req, 'patientId'));
    if (input.dependentId) await ownedDependent(patientId, input.dependentId);

    const [row] = await db
      .insert(prescriptions)
      .values({
        patientId,
        ...input,
        instructions: input.instructions ?? null,
        status: 'active',
        doctorId: docId,
        doctorName,
        datePrescribed,
        pharmacyId: input.pharmacyId,
        fulfillmentStatus: input.pharmacyId ? 'sent' : 'none',
        referredAt: input.pharmacyId ? new Date() : null,
      })
      .returning();
    const names = await pharmacyNamesFor([row!]);
    const depName = row!.dependentId ? (await dependentNamesFor([row!.dependentId])).get(row!.dependentId) : undefined;
    res.status(201).json(toPrescription(row!, row!.pharmacyId ? names.get(row!.pharmacyId) : undefined, depName));
  }),
);

/**
 * GET /practice/patients/:patientId/preferred-pharmacy — the patient's own
 * saved pharmacy, so the prescribe screen can default the referral to it
 * instead of making the doctor guess where their patient actually collects.
 * Null when they haven't set one, or set free text (which isn't referable —
 * only a directory pharmacy can receive a referral).
 */
router.get(
  '/patients/:patientId/preferred-pharmacy',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const [pref] = await db.select().from(pharmacyPreferences).where(eq(pharmacyPreferences.userId, patientId));
    if (!pref?.pharmacyId) return void res.json(null);
    const [pharmacy] = await db.select().from(pharmacies).where(eq(pharmacies.id, pref.pharmacyId));
    res.json(pharmacy && pharmacy.active ? { id: pharmacy.id, name: pharmacy.name, address: pharmacy.address } : null);
  }),
);

/**
 * POST /practice/prescriptions/:id/refer — route an existing prescription to
 * a directory pharmacy (SOW 1.7). Separate from prescribe-time referral
 * because the decision often comes after: the patient says where they'd
 * rather collect once they've seen the script.
 *
 * Re-referring is allowed while the pharmacy hasn't acted, and resets the
 * lifecycle — but not once it's already been accepted or collected, since by
 * then the first pharmacy may have stock committed against it.
 */
router.post(
  '/prescriptions/:id/refer',
  auditAccess('prescription'),
  asyncHandler(async (req, res) => {
    const { pharmacyId } = z.object({ pharmacyId: z.string().uuid() }).parse(req.body);
    const db = getDb();

    const [existing] = await db.select().from(prescriptions).where(eq(prescriptions.id, param(req, 'id')));
    if (!existing) throw new HttpError(404, 'Prescription not found');
    if (existing.status !== 'active') {
      throw new HttpError(409, 'This prescription is no longer active.');
    }
    if (['accepted', 'ready'].includes(existing.fulfillmentStatus)) {
      throw new HttpError(409, `This prescription is already being filled (${existing.fulfillmentStatus}).`);
    }
    // After a fill, sending it again is a refill request, so it needs one left.
    // (Re-sending while 'sent' or 'rejected' is a plain resend.)
    if (existing.fulfillmentStatus === 'collected' && refillsLeft(existing) === 0) {
      throw new HttpError(409, 'No refills are left on this prescription.');
    }

    const [pharmacy] = await db.select().from(pharmacies).where(eq(pharmacies.id, pharmacyId));
    if (!pharmacy) throw new HttpError(404, 'Pharmacy not found');
    if (!pharmacy.active) throw new HttpError(409, `${pharmacy.name} is not currently accepting referrals.`);

    const isRefill = existing.fulfillmentStatus === 'collected';
    const [row] = await db
      .update(prescriptions)
      .set({ pharmacyId, fulfillmentStatus: 'sent', fulfillmentNote: null, referredAt: new Date() })
      .where(eq(prescriptions.id, existing.id))
      .returning();

    // The patient is the one waiting on this, so they get told. patientId may
    // be a roster id for a walk-in with no account — notify() is a no-op then.
    await notify(
      existing.patientId,
      'Prescription Sent to Pharmacy',
      `Your ${existing.drug} prescription was sent to ${pharmacy.name}.`,
    );
    // Email-first pharmacy loop (A4): the pharmacy gets the prescription in
    // its inbox. Until the pharmacy portal exists, admins record the outcome
    // at /admin/prescriptions.
    const patient = await prescriptionPatient(row!);
    await emailPharmacyReferral(row!, pharmacy, patient?.name ?? 'Patient', isRefill);
    const depName = row!.dependentId ? (await dependentNamesFor([row!.dependentId])).get(row!.dependentId) : undefined;
    res.json(toPrescription(row!, pharmacy.name, depName));
  }),
);

/**
 * POST /practice/prescriptions/:id/patient-copy — instead of a participating
 * pharmacy, give the patient a copy to take to any pharmacy (A4). Emailed to
 * the patient's account; a walk-in with no account gets a 409 so the doctor
 * knows to hand it over another way.
 */
router.post(
  '/prescriptions/:id/patient-copy',
  auditAccess('prescription'),
  asyncHandler(async (req, res) => {
    const db = getDb();
    const [existing] = await db.select().from(prescriptions).where(eq(prescriptions.id, param(req, 'id')));
    if (!existing) throw new HttpError(404, 'Prescription not found');
    if (existing.status !== 'active') throw new HttpError(409, 'This prescription is no longer active.');

    const patient = await prescriptionPatient(existing);
    if (!patient?.email) {
      throw new HttpError(409, "This patient doesn't have an Eko account, so there's no email to send a copy to.");
    }
    await emailPatientCopy(existing, { ...patient, email: patient.email });

    const [row] = await db
      .update(prescriptions)
      .set({ patientCopySentAt: new Date() })
      .where(eq(prescriptions.id, existing.id))
      .returning();
    await notify(
      existing.patientId,
      'Prescription Ready',
      `${existing.doctorName} emailed you your ${existing.drug} prescription. Show it at any pharmacy.`,
    );
    const [pharmacyNames, depNames] = await Promise.all([
      pharmacyNamesFor([row!]),
      dependentNamesFor([row!.dependentId]),
    ]);
    res.json(
      toPrescription(
        row!,
        row!.pharmacyId ? pharmacyNames.get(row!.pharmacyId) : undefined,
        row!.dependentId ? depNames.get(row!.dependentId) : undefined,
      ),
    );
  }),
);

// ── Labs ────────────────────────────────────────────────────────────────────

/** Build the client `attachmentUrl` from the stored R2 key + public base. */
function labAttachmentUrl(key: string | null): string | null {
  if (!key) return null;
  const base = env.r2.publicBaseUrl;
  return base ? `${base.replace(/\/$/, '')}/${key}` : key;
}

export function toLab(l: LabRow, dependentName?: string) {
  return {
    id: l.id,
    patientId: l.patientId,
    dependentId: l.dependentId ?? undefined,
    dependentName,
    testName: l.testName,
    loincCode: l.loincCode ?? undefined,
    specimen: l.specimen,
    value: l.value,
    unit: l.unit ?? undefined,
    referenceRange: l.referenceRange ?? undefined,
    flag: l.flag,
    status: l.status,
    orderedBy: l.orderedBy ?? undefined,
    performingLab: l.performingLab ?? undefined,
    collectedDate: l.collectedDate,
    resultedDate: l.resultedDate ?? undefined,
    notes: l.notes ?? undefined,
    attachmentUrl: labAttachmentUrl(l.attachmentKey),
    attachmentName: l.attachmentName ?? undefined,
    createdAt: l.createdAt.toISOString(),
  };
}

/** Shared body validation for adding a lab (patient self + doctor surfaces). */
export const labInputSchema = z.object({
  testName: z.string().min(1).max(160),
  loincCode: z.string().max(20).optional(),
  specimen: z.string().min(1).max(80),
  value: z.string().min(1).max(80),
  unit: z.string().max(40).optional(),
  referenceRange: z.string().max(80).optional(),
  flag: z.enum(['normal', 'low', 'high', 'critical', 'abnormal']),
  status: z.enum(['ordered', 'collected', 'resulted']),
  orderedBy: z.string().max(120).optional(),
  performingLab: z.string().max(120).optional(),
  collectedDate: z.string().min(1).max(40),
  resultedDate: z.string().max(40).optional(),
  notes: z.string().max(1000).optional(),
  attachmentKey: z.string().max(300).optional(),
  attachmentName: z.string().max(200).optional(),
  /**
   * This result is the account holder's DEPENDENT's, not their own. Shared
   * across both surfaces this schema serves; each caller is responsible for
   * validating ownership before insertLab is called (see ownedDependent).
   */
  dependentId: z.string().uuid().optional(),
});

/** Insert a lab for the given patient id (roster id or user id). */
export async function insertLab(patientId: string, input: z.infer<typeof labInputSchema>) {
  const [row] = await getDb()
    .insert(labs)
    .values({
      patientId,
      dependentId: input.dependentId ?? null,
      testName: input.testName,
      loincCode: input.loincCode ?? null,
      specimen: input.specimen,
      value: input.value,
      unit: input.unit ?? null,
      referenceRange: input.referenceRange ?? null,
      flag: input.flag,
      status: input.status,
      orderedBy: input.orderedBy ?? null,
      performingLab: input.performingLab ?? null,
      collectedDate: input.collectedDate,
      resultedDate: input.resultedDate ?? null,
      notes: input.notes ?? null,
      attachmentKey: input.attachmentKey ?? null,
      attachmentName: input.attachmentName ?? null,
    })
    .returning();
  return row!;
}

/** GET /practice/patients/:patientId/labs — a patient's lab results. */
router.get(
  '/patients/:patientId/labs',
  auditAccess('lab'),
  asyncHandler(async (req, res) => {
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const rows = await getDb()
      .select()
      .from(labs)
      .where(eq(labs.patientId, patientId))
      .orderBy(desc(labs.createdAt));
    const depNames = await dependentNamesFor(rows.map((r) => r.dependentId));
    res.json(rows.map((r) => toLab(r, r.dependentId ? depNames.get(r.dependentId) : undefined)));
  }),
);

/** POST /practice/patients/:patientId/labs — add a lab result for the patient. */
router.post(
  '/patients/:patientId/labs',
  auditAccess('lab'),
  asyncHandler(async (req, res) => {
    const input = labInputSchema.parse(req.body);
    const db = getDb();
    const docId = await doctorIdFor(req.user!.id);
    const [doc] = docId ? await db.select().from(doctors).where(eq(doctors.id, docId)) : [];
    if (doc && !capabilitiesFor(doc.providerType).canOrderLabs) {
      throw new HttpError(403, `${doc.providerType}s aren't able to order labs.`);
    }
    const patientId = await resolvePatientId(param(req, 'patientId'));
    if (input.dependentId) await ownedDependent(patientId, input.dependentId);
    const row = await insertLab(patientId, input);
    const depName = row.dependentId ? (await dependentNamesFor([row.dependentId])).get(row.dependentId) : undefined;
    res.status(201).json(toLab(row, depName));
  }),
);

/** DELETE /practice/patients/:patientId/labs/:id */
router.delete(
  '/patients/:patientId/labs/:id',
  auditAccess('lab'),
  asyncHandler(async (req, res) => {
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const [row] = await getDb()
      .delete(labs)
      .where(and(eq(labs.id, param(req, 'id')), eq(labs.patientId, patientId)))
      .returning();
    if (!row) throw new HttpError(404, 'Lab result not found');
    res.json({ ok: true });
  }),
);

// ── Patient condition uploads (SOW 1.6) ─────────────────────────────────────

/** Build the client's `url` from the stored R2 key + public base, when set. */
function documentUrl(storageKey: string | null): string | null {
  if (!storageKey) return null;
  const base = env.r2.publicBaseUrl;
  return base ? `${base.replace(/\/$/, '')}/${storageKey}` : storageKey;
}

/** Shared by the owner's view (/me/documents) and the provider's read below. */
export function toDocument(d: DocumentRow) {
  return {
    id: d.id,
    name: d.name,
    category: d.category,
    fileName: d.fileName,
    mimeType: d.mimeType,
    sizeBytes: d.sizeBytes,
    url: documentUrl(d.storageKey),
    appointmentId: d.appointmentId,
    description: d.description,
    uploadedAt: d.uploadedAt,
    createdAt: d.createdAt.toISOString(),
  };
}

/**
 * GET /practice/patients/:patientId/documents — pictures/documents of a
 * condition the patient uploaded (SOW 1.6).
 *
 * Filtered to category 'condition' and nothing else. The `documents` table also
 * holds identity and credential uploads — a government-ID scan, an insurance
 * card — and those are the patient's own business; a treating provider has no
 * clinical reason to see them, so they never leave the owner's own view. Read
 * access is audit-logged like every other clinical record here.
 */
router.get(
  '/patients/:patientId/documents',
  auditAccess('document'),
  asyncHandler(async (req, res) => {
    const patientId = await resolvePatientId(param(req, 'patientId'));
    const rows = await getDb()
      .select()
      .from(documents)
      .where(and(eq(documents.userId, patientId), eq(documents.category, 'condition')))
      .orderBy(desc(documents.createdAt));
    res.json(rows.map(toDocument));
  }),
);

/** POST /practice/appointments/:id/decline — reject a request, with a reason. */
router.post(
  '/appointments/:id/decline',
  asyncHandler(async (req, res) => {
    const { reason } = z.object({ reason: z.string().max(300).optional() }).parse(req.body ?? {});
    const existing = await ownedAppointment(req.user!.id, param(req, 'id'));
    if (existing.status !== 'pending_approval') {
      throw new HttpError(409, `Only a pending request can be declined (this one is ${existing.status}).`);
    }

    const db = getDb();
    const [row] = await db
      .update(appointments)
      .set({ status: 'declined', declineReason: reason ?? null })
      .where(eq(appointments.id, existing.id))
      .returning();

    await notify(
      existing.patientId,
      'Appointment Declined',
      reason
        ? `${existing.doctorName} could not take your ${existing.date} request: ${reason}`
        : `${existing.doctorName} could not take your ${existing.date} ${existing.time} request.`,
    );
    res.json(toAppointment(row!, await patientNameFor(row!)));
  }),
);

// ── Earnings & payouts ──────────────────────────────────────────────────────

/** Minimum a doctor can withdraw at once — mirrors the app's mock (CashOutScreen). */
const MIN_CASHOUT = 1000;

/**
 * The Reports tab's per-row columns, resolved alongside the ledger:
 *   - an earning gets the visit's fee split from its settled payment —
 *     grossAmount (the consultation fee), platformFee (the commission withheld)
 *     and netAmount (what was credited), so gross − fee = net always holds.
 *     VAT and the patient-side service charge are deliberately absent: they're
 *     on the patient's bill and never touch the provider's money.
 *   - a withdrawal gets the rail it went out on and the masked destination
 *     snapshotted on the payout ("GTBank ••••4321").
 * Legacy rows with no settled payment / payout to join leave these unset
 * rather than guessing.
 */
interface EarningReportFields {
  patientName?: string;
  grossAmount?: number;
  platformFee?: number;
  netAmount?: number;
  method?: 'flutterwave_bank' | 'paypal';
  destination?: string;
}

async function earningReportFields(rows: EarningsLedgerRow[]): Promise<Map<string, EarningReportFields>> {
  const db = getDb();
  const fields = new Map<string, EarningReportFields>();

  const apptIds = [...new Set(rows.map((r) => r.appointmentId).filter((id): id is string => !!id))];
  if (apptIds.length) {
    const settled = await db
      .select()
      .from(payments)
      .where(and(inArray(payments.appointmentId, apptIds), eq(payments.status, 'succeeded')))
      .orderBy(desc(payments.createdAt));
    const paymentByAppt = new Map<string, (typeof settled)[number]>();
    for (const p of settled) if (p.appointmentId && !paymentByAppt.has(p.appointmentId)) paymentByAppt.set(p.appointmentId, p);
    // Who the visit was FOR — the dependent on a proxy booking. The ledger's
    // own title is the account holder, captured at credit time.
    const visits = await db.select().from(appointments).where(inArray(appointments.id, apptIds));
    const names = await patientNamesFor(visits);

    for (const r of rows) {
      if (r.kind !== 'earning' || !r.appointmentId) continue;
      const p = paymentByAppt.get(r.appointmentId);
      const hasSplit = p?.consultationFee != null && p.providerCommission != null;
      fields.set(r.id, {
        patientName: names.get(r.appointmentId),
        grossAmount: hasSplit ? p!.consultationFee! : undefined,
        platformFee: hasSplit ? p!.providerCommission! : undefined,
        netAmount: r.amount,
      });
    }
  }

  const payoutIds = [...new Set(rows.map((r) => r.payoutId).filter((id): id is string => !!id))];
  if (payoutIds.length) {
    const sent = await db.select().from(payouts).where(inArray(payouts.id, payoutIds));
    const payoutById = new Map(sent.map((p) => [p.id, p]));
    for (const r of rows) {
      const p = r.payoutId ? payoutById.get(r.payoutId) : undefined;
      if (r.kind === 'withdrawal' && p) fields.set(r.id, { method: p.rail, destination: p.destinationLabel });
    }
  }
  return fields;
}

function toEarningItem(r: EarningsLedgerRow, extra?: EarningReportFields) {
  return {
    id: r.id,
    kind: r.kind,
    title: r.title,
    date: r.date,
    time: r.time,
    amount: r.amount,
    status: r.status,
    // The visit's own date — the ledger stores it at credit time.
    appointmentDate: r.kind === 'earning' ? r.date : undefined,
    ...extra,
  };
}

/**
 * Derive wallet totals from the ledger. Mirrors the app's mock
 * (summarizeEarnings in mockApi.ts) with one deliberate difference:
 * `thisMonth` is filtered to the current calendar month here, honoring the
 * DoctorEarnings.thisMonth contract ("Total earned in the current calendar
 * month") — the mock's version sums every settled earning regardless of
 * date, a demo-data shortcut that happens to hold because the seed data is
 * always recent.
 */
function summarizeEarnings(rows: EarningsLedgerRow[], reportFields?: Map<string, EarningReportFields>) {
  const now = new Date();
  let balance = 0;
  let pending = 0;
  let thisMonth = 0;
  for (const item of rows) {
    if (item.kind === 'earning') {
      if (item.status === 'settled') {
        balance += item.amount;
        if (item.createdAt.getFullYear() === now.getFullYear() && item.createdAt.getMonth() === now.getMonth()) {
          thisMonth += item.amount;
        }
      }
    } else {
      // A failed withdrawal must NOT reduce the balance — the rail rejected
      // it, so that money never left and is spendable again. Only in-flight
      // ('pending') and completed ('settled') withdrawals deduct.
      if (item.status !== 'failed') balance -= item.amount;
      if (item.status === 'pending') pending += item.amount;
    }
  }
  return { balance, thisMonth, pending, currency: 'NGN', items: rows.map((r) => toEarningItem(r, reportFields?.get(r.id))) };
}

/** GET /practice/earnings — the doctor's wallet: balance + earnings ledger. */
router.get(
  '/earnings',
  asyncHandler(async (req, res) => {
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    const db = getDb();
    const rows = await db.select().from(earningsLedger).where(eq(earningsLedger.doctorId, docId)).orderBy(desc(earningsLedger.createdAt));
    res.json(summarizeEarnings(rows, await earningReportFields(rows)));
  }),
);

/**
 * GET /practice/earnings/analysis — the provider's own revenue analysis
 * (SOW/BRD 1.18), the provider-side counterpart of GET /admin/revenue.
 *
 * The wallet route above answers "what am I owed". This answers "how am I
 * doing": earnings bucketed over a chosen range, the same-length preceding
 * period to compare against, and a split by visit type. Withdrawals are
 * reported alongside but never mixed into earnings — moving your own money to
 * your bank is not income, and summing the two would double-count it.
 *
 * Only settled earnings count. A pending credit is not yet revenue, and
 * including it would make the trend rewrite its own history as rows settle.
 */
router.get(
  '/earnings/analysis',
  asyncHandler(async (req, res) => {
    const query = z
      .object({
        from: z.string().optional(),
        to: z.string().optional(),
        granularity: z.enum(['day', 'week', 'month']).optional(),
      })
      .parse(req.query);
    const range = resolveRange(query);

    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    const db = getDb();

    const rows = await db
      .select()
      .from(earningsLedger)
      .where(
        and(
          eq(earningsLedger.doctorId, docId),
          gte(earningsLedger.createdAt, range.previousFrom),
          lt(earningsLedger.createdAt, range.to),
        ),
      );

    // Visit type per earning, resolved through the appointment the credit came
    // from. Earnings with no linked appointment (legacy/seeded rows) are kept
    // in the totals and bucketed as 'Unknown' rather than dropped.
    const apptIds = [...new Set(rows.map((r) => r.appointmentId).filter((id): id is string => !!id))];
    const visits = apptIds.length ? await db.select().from(appointments).where(inArray(appointments.id, apptIds)) : [];
    const typeById = new Map(visits.map((v) => [v.id, v.type]));

    const inRange = rows.filter((r) => r.createdAt >= range.from);
    const inPrevious = rows.filter((r) => r.createdAt < range.from);
    const settledEarnings = (list: typeof rows) => list.filter((r) => r.kind === 'earning' && r.status === 'settled');

    const current = settledEarnings(inRange);
    const previous = settledEarnings(inPrevious);
    const earned = current.reduce((sum, r) => sum + r.amount, 0);
    const previousEarned = previous.reduce((sum, r) => sum + r.amount, 0);
    const withdrawn = inRange
      .filter((r) => r.kind === 'withdrawal' && r.status !== 'failed')
      .reduce((sum, r) => sum + r.amount, 0);

    const series = new Map(bucketsIn(range).map((key) => [key, { earned: 0, visits: 0 }]));
    const byVisitType = new Map<string, { earned: number; visits: number }>();
    for (const r of current) {
      const bucket = series.get(bucketKey(r.createdAt, range.granularity));
      if (bucket) {
        bucket.earned += r.amount;
        bucket.visits += 1;
      }
      const type = (r.appointmentId && typeById.get(r.appointmentId)) || 'Unknown';
      const t = byVisitType.get(type) ?? { earned: 0, visits: 0 };
      byVisitType.set(type, { earned: t.earned + r.amount, visits: t.visits + 1 });
    }

    res.json({
      range: {
        from: range.from.toISOString(),
        to: new Date(range.to.getTime() - 1).toISOString(),
        granularity: range.granularity,
      },
      currency: 'NGN',
      totals: {
        earned,
        withdrawn,
        visits: current.length,
        averagePerVisit: current.length ? Math.round(earned / current.length) : 0,
      },
      previous: {
        earned: previousEarned,
        visits: previous.length,
        earnedChangePct: pctChange(earned, previousEarned),
      },
      series: [...series.entries()].map(([bucket, v]) => ({ bucket, label: bucketLabel(bucket, range.granularity), ...v })),
      byVisitType: [...byVisitType.entries()].map(([type, v]) => ({ type, ...v })).sort((a, b) => b.earned - a.earned),
    });
  }),
);

/**
 * POST /practice/payouts — withdraw `amount` to the provider's saved payout
 * destination.
 *
 * The destination is always resolved server-side from payout_methods, never
 * accepted from the client: a request body that could name its own recipient
 * would let anyone redirect someone else's earnings. Settlement is
 * asynchronous — this returns once the rail has accepted the transfer, and
 * only the rail's webhook marks it actually paid.
 */
router.post(
  '/payouts',
  asyncHandler(async (req, res) => {
    const { amount } = z.object({ amount: z.number().positive() }).parse(req.body);
    const docId = await doctorIdFor(req.user!.id);
    if (!docId) throw new HttpError(403, 'No doctor profile is linked to this account yet.');
    if (amount < MIN_CASHOUT) throw new HttpError(400, `Minimum withdrawal is ${formatNaira(MIN_CASHOUT)}.`);

    const db = getDb();

    // KYC gate (locked decision, 2026-07-23): money only leaves the platform
    // to an identity someone actually reviewed. The gov-ID flow and its admin
    // review already exist, so this is the check that gives them teeth.
    const [me] = await db.select().from(users).where(eq(users.id, req.user!.id));
    if (me?.govIdStatus !== 'verified') {
      throw new HttpError(403, 'Verify your government ID before withdrawing earnings.');
    }

    const rows = await db.select().from(earningsLedger).where(eq(earningsLedger.doctorId, docId));
    const { balance } = summarizeEarnings(rows);
    if (amount > balance) throw new HttpError(409, 'Withdrawal exceeds available balance.');

    const payout = await createAndDispatchPayout({ doctorId: docId, userId: req.user!.id, amount });
    if (payout.status === 'failed') {
      throw new HttpError(502, payout.failureReason ?? 'The payment provider rejected this transfer. Please try again.');
    }

    const updated = await db
      .select()
      .from(earningsLedger)
      .where(eq(earningsLedger.doctorId, docId))
      .orderBy(desc(earningsLedger.createdAt));
    res.status(201).json(summarizeEarnings(updated, await earningReportFields(updated)));
  }),
);

export default router;
