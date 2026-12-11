import { Router } from 'express';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { appointments, dependents, doctors, users, type AppointmentRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import { BLOCKED_MESSAGE, isBlocked } from '../lib/blocks';
import { asyncHandler, param } from '../lib/http';
import { formatLagosClockTime, formatLagosDate } from '../lib/timezone';
import { requireAuth } from '../middleware/auth';
import { findOpenSlot } from '../services/availability';
import { notify } from '../services/notify';

const router = Router();
router.use(requireAuth);

/**
 * Map a DB row to the Appointment contract.
 *
 * `patientName` is passed in rather than derived here because resolving it
 * needs a query (the dependent's name for a proxy booking, the account
 * holder's otherwise) and this function is deliberately synchronous — callers
 * that list appointments resolve names in one batched lookup instead of one
 * per row. See `patientNameFor` / `patientNamesFor` below.
 */
export function toAppointment(a: AppointmentRow, patientName?: string) {
  return {
    id: a.id,
    doctor: a.doctorName,
    doctorId: a.doctorId ?? undefined,
    specialty: a.specialty,
    date: a.date,
    time: a.time,
    startAt: a.startAt?.toISOString(),
    /** How long the visit holds the doctor's time. Absent on rows booked before durations were stored. */
    durationMinutes: a.durationMinutes ?? undefined,
    type: a.type,
    status: a.status,
    fee: a.fee ?? undefined,
    declineReason: a.declineReason ?? undefined,
    isPeerReview: a.isPeerReview,
    isCaseConference: a.isCaseConference,
    /** Booked by the doctor rather than requested by the patient — it skipped approval. */
    scheduledByDoctor: a.scheduledByDoctor,
    /** The patient's answer to a doctor-scheduled visit; absent until they give one. */
    patientResponse: a.patientResponse ?? undefined,
    // Which dependent this visit was booked for (proxy access) — undefined
    // when the account holder booked for themselves.
    dependentId: a.dependentId ?? undefined,
    /** Who the visit is for. The dependent on a proxy booking, not the booker. */
    patientName,
    /** Free text the patient gave at booking — rendered on Appointment Details. */
    reason: a.reason ?? undefined,
  };
}

/** Who a single appointment is for — the dependent when it's a proxy booking. */
export async function patientNameFor(a: AppointmentRow): Promise<string | undefined> {
  const [name] = await patientNamesFor([a]).then((m) => [m.get(a.id)]);
  return name;
}

/**
 * Batched version of the above: one dependents query and one users query for a
 * whole list, keyed by appointment id.
 */
export async function patientNamesFor(rows: AppointmentRow[]): Promise<Map<string, string>> {
  const db = getDb();
  const names = new Map<string, string>();
  if (rows.length === 0) return names;

  const dependentIds = [...new Set(rows.map((r) => r.dependentId).filter((id): id is string => !!id))];
  const userIds = [...new Set(rows.filter((r) => !r.dependentId).map((r) => r.patientId))];

  const dependentRows = dependentIds.length
    ? await db.select().from(dependents).where(inArray(dependents.id, dependentIds))
    : [];
  const userRows = userIds.length ? await db.select().from(users).where(inArray(users.id, userIds)) : [];

  const byDependent = new Map(dependentRows.map((d) => [d.id, `${d.firstName} ${d.lastName}`.trim()]));
  const byUser = new Map(userRows.map((u) => [u.id, `${u.firstName} ${u.lastName}`.trim()]));

  for (const row of rows) {
    const name = row.dependentId ? byDependent.get(row.dependentId) : byUser.get(row.patientId);
    if (name) names.set(row.id, name);
  }
  return names;
}

/** GET /appointments — the signed-in user's appointments. */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const rows = await db
      .select()
      .from(appointments)
      .where(eq(appointments.patientId, req.user!.id))
      .orderBy(desc(appointments.createdAt));
    const names = await patientNamesFor(rows);
    res.json(rows.map((r) => toAppointment(r, names.get(r.id))));
  }),
);

