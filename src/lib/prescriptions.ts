import type { PrescriptionRow } from '../db/schema';

/**
 * Refills still available on a prescription (client feedback, Dec 2026).
 * The first fill doesn't use a refill; each later fill does. `refills` is
 * free text on the prescribe form, so anything non-numeric counts as none.
 */
export function refillsLeft(p: Pick<PrescriptionRow, 'refills' | 'fillCount'>): number {
  const authorised = Number.parseInt(p.refills, 10);
  const total = Number.isFinite(authorised) && authorised > 0 ? authorised : 0;
  return Math.max(0, total - Math.max(0, p.fillCount - 1));
}
