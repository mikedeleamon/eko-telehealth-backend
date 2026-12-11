import { Router } from 'express';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { appointments, complaints, supportMessages, users, type ComplaintRow, type SupportMessageRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import { asyncHandler, param } from '../lib/http';
import { requireAuth } from '../middleware/auth';
import { isProviderAccountType } from '../lib/providerAccess';
import { notify } from '../services/notify';
import { sendEmail } from '../services/email';

/** Minimal HTML escaping for user-typed text placed in an email body. */
function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

const router = Router();
router.use(requireAuth);

/** Map a row to the shape the app's Report a Problem screen renders. */
function toComplaint(c: ComplaintRow) {
  return {
    id: c.id,
    category: c.category,
    subject: c.subject,
    description: c.description,
    status: c.status,
    resolutionNote: c.resolutionNote ?? undefined,
    submittedAt: c.submittedAt,
    // Support-thread state (migration 0028) — drives ordering and the
    // "new reply" badge on the filer's side.
    lastMessageAt: c.lastMessageAt?.toISOString(),
    unread: c.unreadForUser,
  };
}

/** Map a support message to the shape both the app and admin console render. */
export function toSupportMessage(m: SupportMessageRow) {
  return {
    id: m.id,
    complaintId: m.complaintId,
    authorRole: m.authorRole,
    authorName: m.authorName,
    body: m.body,
    createdAt: m.createdAt.toISOString(),
  };
}

/**
 * Load a complaint that belongs to the signed-in user. Ownership is enforced
 * here so nobody can read or post into someone else's support thread by id.
 */
async function ownedComplaint(userId: string, complaintId: string): Promise<ComplaintRow> {
  const [row] = await getDb()
    .select()
    .from(complaints)
    .where(and(eq(complaints.id, complaintId), eq(complaints.userId, userId)));
  if (!row) throw new HttpError(404, 'Report not found');
  return row;
}

/** GET /complaints — the signed-in user's own filed reports, newest first. */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const rows = await db
      .select()
      .from(complaints)
      .where(eq(complaints.userId, req.user!.id))
      // A thread with a fresh reply floats up; untouched reports fall back to
      // when they were filed.
      .orderBy(desc(sql`coalesce(${complaints.lastMessageAt}, ${complaints.createdAt})`));
    res.json(rows.map(toComplaint));
  }),
);

/**
 * POST /complaints — file a report for admin review.
 *
 * Author identity comes from the session (never the body), mirroring
 * routes/reviews.ts — a complaint can't be filed on someone else's behalf.
 */
router.post(
  '/',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        category: z.enum(['complaint', 'billing', 'appointment', 'provider', 'vendor', 'technical', 'other']),
        subject: z.string().min(2).max(120),
        description: z.string().min(10),
        appointmentId: z.string().uuid().optional(),
      })
      .parse(req.body);

    const db = getDb();

    // If a visit is named, it must actually be this user's — otherwise
    // anyone could attach their report to a stranger's appointment.
    if (input.appointmentId) {
      const [appt] = await db
        .select({ id: appointments.id })
        .from(appointments)
        .where(and(eq(appointments.id, input.appointmentId), eq(appointments.patientId, req.user!.id)));
      if (!appt) throw new HttpError(404, 'Appointment not found');
    }

    const [author] = await db.select().from(users).where(eq(users.id, req.user!.id));
    const authorName = author ? `${author.firstName} ${author.lastName}` : req.user!.email;
    const submittedAt = new Date().toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

    const [row] = await db
      .insert(complaints)
      .values({
        userId: req.user!.id,
        authorName,
        accountType: isProviderAccountType(req.user!.accountType) ? req.user!.accountType : 'Patient',
        category: input.category,
        subject: input.subject,
        description: input.description,
        appointmentId: input.appointmentId,
        submittedAt,
        status: 'pending',
        // The opening description is the first thing support reads, so the
        // thread starts unread on their side exactly like a reply would.
        unreadForAdmin: 1,
      })
      .returning();

    // Confirm receipt to the filer (client feedback, Dec 2026) — in-app and,
    // where we have an address, by email. Both are fire-and-forget side
    // effects: a failed confirmation must never fail the report itself.
    await notify(
      req.user!.id,
      'We received your report',
      `"${input.subject}" is with our support team. You can chat with them from Report a Problem.`,
    );
    if (author?.email) {
      sendEmail(
        author.email,
        'We received your report',
        `<p>Hi ${escapeHtml(author.firstName)},</p>` +
          `<p>Thanks for letting us know. Your report "<strong>${escapeHtml(input.subject)}</strong>" is with our support team, ` +
          `and you'll see their reply in the app under Report a Problem, where you can also chat with them.</p>` +
          `<p>— Eko Telehealth Support</p>`,
      ).catch((err) => console.error('[complaints] confirmation email failed:', err instanceof Error ? err.message : err));
    }

    res.status(201).json(toComplaint(row!));
  }),
);

/**
 * GET /complaints/:id/messages — the support thread for one of the user's own
 * reports, oldest first (it reads as a conversation).
 *
 * Opening the thread clears the user's unread count: they are, by definition,
 * looking at it.
 */
router.get(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const complaint = await ownedComplaint(req.user!.id, param(req, 'id'));

    const rows = await db
      .select()
      .from(supportMessages)
      .where(eq(supportMessages.complaintId, complaint.id))
      .orderBy(asc(supportMessages.createdAt));

    if (complaint.unreadForUser > 0) {
      await db.update(complaints).set({ unreadForUser: 0 }).where(eq(complaints.id, complaint.id));
    }
    res.json(rows.map(toSupportMessage));
  }),
);

/**
 * POST /complaints/:id/messages — the filer replies to support.
 *
 * A reply to an already-resolved report reopens it. Someone writing back
 * after a resolution is telling us it wasn't resolved; leaving it closed would
 * drop them into a queue nobody looks at.
 */
router.post(
  '/:id/messages',
  asyncHandler(async (req, res) => {
    const { body } = z.object({ body: z.string().min(1).max(2000) }).parse(req.body);
    const db = getDb();
    const complaint = await ownedComplaint(req.user!.id, param(req, 'id'));

    const [author] = await db.select().from(users).where(eq(users.id, req.user!.id));
    const authorName = author ? `${author.firstName} ${author.lastName}` : req.user!.email;

    const [row] = await db
      .insert(supportMessages)
      .values({
        complaintId: complaint.id,
        authorId: req.user!.id,
        authorRole: 'user',
        authorName,
        body,
      })
      .returning();

    await db
      .update(complaints)
      .set({
        lastMessageAt: new Date(),
        unreadForAdmin: complaint.unreadForAdmin + 1,
        // Reopen — see the note above. Applies to 'dismissed' too: someone
        // writing back after a dismissal is disputing it, which is exactly
        // the case a human should see again.
        status: 'pending',
        resolvedAt: null,
      })
      .where(eq(complaints.id, complaint.id));

    res.status(201).json(toSupportMessage(row!));
  }),
);

export default router;
