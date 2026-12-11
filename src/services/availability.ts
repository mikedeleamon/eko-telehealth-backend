import { and, eq, gt, gte, inArray, lt, notInArray } from 'drizzle-orm';
import { getDb } from '../db/client';
import {
  appointments,
  doctorAvailability,
  doctorTimeOff,
  doctors,
  type AppointmentRow,
  type DoctorAvailabilityRow,
  type DoctorRow,
  type DoctorTimeOffRow,
} from '../db/schema';
import { formatLagosClockTime, lagosDateTimeToUtc, lagosDayRangeUtc, weekdayOf } from '../lib/timezone';

export interface AvailableSlot {
  /** ISO instant. */
  startAt: string;
  /** "9:00 AM", Lagos local. */
  label: string;
  /** Length of this slot — the slot size of the working-hours block it came from. */
  durationMinutes: number;
}

const MINUTE_MS = 60 * 1000;

/** Half-open [aStart, aEnd) vs [bStart, bEnd), in epoch ms. Touching ranges don't overlap. */
const overlaps = (aStart: number, aEnd: number, bStart: number, bEnd: number) => aStart < bEnd && bStart < aEnd;

/**
 * Same exclusion set as the partial unique index in migrations/0013 — kept
 * identical on purpose, or a slot could show as free here while the DB still
 * rejects the insert (or vice versa).
 */
const RELEASED_STATUSES: AppointmentRow['status'][] = ['cancelled', 'declined'];

/**
 * Every open slot for a doctor on a given Lagos calendar date: their working
 * hours for that weekday, minus whatever's already booked, minus any blocked
 * time (doctor_time_off), minus anything already in the past.
 *
 * Booked visits are subtracted by real interval overlap, not by matching start
 * times: a visit holds [startAt, startAt + durationMinutes), so a doctor-booked
 * two-hour visit takes out both hourly slots it spans, and an existing visit
 * keeps its time even if the doctor later changes their slot size. Rows booked
 * before durations were stored fall back to the generating block's slot length
 * — exactly the slot they occupied.
 */
export async function getAvailableSlots(doctorId: string, date: string): Promise<AvailableSlot[]> {
  const db = getDb();
  const weekday = weekdayOf(date);

  const blocks = await db
    .select()
    .from(doctorAvailability)
    .where(and(eq(doctorAvailability.doctorId, doctorId), eq(doctorAvailability.weekday, weekday)));
  if (!blocks.length) return [];

  const { start, end } = lagosDayRangeUtc(date);
  // Looks back a day so a visit that starts late the evening before and runs
  // past midnight still counts — cheap insurance, never hit in practice.
  const lookback = new Date(start.getTime() - 24 * 60 * MINUTE_MS);
  const booked = await db
    .select({ startAt: appointments.startAt, durationMinutes: appointments.durationMinutes })
    .from(appointments)
    .where(
      and(
        eq(appointments.doctorId, doctorId),
        gte(appointments.startAt, lookback),
        lt(appointments.startAt, end),
        notInArray(appointments.status, RELEASED_STATUSES),
      ),
    );
  const blocked = await getTimeOff(doctorId, start, end);

  const now = new Date();
  const slots: AvailableSlot[] = [];
  for (const block of blocks) {
    for (let minute = block.startMinute; minute + block.slotMinutes <= block.endMinute; minute += block.slotMinutes) {
      const startAt = lagosDateTimeToUtc(date, minute);
      if (startAt <= now) continue;
      const slotStart = startAt.getTime();
      const slotEnd = slotStart + block.slotMinutes * MINUTE_MS;
      const taken = booked.some((b) => {
        const bookedStart = b.startAt!.getTime();
        const bookedEnd = bookedStart + (b.durationMinutes ?? block.slotMinutes) * MINUTE_MS;
        return overlaps(slotStart, slotEnd, bookedStart, bookedEnd);
      });
      if (taken) continue;
      if (blocked.some((t) => overlaps(slotStart, slotEnd, t.startAt.getTime(), t.endAt.getTime()))) continue;
      slots.push({ startAt: startAt.toISOString(), label: formatLagosClockTime(startAt), durationMinutes: block.slotMinutes });
    }
  }
  // `blocks` has no ORDER BY, so a split-shift doctor (e.g. 9-12 and 2-6) can
  // come back in either order from Postgres — sort here so callers can rely
  // on chronological order (findNextAvailable takes slots[0] as "earliest").
  slots.sort((a, b) => (a.startAt < b.startAt ? -1 : a.startAt > b.startAt ? 1 : 0));
  return slots;
}

