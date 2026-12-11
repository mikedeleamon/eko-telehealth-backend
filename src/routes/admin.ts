import { Router } from 'express';
import { and, asc, count, desc, eq, gte, inArray, lt, sql, sum } from 'drizzle-orm';
import { z } from 'zod';
import { getDb } from '../db/client';
import { appointments, complaints, contentBlocks, conversations, currencies, doctors, earningsLedger, messages, payments, payouts, pharmacies, platformSettings, prescriptions, promoCodes, promoRedemptions, providerApplications, reviews, supportMessages, users } from '../db/schema';
import { env } from '../config/env';
import { HttpError } from '../lib/errors';
import { refillsLeft } from '../lib/prescriptions';
import { asyncHandler, param } from '../lib/http';
import { formatJoined, formatNaira } from '../lib/format';
import { requireAuth, requireAccountType } from '../middleware/auth';
import { APPOINTMENT_PROVIDER_TYPES } from '../lib/providerCapabilities';
import { notify } from '../services/notify';
import { getPlatformSettings } from '../services/platformSettings';
import { retryPayout } from '../services/payouts';
import { bucketKey, bucketLabel, bucketsIn, pctChange, resolveRange } from '../services/revenue';
import { toSupportMessage } from './complaints';

const router = Router();
// NOTE: the admin site still needs a login screen (integration guide, Step 5).
// Until then, sign in via POST /auth/login with the seeded Admin account to get
// a token; this guard already enforces the Admin account type on every admin route.
router.use(requireAuth, requireAccountType('Admin'));

/** GET /admin/stats — dashboard counters. */
router.get(
  '/stats',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    // Calendar-month boundary, not a rolling 30 days — matches the provider
    // side's own "this month" (practice.ts summarizeEarnings). The query below
    // used to sum every succeeded payment ever, all-time revenue mislabeled as
    // "this month" and silently growing forever; the two dashboards disagreed
    // on what "this month" even meant.
    const now = new Date();
    const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

    const [[patients], [providers], [weekAppts], [revenueAgg], [pendingVer], [pendingRev], [pendingComp]] = await Promise.all([
      db.select({ value: count() }).from(users).where(eq(users.accountType, 'Patient')),
      db.select({ value: count() }).from(doctors),
      db.select({ value: count() }).from(appointments).where(gte(appointments.createdAt, weekAgo)),
      // Sum the canonical-NGN breakdown columns (lib/pricing.ts), not `amount`
      // — amount is what was charged at the gateway, which is USD (not NGN)
      // for PayPal, so summing it directly would mix currencies. The
      // breakdown is always NGN regardless of gateway, so no currency filter
      // is needed here (the old query silently dropped every PayPal payment).
      db
        .select({
          serviceCharge: sum(payments.serviceCharge),
          commission: sum(payments.providerCommission),
          discount: sum(payments.discount),
          vat: sum(payments.vat),
        })
        .from(payments)
        .where(and(eq(payments.status, 'succeeded'), gte(payments.createdAt, monthStart))),
      db.select({ value: count() }).from(providerApplications).where(eq(providerApplications.status, 'pending')),
      db.select({ value: count() }).from(reviews).where(eq(reviews.status, 'pending')),
      db.select({ value: count() }).from(complaints).where(eq(complaints.status, 'pending')),
    ]);

    // Platform revenue = service charge + provider commission − discount.
    // VAT is deliberately excluded: it's patient-borne and collected on the
    // platform's behalf, but it's a liability owed to tax authorities, not
    // platform income — reported separately as vatCollected.
    const platformRevenue =
      Number(revenueAgg?.serviceCharge ?? 0) + Number(revenueAgg?.commission ?? 0) - Number(revenueAgg?.discount ?? 0);
    const vatCollected = Number(revenueAgg?.vat ?? 0);

    res.json({
      totalPatients: patients?.value ?? 0,
      activeProviders: providers?.value ?? 0,
      appointmentsThisWeek: weekAppts?.value ?? 0,
      revenueThisMonth: formatNaira(platformRevenue),
      vatCollected: formatNaira(vatCollected),
      pendingVerifications: pendingVer?.value ?? 0,
      pendingReviews: pendingRev?.value ?? 0,
      pendingComplaints: pendingComp?.value ?? 0,
    });
  }),
);

/**
 * GET /admin/revenue — platform revenue over a date range, as a trend plus
 * breakdowns (SOW/BRD 1.18 "Revenue Analysis").
 *
 * /admin/stats answers "how much this month" with one number. This answers
 * "how is revenue moving, and where is it coming from": a bucketed series, the
 * same-length preceding period to compare against, and splits by visit type,
 * by gateway and by provider.
 *
 * Money definitions are the ones lib/pricing.ts already fixed, not new ones:
 *   gross           what patients actually paid (patientTotal)
 *   platformRevenue serviceCharge + providerCommission − discount
 *   vat             patient-borne and remitted onward — a liability, reported
 *                   separately and never folded into revenue
 *   providerPayout  the providers' share, not ours
 *
 * All figures come from the canonical-NGN breakdown columns rather than
 * `payments.amount`, which is denominated at the gateway (USD for PayPal) and
 * would silently mix currencies if summed.
 */
