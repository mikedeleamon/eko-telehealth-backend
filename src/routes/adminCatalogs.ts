/**
 * Admin-managed catalogs (A3, client feedback Dec 2026): insurance providers
 * and participating pharmacy branches, each with an active/inactive state
 * and a bulk upload. Mounted at /admin alongside routes/admin.ts.
 */
import { Router } from 'express';
import { asc, eq, sql } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { insuranceProviders, pharmacies } from '../db/schema';
import type { PharmacyRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import { asyncHandler, param } from '../lib/http';
import { requireAccountType, requireAuth } from '../middleware/auth';

const router = Router();
router.use(requireAuth, requireAccountType('Admin'));

/** Postgres unique-violation, e.g. a duplicate insurer name. */
function isUniqueViolation(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { code?: string }).code === '23505';
}

function uuidParam(req: Parameters<typeof param>[0], notFound: string): string {
  const id = z.string().uuid().safeParse(param(req, 'id'));
  if (!id.success) throw new HttpError(404, notFound);
  return id.data;
}

// ── Insurance providers ─────────────────────────────────────────────────────

/** GET /admin/insurance-providers — every insurer, including inactive ones. */
router.get(
  '/insurance-providers',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db.select().from(insuranceProviders).orderBy(asc(insuranceProviders.name));
    res.json(rows.map((r) => ({ id: r.id, name: r.name, active: r.active, createdAt: r.createdAt.toISOString() })));
  }),
);

const insurerName = z.string().trim().min(2).max(120);

/** POST /admin/insurance-providers — add one. 409 if the name exists. */
router.post(
  '/insurance-providers',
  asyncHandler(async (req, res) => {
    const { name } = z.object({ name: insurerName }).parse(req.body);
    const db = getDb();
    try {
      const [row] = await db.insert(insuranceProviders).values({ name }).returning();
      res.status(201).json({ id: row!.id, name: row!.name, active: row!.active, createdAt: row!.createdAt.toISOString() });
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, `${name} is already on the list.`);
      throw err;
    }
  }),
);

/** PATCH /admin/insurance-providers/:id — rename or toggle active. */
router.patch(
  '/insurance-providers/:id',
  asyncHandler(async (req, res) => {
    const input = z.object({ name: insurerName.optional(), active: z.boolean().optional() }).parse(req.body);
    if (!Object.keys(input).length) throw new HttpError(400, 'Nothing to update.');
    const db = getDb();
    try {
      const [row] = await db
        .update(insuranceProviders)
        .set(input)
        .where(eq(insuranceProviders.id, uuidParam(req, 'Insurance provider not found')))
        .returning();
      if (!row) throw new HttpError(404, 'Insurance provider not found');
      res.json({ id: row.id, name: row.name, active: row.active, createdAt: row.createdAt.toISOString() });
    } catch (err) {
      if (isUniqueViolation(err)) throw new HttpError(409, `${input.name} is already on the list.`);
      throw err;
    }
  }),
);

/**
 * POST /admin/insurance-providers/bulk — add many names at once (pasted, one
 * per line). Names already on the list, in any letter case, are skipped.
 */
router.post(
  '/insurance-providers/bulk',
  asyncHandler(async (req, res) => {
    const { names } = z.object({ names: z.array(z.string()).min(1).max(500) }).parse(req.body);
    const db = getDb();
    const existing = new Set(
      (await db.select({ name: insuranceProviders.name }).from(insuranceProviders)).map((r) => r.name.toLowerCase()),
    );
    const toAdd: string[] = [];
    let skipped = 0;
    for (const raw of names) {
      const name = raw.trim();
      if (!insurerName.safeParse(name).success || existing.has(name.toLowerCase())) {
        if (name) skipped += 1;
        continue;
      }
      existing.add(name.toLowerCase());
      toAdd.push(name);
    }
    if (toAdd.length) {
      await db.insert(insuranceProviders).values(toAdd.map((name) => ({ name }))).onConflictDoNothing();
    }
    res.json({ added: toAdd.length, skipped });
  }),
);

// ── Participating pharmacies ────────────────────────────────────────────────

function toAdminPharmacy(p: PharmacyRow) {
  return {
    id: p.id,
    name: p.name,
    address: p.address,
    phone: p.phone,
    email: p.email ?? undefined,
    active: p.active,
    // Approved through a Pharmacy provider application, vs added by an admin.
    hasAccount: !!p.userId,
    createdAt: p.createdAt.toISOString(),
  };
}

