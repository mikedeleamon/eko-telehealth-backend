/**
 * Prescription emails (A4, client feedback Dec 2026): the email-first
 * pharmacy loop. A prescription goes either to a participating pharmacy's
 * inbox or to the patient as a copy they can take to any pharmacy.
 */
import { eq } from 'drizzle-orm';
import { getDb } from '../db/client';
import { dependents, rosterPatients, users } from '../db/schema';
import type { PrescriptionRow } from '../db/schema';
import { sendEmail } from './email';

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

export interface PrescriptionPatient {
  /** Who the medicine is for: the dependent's name when there is one. */
  name: string;
  /** The account holder, when the patient has an app account. */
  userId?: string;
  email?: string;
}

/**
 * Who a prescription is for. `patientId` is a user id when the patient has
 * an account, or a roster id for a walk-in (see resolvePatientId in
 * routes/practice.ts), so both are tried. A dependent's prescription is
 * addressed to the dependent, while email goes to the account holder.
 */
export async function prescriptionPatient(rx: PrescriptionRow): Promise<PrescriptionPatient | null> {
  const db = getDb();
  let result: PrescriptionPatient | null = null;
  const [user] = await db
    .select({ id: users.id, firstName: users.firstName, lastName: users.lastName, email: users.email })
    .from(users)
    .where(eq(users.id, rx.patientId));
  if (user) {
    result = { name: `${user.firstName} ${user.lastName}`.trim(), userId: user.id, email: user.email };
  } else {
    const [roster] = await db.select({ name: rosterPatients.name }).from(rosterPatients).where(eq(rosterPatients.id, rx.patientId));
    if (roster) result = { name: roster.name };
  }
  if (result && rx.dependentId) {
    const [dep] = await db.select().from(dependents).where(eq(dependents.id, rx.dependentId));
    if (dep) result = { ...result, name: `${dep.firstName} ${dep.lastName}`.trim() };
  }
  return result;
}

/** The prescription itself, laid out like a prescription label. */
function prescriptionTable(rx: PrescriptionRow, patientName: string): string {
  const rows: [string, string][] = [
    ['Patient', patientName],
    ['Medication', `${rx.drug} ${rx.strength}`],
    ['Form / route', `${rx.form}, ${rx.route}`],
    ['Directions', rx.frequency],
    ['Duration', rx.duration],
    ['Quantity', rx.quantity],
    ['Refills', rx.refills],
    ...(rx.instructions ? ([['Instructions', rx.instructions]] as [string, string][]) : []),
    ['Prescriber', rx.doctorName],
    ['Date prescribed', rx.datePrescribed],
    ['Prescription ID', rx.id],
  ];
  return `<table cellpadding="6" style="border-collapse:collapse;font-family:Arial,sans-serif;font-size:14px">${rows
    .map(
      ([k, v]) =>
        `<tr><td style="color:#666;border-bottom:1px solid #eee">${escapeHtml(k)}</td><td style="border-bottom:1px solid #eee"><strong>${escapeHtml(v)}</strong></td></tr>`,
    )
    .join('')}</table>`;
}

/** Email a referral to a participating pharmacy. Never throws. */
export async function emailPharmacyReferral(
  rx: PrescriptionRow,
  pharmacy: { name: string; email: string | null },
  patientName: string,
  isRefill: boolean,
): Promise<void> {
  if (!pharmacy.email) return;
  const subject = `${isRefill ? 'Refill request' : 'New prescription'} for ${patientName} — Eko Telehealth`;
  const html = [
    `<p>Hello ${escapeHtml(pharmacy.name)},</p>`,
    `<p>${escapeHtml(rx.doctorName)} sent ${isRefill ? 'a refill request for' : ''} this prescription to you through Eko Telehealth. The patient has been told it's with you.</p>`,
    prescriptionTable(rx, patientName),
    `<p>Please reply to this email if you can't fill it, for example if it's out of stock, so we can tell the patient.</p>`,
    `<p>— Eko Telehealth</p>`,
  ].join('');
  try {
    await sendEmail(pharmacy.email, subject, html);
  } catch (err) {
    console.error('[prescriptionEmail] pharmacy email failed:', err instanceof Error ? err.message : err);
  }
}

/** Email the patient a copy to take to any pharmacy. Throws if sending fails. */
export async function emailPatientCopy(rx: PrescriptionRow, patient: PrescriptionPatient & { email: string }): Promise<void> {
  const html = [
    `<p>Hello,</p>`,
    `<p>${escapeHtml(rx.doctorName)} has given you this prescription. Show this email at any pharmacy to have it filled.</p>`,
    prescriptionTable(rx, patient.name),
    `<p>If the pharmacy has questions, they can contact Eko Telehealth and quote the prescription ID.</p>`,
    `<p>— Eko Telehealth</p>`,
  ].join('');
  await sendEmail(patient.email, `Your prescription for ${rx.drug} — Eko Telehealth`, html);
}