router.get(
  '/revenue',
  asyncHandler(async (req, res) => {
    const query = z
      .object({
        from: z.string().optional(),
        to: z.string().optional(),
        granularity: z.enum(['day', 'week', 'month']).optional(),
      })
      .parse(req.query);
    const range = resolveRange(query);
    const db = getDb();

    // One pass over the window plus its comparison period, joined to the visit
    // for its type/provider. Settled payments only — a pending or failed
    // charge is not revenue.
    const rows = await db
      .select({
        createdAt: payments.createdAt,
        gateway: payments.provider,
        consultationFee: payments.consultationFee,
        serviceCharge: payments.serviceCharge,
        commission: payments.providerCommission,
        providerPayout: payments.providerPayout,
        discount: payments.discount,
        vat: payments.vat,
        visitType: appointments.type,
        doctorId: appointments.doctorId,
        doctorName: appointments.doctorName,
      })
      .from(payments)
      .leftJoin(appointments, eq(payments.appointmentId, appointments.id))
      .where(and(eq(payments.status, 'succeeded'), gte(payments.createdAt, range.previousFrom), lt(payments.createdAt, range.to)));

    const n = (v: unknown) => Number(v ?? 0);
    const platformOf = (r: (typeof rows)[number]) => n(r.serviceCharge) + n(r.commission) - n(r.discount);
    const grossOf = (r: (typeof rows)[number]) => n(r.consultationFee) + n(r.serviceCharge) + n(r.vat) - n(r.discount);

    const inRange = rows.filter((r) => r.createdAt >= range.from);
    const inPrevious = rows.filter((r) => r.createdAt < range.from);

    const totals = {
      gross: 0,
      consultationFees: 0,
      serviceCharge: 0,
      commission: 0,
      discount: 0,
      vat: 0,
      platformRevenue: 0,
      providerPayout: 0,
      visits: inRange.length,
    };
    const series = new Map(bucketsIn(range).map((key) => [key, { platformRevenue: 0, gross: 0, visits: 0 }]));
    const byVisitType = new Map<string, { gross: number; platformRevenue: number; visits: number }>();
    const byGateway = new Map<string, { gross: number; platformRevenue: number; visits: number }>();
    const byProvider = new Map<string, { name: string; gross: number; platformRevenue: number; visits: number }>();

    for (const r of inRange) {
      const platform = platformOf(r);
      const gross = grossOf(r);
      totals.gross += gross;
      totals.consultationFees += n(r.consultationFee);
      totals.serviceCharge += n(r.serviceCharge);
      totals.commission += n(r.commission);
      totals.discount += n(r.discount);
      totals.vat += n(r.vat);
      totals.platformRevenue += platform;
      totals.providerPayout += n(r.providerPayout);

      const bucket = series.get(bucketKey(r.createdAt, range.granularity));
      if (bucket) {
        bucket.platformRevenue += platform;
        bucket.gross += gross;
        bucket.visits += 1;
      }

      // Payments whose appointment row is gone (or was never linked) still
      // count toward the totals — they're real money — but can't be attributed
      // to a visit type or provider, so they're bucketed honestly as Unknown
      // rather than silently dropped from the breakdown.
      const type = r.visitType ?? 'Unknown';
      const t = byVisitType.get(type) ?? { gross: 0, platformRevenue: 0, visits: 0 };
      byVisitType.set(type, { gross: t.gross + gross, platformRevenue: t.platformRevenue + platform, visits: t.visits + 1 });

      const g = byGateway.get(r.gateway) ?? { gross: 0, platformRevenue: 0, visits: 0 };
      byGateway.set(r.gateway, { gross: g.gross + gross, platformRevenue: g.platformRevenue + platform, visits: g.visits + 1 });

      if (r.doctorId) {
        const p = byProvider.get(r.doctorId) ?? { name: r.doctorName ?? 'Unknown provider', gross: 0, platformRevenue: 0, visits: 0 };
        byProvider.set(r.doctorId, {
          name: p.name,
          gross: p.gross + gross,
          platformRevenue: p.platformRevenue + platform,
          visits: p.visits + 1,
        });
      }
    }

    const previousPlatform = inPrevious.reduce((sum, r) => sum + platformOf(r), 0);
    const previousGross = inPrevious.reduce((sum, r) => sum + grossOf(r), 0);

    res.json({
      range: {
        from: range.from.toISOString(),
        // Reported as the inclusive last day the client asked for, not the
        // exclusive bound used internally — otherwise the UI shows a range
        // ending a day later than the one the user picked.
        to: new Date(range.to.getTime() - 1).toISOString(),
        granularity: range.granularity,
      },
      totals,
      previous: {
        platformRevenue: previousPlatform,
        gross: previousGross,
        visits: inPrevious.length,
        platformRevenueChangePct: pctChange(totals.platformRevenue, previousPlatform),
        grossChangePct: pctChange(totals.gross, previousGross),
      },
      series: [...series.entries()].map(([bucket, v]) => ({ bucket, label: bucketLabel(bucket, range.granularity), ...v })),
      byVisitType: [...byVisitType.entries()]
        .map(([type, v]) => ({ type, ...v }))
        .sort((a, b) => b.platformRevenue - a.platformRevenue),
      byGateway: [...byGateway.entries()].map(([gateway, v]) => ({ gateway, ...v })).sort((a, b) => b.gross - a.gross),
      topProviders: [...byProvider.entries()]
        .map(([doctorId, v]) => ({ doctorId, ...v }))
        .sort((a, b) => b.gross - a.gross)
        .slice(0, 10),
    });
  }),
);

/** GET /admin/settings — the platform's fee-schedule rates. */
router.get(
  '/settings',
  asyncHandler(async (_req, res) => {
    res.json(await getPlatformSettings());
  }),
);

const settingsSchema = z.object({
  serviceChargePct: z.number().min(0).max(1),
  commissionPct: z.number().min(0).max(1),
  vatPct: z.number().min(0).max(1),
});

/**
 * PATCH /admin/settings — update the fee-schedule rates.
 *
 * All three fields are required (not a partial patch) so a save always
 * reflects a complete, intentional rate schedule rather than a half-updated
 * one. Rates apply going forward only — payments already checked out keep
 * the breakdown persisted on them at intent time (routes/payments.ts).
 */