const pharmacyInput = z.object({
  name: z.string().trim().min(2).max(160),
  address: z.string().trim().min(5).max(300),
  phone: z.string().trim().min(7).max(30),
  email: z
    .string()
    .trim()
    .max(200)
    .optional()
    .transform((v) => (v ? v : undefined))
    .pipe(z.string().email().optional()),
  active: z.boolean().optional(),
});

/** GET /admin/pharmacies — every directory pharmacy, including inactive ones. */
router.get(
  '/pharmacies',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db.select().from(pharmacies).orderBy(asc(pharmacies.name), asc(pharmacies.address));
    res.json(rows.map(toAdminPharmacy));
  }),
);

/** POST /admin/pharmacies — add a participating branch. */
router.post(
  '/pharmacies',
  asyncHandler(async (req, res) => {
    const input = pharmacyInput.parse(req.body);
    const db = getDb();
    const [row] = await db
      .insert(pharmacies)
      .values({ name: input.name, address: input.address, phone: input.phone, email: input.email ?? null, active: input.active ?? true })
      .returning();
    res.status(201).json(toAdminPharmacy(row!));
  }),
);

/**
 * PATCH /admin/pharmacies/:id — edit a branch's details or toggle active.
 * Inactive pharmacies drop out of the app's search and can't receive new
 * prescriptions; ones already sent there are unaffected.
 */
router.patch(
  '/pharmacies/:id',
  asyncHandler(async (req, res) => {
    const input = pharmacyInput.partial().parse(req.body);
    const patch: Partial<typeof pharmacies.$inferInsert> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.address !== undefined) patch.address = input.address;
    if (input.phone !== undefined) patch.phone = input.phone;
    if ('email' in req.body) patch.email = input.email ?? null;
    if (input.active !== undefined) patch.active = input.active;
    if (!Object.keys(patch).length) throw new HttpError(400, 'Nothing to update.');

    const db = getDb();
    const [row] = await db
      .update(pharmacies)
      .set(patch)
      .where(eq(pharmacies.id, uuidParam(req, 'Pharmacy not found')))
      .returning();
    if (!row) throw new HttpError(404, 'Pharmacy not found');
    res.json(toAdminPharmacy(row));
  }),
);

/**
 * POST /admin/pharmacies/bulk — rows from the CSV template a pharmacy chain
 * fills in (the admin console parses the file). Each row is checked on its
 * own: bad rows are reported back by row number and the good ones are added.
 * A row matching an existing branch (same name and address) is skipped.
 */
router.post(
  '/pharmacies/bulk',
  asyncHandler(async (req, res) => {
    const { rows } = z.object({ rows: z.array(z.record(z.string(), z.unknown())).min(1).max(1000) }).parse(req.body);
    const db = getDb();
    const key = (name: string, address: string) => `${name.trim().toLowerCase()}|${address.trim().toLowerCase()}`;
    const existing = new Set(
      (
        await db
          .select({ k: sql<string>`lower(${pharmacies.name}) || '|' || lower(${pharmacies.address})` })
          .from(pharmacies)
      ).map((r) => r.k),
    );

    const toAdd: (typeof pharmacies.$inferInsert)[] = [];
    const errors: { row: number; message: string }[] = [];
    let skipped = 0;
    rows.forEach((raw, i) => {
      const parsed = pharmacyInput.safeParse(raw);
      if (!parsed.success) {
        const issue = parsed.error.issues[0];
        errors.push({ row: i + 1, message: `${issue?.path.join('.') || 'row'}: ${issue?.message ?? 'invalid'}` });
        return;
      }
      const k = key(parsed.data.name, parsed.data.address);
      if (existing.has(k)) {
        skipped += 1;
        return;
      }
      existing.add(k);
      toAdd.push({
        name: parsed.data.name,
        address: parsed.data.address,
        phone: parsed.data.phone,
        email: parsed.data.email ?? null,
        active: parsed.data.active ?? true,
      });
    });
    if (toAdd.length) await db.insert(pharmacies).values(toAdd);
    res.json({ added: toAdd.length, skipped, errors });
  }),
);

export default router;