/**
 * POST /appointments — request a visit (supports dependentId for proxy booking).
 *
 * Creates a REQUEST, not a booking: the row starts 'pending_approval' and only
 * becomes 'upcoming' after the doctor accepts and a verified payment webhook
 * confirms. Nothing here is trusted to confirm a visit.
 */
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        doctorId: z.string().uuid(),
        /** ISO instant — a slot returned by GET /doctors/:id/availability, re-validated below. */
        startAt: z.string().min(1),
        type: z.enum(['Video Visit', 'Clinic Visit', 'Home Visit']),
        reason: z.string().optional(),
        dependentId: z.string().uuid().optional(),
        /** A paid 2nd-opinion request (BRD 1.4) rather than an ordinary visit — same booking pipeline, just flagged. */
        isPeerReview: z.boolean().optional(),
        /** A proxy's paid case-conference request (BRD 1.2) about a dependent's care — same booking pipeline, just flagged. */
        isCaseConference: z.boolean().optional(),
      })
      .parse(req.body);

    const startAt = new Date(input.startAt);
    if (Number.isNaN(startAt.getTime())) throw new HttpError(400, 'Invalid start time.');

    const db = getDb();
    const [doctor] = await db.select().from(doctors).where(eq(doctors.id, input.doctorId));
    if (!doctor) throw new HttpError(404, 'Doctor not found');
    if (await isBlocked(doctor.id, req.user!.id)) throw new HttpError(403, BLOCKED_MESSAGE);
    // In-home care is an admin-granted privilege (task 2.3) — checked here,
    // not just hidden in the booking UI, so a request can't be forged past it.
    if (input.type === 'Home Visit' && !doctor.canProvideInHome) {
      throw new HttpError(409, `${doctor.name} is not certified for home visits.`);
    }

    // A dependent must belong to the caller, or anyone could book against
    // someone else's dependent id.
    if (input.dependentId) {
      const [dep] = await db
        .select()
        .from(dependents)
        .where(and(eq(dependents.id, input.dependentId), eq(dependents.userId, req.user!.id)));
      if (!dep) throw new HttpError(404, 'Dependent not found');
    }

    // Re-validated server-side against the doctor's real availability — a
    // hand-crafted request must not be able to book a time that was never a
    // real generated slot (e.g. misaligned minutes, one already taken, or one
    // inside the doctor's blocked time).
    const slot = await findOpenSlot(doctor.id, startAt);
    if (!slot) {
      throw new HttpError(409, 'This time is no longer available. Please pick another slot.');
    }

    const date = formatLagosDate(startAt);
    const time = formatLagosClockTime(startAt);

    let row: AppointmentRow;
    try {
      [row] = await db
        .insert(appointments)
        .values({
          patientId: req.user!.id,
          doctorId: doctor.id,
          doctorName: doctor.name,
          specialty: doctor.category,
          date,
          time,
          startAt,
          durationMinutes: slot.durationMinutes,
          type: input.type,
          reason: input.reason,
          dependentId: input.dependentId,
          isPeerReview: input.isPeerReview ?? false,
          isCaseConference: input.isCaseConference ?? false,
          fee: doctor.fee,
          status: 'pending_approval',
        })
        .returning();
    } catch (err) {
      // The partial unique index (migrations/0013) is the race-condition
      // backstop for two requests landing on the same slot in the same
      // instant — findOpenSlot() above already caught the common case.
      if ((err as { code?: string }).code === '23505') {
        throw new HttpError(409, 'This slot was just booked — pick another.');
      }
      throw err;
    }

    const visitLabel = input.isPeerReview
      ? 'second opinion request'
      : input.isCaseConference
        ? 'case conference request'
        : input.type.toLowerCase();
    await notify(
      req.user!.id,
      'Request Sent',
      `Your ${visitLabel} to ${doctor.name} for ${date} at ${time} is awaiting approval.`,
    );
    if (doctor.userId) {
      await notify(
        doctor.userId,
        input.isPeerReview ? 'New Second Opinion Request' : input.isCaseConference ? 'New Case Conference Request' : 'New Appointment Request',
        `A patient requested a ${visitLabel} on ${date} at ${time}.`,
      );
    }

    res.status(201).json(toAppointment(row!, await patientNameFor(row!)));
  }),
);

/**
 * POST /appointments/:id/check-in — patient marks themselves present/ready
 * ahead of the visit (E-Check-In). Only from 'upcoming' — a request that
 * hasn't been paid for/confirmed yet, or a visit that's already over, can't
 * be checked into.
 */
router.post(
  '/:id/check-in',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const [existing] = await db
      .select()
      .from(appointments)
      .where(and(eq(appointments.id, param(req, 'id')), eq(appointments.patientId, req.user!.id)));
    if (!existing) throw new HttpError(404, 'Appointment not found');
    if (existing.status !== 'upcoming') {
      throw new HttpError(409, `This appointment can't be checked into right now (it is ${existing.status}).`);
    }

    const [row] = await db
      .update(appointments)
      .set({ status: 'checked_in' })
      .where(eq(appointments.id, existing.id))
      .returning();

    res.json(toAppointment(row!, await patientNameFor(row!)));
  }),
);

