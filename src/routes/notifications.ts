import { Router } from 'express';
import { and, desc, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { notifications } from '../db/schema';
import { HttpError } from '../lib/errors';
import { asyncHandler, param } from '../lib/http';
import { formatRelative } from '../lib/format';
import { requireAuth } from '../middleware/auth';

const router = Router();
router.use(requireAuth);

/**
 * GET /notifications — the signed-in user's in-app feed, newest first.
 * Dismissed rows are left out. `read` drives the app's bell badge, and
 * `kind: 'announcement'` marks an admin-written "What's new" / health tip.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const rows = await db
      .select()
      .from(notifications)
      .where(and(eq(notifications.userId, req.user!.id), isNull(notifications.dismissedAt)))
      .orderBy(desc(notifications.createdAt))
      .limit(200);

    res.json(
      rows.map((n) => ({
        id: n.id,
        title: n.title,
        body: n.body,
        time: formatRelative(n.createdAt),
        read: n.readAt !== null,
        kind: n.announcementId ? 'announcement' : 'system',
      })),
    );
  }),
);

/** POST /notifications/read-all — clears the badge when the feed is opened. */
router.post(
  '/read-all',
  asyncHandler(async (req, res) => {
    const db = getDb();
    await db
      .update(notifications)
      .set({ readAt: new Date() })
      .where(and(eq(notifications.userId, req.user!.id), isNull(notifications.readAt)));
    res.json({ ok: true });
  }),
);

/** DELETE /notifications/:id — dismiss one; it isn't listed again. */
router.delete(
  '/:id',
  asyncHandler(async (req, res) => {
    const id = z.string().uuid().safeParse(param(req, 'id'));
    if (!id.success) throw new HttpError(404, 'Notification not found');
    const db = getDb();
    const now = new Date();
    const [row] = await db
      .update(notifications)
      .set({ dismissedAt: now, readAt: now })
      .where(and(eq(notifications.id, id.data), eq(notifications.userId, req.user!.id)))
      .returning({ id: notifications.id });
    if (!row) throw new HttpError(404, 'Notification not found');
    res.json({ ok: true });
  }),
);

export default router;
