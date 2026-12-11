import { and, eq } from 'drizzle-orm';
import { getDb } from '../db/client';
import { patientBlocks } from '../db/schema';

/**
 * Whether a provider has blocked this patient account (client feedback,
 * Dec 2026). Checked wherever a patient could reach that provider: booking
 * and starting a conversation.
 */
export async function isBlocked(doctorId: string, patientUserId: string): Promise<boolean> {
  const [row] = await getDb()
    .select({ doctorId: patientBlocks.doctorId })
    .from(patientBlocks)
    .where(and(eq(patientBlocks.doctorId, doctorId), eq(patientBlocks.patientUserId, patientUserId)));
  return !!row;
}

/**
 * Deliberately vague: telling an abusive patient they were blocked invites
 * escalation, so they just learn this provider isn't available to them.
 */
export const BLOCKED_MESSAGE = "This provider isn't available to you. Please choose another provider.";