router.patch(
  '/settings',
  asyncHandler(async (req, res) => {
    const rates = settingsSchema.parse(req.body);
    await getPlatformSettings(); // ensures the single row exists
    const db = getDb();
    const [row] = await db.select().from(platformSettings).limit(1);
    const [updated] = await db
      .update(platformSettings)
      .set({ ...rates, updatedAt: new Date() })
      .where(eq(platformSettings.id, row!.id))
      .returning();
    res.json({ serviceChargePct: updated!.serviceChargePct, commissionPct: updated!.commissionPct, vatPct: updated!.vatPct });
  }),
);

/** GET /admin/promos — all promo codes, with live (settled-only) redemption counts. */
router.get(
  '/promos',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const [rows, counts] = await Promise.all([
      db.select().from(promoCodes).orderBy(desc(promoCodes.createdAt)),
      db.select({ promoId: promoRedemptions.promoId, value: count() }).from(promoRedemptions).groupBy(promoRedemptions.promoId),
    ]);
    const countByPromo = new Map(counts.map((c) => [c.promoId, Number(c.value)]));
    res.json(
      rows.map((p) => ({
        id: p.id,
        code: p.code,
        kind: p.kind,
        value: p.value,
        minSpend: p.minSpend,
        maxRedemptions: p.maxRedemptions,
        perUserLimit: p.perUserLimit,
        expiresAt: p.expiresAt ? p.expiresAt.toISOString() : null,
        active: p.active,
        redemptions: countByPromo.get(p.id) ?? 0,
      })),
    );
  }),
);

const promoInputSchema = z.object({
  code: z.string().trim().min(2).max(32),
  kind: z.enum(['percent', 'flat']),
  value: z.number().positive(),
  minSpend: z.number().min(0).default(0),
  maxRedemptions: z.number().int().positive().nullable().optional(),
  perUserLimit: z.number().int().positive().default(1),
  expiresAt: z.string().datetime().nullable().optional(),
  active: z.boolean().default(true),
});

/** POST /admin/promos — create a new code. */
router.post(
  '/promos',
  asyncHandler(async (req, res) => {
    const input = promoInputSchema.parse(req.body);
    const db = getDb();
    const [row] = await db
      .insert(promoCodes)
      .values({
        code: input.code.toUpperCase(),
        kind: input.kind,
        value: input.value,
        minSpend: input.minSpend,
        maxRedemptions: input.maxRedemptions ?? null,
        perUserLimit: input.perUserLimit,
        expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        active: input.active,
      })
      .returning();
    res.status(201).json(row);
  }),
);

/**
 * PATCH /admin/promos/:id — edit a code. The usual edit here is deactivating
 * one rather than deleting it — a hard delete would orphan its
 * promo_redemptions history, which is the source of truth for its counts.
 */
router.patch(
  '/promos/:id',
  asyncHandler(async (req, res) => {
    const input = promoInputSchema.partial().parse(req.body);
    const { code, expiresAt, ...rest } = input;
    const patch: Partial<typeof promoCodes.$inferInsert> = { ...rest };
    if (code !== undefined) patch.code = code.toUpperCase();
    if (expiresAt !== undefined) patch.expiresAt = expiresAt ? new Date(expiresAt) : null;

    const db = getDb();
    const [row] = await db.update(promoCodes).set(patch).where(eq(promoCodes.id, param(req, 'id'))).returning();
    if (!row) throw new HttpError(404, 'Promo code not found');
    res.json(row);
  }),
);

/** GET /admin/currencies — every display currency, including inactive ones. */
router.get(
  '/currencies',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db.select().from(currencies).orderBy(desc(currencies.createdAt));
    res.json(rows);
  }),
);

const currencyInputSchema = z.object({
  code: z.string().trim().min(2).max(6),
  symbol: z.string().trim().min(1).max(4),
  ngnRate: z.number().positive(),
  active: z.boolean().default(true),
});

/** POST /admin/currencies — add a display currency. */
router.post(
  '/currencies',
  asyncHandler(async (req, res) => {
    const input = currencyInputSchema.parse(req.body);
    const db = getDb();
    const [row] = await db
      .insert(currencies)
      .values({ code: input.code.toUpperCase(), symbol: input.symbol, ngnRate: input.ngnRate, active: input.active })
      .returning();
    res.status(201).json(row);
  }),
);

/**
 * PATCH /admin/currencies/:id — edit a rate or toggle active. This only
 * affects display conversion (browsing/preview) — never what's actually
 * charged, so editing a rate mid-checkout can't shift a patient's total.
 */
router.patch(
  '/currencies/:id',
  asyncHandler(async (req, res) => {
    const input = currencyInputSchema.partial().parse(req.body);
    const { code, ...rest } = input;
    const patch: Partial<typeof currencies.$inferInsert> = { ...rest };
    if (code !== undefined) patch.code = code.toUpperCase();

    const db = getDb();
    const [row] = await db.update(currencies).set(patch).where(eq(currencies.id, param(req, 'id'))).returning();
    if (!row) throw new HttpError(404, 'Currency not found');
    res.json(row);
  }),
);

/** GET /admin/content — every content block, for the editor list. */
router.get(
  '/content',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db.select().from(contentBlocks).orderBy(contentBlocks.key);
    res.json(rows.map((c) => ({ key: c.key, title: c.title, body: c.body, updatedAt: c.updatedAt.toISOString() })));
  }),
);

/**
 * PATCH /admin/content/:key — edit a block's title/body. Keys are fixed (see
 * migrations/0009_content_blocks.sql) — this updates an existing block's
 * text, it doesn't create new ones the app has nowhere to render.
 */
