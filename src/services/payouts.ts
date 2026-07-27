/**
 * Provider payout orchestration — the layer between "a provider asked to
 * withdraw" and the two payment rails.
 *
 * Money-safety rules this file exists to enforce:
 *  - Every payout carries a unique `reference` that doubles as the rail's
 *    idempotency key, so a retry of an ambiguous request can never double-pay.
 *  - The ledger row is written BEFORE the rail is called, so a crash
 *    mid-transfer leaves a visible 'pending' record rather than silent money
 *    movement with no trace.
 *  - Nothing here marks a payout 'paid'. Only a verified rail webhook does
 *    (routes/webhooks.ts) — an accepted API call means "queued", not "sent".
 */
import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { getDb } from '../db/client';
import { earningsLedger, payoutMethods, payouts, type PayoutMethodRow, type PayoutRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import { formatClockTime, formatJoined } from '../lib/format';
import { sendFlutterwaveTransfer } from './payments/flutterwavePayout';
import { sendPaypalPayout } from './payments/paypalPayout';

/** Human-readable, non-sensitive destination for the payout record and admin UI. */
export function destinationLabel(method: PayoutMethodRow): string {
  if (method.rail === 'paypal') return method.paypalEmail ?? 'PayPal';
  const last4 = (method.accountNumber ?? '').slice(-4);
  return `${method.bankName ?? 'Bank'} ••••${last4}`;
}

/**
 * Hand a queued payout to its rail and record what came back.
 *
 * Failure here is deliberately NOT thrown to the caller as a 5xx: the payout
 * and its ledger row already exist, so the honest outcome is a recorded
 * 'failed' payout the admin can retry, not a lost request. The ledger row is
 * flipped to 'failed' too, which returns the amount to the provider's
 * spendable balance (see summarizeEarnings).
 */
export async function dispatchPayout(payout: PayoutRow, method: PayoutMethodRow): Promise<PayoutRow> {
  const db = getDb();
  try {
    let providerReference: string;
    let sentAmount = payout.amount;
    let sentCurrency = 'NGN';

    if (payout.rail === 'flutterwave_bank') {
      if (!method.bankCode || !method.accountNumber) {
        throw new HttpError(400, 'Payout destination is missing bank details.');
      }
      const result = await sendFlutterwaveTransfer({
        reference: payout.reference,
        amount: payout.amount,
        bankCode: method.bankCode,
        accountNumber: method.accountNumber,
        narration: 'Eko Telehealth provider payout',
      });
      providerReference = result.providerReference;
    } else {
      if (!method.paypalEmail) throw new HttpError(400, 'Payout destination is missing a PayPal email.');
      const result = await sendPaypalPayout({
        reference: payout.reference,
        amountNgn: payout.amount,
        recipientEmail: method.paypalEmail,
        note: 'Eko Telehealth provider payout',
      });
      providerReference = result.providerReference;
      sentAmount = result.sentAmount;
      sentCurrency = result.sentCurrency;
    }

    const [updated] = await db
      .update(payouts)
      .set({ status: 'processing', providerReference, sentAmount, sentCurrency, updatedAt: new Date() })
      .where(eq(payouts.id, payout.id))
      .returning();
    return updated!;
  } catch (err) {
    const reason = err instanceof Error ? err.message : 'Unknown rail error';
    const [failed] = await db
      .update(payouts)
      .set({ status: 'failed', failureReason: reason, updatedAt: new Date() })
      .where(eq(payouts.id, payout.id))
      .returning();
    // Give the money back — a failed transfer must not leave the balance short.
    await db.update(earningsLedger).set({ status: 'failed' }).where(eq(earningsLedger.payoutId, payout.id));
    console.error(`[payout] ${payout.id} failed on ${payout.rail}: ${reason}`);
    return failed!;
  }
}

/**
 * Create a payout + its ledger row, then dispatch it. Balance and KYC checks
 * belong to the caller (routes/practice.ts) — this assumes they passed.
 */
export async function createAndDispatchPayout(args: {
  doctorId: string;
  userId: string;
  amount: number;
}): Promise<PayoutRow> {
  const db = getDb();
  const [method] = await db.select().from(payoutMethods).where(eq(payoutMethods.userId, args.userId));
  if (!method) {
    throw new HttpError(409, 'Add a payout destination before withdrawing.');
  }

  const now = new Date();
  let payout: PayoutRow;
  try {
    [payout] = await db
      .insert(payouts)
      .values({
        doctorId: args.doctorId,
        userId: args.userId,
        amount: args.amount,
        rail: method.rail,
        status: 'queued',
        destinationLabel: destinationLabel(method),
        // Prefixed so it's recognisable in the rail's own dashboard.
        reference: `eko-payout-${randomUUID()}`,
      })
      .returning() as [PayoutRow];
  } catch (err) {
    // The partial unique index (migrations/0024) rejects a second in-flight
    // payout for the same provider. That's the double-spend backstop: the
    // caller's balance check is a read-then-write, so without this two
    // simultaneous withdrawals could each see enough funds and both go out.
    if ((err as { code?: string }).code === '23505') {
      throw new HttpError(409, 'You already have a withdrawal in progress. Wait for it to complete before starting another.');
    }
    throw err;
  }

  await db.insert(earningsLedger).values({
    doctorId: args.doctorId,
    kind: 'withdrawal',
    title: 'Withdrawal',
    date: formatJoined(now),
    time: formatClockTime(now),
    amount: args.amount,
    status: 'pending',
    payoutId: payout.id,
  });

  return dispatchPayout(payout, method);
}

/**
 * Retry a failed payout. Deliberately mints a NEW reference: the old one may
 * already be known to the rail, and reusing it would either be rejected as a
 * duplicate or — worse, on a rail that treats it as replay — return a stale
 * success for a transfer that never landed.
 */
export async function retryPayout(payoutId: string): Promise<PayoutRow> {
  const db = getDb();
  const [existing] = await db.select().from(payouts).where(eq(payouts.id, payoutId));
  if (!existing) throw new HttpError(404, 'Payout not found');
  if (existing.status !== 'failed') {
    throw new HttpError(409, `Only a failed payout can be retried (this one is ${existing.status}).`);
  }
  const [method] = await db.select().from(payoutMethods).where(eq(payoutMethods.userId, existing.userId));
  if (!method) throw new HttpError(409, 'This provider has no payout destination saved.');

  const [reset] = await db
    .update(payouts)
    .set({
      status: 'queued',
      failureReason: null,
      providerReference: null,
      reference: `eko-payout-${randomUUID()}`,
      rail: method.rail,
      destinationLabel: destinationLabel(method),
      updatedAt: new Date(),
    })
    .where(eq(payouts.id, payoutId))
    .returning();

  // Put the money back on hold while the retry is in flight.
  await db.update(earningsLedger).set({ status: 'pending' }).where(eq(earningsLedger.payoutId, payoutId));
  return dispatchPayout(reset!, method);
}

/**
 * Settle or fail a payout from a rail webhook. Idempotent and terminal-safe:
 * a duplicate webhook, or one arriving after the admin already resolved the
 * payout by hand, is ignored rather than re-applied.
 */
export async function resolvePayoutFromWebhook(args: {
  providerReference?: string;
  reference?: string;
  paid: boolean;
  failureReason?: string;
}): Promise<void> {
  const db = getDb();
  const where = args.reference
    ? eq(payouts.reference, args.reference)
    : args.providerReference
      ? eq(payouts.providerReference, args.providerReference)
      : null;
  if (!where) return;

  const [payout] = await db.select().from(payouts).where(where);
  if (!payout) {
    console.warn(`[payout] webhook for unknown payout ref=${args.reference ?? args.providerReference}`);
    return;
  }
  if (payout.status === 'paid' || payout.status === 'failed') return; // already terminal

  await db
    .update(payouts)
    .set({
      status: args.paid ? 'paid' : 'failed',
      failureReason: args.paid ? null : (args.failureReason ?? 'Rail reported failure'),
      updatedAt: new Date(),
    })
    .where(eq(payouts.id, payout.id));

  await db
    .update(earningsLedger)
    .set({ status: args.paid ? 'settled' : 'failed' })
    .where(and(eq(earningsLedger.payoutId, payout.id), eq(earningsLedger.kind, 'withdrawal')));
}
