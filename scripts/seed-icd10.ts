/**
 * Seed / re-seed icd10_codes from two sources:
 *   1. scripts/data/icd10cm_codes_2027.txt — the official CMS FY2027 billable
 *      code list (~74,900 codes), bulk-upserted as isBillable=true with no
 *      synonyms/chapter/category. This is what gives GET /reference/icd10
 *      full coverage of every valid diagnosis code.
 *   2. scripts/icd10-data.ts — the curated ~100-code overlay, upserted after
 *      (and so winning on conflict), carrying hand-written lay synonyms and
 *      the 3 example non-billable parent codes.
 *
 * Run after migration 0031:  npx tsx scripts/seed-icd10.ts
 * Idempotent and safe to re-run on an annual ICD-10-CM revision (spec §9):
 * codes present in neither source are marked retired_at = now(), never
 * deleted — existing notes may reference them. Existing clinical records are
 * untouched either way (D2): a signed note's description was copied at write
 * time and this script never touches medical_notes.
 */
import 'dotenv/config';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inArray, isNull, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../src/db/client';
import { icd10Codes } from '../src/db/schema';
import { ICD10_SEED_DATA, ICD10_SUBSET_VERSION } from './icd10-data';

const __dirname = dirname(fileURLToPath(import.meta.url));
const BULK_FILE = join(__dirname, 'data', 'icd10cm_codes_2027.txt');
const BATCH_SIZE = 2000;

interface BulkEntry {
  code: string;
  description: string;
}

/** CMS fixed-width format: code (no dot), whitespace, long description. */
function parseBulkFile(): BulkEntry[] {
  const raw = readFileSync(BULK_FILE, 'latin1');
  const entries: BulkEntry[] = [];
  for (const line of raw.split('\n')) {
    const match = /^(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const [, rawCode, description] = match;
    const code = rawCode.length > 3 ? `${rawCode.slice(0, 3)}.${rawCode.slice(3)}` : rawCode;
    entries.push({ code, description });
  }
  return entries;
}

async function seedBulk(db: ReturnType<typeof getDb>, entries: BulkEntry[]): Promise<void> {
  for (let i = 0; i < entries.length; i += BATCH_SIZE) {
    const batch = entries.slice(i, i + BATCH_SIZE);
    await db
      .insert(icd10Codes)
      .values(batch.map((e) => ({ code: e.code, description: e.description, isBillable: true })))
      .onConflictDoUpdate({
        target: icd10Codes.code,
        set: { description: sql`excluded.description`, isBillable: sql`excluded.is_billable`, retiredAt: null },
      });
    process.stdout.write(`\r  bulk-seeded ${Math.min(i + BATCH_SIZE, entries.length)}/${entries.length}`);
  }
  process.stdout.write('\n');
}

async function seedOverlay(db: ReturnType<typeof getDb>): Promise<void> {
  for (const entry of ICD10_SEED_DATA) {
    await db
      .insert(icd10Codes)
      .values({
        code: entry.code,
        description: entry.description,
        chapter: entry.chapter,
        category: entry.category,
        isBillable: entry.isBillable,
        synonyms: entry.synonyms,
        retiredAt: null,
      })
      .onConflictDoUpdate({
        target: icd10Codes.code,
        set: {
          description: entry.description,
          chapter: entry.chapter,
          category: entry.category,
          isBillable: entry.isBillable,
          synonyms: entry.synonyms,
          retiredAt: null,
        },
      });
  }
}

async function main() {
  const db = getDb();

  const bulkEntries = parseBulkFile();
  console.log(`Bulk-seeding ${bulkEntries.length} official codes from ${BULK_FILE}…`);
  await seedBulk(db, bulkEntries);

  console.log(`Overlaying curated subset ${ICD10_SUBSET_VERSION} (${ICD10_SEED_DATA.length} codes)…`);
  await seedOverlay(db);

  // Binding the full ~75,000-code list as SQL parameters (one per code, or
  // even a single array param via drizzle's `sql` tag, which still spreads
  // array elements into individual placeholders) blows past Postgres's
  // ~65,535-parameter limit. Instead, pull the small set of currently-active
  // codes and diff it against the source lists in JS, then only bind the
  // (typically tiny or empty) list of codes that actually need retiring.
  const currentCodes = new Set([...bulkEntries.map((e) => e.code), ...ICD10_SEED_DATA.map((e) => e.code)]);
  const activeRows = await db.select({ code: icd10Codes.code }).from(icd10Codes).where(isNull(icd10Codes.retiredAt));
  const toRetire = activeRows.map((r) => r.code).filter((code) => !currentCodes.has(code));
  let retiredCount = 0;
  for (let i = 0; i < toRetire.length; i += BATCH_SIZE) {
    const batch = toRetire.slice(i, i + BATCH_SIZE);
    await db.update(icd10Codes).set({ retiredAt: sql`now()` }).where(inArray(icd10Codes.code, batch));
    retiredCount += batch.length;
  }
  if (retiredCount) {
    console.log(`Retired ${retiredCount} code(s) no longer in either source.`);
  }

  const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(icd10Codes).where(isNull(icd10Codes.retiredAt));
  console.log(`Done. ${count} active code(s) in icd10_codes.`);
  await closeDb();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