router.patch(
  '/content/:key',
  asyncHandler(async (req, res) => {
    const input = z.object({ title: z.string().min(1).optional(), body: z.string().min(1).optional() }).parse(req.body);
    if (!Object.keys(input).length) throw new HttpError(400, 'Nothing to update.');

    const db = getDb();
    const [row] = await db
      .update(contentBlocks)
      .set({ ...input, updatedAt: new Date() })
      .where(eq(contentBlocks.key, param(req, 'key')))
      .returning();
    if (!row) throw new HttpError(404, 'Content block not found');
    res.json({ key: row.key, title: row.title, body: row.body, updatedAt: row.updatedAt.toISOString() });
  }),
);

// Mirrors routes/me.ts's documentUrl() — same R2-public-base-URL pattern for
// resolving a stored key back to a fetchable link at read time.
function documentUrl(storageKey: string): string {
  const base = env.r2.publicBaseUrl;
  return base ? `${base.replace(/\/$/, '')}/${storageKey}` : storageKey;
}

/** GET /admin/providers/applications — verification queue. */
router.get(
  '/providers/applications',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db.select().from(providerApplications);

    // Resolve the linked doctors row for approved appointment-type
    // applications (Doctor/Nurse/Therapist), so this same list can show/
    // toggle their in-home privilege (task 2.3) — one batched query, not one
    // per row.
    const userIds = rows
      .filter((a) => (APPOINTMENT_PROVIDER_TYPES as readonly string[]).includes(a.type) && a.userId)
      .map((a) => a.userId!);
    const linkedDoctors = userIds.length ? await db.select().from(doctors).where(inArray(doctors.userId, userIds)) : [];
    const doctorByUserId = new Map(linkedDoctors.map((d) => [d.userId, d]));

    // Same for approved Pharmacy applications — a pharmacies row, not a
    // doctors row (Batch 3 Phase 3). Lab/Clinic still get neither.
    const pharmacyUserIds = rows.filter((a) => a.type === 'Pharmacy' && a.userId).map((a) => a.userId!);
    const linkedPharmacies = pharmacyUserIds.length
      ? await db.select().from(pharmacies).where(inArray(pharmacies.userId, pharmacyUserIds))
      : [];
    const pharmacyByUserId = new Map(linkedPharmacies.map((p) => [p.userId, p]));

    res.json(
      rows.map((a) => {
        const linked = a.userId ? doctorByUserId.get(a.userId) : undefined;
        const linkedPharmacy = a.userId ? pharmacyByUserId.get(a.userId) : undefined;
        return {
          id: a.id,
          name: a.name,
          type: a.type,
          specialty: a.specialty,
          location: a.location,
          submittedAt: a.submittedAt,
          checks: { govId: a.checkGovId, email: a.checkEmail, phone: a.checkPhone },
          status: a.status,
          // Only present once approval has actually created a bookable
          // doctors row — undefined (not false) otherwise, so the admin UI
          // can distinguish "not applicable" from "off".
          doctorId: linked?.id,
          canProvideInHome: linked?.canProvideInHome,
          patientCount: linked?.patientCount,
          yearsExperience: linked?.yearsExperience,
          // Only present once approval has created a directory pharmacies
          // row. `pharmacyActive` mirrors canProvideInHome's toggle pattern.
          pharmacyId: linkedPharmacy?.id,
          pharmacyActive: linkedPharmacy?.active,
          spokenLanguages: a.spokenLanguages,
          documents: a.documents.map((d) => ({ ...d, url: documentUrl(d.key) })),
        };
      }),
    );
  }),
);

/**
 * PATCH /admin/providers/applications/:id/checks — set the 3 verification
 * booleans (gov ID / email / phone). Partial patch, not a full replace — an
 * admin ticking one box shouldn't require resending the other two.
 */
router.patch(
  '/providers/applications/:id/checks',
  asyncHandler(async (req, res) => {
    const input = z
      .object({ govId: z.boolean().optional(), email: z.boolean().optional(), phone: z.boolean().optional() })
      .parse(req.body);
    if (!Object.keys(input).length) throw new HttpError(400, 'Nothing to update.');

    const patch: Partial<typeof providerApplications.$inferInsert> = {};
    if (input.govId !== undefined) patch.checkGovId = input.govId;
    if (input.email !== undefined) patch.checkEmail = input.email;
    if (input.phone !== undefined) patch.checkPhone = input.phone;

    const db = getDb();
    const [row] = await db
      .update(providerApplications)
      .set(patch)
      .where(eq(providerApplications.id, param(req, 'id')))
      .returning();
    if (!row) throw new HttpError(404, 'Application not found');
    res.json({ checks: { govId: row.checkGovId, email: row.checkEmail, phone: row.checkPhone } });
  }),
);

/**
 * PATCH /admin/doctors/:id — admin-editable doctor fields: in-home care
 * privilege (task 2.3) and the profile stats shown on DoctorOverviewScreen
 * ("X patients", "Y years experience") — self-reported, not derived from any
 * ledger, so an admin is the only source of truth for correcting them.
 * Partial patch, not a full replace.
 */
router.patch(
  '/doctors/:id',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        canProvideInHome: z.boolean().optional(),
        patientCount: z.number().int().min(0).optional(),
        yearsExperience: z.number().int().min(0).optional(),
      })
      .parse(req.body);
    if (!Object.keys(input).length) throw new HttpError(400, 'Nothing to update.');

    const db = getDb();
    const [row] = await db.update(doctors).set(input).where(eq(doctors.id, param(req, 'id'))).returning();
    if (!row) throw new HttpError(404, 'Provider not found');
    res.json({
      id: row.id,
      canProvideInHome: row.canProvideInHome,
      patientCount: row.patientCount,
      yearsExperience: row.yearsExperience,
    });
  }),
);

