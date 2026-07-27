/**
 * Anti-disintermediation filter — strips contact details out of user-authored
 * text so patients and providers cannot trivially move a paid consultation off
 * the platform ("just WhatsApp me on 0803...").
 *
 * Two design decisions worth knowing before editing anything here:
 *
 * 1. We MASK, we do not reject. Bouncing a message tells the sender exactly
 *    which characters tripped the filter, which is free training for evasion.
 *    Masking is quieter and leaves the rest of the conversation intact.
 *
 * 2. False positives are clinical risk, false negatives are commercial risk —
 *    and they are not equally bad. Eating "take 2 tablets 3 times daily for
 *    10 days" is far worse than letting one phone number through. Every rule
 *    below is therefore deliberately under-tuned, and the must-NOT-catch half
 *    of contactFilter.cases.ts is the binding constraint on changes.
 *
 * This can never be airtight (someone will write "zero-eight-oh-three" as one
 * word, or send a photo of a business card). The goal is removing the casual
 * exchange that otherwise happens by default, not winning an arms race.
 */

/** What every match is replaced with. Same string in chat and in reviews. */
export const REDACTION_PLACEHOLDER = '[contact details removed]';

/**
 * TLDs we treat as evidence of "this is a web address / email domain". A short
 * list on purpose: a permissive one turns ordinary words into false matches.
 */
const TLD = '(?:com|net|org|ng|co|io|me|info|link|app)';

/**
 * Standard emails, plus the "domain-ish" tail of an obfuscated one. Runs before
 * the URL rules so an email's domain isn't half-eaten by the bare-domain rule.
 */
const EMAIL = new RegExp(String.raw`\b[\w.+-]+@[\w-]+(?:\.[\w-]+)*\.[a-z]{2,}\b`, 'gi');

/**
 * `name at gmail dot com`, `name (at) gmail (dot) com`, `name[at]gmail[dot]com`
 * — the first thing people try once they notice `@` disappears. Requires a real
 * TLD word at the end so ordinary prose ("meet at the dot") can't match.
 */
const OBFUSCATED_EMAIL = new RegExp(
  String.raw`\b[\w.+-]+\s*(?:@|\(at\)|\[at\]|\bat\b)\s*[\w-]+\s*(?:\(dot\)|\[dot\]|\bdot\b|\.)\s*${TLD}\b`,
  'gi',
);

/** WhatsApp specifically — the dominant off-platform destination in Nigeria. */
const WHATSAPP = new RegExp(
  String.raw`\b(?:(?:https?://)?(?:wa\.me|chat\.whatsapp\.com|api\.whatsapp\.com)/\S*|whatsapp(?:\s+me)?\s*(?:on|at|:)?\s*\+?[\d ().-]{7,})`,
  'gi',
);

/** Any explicit URL. */
const URL_WITH_SCHEME = /\bhttps?:\/\/\S+/gi;

/** `www.something.com` and bare `something.com`, without a scheme. */
const BARE_DOMAIN = new RegExp(String.raw`\b(?:www\.)?[a-z][a-z0-9-]{1,}\.${TLD}\b(?:/\S*)?`, 'gi');

/**
 * Spelled-out digits. Requires EIGHT consecutive digit-words: enough that a
 * partial phone number still trips it, far more than any sentence a clinician
 * would actually write ("one two three" stays untouched).
 */
const DIGIT_WORD = '(?:zero|one|two|three|four|five|six|seven|eight|nine|oh|nought|niner)';
const DIGIT_WORD_RUN = new RegExp(String.raw`\b${DIGIT_WORD}(?:[\s._-]+${DIGIT_WORD}){7,}\b`, 'gi');

/**
 * Phone CANDIDATES only — this regex is intentionally loose and every match is
 * then filtered by the guards in `isPhoneNumber`. Note the character class uses
 * a literal space rather than \s: \s includes newlines, which would let one
 * "number" span a dosage line and the line after it.
 */
const PHONE_CANDIDATE = /\+?\d[\d ().-]{7,}\d/g;