/**
 * The open slot starting exactly at `startAt`, or null — the server-side
 * booking gate. Returns the slot (not a boolean) so the caller can record how
 * long the visit holds the doctor's time.
 */
export async function findOpenSlot(doctorId: string, startAt: Date): Promise<AvailableSlot | null> {
  const date = formatLagosCalendarDate(startAt);
  const slots = await getAvailableSlots(doctorId, date);
  return slots.find((s) => s.startAt === startAt.toISOString()) ?? null;
}

/** Whether `startAt` is a real, currently-open slot for this doctor. */
export async function isSlotAvailable(doctorId: string, startAt: Date): Promise<boolean> {
  return (await findOpenSlot(doctorId, startAt)) !== null;
}

/**
 * The visit lengths a booking starting at `startAt` could take without leaving
 * open time: the first slot's length, then that plus the next slot if it
 * starts exactly where the first ends, and so on. Empty when `startAt` isn't
 * an open slot.
 *
 * This is how a doctor-scheduled visit can run longer than one slot while
 * still never spilling past working hours, into blocked time, or over another
 * booking — every minute it covers was itself an open slot. The app offers
 * the same list, computed from the same slots, so it can only ever send a
 * duration this accepts.
 */
export function contiguousDurations(slots: AvailableSlot[], startAt: string): number[] {
  const byStart = new Map(slots.map((s) => [s.startAt, s]));
  const durations: number[] = [];
  let total = 0;
  let cursor = byStart.get(startAt);
  while (cursor) {
    total += cursor.durationMinutes;
    durations.push(total);
    cursor = byStart.get(new Date(new Date(cursor.startAt).getTime() + cursor.durationMinutes * MINUTE_MS).toISOString());
  }
  return durations;
}

/** 'YYYY-MM-DD' for a UTC instant, read as a Lagos calendar date. */
function formatLagosCalendarDate(d: Date): string {
  return d.toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }); // en-CA gives YYYY-MM-DD
}

/** The Lagos calendar date `dayOffset` days from now (0 = today, Lagos local). */
function lagosDateOffset(dayOffset: number): string {
  return formatLagosCalendarDate(new Date(Date.now() + dayOffset * 24 * 60 * 60 * 1000));
}

export interface NextAvailableMatch {
  doctor: DoctorRow;
  slot: AvailableSlot;
}

/**
 * The earliest open slot across every eligible doctor in a category, within
 * the next `maxDaysAhead` days ("Book Next Available" — flexible provider
 * selection). Ties broken by higher `rating`. Returns null when nobody has an
 * opening in the window — a normal empty outcome (a category can genuinely
 * be fully booked for two weeks), not an error.
 *
 * `available` (the doctor's own "accepting bookings" toggle) is part of
 * eligibility here — it's separate from real slot data, so a doctor who
 * turned themselves off must not still be auto-assignable. Home Visit isn't
 * excluded despite having no geography matching anywhere in this app yet —
 * the existing manual Home Visit flow has that exact same gap today, so
 * auto-assign doesn't make anything worse. The tie-break has no distance
 * term for the same reason; add one here once geo-matching exists anywhere,
 * rather than rediscovering this gap by incident report.
 *
 * Sequential per-doctor/per-day queries, not a batched multi-doctor query —
 * an accepted v1 tradeoff (no existing batched-query pattern in this
 * codebase to build one on, and the common case — someone free within a day
 * or two — is cheap). Do not parallelize with Promise.all without a
 * concurrency cap: unbounded fan-out under concurrent match requests for a
 * popular category is the real risk here, not the sequential case.
 */
