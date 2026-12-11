import { Router } from 'express';
import { and, eq, ilike, or } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { pharmacies } from '../db/schema';
import { asyncHandler } from '../lib/http';

const router = Router();

/** Escape LIKE wildcards so a typed "%" or "_" matches literally. */
function likeTerm(q: string): string {
  return `%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
}

/**
 * GET /pharmacies — active directory pharmacies, for the patient-facing
 * preferred-pharmacy picker (Batch 3 Phase 3). Public (no auth), same
 * pattern as GET /currencies — this is a browsable directory, not account
 * data. Admin-only management (approval creates rows, active toggle) lives
 * at /admin/providers/applications and /admin/pharmacies/:id.
 *
 * `?q=` (3+ characters) is the type-ahead search the app now uses instead of
 * listing every pharmacy as a chip (client feedback, Dec 2026): it matches
 * name or address, so a chain's branches are told apart by where they are.
 * Without `q` the whole active list is returned, as older app builds expect.
 */
router.get(
  '/',
  asyncHandler(async (req, res) => {
    const { q } = z.object({ q: z.string().trim().max(80).optional() }).parse(req.query);
    if (q !== undefined && q.length > 0 && q.length < 3) {
      res.json([]);
      return;
    }
    const db = getDb();
    const term = q ? likeTerm(q) : null;
    const rows = await db
      .select()
      .from(pharmacies)
      .where(
        term
          ? and(eq(pharmacies.active, true), or(ilike(pharmacies.name, term), ilike(pharmacies.address, term)))
          : eq(pharmacies.active, true),
      )
      .orderBy(pharmacies.name)
      .limit(term ? 25 : 500);
    res.json(
      rows.map((p) => ({
        id: p.id,
        name: p.name,
        address: p.address,
        phone: p.phone,
        email: p.email ?? undefined,
        // Legacy alias for app builds released before phone/email.
        fax: p.phone,
      })),
    );
  }),
);

export default router;