/**
 * Nigerian numbers are 11 digits local (0803 456 7890) and 13 international
 * (+234 803 456 7890). Ten is the floor because no dosage, vital sign, date, or
 * lab value in normal clinical text carries ten digits.
 */
const MIN_PHONE_DIGITS = 10;

/**
 * A unit immediately after the digits means it's a measurement, not a number
 * someone can dial. Checked against the text following the match.
 */
const TRAILING_UNIT =
  /^\s*(?:mg|mcg|ug|ml|cl|l|g|kg|lbs?|mmhg|mmol|mol|bpm|iu|units?|mm|cm|m|%|°|c\b|f\b|hrs?|hours?|mins?|days?|weeks?|months?|years?|tablets?|tabs?|caps?|capsules?|drops?|puffs?|doses?|times)\b/i;

/**
 * Long digit strings that are legitimately clinical or administrative — an NHIS
 * number, a prescription reference, an order id. Checked against the text
 * preceding the match.
 */
const LEADING_REFERENCE = /(?:\b(?:ref|reference|order|invoice|receipt|nhis|hmo|policy|rx|code|id|no)\b\W{0,3})$/i;

/** Separators that a phone number may legitimately end on but not include. */
const TRAILING_SEPARATORS = /[ ().-]+$/;

/**
 * Decide whether a PHONE_CANDIDATE match is really a phone number. This is
 * where the under-blocking bias lives: when in doubt, return false.
 */
function isPhoneNumber(match: string, before: string, after: string): boolean {
  const digits = match.replace(/\D/g, '');
  if (digits.length < MIN_PHONE_DIGITS) return false;
  // "120/80" and "1.5/2.5" style fractions: the slash isn't in the candidate
  // class, but a value sitting directly against one is still a measurement.
  if (/[/]\s*$/.test(before) || /^\s*[/]/.test(after)) return false;
  if (TRAILING_UNIT.test(after)) return false;
  if (LEADING_REFERENCE.test(before)) return false;
  return true;
}

/** Replace every PHONE_CANDIDATE that survives the guards. */
function redactPhones(input: string): string {
  return input.replace(PHONE_CANDIDATE, (match, offset: number) => {
    // Trim separators the loose class swallowed, so the guards see the real
    // boundary (e.g. "0803 456 7890 - " must not hide the unit behind a dash).
    const trimmed = match.replace(TRAILING_SEPARATORS, '');
    const trailing = match.slice(trimmed.length);
    const before = input.slice(Math.max(0, offset - 16), offset);
    const after = trailing + input.slice(offset + match.length, offset + match.length + 16);
    return isPhoneNumber(trimmed, before, after) ? REDACTION_PLACEHOLDER + trailing : match;
  });
}

export interface RedactionResult {
  /** The text safe to deliver/publish. Equal to the input when nothing matched. */
  text: string;
  /** True when at least one match was masked. */
  redacted: boolean;
}

/**
 * Mask contact details in a single piece of user-authored text.
 *
 * Order matters: emails resolve before URLs (so a domain isn't half-consumed),
 * and both resolve before the numeric rules. The placeholder itself contains no
 * digits or domain-shaped text, so later passes can't match what earlier passes
 * already wrote.
 */
export function redactContactInfo(input: string): RedactionResult {
  if (!input) return { text: input, redacted: false };

  let text = input;
  for (const pattern of [OBFUSCATED_EMAIL, EMAIL, WHATSAPP, URL_WITH_SCHEME, BARE_DOMAIN, DIGIT_WORD_RUN]) {
    // Fresh lastIndex each call — these are module-level /g regexes.
    pattern.lastIndex = 0;
    text = text.replace(pattern, REDACTION_PLACEHOLDER);
  }
  text = redactPhones(text);

  // Collapse runs of adjacent placeholders ("email + phone" reads as one thing).
  text = text.replace(
    new RegExp(String.raw`(?:${escapeRegExp(REDACTION_PLACEHOLDER)}[\s,;:/|-]*){2,}`, 'g'),
    REDACTION_PLACEHOLDER + ' ',
  );

  return { text: text.trim(), redacted: text.trim() !== input.trim() };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
