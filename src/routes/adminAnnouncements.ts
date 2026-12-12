/**
 * Announcements (A2, client feedback Dec 2026): admin-written "What's new" /
 * health tips, delivered as in-app notifications with a badge. Mounted at
 * /admin alongside routes/admin.ts.
 *
 * v1 is deliberately simple, as agreed with the client: publishing fans out
 * one notification row per recipient; the person dismisses it once and it's
 * gone. (v2, a blocking pop-up with "remind me later", and the email
 * newsletter are later work.)
 */
import { Router } from 'express';
import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { announcements, notifications, users } from '../db/schema';
import type { AnnouncementRow } from '../db/schema';
import { asyncHandler } from '../lib/http';
import { requireAccountType, requireAuth } from '../middleware/auth';

const router = Router();
router.use(requireAuth, requireAccountType('Admin'));

/** Who each audience reaches. Providers (nurses, therapists…) count as doctors. */
const AUDIENCE_TYPES = {
  all: ['Patient', 'Doctor', 'Provider'],
  patients: ['Patient'],
  doctors: ['Doctor', 'Provider'],
} as const;

/** Rows per INSERT, to stay well under Postgres' bind-parameter limit. */
const CHUNK = 500;

function toAnnouncement(a: AnnouncementRow) {
  return {
    id: a.id,
    title: a.title,
    body: a.body,
    audience: a.audience,
    recipientCount: a.recipientCount,
    createdAt: a.createdAt.toISOString(),
  };
}

/** GET /admin/announcements — what's been sent, newest first. */
router.get(
  '/announcements',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db.select().from(announcements).orderBy(desc(announcements.createdAt)).limit(100);
    res.json(rows.map(toAnnouncement));
  }),
);

/**
 * POST /admin/announcements — publish to every active account in the
 * audience. Sent immediately; there's no draft or schedule in v1.
 */
router.post(
  '/announcements',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        title: z.string().trim().min(3).max(80),
        body: z.string().trim().min(3).max(1000),
        audience: z.enum(['all', 'patients', 'doctors']).default('all'),
      })
      .parse(req.body);
    const db = getDb();

    const result = await db.transaction(async (tx) => {
      const recipients = await tx
        .select({ id: users.id })
        .from(users)
        .where(and(eq(users.status, 'active'), inArray(users.accountType, [...AUDIENCE_TYPES[input.audience]])));

      const [announcement] = await tx
        .insert(announcements)
        .values({
          title: input.title,
          body: input.body,
          audience: input.audience,
          createdByUserId: req.user!.id,
          recipientCount: recipients.length,
        })
        .returning();

      for (let i = 0; i < recipients.length; i += CHUNK) {
        await tx.insert(notifications).values(
          recipients.slice(i, i + CHUNK).map((r) => ({
            userId: r.id,
            title: input.title,
            body: input.body,
            announcementId: announcement!.id,
          })),
        );
      }
      return announcement!;
    });

    res.status(201).json(toAnnouncement(result));
  }),
);

export default router;