/**
 * PATCH /admin/pharmacies/:id — toggle a directory pharmacy active/inactive
 * (Batch 3 Phase 3). Mirrors PATCH /admin/doctors/:id's scope: the only
 * admin-editable field post-approval, not a general pharmacy-editing
 * endpoint — there's no self-service dashboard for a pharmacy to edit its
 * own details this batch.
 */
router.patch(
  '/pharmacies/:id',
  asyncHandler(async (req, res) => {
    const { active } = z.object({ active: z.boolean() }).parse(req.body);
    const db = getDb();
    const [row] = await db
      .update(pharmacies)
      .set({ active })
      .where(eq(pharmacies.id, param(req, 'id')))
      .returning();
    if (!row) throw new HttpError(404, 'Pharmacy not found');
    res.json({ id: row.id, active: row.active });
  }),
);

/**
 * Creates the entity a provider type needs once its application is
 * approved. Doctor/Nurse/Therapist all land in the `doctors` table (via the
 * providerType discriminator, Batch 3 Phase 2); Pharmacy lands in its own
 * `pharmacies` table (Phase 3) instead.
 *
 * Returns undefined for a type with no handler yet (Lab/Clinic) — the
 * applicant is still notified of the approval either way (see the route
 * below); they just don't have a live profile until their type's handler
 * lands. Previously every non-Doctor type silently no-op'd here AND skipped
 * notifying the applicant — this function fixes the entity-creation gap; the
 * route fixes the notification gap.
 */
async function createEntityForApproval(
  row: typeof providerApplications.$inferSelect,
): Promise<{ doctorId: string } | { pharmacyId: string } | undefined> {
  if (!row.userId) return undefined;
  const db = getDb();

  if ((APPOINTMENT_PROVIDER_TYPES as readonly string[]).includes(row.type)) {
    const providerType = row.type as (typeof APPOINTMENT_PROVIDER_TYPES)[number];
    const [existing] = await db.select().from(doctors).where(eq(doctors.userId, row.userId));
    if (existing) return { doctorId: existing.id };

    const [created] = await db
      .insert(doctors)
      .values({
        userId: row.userId,
        name: row.name,
        specialty: row.specialty,
        category: row.category ?? row.specialty,
        location: row.location,
        fee: row.fee ?? '₦15,000',
        available: true,
        nextAvailable: '',
        spokenLanguages: row.spokenLanguages,
        providerType,
        // Nurse's primary modality is Home Visit (locked decision) — grant the
        // privilege on approval so they're immediately bookable for it; admin
        // can still revoke via the existing toggle above, same as any Doctor.
        canProvideInHome: providerType === 'Nurse',
      })
      .returning();
    return { doctorId: created!.id };
  }

  if (row.type === 'Pharmacy') {
    const [existing] = await db.select().from(pharmacies).where(eq(pharmacies.userId, row.userId));
    if (existing) return { pharmacyId: existing.id };

    const [user] = await db.select().from(users).where(eq(users.id, row.userId));
    const [created] = await db
      .insert(pharmacies)
      .values({
        userId: row.userId,
        name: row.name,
        // The application's `location` doubles as the pharmacy's directory
        // address — same field, same meaning, no separate address input.
        address: row.location,
        phone: user?.phone ?? '',
        email: user?.email ?? null,
      })
      .returning();
    return { pharmacyId: created!.id };
  }

  return undefined;
}

/**
 * POST /admin/providers/applications/:id/decision
 *
 * Approving a Doctor application is what actually creates the bookable
 * `doctors` row and links it to the applicant's account — this is the only
 * path from "signed up as a Doctor" to "appears in search". Idempotent: a
 * second approval won't create a duplicate profile.
 *
 * Every decision notifies the applicant, regardless of provider type — see
 * createEntityForApproval's doc comment for the bug this fixes.
 */
router.post(
  '/providers/applications/:id/decision',
  asyncHandler(async (req, res) => {
    const { decision } = z.object({ decision: z.enum(['approved', 'rejected']) }).parse(req.body);
    const db = getDb();
    const [row] = await db
      .update(providerApplications)
      .set({ status: decision })
      .where(eq(providerApplications.id, param(req, 'id')))
      .returning();
    if (!row) throw new HttpError(404, 'Application not found');

    if (decision === 'rejected') {
      if (row.userId) {
        await notify(
          row.userId,
          'Application Not Approved',
          'Your provider application was not approved. Contact support if you think this is a mistake.',
        );
      }
      res.json({ ok: true });
      return;
    }

    const entity = await createEntityForApproval(row);
    if (row.userId) {
      const message =
        entity && 'doctorId' in entity
          ? 'Your provider application was approved — your profile is now live and patients can book you.'
          : entity && 'pharmacyId' in entity
            ? "Your pharmacy application was approved — you're now listed in our provider directory."
            : "Your provider application was approved. We'll be in touch with next steps to finish setting up your profile.";
      await notify(row.userId, 'Application Approved', message);
    }

    res.json({
      ok: true,
      doctorId: entity && 'doctorId' in entity ? entity.doctorId : undefined,
      pharmacyId: entity && 'pharmacyId' in entity ? entity.pharmacyId : undefined,
    });
  }),
);

/** GET /admin/reviews?status=pending — moderation queue. */
router.get(
  '/reviews',
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    const db = getDb();
    const rows = await db
      .select()
      .from(reviews)
      .where(eq(reviews.status, status as 'pending' | 'published' | 'removed'));
    res.json(rows);
  }),
);

/** POST /admin/reviews/:id/decision */
router.post(
  '/reviews/:id/decision',
  asyncHandler(async (req, res) => {
    const { decision } = z.object({ decision: z.enum(['published', 'removed']) }).parse(req.body);
    const db = getDb();
    const [row] = await db.update(reviews).set({ status: decision }).where(eq(reviews.id, param(req, 'id'))).returning();
    if (!row) throw new HttpError(404, 'Review not found');
    res.json({ ok: true });
  }),
);

