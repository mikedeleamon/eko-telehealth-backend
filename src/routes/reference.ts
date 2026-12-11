import { Router } from 'express';
import { and, eq, isNull, sql } from 'drizzle-orm';
import { getDb } from '../db/client';
import { icd10Codes } from '../db/schema';
import { asyncHandler, param } from '../lib/http';
import { requireAuth } from '../middleware/auth';

const router = Router();
// Reference data — every signed-in account type can search it (doctors code
// notes, patients may eventually see codes on their own record). Not
// auditAccess-wrapped: this is a dictionary, not patient data.
router.use(requireAuth);

function toIcd10(row: { code: string; description: string; chapter: string | null; category: string | null; isBillable: boolean }) {
  return {
    code: row.code,
    description: row.description,
    chapter: row.chapter ?? undefined,
    category: row.category ?? undefined,
    isBillable: row.isBillable,
  };
}

/**
 * GET /reference/icd10?q=&limit= — full-text + code-prefix search over the
 * active (non-retired) ICD-10-CM table. Mirrors the ranking spirit of the
 * local subset search (services/icd10 on the client): code-prefix matches
 * first, then text rank, then billable-first.
 */
router.get(
  '/icd10',
  asyncHandler(async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    const limit = Math.min(Number(req.query.limit) || 25, 50);
    if (!q) {
      res.json([]);
      return;
    }
    const db = getDb();
    const normalized = q.toUpperCase();
    const rows = await db.execute<{
      code: string;
      description: string;
      chapter: string | null;
      category: string | null;
      is_billable: boolean;
    }>(sql`
      SELECT code, description, chapter, category, is_billable
        FROM icd10_codes
       WHERE retired_at IS NULL
         AND (search_vector @@ websearch_to_tsquery('english', ${q})
              OR code LIKE ${normalized + '%'})
       ORDER BY (code LIKE ${normalized + '%'}) DESC,
                ts_rank(search_vector, websearch_to_tsquery('english', ${q})) DESC,
                is_billable DESC
       LIMIT ${limit}
    `);
    res.json(
      rows.map((r) => toIcd10({ code: r.code, description: r.description, chapter: r.chapter, category: r.category, isBillable: r.is_billable })),
    );
  }),
);

/** GET /reference/icd10/:code */
router.get(
  '/icd10/:code',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const [row] = await db
      .select()
      .from(icd10Codes)
      .where(and(eq(icd10Codes.code, param(req, 'code')), isNull(icd10Codes.retiredAt)));
    if (!row) {
      res.status(404).json({ message: 'Code not found' });
      return;
    }
    res.json(toIcd10(row));
  }),
);

export default router;
