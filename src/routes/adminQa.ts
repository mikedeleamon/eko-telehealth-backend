/**
 * Clinical QA review (A5, client feedback Dec 2026): a QA doctor reads
 * finished visits (note, diagnoses, prescriptions) and either signs them off
 * or flags them back to the treating doctor ("have you thought about…").
 * Admin console only, never shown to patients. Mounted at /admin.
 *
 * Unrelated to the patient-facing "Second Opinion" booking, which is stored
 * as appointments.is_peer_review.
 */
import { Router } from 'express';
import { and, desc, eq, inArray, or } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { appointments, doctors, medicalNotes, prescriptions, qaReviews, rosterPatients, users } from '../db/schema';
import type { MedicalNoteRow, QaReviewRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import { asyncHandler, param } from '../lib/http';
import { requireAccountType, requireAuth } from '../middleware/auth';
import { sendEmail } from '../services/email';
import { notify } from '../services/notify';
import { escapeHtml } from '../services/prescriptionEmail';

const router = Router();
router.use(requireAuth, requireAccountType('Admin'));

/** How many finished visits the queue looks back over. */
const QUEUE_LIMIT = 300;

function toReview(r: QaReviewRow) {
  return {
    id: r.id,
    outcome: r.outcome,
    comment: r.comment ?? undefined,
    reviewerName: r.reviewerName,
    createdAt: r.createdAt.toISOString(),
  };
}

function diagnosisLabel(d: { code?: string; description: string } | null | undefined): string | undefined {
  if (!d) return undefined;
  return d.code ? `${d.code} · ${d.description}` : d.description;
}

/** Newest note per appointment id. */
async function notesFor(appointmentIds: string[]): Promise<Map<string, MedicalNoteRow>> {
  if (!appointmentIds.length) return new Map();
  const rows = await getDb()
    .select()
    .from(medicalNotes)
    .where(inArray(medicalNotes.appointmentId, appointmentIds))
    .orderBy(desc(medicalNotes.createdAt));
  const map = new Map<string, MedicalNoteRow>();
  for (const n of rows) if (!map.has(n.appointmentId)) map.set(n.appointmentId, n);
  return map;
}

/** All reviews per appointment id, newest first. */
async function reviewsFor(appointmentIds: string[]): Promise<Map<string, QaReviewRow[]>> {
  if (!appointmentIds.length) return new Map();
  const rows = await getDb()
    .select()
    .from(qaReviews)
    .where(inArray(qaReviews.appointmentId, appointmentIds))
    .orderBy(desc(qaReviews.createdAt));
  const map = new Map<string, QaReviewRow[]>();
  for (const r of rows) map.set(r.appointmentId, [...(map.get(r.appointmentId) ?? []), r]);
  return map;
}

/**
 * GET /admin/qa/visits?status=unreviewed|flagged|ok|all — finished visits
 * with their note summary and latest review. Defaults to the unreviewed
 * queue. A visit with no note is still listed: a missing note is itself
 * something QA should see.
 */
router.get(
  '/qa/visits',
  asyncHandler(async (req, res) => {
    const { status } = z
      .object({ status: z.enum(['unreviewed', 'flagged', 'ok', 'all']).default('unreviewed') })
      .parse(req.query);
    const db = getDb();
    const rows = await db
      .select({ appt: appointments, patientFirst: users.firstName, patientLast: users.lastName })
      .from(appointments)
      .leftJoin(users, eq(users.id, appointments.patientId))
      .where(eq(appointments.status, 'past'))
      .orderBy(desc(appointments.startAt), desc(appointments.createdAt))
      .limit(QUEUE_LIMIT);

    const ids = rows.map((r) => r.appt.id);
    const [notes, reviews] = await Promise.all([notesFor(ids), reviewsFor(ids)]);

    const visits = rows
      .map(({ appt, patientFirst, patientLast }) => {
        const note = notes.get(appt.id);
        const latest = reviews.get(appt.id)?.[0];
        return {
          appointmentId: appt.id,
          date: appt.date,
          time: appt.time,
          type: appt.type,
          doctorName: appt.doctorName,
          specialty: appt.specialty,
          patientName: `${patientFirst ?? ''} ${patientLast ?? ''}`.trim() || 'Patient',
          hasNote: !!note,
          primaryDiagnosis: diagnosisLabel(note?.primaryDiagnosis),
          latestReview: latest ? toReview(latest) : undefined,
        };
      })
      .filter((v) => {
        if (status === 'all') return true;
        if (status === 'unreviewed') return !v.latestReview;
        return v.latestReview?.outcome === status;
      });
    res.json(visits);
  }),
);

/**
 * GET /admin/qa/visits/:id — everything the reviewer needs for one visit:
 * the booking, the doctor's note, prescriptions from that doctor for that
 * patient, and the review history.
 */
router.get(
  '/qa/visits/:id',
  asyncHandler(async (req, res) => {
    const id = z.string().uuid().safeParse(param(req, 'id'));
    if (!id.success) throw new HttpError(404, 'Visit not found');
    const db = getDb();
    const [row] = await db
      .select({ appt: appointments, patient: users })
      .from(appointments)
      .leftJoin(users, eq(users.id, appointments.patientId))
      .where(eq(appointments.id, id.data));
    if (!row) throw new HttpError(404, 'Visit not found');
    const { appt, patient } = row;

    const [notes, reviews] = await Promise.all([notesFor([appt.id]), reviewsFor([appt.id])]);
    const note = notes.get(appt.id);

    // Doctor-written prescriptions are stored against the patient's user id,
    // or a roster id for patients without an account (see resolvePatientId in
    // routes/practice.ts), so look under both.
    let rx: (typeof prescriptions.$inferSelect)[] = [];
    if (appt.doctorId) {
      const roster = await db
        .select({ id: rosterPatients.id })
        .from(rosterPatients)
        .where(and(eq(rosterPatients.doctorId, appt.doctorId), eq(rosterPatients.userId, appt.patientId)));
      const patientIds = [appt.patientId, ...roster.map((r) => r.id)];
      rx = await db
        .select()
        .from(prescriptions)
        .where(and(eq(prescriptions.doctorId, appt.doctorId), or(...patientIds.map((p) => eq(prescriptions.patientId, p)))))
        .orderBy(desc(prescriptions.createdAt))
        .limit(20);
    }

    res.json({
      appointmentId: appt.id,
      date: appt.date,
      time: appt.time,
      type: appt.type,
      doctorName: appt.doctorName,
      specialty: appt.specialty,
      reason: appt.reason ?? undefined,
      patientName: patient ? `${patient.firstName} ${patient.lastName}`.trim() : 'Patient',
      note: note
        ? {
            reason: note.reason,
            subjective: note.subjective,
            objective: note.objective,
            assessment: note.assessment,
            plan: note.plan,
            primaryDiagnosis: diagnosisLabel(note.primaryDiagnosis),
            secondaryDiagnoses: note.secondaryDiagnoses.map((d) => diagnosisLabel(d)!).filter(Boolean),
            status: note.status,
            amendments: note.amendments.map((a) => ({ text: a.text, authorName: a.authorName, createdAt: a.createdAt })),
            writtenAt: note.createdAt.toISOString(),
          }
        : undefined,
      prescriptions: rx.map((p) => ({
        id: p.id,
        drug: p.drug,
        strength: p.strength,
        frequency: p.frequency,
        duration: p.duration,
        quantity: p.quantity,
        refills: p.refills,
        status: p.status,
        datePrescribed: p.datePrescribed,
      })),
      reviews: (reviews.get(appt.id) ?? []).map(toReview),
    });
  }),
);

/**
 * POST /admin/qa/visits/:id/review — sign the visit off ('ok') or flag it
 * back to the treating doctor ('flagged', comment required). A flag reaches
 * the doctor as an in-app notification and an email.
 */
router.post(
  '/qa/visits/:id/review',
  asyncHandler(async (req, res) => {
    const id = z.string().uuid().safeParse(param(req, 'id'));
    if (!id.success) throw new HttpError(404, 'Visit not found');
    const input = z
      .object({ outcome: z.enum(['ok', 'flagged']), comment: z.string().trim().max(2000).optional() })
      .parse(req.body);
    if (input.outcome === 'flagged' && !input.comment) {
      throw new HttpError(400, 'Say what the doctor should look at again.');
    }
    const db = getDb();
    const [appt] = await db.select().from(appointments).where(eq(appointments.id, id.data));
    if (!appt) throw new HttpError(404, 'Visit not found');

    const [reviewer] = await db
      .select({ firstName: users.firstName, lastName: users.lastName })
      .from(users)
      .where(eq(users.id, req.user!.id));
    const reviewerName = reviewer ? `${reviewer.firstName} ${reviewer.lastName}`.trim() : 'QA reviewer';

    const [review] = await db
      .insert(qaReviews)
      .values({
        appointmentId: appt.id,
        reviewerUserId: req.user!.id,
        reviewerName,
        outcome: input.outcome,
        comment: input.comment || null,
      })
      .returning();

    if (input.outcome === 'flagged' && appt.doctorId) {
      const [doctor] = await db
        .select({ userId: doctors.userId, email: users.email })
        .from(doctors)
        .leftJoin(users, eq(users.id, doctors.userId))
        .where(eq(doctors.id, appt.doctorId));
      const [patient] = await db.select({ firstName: users.firstName }).from(users).where(eq(users.id, appt.patientId));
      const visit = `your ${appt.date} visit with ${patient?.firstName ?? 'a patient'}`;
      if (doctor?.userId) {
        await notify(doctor.userId, 'Case flagged for review', `QA asked you to look again at ${visit}: ${input.comment}`);
      }
      if (doctor?.email) {
        try {
          await sendEmail(
            doctor.email,
            'A visit was flagged for review — Eko Telehealth',
            `<p>Hello ${escapeHtml(appt.doctorName)},</p>` +
              `<p>The Eko Telehealth clinical QA team reviewed ${escapeHtml(visit)} and asked you to take another look:</p>` +
              `<blockquote style="border-left:3px solid #F97653;margin:0;padding:8px 12px">${escapeHtml(input.comment!)}</blockquote>` +
              `<p>If you update the note, add an amendment so the change is on record.</p><p>— Eko Telehealth</p>`,
          );
        } catch (err) {
          console.error('[qa] flag email failed:', err instanceof Error ? err.message : err);
        }
      }
    }

    res.status(201).json(toReview(review!));
  }),
);

export default router;
