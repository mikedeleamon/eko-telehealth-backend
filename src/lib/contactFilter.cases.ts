/**
 * Case table for the anti-disintermediation filter. Run it with:
 *
 *   npm run check:filter
 *
 * There is no test runner in this repo yet, so this is a plain tsx script that
 * exits non-zero on failure — the same shape as `db:seed`.
 *
 * The MUST NOT CATCH half is the binding constraint. If a change to
 * contactFilter.ts makes a must-catch case fail, that is a miss and we ship
 * anyway; if it makes a must-not-catch case fail, we have started eating
 * clinical instructions and the change does not ship. Add a case here before
 * loosening any rule.
 */
import { REDACTION_PLACEHOLDER, redactContactInfo } from './contactFilter';

interface Case {
  input: string;
  note: string;
}

/** Contact details that must be masked. */
const MUST_CATCH: Case[] = [
  { input: 'call me on 08034567890', note: 'bare 11-digit local number' },
  { input: 'my line is 0803 456 7890', note: 'space separated' },
  { input: 'reach me 0803-456-7890 anytime', note: 'dash separated' },
  { input: 'number: 0803.456.7890', note: 'dot separated' },
  { input: 'try +234 803 456 7890', note: 'international, spaced' },
  { input: 'try +2348034567890', note: 'international, unspaced' },
  { input: 'ring (0803) 456 7890', note: 'parenthesised area code' },
  { input: 'email me at ada.obi@gmail.com', note: 'plain email' },
  { input: 'ada dot obi at gmail dot com', note: 'spelled-out email' },
  { input: 'ada(at)gmail(dot)com', note: 'bracketed email' },
  { input: 'see https://wa.me/2348034567890', note: 'wa.me link' },
  { input: 'join chat.whatsapp.com/AbCdEf123', note: 'whatsapp group invite' },
  { input: 'whatsapp me on 0803 456 7890', note: 'whatsapp + number' },
  { input: 'my site is https://ekoclinic.com/book', note: 'explicit url' },
  { input: 'find me at www.ekoclinic.com', note: 'www, no scheme' },
  { input: 'go to ekoclinic.ng for cheaper rates', note: 'bare domain' },
  { input: 'zero eight zero three four five six seven eight nine zero', note: 'digit words' },
  { input: 'zero-eight-oh-three-four-five-six-seven-eight-nine-zero', note: 'hyphenated digit words' },
  { input: 'Contact me at 08034567890 or ada@yahoo.com to discuss', note: 'phone + email in one line' },
];

/** Clinical and ordinary text that must survive untouched. */
const MUST_NOT_CATCH: Case[] = [
  { input: 'Take 2 tablets 3 times daily for 10 days', note: 'dosage instruction' },
  { input: 'Take 1 tablet twice daily, 500 mg each, for 7 days', note: 'dosage with strength' },
  { input: 'BP is 120/80, pulse 72, temp 36.6 C', note: 'vitals with a fraction' },
  { input: 'Amoxicillin 500 mg every 8 hours', note: 'strength + interval' },
  { input: 'Fasting glucose 5.6 mmol, HbA1c 6.2 %', note: 'lab values' },
  { input: 'Weight 82 kg, height 175 cm, BMI 26.8', note: 'measurements' },
  { input: 'Infusion at 1000 ml over 4 hours, then 500 ml', note: 'volumes' },
  { input: 'Your appointment is on 12/08/2026 at 14:30', note: 'date and time' },
  { input: 'Reference 0803456789012 for your prescription', note: 'reference number, allowlisted' },
  { input: 'NHIS 12345678901 is on file', note: 'insurance id, allowlisted' },
  { input: 'Give 2000 iu vitamin D weekly', note: 'four-digit dose with unit' },
  { input: 'Count to one two three and breathe out', note: 'short digit-word run' },
  { input: 'Heart rate ranged 60 to 100 bpm across the night', note: 'range with unit' },
  { input: 'I felt better after the first two days, thanks', note: 'plain prose' },
  { input: 'Total is 1,500,000 naira for the full package', note: 'comma-grouped money' },
];

function run(): number {
  let failures = 0;

  for (const { input, note } of MUST_CATCH) {
    const { text, redacted } = redactContactInfo(input);
    const ok = redacted && text.includes(REDACTION_PLACEHOLDER);
    if (!ok) {
      failures += 1;
      console.error(`MISS   (${note})\n       in:  ${input}\n       out: ${text}`);
    }
  }

  for (const { input, note } of MUST_NOT_CATCH) {
    const { text, redacted } = redactContactInfo(input);
    if (redacted) {
      failures += 1;
      console.error(`FALSE POSITIVE (${note})\n       in:  ${input}\n       out: ${text}`);
    }
  }

  const total = MUST_CATCH.length + MUST_NOT_CATCH.length;
  console.log(
    failures === 0
      ? `contactFilter: ${total}/${total} cases pass (${MUST_CATCH.length} catch, ${MUST_NOT_CATCH.length} preserve)`
      : `contactFilter: ${failures} of ${total} cases FAILED`,
  );
  return failures === 0 ? 0 : 1;
}

process.exit(run());