/**
 * GET /admin/messages/redacted — every message the anti-disintermediation
 * filter masked (src/lib/contactFilter.ts), newest first.
 *
 * This is the only place the unmasked original is ever served, and only to an
 * Admin: when a patient or provider files a complaint about an off-platform
 * approach, moderating it without seeing what was actually said is guesswork.
 * Neither participant can reach this — their own clients only ever hold the
 * masked text.
 */
router.get(
  '/messages/redacted',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db
      .select({
        id: messages.id,
        conversationId: messages.conversationId,
        text: messages.text,
        originalText: messages.originalText,
        createdAt: messages.createdAt,
        senderFirstName: users.firstName,
        senderLastName: users.lastName,
        senderAccountType: users.accountType,
        doctorName: doctors.name,
      })
      .from(messages)
      .innerJoin(users, eq(messages.senderId, users.id))
      .leftJoin(conversations, eq(messages.conversationId, conversations.id))
      .leftJoin(doctors, eq(conversations.doctorId, doctors.id))
      .where(eq(messages.redacted, true))
      .orderBy(desc(messages.createdAt));
    res.json(
      rows.map((m) => ({
        id: m.id,
        conversationId: m.conversationId,
        senderName: `${m.senderFirstName} ${m.senderLastName}`,
        senderAccountType: m.senderAccountType,
        counterpartyName: m.doctorName ?? undefined,
        maskedText: m.text,
        originalText: m.originalText ?? m.text,
        sentAt: m.createdAt.toISOString(),
      })),
    );
  }),
);

/** GET /admin/complaints?status=pending — support/report queue. */
router.get(
  '/complaints',
  asyncHandler(async (req, res) => {
    const status = typeof req.query.status === 'string' ? req.query.status : 'pending';
    const db = getDb();
    const rows = await db
      .select()
      .from(complaints)
      .where(eq(complaints.status, status as 'pending' | 'resolved' | 'dismissed'))
      // Threads waiting on a reply float up; untouched reports fall back to
      // when they were filed.
      .orderBy(desc(sql`coalesce(${complaints.lastMessageAt}, ${complaints.createdAt})`));
    res.json(
      rows.map((c) => ({
        id: c.id,
        authorName: c.authorName,
        accountType: c.accountType,
        category: c.category,
        subject: c.subject,
        description: c.description,
        appointmentId: c.appointmentId ?? undefined,
        status: c.status,
        resolutionNote: c.resolutionNote ?? undefined,
        submittedAt: c.submittedAt,
        // Support-thread state (migration 0028) — an unread count tells the
        // console which threads are waiting on a human reply.
        lastMessageAt: c.lastMessageAt?.toISOString(),
        unread: c.unreadForAdmin,
      })),
    );
  }),
);

/**
 * GET /admin/complaints/:id/messages — the support thread, oldest first.
 * Reading it clears the admin-side unread count.
 */
router.get(
  '/complaints/:id/messages',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const complaintId = param(req, 'id');
    const [complaint] = await db.select().from(complaints).where(eq(complaints.id, complaintId));
    if (!complaint) throw new HttpError(404, 'Report not found');

    const rows = await db
      .select()
      .from(supportMessages)
      .where(eq(supportMessages.complaintId, complaintId))
      .orderBy(asc(supportMessages.createdAt));

    if (complaint.unreadForAdmin > 0) {
      await db.update(complaints).set({ unreadForAdmin: 0 }).where(eq(complaints.id, complaintId));
    }
    res.json(rows.map(toSupportMessage));
  }),
);

/**
 * POST /admin/complaints/:id/messages — support replies to the filer.
 *
 * This is the half that makes the queue a conversation: the filer is notified
 * so they know to come back, rather than having to poll a status field.
 */
router.post(
  '/complaints/:id/messages',
  asyncHandler(async (req, res) => {
    const { body } = z.object({ body: z.string().min(1).max(2000) }).parse(req.body);
    const db = getDb();
    const complaintId = param(req, 'id');
    const [complaint] = await db.select().from(complaints).where(eq(complaints.id, complaintId));
    if (!complaint) throw new HttpError(404, 'Report not found');

    const [author] = await db.select().from(users).where(eq(users.id, req.user!.id));
    const authorName = author ? `${author.firstName} ${author.lastName}` : 'Eko Support';

    const [row] = await db
      .insert(supportMessages)
      .values({
        complaintId,
        authorId: req.user!.id,
        authorRole: 'admin',
        authorName,
        body,
      })
      .returning();

    await db
      .update(complaints)
      .set({ lastMessageAt: new Date(), unreadForUser: complaint.unreadForUser + 1 })
      .where(eq(complaints.id, complaintId));

    await notify(complaint.userId, 'Support replied to your report', body.slice(0, 140));

    res.status(201).json(toSupportMessage(row!));
  }),
);

/**
 * POST /admin/complaints/:id/decision — resolve or dismiss a report, with an
 * optional note. The filer is notified either way — a complaint that's only
 * ever tracked internally, with no visible resolution, defeats the point.
 */