export async function findNextAvailable(
  category: string,
  type: 'Video Visit' | 'Clinic Visit' | 'Home Visit',
  maxDaysAhead = 14,
): Promise<NextAvailableMatch | null> {
  const db = getDb();
  const eligible = await db
    .select()
    .from(doctors)
    .where(
      type === 'Home Visit'
        ? and(eq(doctors.category, category), eq(doctors.available, true), eq(doctors.canProvideInHome, true))
        : and(eq(doctors.category, category), eq(doctors.available, true)),
    );
  if (!eligible.length) return null;

  for (let dayOffset = 0; dayOffset < maxDaysAhead; dayOffset++) {
    const date = lagosDateOffset(dayOffset);
    let best: NextAvailableMatch | null = null;
    for (const doctor of eligible) {
      const slots = await getAvailableSlots(doctor.id, date);
      if (!slots.length) continue;
      // Chronological order (see getAvailableSlots), so the first slot is this doctor's earliest for the day.
      const candidate = slots[0];
      if (
        !best ||
        candidate.startAt < best.slot.startAt ||
        (candidate.startAt === best.slot.startAt && doctor.rating > best.doctor.rating)
      ) {
        best = { doctor, slot: candidate };
      }
    }
    if (best) return best;
  }
  return null;
}

export async function getDoctorAvailability(doctorId: string): Promise<DoctorAvailabilityRow[]> {
  const db = getDb();
  return db.select().from(doctorAvailability).where(eq(doctorAvailability.doctorId, doctorId));
}

export interface AvailabilityBlockInput {
  weekday: number;
  startMinute: number;
  endMinute: number;
  slotMinutes: number;
}

/** Full-replace: a doctor's whole weekly schedule is edited and saved as one unit, not per-block. */
export async function setDoctorAvailability(
  doctorId: string,
  blocks: AvailabilityBlockInput[],
): Promise<DoctorAvailabilityRow[]> {
  const db = getDb();
  await db.delete(doctorAvailability).where(eq(doctorAvailability.doctorId, doctorId));
  if (!blocks.length) return [];
  return db
    .insert(doctorAvailability)
    .values(blocks.map((b) => ({ doctorId, ...b })))
    .returning();
}

// ── Blocked time (doctor_time_off) ─────────────────────────────────────────

/** Every block overlapping [from, to), earliest first. */
export async function getTimeOff(doctorId: string, from: Date, to: Date): Promise<DoctorTimeOffRow[]> {
  const db = getDb();
  return db
    .select()
    .from(doctorTimeOff)
    .where(and(eq(doctorTimeOff.doctorId, doctorId), lt(doctorTimeOff.startAt, to), gt(doctorTimeOff.endAt, from)))
    .orderBy(doctorTimeOff.startAt);
}

export interface TimeOffInput {
  startAt: Date;
  endAt: Date;
  allDay: boolean;
  reason?: string;
}

export async function addTimeOff(doctorId: string, input: TimeOffInput): Promise<DoctorTimeOffRow> {
  const db = getDb();
  const [row] = await db
    .insert(doctorTimeOff)
    .values({ doctorId, startAt: input.startAt, endAt: input.endAt, allDay: input.allDay, reason: input.reason ?? null })
    .returning();
  return row!;
}

/** Deletes only the caller's own block. Returns false when there was nothing of theirs to delete. */
export async function removeTimeOff(doctorId: string, id: string): Promise<boolean> {
  const db = getDb();
  const deleted = await db
    .delete(doctorTimeOff)
    .where(and(eq(doctorTimeOff.id, id), eq(doctorTimeOff.doctorId, doctorId)))
    .returning({ id: doctorTimeOff.id });
  return deleted.length > 0;
}

/**
 * Still-live visits that fall inside [from, to) — what a new block would sit
 * on top of. Blocking never cancels these (some are paid, and there's no
 * refund or doctor-cancel path), so the doctor is told about them instead.
 * A row with no stored duration is assumed to run an hour for this check.
 */
export async function liveAppointmentsOverlapping(doctorId: string, from: Date, to: Date): Promise<AppointmentRow[]> {
  const db = getDb();
  const rows = await db
    .select()
    .from(appointments)
    .where(
      and(
        eq(appointments.doctorId, doctorId),
        gte(appointments.startAt, new Date(from.getTime() - 24 * 60 * MINUTE_MS)),
        lt(appointments.startAt, to),
        inArray(appointments.status, ['pending_approval', 'pending_payment', 'upcoming', 'checked_in']),
      ),
    );
  return rows
    .filter((a) => {
      const start = a.startAt!.getTime();
      return overlaps(start, start + (a.durationMinutes ?? 60) * MINUTE_MS, from.getTime(), to.getTime());
    })
    .sort((a, b) => a.startAt!.getTime() - b.startAt!.getTime());
}
