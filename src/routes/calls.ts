import { Router } from 'express';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { appointments, callInvites, doctors, users, type AppointmentRow, type CallInviteRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import { asyncHandler, param } from '../lib/http';
import { requireAuth } from '../middleware/auth';
import { notify } from '../services/notify';
import { mintUserToken, streamCallType } from '../services/stream';

const router = Router();
router.use(requireAuth);

/**
 * Statuses in which a visit room may be entered.
 *
 * Excluding `pending_payment` is deliberate and load-bearing: it's the only
 * thing stopping a patient from taking the consultation without ever paying
 * for it. `past`, `cancelled`, `declined` and `no_show` are excluded because
 * the encounter is over — reopening the room would let either party hold an
 * unbilled follow-up in a room that still looks official.
 */
const JOINABLE_STATUSES = new Set(['upcoming', 'checked_in']);

/**
 * The two parties to a visit: the patient who booked it, and the user account
 * linked to the treating provider (doctors.userId — null for roster-only
 * provider records, which therefore cannot join).
 *
 * A guest invited into the call is deliberately NOT a party: parties are who
 * may invite, admit and revoke, and a guest must not be able to bring in
 * further guests of their own.
 */
async function partyRole(appointment: AppointmentRow, userId: string): Promise<'patient' | 'provider' | null> {
  if (appointment.patientId === userId) return 'patient';
  if (!appointment.doctorId) return null;
  const [doctor] = await getDb().select().from(doctors).where(eq(doctors.id, appointment.doctorId));
  return doctor?.userId && doctor.userId === userId ? 'provider' : null;
}

/** Load a visit, or 404 — used everywhere an appointment id arrives from a client. */
async function loadAppointment(appointmentId: string): Promise<AppointmentRow> {
  const [appointment] = await getDb().select().from(appointments).where(eq(appointments.id, appointmentId));
  if (!appointment) throw new HttpError(404, 'Appointment not found');
  return appointment;
}

/**
 * Load a visit and assert the caller is one of its two parties.
 *
 * 404 rather than 403 on failure, so this can't be used to probe which
 * appointment ids exist.
 */
async function loadAsParty(appointmentId: string, userId: string) {
  const appointment = await loadAppointment(appointmentId);
  const role = await partyRole(appointment, userId);
  if (!role) throw new HttpError(404, 'Appointment not found');
  return { appointment, role };
}

/** The other party's user id, for "someone is knocking" notifications. */
async function counterpartyId(appointment: AppointmentRow, role: 'patient' | 'provider'): Promise<string | null> {
  if (role === 'provider') return appointment.patientId;
  if (!appointment.doctorId) return null;
  const [doctor] = await getDb().select().from(doctors).where(eq(doctors.id, appointment.doctorId));
  return doctor?.userId ?? null;
}

function toInvite(row: CallInviteRow, names: Map<string, string>) {
  return {
    id: row.id,
    appointmentId: row.appointmentId,
    inviteeId: row.inviteeId,
    inviteeName: names.get(row.inviteeId) ?? 'Guest',
    invitedById: row.invitedBy,
    invitedByName: names.get(row.invitedBy) ?? 'A participant',
    status: row.status,
    knockedAt: row.knockedAt?.toISOString() ?? null,
    admittedAt: row.admittedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Display names for a set of user ids, in one query. */
async function namesFor(ids: string[]): Promise<Map<string, string>> {
  const unique = [...new Set(ids)].filter(Boolean);
  if (!unique.length) return new Map();
  const rows = await getDb()
    .select({ id: users.id, firstName: users.firstName, lastName: users.lastName, email: users.email })
    .from(users)
    .where(inArray(users.id, unique));
  return new Map(rows.map((r) => [r.id, `${r.firstName} ${r.lastName}`.trim() || r.email]));
}

/**
 * POST /calls/token — mint a Stream Video token for one specific visit.
 *
 * The room is derived server-side from the appointment id and is never
 * accepted from the client. That is the whole point of this route: it
 * previously took a free-form `roomName` and minted a token for it
 * unconditionally, while the app asked for `visit-{doctorId}` — a name anyone
 * could reconstruct from the public doctor listing. Combined with
 * `create: true` on the client's join, any authenticated user could walk into
 * any consultation by guessing a room.
 *
 * Three kinds of caller reach this: the patient, the provider, and (since the
 * conference feature) an invited guest who has been admitted. A guest who
 * hasn't been admitted yet doesn't get a token — the request instead marks
 * them as knocking and 409s with `code: 'awaiting_admission'`, which is what
 * the app polls on while showing "waiting to be let in".
 *
 * Membership failures return 404 rather than 403, so this can't be used to
 * probe which appointment ids exist.
 */
router.post(
  '/token',
  asyncHandler(async (req, res) => {
    const { appointmentId } = z.object({ appointmentId: z.string().uuid() }).parse(req.body);
    const db = getDb();

    const appointment = await loadAppointment(appointmentId);
    const role = await partyRole(appointment, req.user!.id);

    let guestInvite: CallInviteRow | undefined;
    if (!role) {
      [guestInvite] = await db
        .select()
        .from(callInvites)
        .where(and(eq(callInvites.appointmentId, appointment.id), eq(callInvites.inviteeId, req.user!.id)));
      // No invite at all is indistinguishable from no such appointment, on
      // purpose — an uninvited caller learns nothing either way.
      if (!guestInvite || guestInvite.status === 'revoked' || guestInvite.status === 'declined') {
        throw new HttpError(404, 'Appointment not found');
      }
    }

    // Checked before admission so a guest never waits at the door of a room
    // that isn't open anyway.
    if (!JOINABLE_STATUSES.has(appointment.status)) {
      throw new HttpError(
        409,
        appointment.status === 'pending_payment'
          ? 'This visit has not been paid for yet.'
          : 'This visit is not open for a call.',
      );
    }

    if (guestInvite && guestInvite.status !== 'admitted') {
      // Raise a hand rather than open the door: the parties see this in their
      // in-call invite list and admit (or don't). Idempotent — polling the
      // token endpoint repeatedly must not spam the notification.
      if (guestInvite.status !== 'knocking') {
        await db
          .update(callInvites)
          .set({ status: 'knocking', knockedAt: new Date() })
          .where(eq(callInvites.id, guestInvite.id));

        const names = await namesFor([req.user!.id]);
        const guestName = names.get(req.user!.id) ?? 'A guest';
        const providerUserId = await counterpartyId(appointment, 'patient');
        await Promise.all([
          notify(appointment.patientId, 'Someone is waiting to join', `${guestName} is asking to join your ${appointment.date} visit.`),
          providerUserId
            ? notify(providerUserId, 'Someone is waiting to join', `${guestName} is asking to join the ${appointment.date} visit.`)
            : Promise.resolve(),
        ]);
      }
      throw new HttpError(409, 'Waiting for the host to let you in.', { code: 'awaiting_admission' });
    }

    const grant = mintUserToken(req.user!.id);
    res.json({
      token: grant.token,
      // Keyed on the appointment's own uuid: unguessable, and one room per
      // encounter rather than one room per doctor (the old scheme put every
      // one of a doctor's visits into the same room).
      roomName: `visit-${appointment.id}`,
      identity: grant.identity,
      expiresAt: grant.expiresAt,
      apiKey: grant.apiKey,
      callType: streamCallType,
      role: role ?? 'guest',
    });
  }),
);

/**
 * POST /calls/invites — invite one existing account into a visit's call.
 *
 * Invitees are named by email and must already have an Eko account. There is
 * deliberately no "invite by link/code" path: a URL that admits whoever holds
 * it is a PHI leak one forward away, and an anonymous joiner can't be
 * attributed in the audit trail afterwards.
 *
 * The guest is not charged. This is the ad-hoc "bring my daughter in" case;
 * paid multi-party consultations remain their own products (case conference,
 * peer review) and don't route through here.
 */
router.post(
  '/invites',
  asyncHandler(async (req, res) => {
    const { appointmentId, email } = z
      .object({ appointmentId: z.string().uuid(), email: z.string().email() })
      .parse(req.body);

    const db = getDb();
    const { appointment, role } = await loadAsParty(appointmentId, req.user!.id);

    if (!JOINABLE_STATUSES.has(appointment.status)) {
      throw new HttpError(409, 'This visit is not open for a call.');
    }

    const [invitee] = await db.select().from(users).where(eq(users.email, email.trim().toLowerCase()));
    if (!invitee) {
      throw new HttpError(404, 'No Eko account uses that email address. Ask them to sign up first, then invite them.');
    }
    if (invitee.id === req.user!.id) throw new HttpError(400, 'You are already in this visit.');
    if (await partyRole(appointment, invitee.id)) {
      throw new HttpError(400, 'They are already a participant in this visit.');
    }

    // Re-inviting someone previously revoked or declined reopens the same row
    // rather than stacking a second one the admit prompt would show twice.
    const [existing] = await db
      .select()
      .from(callInvites)
      .where(and(eq(callInvites.appointmentId, appointment.id), eq(callInvites.inviteeId, invitee.id)));

    const row = existing
      ? (
          await db
            .update(callInvites)
            .set({ status: 'invited', invitedBy: req.user!.id, knockedAt: null, admittedAt: null, admittedBy: null })
            .where(eq(callInvites.id, existing.id))
            .returning()
        )[0]!
      : (
          await db
            .insert(callInvites)
            .values({ appointmentId: appointment.id, invitedBy: req.user!.id, inviteeId: invitee.id })
            .returning()
        )[0]!;

    const names = await namesFor([req.user!.id, invitee.id]);
    const inviterName = names.get(req.user!.id) ?? (role === 'provider' ? appointment.doctorName : 'A patient');
    await notify(
      invitee.id,
      'You have been invited to a visit',
      `${inviterName} invited you to join the ${appointment.date} ${appointment.time} visit. Open Appointments to join.`,
    );

    res.status(201).json(toInvite(row, names));
  }),
);

/**
 * GET /calls/invites?appointmentId= — the invite list for one visit.
 *
 * Parties only. This is what the in-call UI polls to show "X is asking to
 * join"; a guest reading it would learn who else was invited, which is not
 * theirs to know.
 */
router.get(
  '/invites',
  asyncHandler(async (req, res) => {
    const { appointmentId } = z.object({ appointmentId: z.string().uuid() }).parse(req.query);
    await loadAsParty(appointmentId, req.user!.id);

    const rows = await getDb()
      .select()
      .from(callInvites)
      .where(eq(callInvites.appointmentId, appointmentId))
      .orderBy(desc(callInvites.createdAt));
    const names = await namesFor(rows.flatMap((r) => [r.inviteeId, r.invitedBy]));
    res.json(rows.filter((r) => r.status !== 'revoked').map((r) => toInvite(r, names)));
  }),
);

/**
 * GET /calls/invites/mine — visits the signed-in user has been invited into.
 *
 * The guest's entry point: they have no appointment of their own to open, so
 * without this there is nothing in the app to tap. Only invites to visits that
 * are still open are returned — a finished visit's invite is dead weight.
 */
router.get(
  '/invites/mine',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const rows = await db
      .select()
      .from(callInvites)
      .where(and(eq(callInvites.inviteeId, req.user!.id), inArray(callInvites.status, ['invited', 'knocking', 'admitted'])))
      .orderBy(desc(callInvites.createdAt));
    if (!rows.length) return res.json([]);

    const visits = await db
      .select()
      .from(appointments)
      .where(inArray(appointments.id, rows.map((r) => r.appointmentId)));
    const byId = new Map(visits.map((v) => [v.id, v]));
    const names = await namesFor(rows.map((r) => r.invitedBy));

    res.json(
      rows
        .filter((r) => JOINABLE_STATUSES.has(byId.get(r.appointmentId)?.status ?? ''))
        .map((r) => {
          const visit = byId.get(r.appointmentId)!;
          return {
            id: r.id,
            appointmentId: r.appointmentId,
            status: r.status,
            invitedByName: names.get(r.invitedBy) ?? 'A participant',
            doctorName: visit.doctorName,
            visitType: visit.type,
            date: visit.date,
            time: visit.time,
          };
        }),
    );
  }),
);

/** POST /calls/invites/:id/admit — a party lets a knocking guest in. */
router.post(
  '/invites/:id/admit',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const [invite] = await db.select().from(callInvites).where(eq(callInvites.id, param(req, 'id')));
    if (!invite) throw new HttpError(404, 'Invite not found');
    await loadAsParty(invite.appointmentId, req.user!.id);
    if (invite.status === 'revoked') throw new HttpError(409, 'That invite was withdrawn.');

    const [row] = await db
      .update(callInvites)
      .set({ status: 'admitted', admittedAt: new Date(), admittedBy: req.user!.id })
      .where(eq(callInvites.id, invite.id))
      .returning();

    const names = await namesFor([row!.inviteeId, row!.invitedBy]);
    res.json(toInvite(row!, names));
  }),
);

/**
 * DELETE /calls/invites/:id — withdraw an invite, or remove an admitted guest.
 *
 * Either party can do this, not just whoever issued it: if a doctor is
 * uncomfortable with who the patient brought in, they must be able to end that
 * without ending the consultation. The guest's next token poll 404s, which
 * drops them out of the room.
 */
router.delete(
  '/invites/:id',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const [invite] = await db.select().from(callInvites).where(eq(callInvites.id, param(req, 'id')));
    if (!invite) throw new HttpError(404, 'Invite not found');

    // The invitee may also withdraw themselves ("no thanks"), which records as
    // declined rather than revoked so the parties can tell the two apart.
    const isInvitee = invite.inviteeId === req.user!.id;
    if (!isInvitee) await loadAsParty(invite.appointmentId, req.user!.id);

    await db
      .update(callInvites)
      .set({ status: isInvitee ? 'declined' : 'revoked' })
      .where(eq(callInvites.id, invite.id));
    res.json({ ok: true });
  }),
);

export default router;