router.post(
  '/complaints/:id/decision',
  asyncHandler(async (req, res) => {
    const { decision, resolutionNote } = z
      .object({ decision: z.enum(['resolved', 'dismissed']), resolutionNote: z.string().max(2000).optional() })
      .parse(req.body);
    const db = getDb();
    const [row] = await db
      .update(complaints)
      .set({ status: decision, resolutionNote: resolutionNote ?? null, resolvedAt: new Date() })
      .where(eq(complaints.id, param(req, 'id')))
      .returning();
    if (!row) throw new HttpError(404, 'Report not found');

    // The resolution note is the last thing support says, so it belongs in the
    // transcript too — otherwise the thread stops mid-conversation and the
    // closing explanation only exists on a separate status field.
    if (resolutionNote) {
      const [author] = await db.select().from(users).where(eq(users.id, req.user!.id));
      await db.insert(supportMessages).values({
        complaintId: row.id,
        authorId: req.user!.id,
        authorRole: 'admin',
        authorName: author ? `${author.firstName} ${author.lastName}` : 'Eko Support',
        body: resolutionNote,
      });
      await db
        .update(complaints)
        .set({ lastMessageAt: new Date(), unreadForUser: row.unreadForUser + 1 })
        .where(eq(complaints.id, row.id));
    }

    await notify(
      row.userId,
      decision === 'resolved' ? 'Your report has been resolved' : 'Update on your report',
      resolutionNote || (decision === 'resolved' ? 'Your report has been marked resolved.' : 'Your report has been reviewed and closed.'),
    );

    res.json({ ok: true });
  }),
);

/** GET /admin/users — user management. */
router.get(
  '/users',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db
      .select()
      .from(users)
      .where(inArray(users.accountType, ['Patient', 'Doctor', 'Provider']))
      .orderBy(desc(users.joinedAt));
    res.json(
      rows.map((u) => ({
        id: u.id,
        name: `${u.firstName} ${u.lastName}`,
        email: u.email,
        accountType: u.accountType,
        joined: formatJoined(u.joinedAt),
        status: u.status,
        govId: {
          status: u.govIdStatus,
          fileName: u.govIdFileName ?? undefined,
          url: u.govIdKey ? documentUrl(u.govIdKey) : undefined,
        },
      })),
    );
  }),
);

/**
 * PATCH /admin/users/:id — suspend or reactivate a patient or provider
 * account. Narrow by design, mirrors PATCH /admin/doctors/:id's scope — the
 * only admin-editable field on a user account. Enforcement already exists
 * at every session-issuing route (login, 2FA verify, password reset all
 * check `status === 'suspended'`, routes/auth.ts) — this is what actually
 * lets an admin flip it, closing the gap where the status was only ever
 * displayed, never actionable.
 */
router.patch(
  '/users/:id',
  asyncHandler(async (req, res) => {
    const { status } = z.object({ status: z.enum(['active', 'suspended']) }).parse(req.body);
    const db = getDb();
    const [row] = await db.update(users).set({ status }).where(eq(users.id, param(req, 'id'))).returning();
    if (!row) throw new HttpError(404, 'User not found');
    res.json({ id: row.id, status: row.status });
  }),
);

/**
 * PATCH /admin/users/:id/gov-id — approve or reject a submitted gov-ID
 * document. Only meaningful once status is 'pending' (a submission exists),
 * but doesn't hard-require it — an admin correcting a mistaken decision on
 * an already-verified/rejected account is a legitimate, if rare, case.
 */
router.patch(
  '/users/:id/gov-id',
  asyncHandler(async (req, res) => {
    const { status } = z.object({ status: z.enum(['verified', 'rejected']) }).parse(req.body);
    const db = getDb();
    const [row] = await db.update(users).set({ govIdStatus: status }).where(eq(users.id, param(req, 'id'))).returning();
    if (!row) throw new HttpError(404, 'User not found');
    res.json({ id: row.id, govIdStatus: row.govIdStatus });
  }),
);

/**
 * GET /admin/payouts — provider withdrawal queue, newest first.
 *
 * Settlement is automatic (the rail's webhook resolves each one), so this is
 * primarily a monitoring surface: what's in flight, what failed and why.
 */
router.get(
  '/payouts',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db
      .select({ payout: payouts, doctor: doctors })
      .from(payouts)
      .leftJoin(doctors, eq(doctors.id, payouts.doctorId))
      .orderBy(desc(payouts.createdAt));

    res.json(
      rows.map(({ payout, doctor }) => ({
        id: payout.id,
        provider: doctor?.name ?? 'Unknown provider',
        amount: formatNaira(payout.amount),
        rail: payout.rail,
        status: payout.status,
        destination: payout.destinationLabel,
        reference: payout.reference,
        providerReference: payout.providerReference ?? undefined,
        failureReason: payout.failureReason ?? undefined,
        // Only meaningful on PayPal, where NGN is converted before sending.
        sent: payout.sentAmount != null ? `${payout.sentCurrency} ${payout.sentAmount.toFixed(2)}` : undefined,
        requestedAt: formatJoined(payout.createdAt),
      })),
    );
  }),
);

/**
 * POST /admin/payouts/:id/retry — re-send a failed payout.
 *
 * Mints a fresh idempotency reference rather than reusing the old one (see
 * services/payouts.ts retryPayout) — replaying a reference the rail may
 * already know is how you get either a spurious rejection or, worse, a
 * stale success for money that never landed.
 */
router.post(
  '/payouts/:id/retry',
  asyncHandler(async (req, res) => {
    const payout = await retryPayout(param(req, 'id'));
    res.json({ id: payout.id, status: payout.status, failureReason: payout.failureReason ?? undefined });
  }),
);

/**
 * POST /admin/payouts/:id/mark-paid — manual escape hatch.
 *
 * For the case where money demonstrably left the account but the webhook
 * never arrived (missed delivery, provider-side outage). Deliberately
 * separate from retry: this asserts the transfer already happened, so using
 * it when it hasn't will pay someone twice. Reconcile against the rail's own
 * dashboard before reaching for it.
 */
