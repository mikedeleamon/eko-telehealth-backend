# ICD-10-CM reference data

`icd10cm_codes_2027.txt` is the official CMS "Code Descriptions in Tabular
Order" file (FY2027 release) — every valid, billable ICD-10-CM diagnosis
code with its long description, one per line, fixed-width: 7-char code
(no decimal point) then a tab-padded description.

Source: https://www.cms.gov/medicare/coding-billing/icd-10-codes

ICD-10-CM is published by CDC/NCHS and CMS and is in the **public domain** —
safe to bundle and redistribute (see docs/icd10-integration-spec.md §10 in
the eko_telehealth app repo). This is the US clinical modification, not the
WHO-copyrighted ICD-10/ICD-11.

Consumed by `../seed-icd10.ts`, which bulk-seeds every code here as
`isBillable: true` (this file only lists billable/leaf codes) and then
overlays `../icd10-data.ts`'s hand-picked ~100-code subset — which carries
lay synonyms and a few intentionally non-billable parent codes — on top.

To pick up a new annual release: download the equivalent file from the CMS
page above, replace this one, bump `ICD10_SUBSET_VERSION` in
`../icd10-data.ts`, and re-run `npm run db:seed:icd10`. Codes present in the
old file but absent from the new one are marked `retired_at`, never deleted.
