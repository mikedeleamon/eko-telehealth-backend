import { Router } from 'express';
import { asc, eq } from 'drizzle-orm';
import { getDb } from '../db/client';
import { insuranceProviders } from '../db/schema';
import { asyncHandler } from '../lib/http';

const router = Router();

/**
 * GET /insurance-providers — active insurers/HMOs for the app's Insurance
 * dropdown (A3, client feedback Dec 2026). Public (no auth), like
 * GET /currencies: it's a directory, not account data. Admins manage the list
 * at /admin/insurance-providers.
 */
router.get(
  '/',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db
      .select({ id: insuranceProviders.id, name: insuranceProviders.name })
      .from(insuranceProviders)
      .where(eq(insuranceProviders.active, true))
      .orderBy(asc(insuranceProviders.name));
    res.json(rows);
  }),
);

export default router;