router.post(
  '/payouts/:id/mark-paid',
  asyncHandler(async (req, res) => {
    const db = getDb();
    const [payout] = await db.select().from(payouts).where(eq(payouts.id, param(req, 'id')));
    if (!payout) throw new HttpError(404, 'Payout not found');
    if (payout.status === 'paid') return void res.json({ id: payout.id, status: payout.status });

    await db.update(payouts).set({ status: 'paid', failureReason: null, updatedAt: new Date() }).where(eq(payouts.id, payout.id));
    await db
      .update(earningsLedger)
      .set({ status: 'settled' })
      .where(and(eq(earningsLedger.payoutId, payout.id), eq(earningsLedger.kind, 'withdrawal')));
    res.json({ id: payout.id, status: 'paid' });
  }),
);

/**
 * GET /admin/prescriptions — the pharmacy referral queue (SOW 1.7).
 *
 * Batch 3 locked "no pharmacy self-service dashboard", so an operations
 * admin works this queue on the pharmacies' behalf — phoning or emailing
 * them and recording the outcome here. When pharmacy logins do land, the
 * same lifecycle endpoints serve that UI unchanged; only who calls them
 * changes.
 */
router.get(
  '/prescriptions',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db
      .select({ rx: prescriptions, pharmacy: pharmacies })
      .from(prescriptions)
      .innerJoin(pharmacies, eq(pharmacies.id, prescriptions.pharmacyId))
      .orderBy(desc(prescriptions.referredAt));

    res.json(
      rows.map(({ rx, pharmacy }) => ({
        id: rx.id,
        drug: `${rx.drug} ${rx.strength}`.trim(),
        form: rx.form,
        quantity: rx.quantity,
        instructions: rx.instructions ?? undefined,
        prescribedBy: rx.doctorName,
        datePrescribed: rx.datePrescribed,
        pharmacy: pharmacy.name,
        fulfillmentStatus: rx.fulfillmentStatus,
        fulfillmentNote: rx.fulfillmentNote ?? undefined,
      })),
    );
  }),
);

/**
 * PATCH /admin/prescriptions/:id/fulfillment — advance a referral.
 *
 * Deliberately not a free-for-all: the lifecycle only moves forward, and
 * 'collected'/'rejected' are terminal. Letting an operator walk a
 * prescription backwards from 'collected' would misrepresent medication the
 * patient already has in hand.
 */
const FULFILLMENT_NEXT: Record<string, string[]> = {
  sent: ['accepted', 'rejected'],
  accepted: ['ready', 'rejected'],
  ready: ['collected'],
  collected: [],
  rejected: [],
  none: [],
};

router.patch(
  '/prescriptions/:id/fulfillment',
  asyncHandler(async (req, res) => {
    const { status, note } = z
      .object({
        status: z.enum(['accepted', 'ready', 'collected', 'rejected']),
        note: z.string().max(500).optional(),
      })
      .parse(req.body);

    const db = getDb();
    const [existing] = await db.select().from(prescriptions).where(eq(prescriptions.id, param(req, 'id')));
    if (!existing) throw new HttpError(404, 'Prescription not found');
    if (!existing.pharmacyId) throw new HttpError(409, 'This prescription has not been referred to a pharmacy.');

    const allowed = FULFILLMENT_NEXT[existing.fulfillmentStatus] ?? [];
    if (!allowed.includes(status)) {
      throw new HttpError(409, `Cannot move a ${existing.fulfillmentStatus} prescription to ${status}.`);
    }
    if (status === 'rejected' && !note?.trim()) {
      // A rejection the patient can't act on is worse than no rejection.
      throw new HttpError(400, 'Give a reason when rejecting — the patient and prescriber both see it.');
    }

    // A collected fill counts toward the refills; the one that uses the last
    // of them retires the prescription (shown to doctors as Inactive).
    const fillCount = status === 'collected' ? existing.fillCount + 1 : existing.fillCount;
    const exhausted = status === 'collected' && refillsLeft({ refills: existing.refills, fillCount }) === 0;

    const [row] = await db
      .update(prescriptions)
      .set({
        fulfillmentStatus: status,
        fulfillmentNote: note ?? null,
        ...(status === 'collected' ? { fillCount, lastFilledAt: new Date() } : {}),
        ...(exhausted ? { status: 'completed' as const } : {}),
      })
      .where(eq(prescriptions.id, existing.id))
      .returning();

    const MESSAGES: Record<string, string> = {
      accepted: `${existing.drug} is being prepared by your pharmacy.`,
      ready: `${existing.drug} is ready to collect.`,
      collected: exhausted
        ? `${existing.drug} has been marked as collected. No refills are left.`
        : `${existing.drug} has been marked as collected.`,
      rejected: `Your pharmacy could not fill ${existing.drug}: ${note ?? ''}`.trim(),
    };
    await notify(existing.patientId, 'Prescription Update', MESSAGES[status]!);

    res.json({
      id: row!.id,
      status: row!.status,
      fulfillmentStatus: row!.fulfillmentStatus,
      fulfillmentNote: row!.fulfillmentNote ?? undefined,
      fillCount: row!.fillCount,
      refillsRemaining: refillsLeft(row!),
    });
  }),
);

/** GET /admin/appointments — all bookings. */
router.get(
  '/appointments',
  asyncHandler(async (_req, res) => {
    const db = getDb();
    const rows = await db
      .select({ appt: appointments, patient: users })
      .from(appointments)
      .leftJoin(users, eq(users.id, appointments.patientId))
      .orderBy(desc(appointments.createdAt));

    res.json(
      rows.map(({ appt, patient }) => ({
        id: appt.id,
        patient: patient ? `${patient.firstName} ${patient.lastName}` : 'Unknown',
        provider: appt.doctorName,
        type: appt.type,
        date: `${appt.date} · ${appt.time}`,
        fee: appt.fee ?? '',
        status: appt.status === 'past' ? 'completed' : appt.status,
      })),
    );
  }),
);

export default router;