/** In-app notification to the doctor a visit belongs to, when they have an account. */
async function notifyDoctorOf(row: AppointmentRow, title: string, body: string): Promise<void> {
  if (!row.doctorId) return;
  const [doctor] = await getDb().select().from(doctors).where(eq(doctors.id, row.doctorId));
  if (doctor?.userId) await notify(doctor.userId, title, body);
}

/**
 * The patient's own doctor-scheduled visit that is still waiting on their
 * answer. Accept and decline share every precondition, so they share this.
 */
async function unansweredScheduledVisit(appointmentId: string, patientId: string): Promise<AppointmentRow> {
  const [existing] = await getDb()
    .select()
    .from(appointments)
    .where(and(eq(appointments.id, appointmentId), eq(appointments.patientId, patientId)));
  if (!existing) throw new HttpError(404, 'Appointment not found');
  if (!existing.scheduledByDoctor) {
    throw new HttpError(409, 'Only a visit your doctor scheduled for you needs accepting.');
  }
  if (existing.status !== 'pending_payment' || existing.patientResponse) {
    throw new HttpError(409, `This appointment has already been answered (it is ${existing.status}).`);
  }
  return existing;
}

/**
 * POST /appointments/:id/accept — the patient agrees to a visit their doctor
 * scheduled for them (client feedback, Dec 2026). Payment is the next step;
 * POST /payments/intent refuses a doctor-scheduled visit until this is done,
 * so paying never silently stands in for agreeing.
 */
router.post(
  '/:id/accept',
  asyncHandler(async (req, res) => {
    const existing = await unansweredScheduledVisit(param(req, 'id'), req.user!.id);
    const [row] = await getDb()
      .update(appointments)
      .set({ patientResponse: 'accepted' })
      .where(eq(appointments.id, existing.id))
      .returning();
    await notifyDoctorOf(row!, 'Appointment Accepted', `Your patient accepted the ${row!.date} ${row!.time} appointment. Payment is next.`);
    res.json(toAppointment(row!, await patientNameFor(row!)));
  }),
);

/**
 * POST /appointments/:id/decline — the patient turns down a visit their
 * doctor scheduled for them. Ends as 'declined' with patientResponse
 * 'declined', which is how the app tells it apart from a doctor declining.
 */
router.post(
  '/:id/decline',
  asyncHandler(async (req, res) => {
    const { reason } = z.object({ reason: z.string().trim().max(500).optional() }).parse(req.body ?? {});
    const existing = await unansweredScheduledVisit(param(req, 'id'), req.user!.id);
    const [row] = await getDb()
      .update(appointments)
      .set({ patientResponse: 'declined', status: 'declined', declineReason: reason || null })
      .where(eq(appointments.id, existing.id))
      .returning();
    await notifyDoctorOf(
      row!,
      'Appointment Declined',
      `Your patient declined the ${row!.date} ${row!.time} appointment${reason ? `: ${reason}` : '.'}`,
    );
    res.json(toAppointment(row!, await patientNameFor(row!)));
  }),
);

/**
 * POST /appointments/:id/cancel — patient-side cancellation.
 *
 * Allowed while a visit is still ahead (requested, awaiting payment, or
 * confirmed); a past/declined/already-cancelled row can't be cancelled again.
 */
router.post(
  '/:id/cancel',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const [existing] = await db
      .select()
      .from(appointments)
      .where(and(eq(appointments.id, param(req, 'id')), eq(appointments.patientId, req.user!.id)));
    if (!existing) throw new HttpError(404, 'Appointment not found');
    if (!['pending_approval', 'pending_payment', 'upcoming'].includes(existing.status)) {
      throw new HttpError(409, `This appointment can no longer be cancelled (it is ${existing.status}).`);
    }

    const [row] = await db
      .update(appointments)
      .set({ status: 'cancelled' })
      .where(eq(appointments.id, existing.id))
      .returning();
    if (!row) throw new HttpError(404, 'Appointment not found');

    await notify(
      req.user!.id,
      'Appointment Cancelled',
      `Your appointment with ${row.doctorName} on ${row.date} was cancelled.`,
    );
    if (row.doctorId) {
      const [doctor] = await db.select().from(doctors).where(eq(doctors.id, row.doctorId));
      if (doctor?.userId) {
        await notify(
          doctor.userId,
          'Appointment Cancelled',
          `The ${row.date} ${row.time} appointment was cancelled by the patient.`,
        );
      }
    }

    res.json({ ok: true });
  }),
);

export default router;
