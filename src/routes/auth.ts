import { Router } from 'express';
import { and, desc, eq, gte } from 'drizzle-orm';
import { z } from 'zod';
import { env } from '../config/env';
import { getDb } from '../db/client';
import { doctors, pendingSignups, users, verificationCodes, type UserRow } from '../db/schema';
import { HttpError } from '../lib/errors';
import { asyncHandler } from '../lib/http';
import { signLoginChallenge, signSession, verifyLoginChallenge } from '../lib/jwt';
import { hashPassword, verifyPassword } from '../lib/password';
import { requireAuth } from '../middleware/auth';
import { sendEmail } from '../services/email';
import { normalizeMsisdn, sendSms } from '../services/sms';

const router = Router();
// 'Provider' is the generic bucket for every non-Doctor provider type — see
// db/schema.ts's users.accountType doc comment.
const accountTypeSchema = z.enum(['Patient', 'Doctor', 'Provider']);
const channelSchema = z.enum(['email', 'sms']);

/** Wrong guesses allowed against a destination before its codes are burned. */
const MAX_CODE_ATTEMPTS = 5;
/** Codes a single destination may be sent inside CODE_WINDOW_MS. */
const MAX_CODES_PER_WINDOW = 5;
const CODE_WINDOW_MS = 15 * 60 * 1000;

/**
 * One canonical form per channel: phones become MSISDNs (matching users.phone),
 * emails lowercase. Codes are stored under this value, so issuing and checking
 * must both route through it or a code becomes unfindable.
 */
function normalizeDestination(destination: string, channel: 'email' | 'sms'): string {
  return channel === 'sms' ? normalizeMsisdn(destination) : destination.toLowerCase();
}

/** Build a client-facing URL from an R2 key, same convention as govIdUrl below. */
function avatarUrl(key: string | null): string | null {
  if (!key) return null;
  const base = env.r2.publicBaseUrl;
  return base ? `${base.replace(/\/$/, '')}/${key}` : key;
}

/** The client-facing User object — one shape for every response that returns it. */
function toUserJson(user: UserRow) {
  return {
    id: user.id,
    firstName: user.firstName,
    lastName: user.lastName,
    email: user.email,
    phone: user.phone,
    accountType: user.accountType,
    spokenLanguages: user.spokenLanguages,
    preferredCurrency: user.preferredCurrency,
    twoFactorEnabled: user.twoFactorEnabled,
    avatar: avatarUrl(user.avatar),
    dateOfBirth: user.dateOfBirth,
    address: user.address,
    eyeColor: user.eyeColor,
    hairColor: user.hairColor,
  };
}

/** Shape the { user, accessToken, refreshToken } payload both clients expect. */
function sessionResponse(user: UserRow) {
  const { accessToken, refreshToken } = signSession({ id: user.id, accountType: user.accountType, email: user.email });
  return { user: toUserJson(user), accessToken, refreshToken };
}

/** POST /auth/login */
router.post(
  '/login',
  asyncHandler(async (req, res) => {
    const { email, password, accountType } = z
      // accountType is optional and legacy: the account's type is resolved from
      // the stored account, not chosen at sign-in. When supplied it's still
      // enforced (older callers), but neither client sends it anymore.
      .object({ email: z.string().email(), password: z.string().min(1), accountType: accountTypeSchema.optional() })
      .parse(req.body);

    const db = getDb();
    const [user] = await db.select().from(users).where(eq(users.email, email.toLowerCase()));
    if (!user || !(await verifyPassword(password, user.passwordHash))) {
      throw new HttpError(401, 'Invalid email or password');
    }
    if (user.status === 'suspended') throw new HttpError(403, 'This account has been suspended.');
    // When an account type is supplied it must match (Admins may sign in through either client).
    if (accountType && user.accountType !== accountType && user.accountType !== 'Admin') {
      throw new HttpError(403, `This account is not registered as a ${accountType}.`);
    }

    if (user.twoFactorEnabled) {
      await issueCode(user.email, 'email');
      res.json({ twoFactorRequired: true, challenge: signLoginChallenge(user.id) });
      return;
    }

    res.json(sessionResponse(user));
  }),
);

/**
 * POST /auth/login/verify-2fa — the second step when /auth/login returned
 * twoFactorRequired. The challenge proves the password was already checked,
 * so this only needs the emailed code to complete the session.
 */
router.post(
  '/login/verify-2fa',
  asyncHandler(async (req, res) => {
    const { challenge, code } = z.object({ challenge: z.string().min(1), code: z.string().min(4) }).parse(req.body);

    let userId: string;
    try {
      userId = verifyLoginChallenge(challenge).sub;
    } catch {
      throw new HttpError(401, 'This code has expired. Please sign in again.');
    }

    const db = getDb();
    const [user] = await db.select().from(users).where(eq(users.id, userId));
    if (!user) throw new HttpError(401, 'This code has expired. Please sign in again.');
    if (user.status === 'suspended') throw new HttpError(403, 'This account has been suspended.');

    const dest = user.email.toLowerCase();
    await checkCode(dest, 'email', code);
    // checkCode() deliberately leaves a matched code alive for /auth/verify
    // (password reset re-checks the same code later) — login has no such
    // follow-up, so burn it here or it stays replayable for the rest of its
    // window.
    await db.delete(verificationCodes).where(eq(verificationCodes.destination, dest));
    res.json(sessionResponse(user));
  }),
);

/** POST /auth/signup */
router.post(
  '/signup',
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        firstName: z.string().min(1),
        lastName: z.string().min(1),
        email: z.string().email(),
        password: z.string().min(6),
        accountType: accountTypeSchema,
        // Optional so seeded/admin accounts (which have none) stay valid; the
        // mobile signup form always sends one. Without it, SMS reset can't
        // resolve the account and the user must reset by email.
        phone: z.string().min(7).optional(),
      })
      .parse(req.body);

    const db = getDb();
    const email = input.email.toLowerCase();
    const phone = input.phone ? normalizeMsisdn(input.phone) : null;

    // Every users row is a verified account, so any hit is a genuine conflict.
    // Nothing here ever writes to `users` — an unverified signup must not be
    // able to touch, let alone overwrite, a real account.
    const [existing] = await db.select().from(users).where(eq(users.email, email));
    if (existing) throw new HttpError(409, 'An account with this email already exists.');
    if (phone) {
      // Checked here as well as by the unique index, so the caller gets a
      // useful message instead of a raw constraint violation.
      const [taken] = await db.select().from(users).where(eq(users.phone, phone));
      if (taken) throw new HttpError(409, 'An account with this phone number already exists.');
    }

    const values = {
      firstName: input.firstName,
      lastName: input.lastName,
      email,
      phone,
      passwordHash: await hashPassword(input.password),
      accountType: input.accountType,
    };

    // Re-submitting replaces the pending row, so going back to fix a field and
    // saving again resumes the signup instead of colliding with it.
    await db
      .insert(pendingSignups)
      .values(values)
      .onConflictDoUpdate({ target: pendingSignups.email, set: { ...values, createdAt: new Date() } });

    // No session: the caller is not an account holder until they verify.
    res.status(201).json({ ok: true });
  }),
);

/** Generate a 6-digit code, store it, and deliver it over the given channel. */
async function issueCode(destination: string, channel: 'email' | 'sms'): Promise<void> {
  const db = getDb();
  const dest = normalizeDestination(destination, channel);

  // Throttle per destination. This caps OTP spam and Termii spend (each SMS
  // costs real money), and together with MAX_CODE_ATTEMPTS bounds an attacker
  // to MAX_CODES_PER_WINDOW * MAX_CODE_ATTEMPTS guesses per window.
  const recent = await db
    .select()
    .from(verificationCodes)
    .where(
      and(
        eq(verificationCodes.destination, dest),
        gte(verificationCodes.createdAt, new Date(Date.now() - CODE_WINDOW_MS)),
      ),
    );
  if (recent.length >= MAX_CODES_PER_WINDOW) {
    throw new HttpError(429, 'Too many codes requested. Please wait a few minutes and try again.');
  }

  const code = String(Math.floor(100000 + Math.random() * 900000));
  await db.insert(verificationCodes).values({
    destination: dest,
    channel,
    code,
    expiresAt: new Date(Date.now() + CODE_WINDOW_MS),
  });
  const text = `Your Eko Telehealth verification code is ${code}. It expires in 15 minutes.`;
  if (channel === 'sms') {
    await sendSms(dest, text);
  } else {
    await sendEmail(dest, 'Your Eko Telehealth verification code', `<p>${text}</p>`);
  }
}

/**
 * Check a submitted code against the live codes for a destination, charging
 * failed guesses. Returns the matching row; throws 400 for a bad code and 429
 * once MAX_CODE_ATTEMPTS is spent (burning the codes, forcing a new request).
 */
async function checkCode(destination: string, channel: 'email' | 'sms', code: string) {
  const db = getDb();
  const live = await db
    .select()
    .from(verificationCodes)
    .where(
      and(
        eq(verificationCodes.destination, destination),
        eq(verificationCodes.channel, channel),
        gte(verificationCodes.expiresAt, new Date()),
      ),
    )
    .orderBy(desc(verificationCodes.createdAt));

  const match = live.find((row) => row.code === code);
  if (match) return match;

  if (live.length) {
    // Charge the guess against the destination rather than a single row, so
    // requesting a fresh code can't hand back a clean slate of attempts.
    const attempts = Math.max(...live.map((row) => row.attempts)) + 1;
    if (attempts >= MAX_CODE_ATTEMPTS) {
      await db.delete(verificationCodes).where(eq(verificationCodes.destination, destination));
      throw new HttpError(429, 'Too many incorrect attempts. Request a new code.');
    }
    await db
      .update(verificationCodes)
      .set({ attempts })
      .where(eq(verificationCodes.destination, destination));
  }
  throw new HttpError(400, 'Invalid or expired code');
}

/** POST /auth/forgot-password — always 200 so we never leak which emails exist. */
router.post(
  '/forgot-password',
  asyncHandler(async (req, res) => {
    const { email } = z.object({ email: z.string().email() }).parse(req.body);
    await issueCode(email, 'email');
    res.json({ ok: true });
  }),
);

/**
 * POST /auth/send-code — send an email or SMS verification code. Used by the
 * mobile phone-verification / password-reset flows. Always 200 (never reveals
 * whether the destination is registered).
 */
router.post(
  '/send-code',
  asyncHandler(async (req, res) => {
    const { channel, destination } = z
      .object({ channel: z.enum(['email', 'sms']), destination: z.string().min(1) })
      .parse(req.body);
    await issueCode(destination, channel);
    res.json({ ok: true });
  }),
);

/**
 * POST /auth/verify — email / SMS OTP check.
 *
 * A UI gate (it grants nothing on its own — /auth/reset-password re-checks the
 * code), but still bound to its destination: it previously matched ANY live
 * code for the channel, so a code issued to one address verified another.
 * Deliberately does NOT consume the code — the reset step still needs it.
 */
router.post(
  '/verify',
  asyncHandler(async (req, res) => {
    const { channel, destination, code } = z
      .object({ channel: channelSchema, destination: z.string().min(1), code: z.string().min(4) })
      .parse(req.body);
    const dest = normalizeDestination(destination, channel);
    await checkCode(dest, channel, code);
    if (channel === 'email') await promotePendingSignup(dest);
    if (channel === 'sms') await markPhoneVerified(dest);
    res.json({ ok: true });
  }),
);

/**
 * Turn a verified pending signup into a real account. This is the only place a
 * user row is created, which is what guarantees an account always has a
 * verified email behind it.
 *
 * A no-op when there's no pending row: /auth/verify also serves the password
 * reset flow, where the account already exists.
 */
async function promotePendingSignup(email: string): Promise<void> {
  const db = getDb();
  const [pending] = await db.select().from(pendingSignups).where(eq(pendingSignups.email, email));
  if (!pending) return;

  const [already] = await db.select().from(users).where(eq(users.email, email));
  if (already) {
    // Someone completed this signup already (e.g. a double-submitted code).
    await db.delete(pendingSignups).where(eq(pendingSignups.email, email));
    return;
  }

  // Re-check the phone: it was free at signup but may have been claimed by an
  // account that verified in the meantime, and users.phone is unique.
  let phone = pending.phone;
  if (phone) {
    const [taken] = await db.select().from(users).where(eq(users.phone, phone));
    // Drop it rather than fail the verification — the account is still valid,
    // it just loses SMS reset until a phone is set from the profile screen.
    if (taken) phone = null;
  }

  await db.insert(users).values({
    firstName: pending.firstName,
    lastName: pending.lastName,
    email: pending.email,
    phone,
    passwordHash: pending.passwordHash,
    accountType: pending.accountType,
    emailVerified: true,
    // Nothing to verify if there's no phone on file (dropped above, or never
    // sent); otherwise start unverified — the mobile signup flow chains
    // straight into a phone-verify step right after this, see markPhoneVerified.
    phoneVerified: !phone,
  });
  await db.delete(pendingSignups).where(eq(pendingSignups.email, email));
}

/**
 * Marks the account at `phone` as phone-verified. Deliberately general (not
 * signup-specific) — the same POST /auth/verify (sms channel) call site also
 * covers a future phone-number-change flow correctly, since re-verifying a
 * new number should re-mark it verified the same way.
 */
async function markPhoneVerified(phone: string): Promise<void> {
  const db = getDb();
  await db.update(users).set({ phoneVerified: true }).where(eq(users.phone, phone));
}

/**
 * POST /auth/reset-password — set a new password using a code from
 * /auth/forgot-password (email) or /auth/send-code (sms).
 *
 * Anonymous by necessity (the user can't sign in), so the delivered code IS the
 * proof of identity. That makes the destination binding load-bearing: the code
 * must have been issued to the very address/number being reset, or a code
 * minted for an attacker's own destination would reset anybody's account.
 */
router.post(
  '/reset-password',
  asyncHandler(async (req, res) => {
    const { channel, destination, code, newPassword } = z
      .object({
        channel: channelSchema,
        destination: z.string().min(1),
        code: z.string().min(4),
        // Matches the minimum enforced at signup.
        newPassword: z.string().min(6),
      })
      .parse(req.body);

    const db = getDb();
    const dest = normalizeDestination(destination, channel);

    await checkCode(dest, channel, code);

    const [user] = await db
      .select()
      .from(users)
      .where(channel === 'sms' ? eq(users.phone, dest) : eq(users.email, dest));
    // Same 400 as a bad code: /auth/forgot-password deliberately never reveals
    // whether a destination is registered, and this must not undo that.
    if (!user) throw new HttpError(400, 'Invalid or expired code');
    if (user.status === 'suspended') throw new HttpError(403, 'This account has been suspended.');

    await db
      .update(users)
      .set({ passwordHash: await hashPassword(newPassword) })
      .where(eq(users.id, user.id));

    // Burn every outstanding code for the destination, not just the one used,
    // so a second code from a repeated request can't replay the reset.
    await db.delete(verificationCodes).where(eq(verificationCodes.destination, dest));

    res.json({ ok: true });
  }),
);

/**
 * PATCH /auth/me — update the signed-in user's profile.
 *
 * Email is deliberately NOT updatable here: it's the login identifier and the
 * password-reset destination, so changing it must go through a verified-email
 * flow, not a profile save.
 */
router.patch(
  '/me',
  requireAuth,
  asyncHandler(async (req, res) => {
    const input = z
      .object({
        firstName: z.string().min(1).optional(),
        lastName: z.string().min(1).optional(),
        phone: z.string().min(7).optional(),
        // Who this account holder can communicate with (task 2.5) — distinct
        // from the app's own display language (i18n). An empty array clears
        // it, so this is checked against `undefined`, not truthiness.
        spokenLanguages: z.array(z.string()).optional(),
        // Display currency (task 2.4) — never changes what's actually
        // charged, only what fees are shown converted to while browsing.
        preferredCurrency: z.string().optional(),
        // Login 2FA opt-in — the code always goes to this account's already-
        // verified email, so toggling it on needs no extra proof step.
        twoFactorEnabled: z.boolean().optional(),
        // R2 object key from POST /uploads/presign {kind:'avatar'} — the
        // client uploads the bytes straight to R2 and only sends us the key.
        avatar: z.string().min(1).optional(),
        // About Me (client feedback, Dec 2026). An empty string clears the
        // field, so these are checked against `undefined`, not truthiness.
        dateOfBirth: z
          .string()
          .regex(/^(\d{2}-\d{2}-\d{4})?$/, 'Date of birth must be DD-MM-YYYY')
          .optional(),
        address: z.string().max(300).optional(),
        eyeColor: z.string().max(40).optional(),
        hairColor: z.string().max(40).optional(),
        // Providers only: the specialty shown on their public profile
        // (client feedback, Dec 2026). Lives on the doctors row, not users.
        specialty: z.string().trim().min(2).max(80).optional(),
      })
      .parse(req.body);

    const db = getDb();
    const updates: Partial<{
      firstName: string;
      lastName: string;
      phone: string;
      spokenLanguages: string[];
      preferredCurrency: string;
      twoFactorEnabled: boolean;
      avatar: string;
      dateOfBirth: string | null;
      address: string | null;
      eyeColor: string | null;
      hairColor: string | null;
    }> = {};
    if (input.firstName) updates.firstName = input.firstName;
    if (input.lastName) updates.lastName = input.lastName;
    if (input.phone) {
      const phone = normalizeMsisdn(input.phone);
      const [taken] = await db.select().from(users).where(eq(users.phone, phone));
      if (taken && taken.id !== req.user!.id) {
        throw new HttpError(409, 'An account with this phone number already exists.');
      }
      updates.phone = phone;
    }
    if (input.spokenLanguages !== undefined) updates.spokenLanguages = input.spokenLanguages;
    if (input.preferredCurrency) updates.preferredCurrency = input.preferredCurrency;
    if (input.twoFactorEnabled !== undefined) updates.twoFactorEnabled = input.twoFactorEnabled;
    if (input.avatar) updates.avatar = input.avatar;
    for (const key of ['dateOfBirth', 'address', 'eyeColor', 'hairColor'] as const) {
      const value = input[key];
      if (value !== undefined) updates[key] = value.trim() || null;
    }
    const isProvider = req.user!.accountType === 'Doctor' || req.user!.accountType === 'Provider';
    if (input.specialty !== undefined && !isProvider) throw new HttpError(403, 'Only providers have a specialty.');
    if (!Object.keys(updates).length && input.specialty === undefined) throw new HttpError(400, 'Nothing to update.');

    const [user] = Object.keys(updates).length
      ? await db.update(users).set(updates).where(eq(users.id, req.user!.id)).returning()
      : await db.select().from(users).where(eq(users.id, req.user!.id));
    if (!user) throw new HttpError(401, 'Session expired or invalid');

    // A provider's specialty and spoken languages are what patients search
    // and filter on, and those read the doctors row, so keep it in step.
    if (isProvider && (input.specialty !== undefined || input.spokenLanguages !== undefined)) {
      await db
        .update(doctors)
        .set({
          ...(input.specialty !== undefined ? { specialty: input.specialty } : {}),
          ...(input.spokenLanguages !== undefined ? { spokenLanguages: input.spokenLanguages } : {}),
        })
        .where(eq(doctors.userId, user.id));
    }

    // A Doctor/Provider's public search-facing photo lives on `doctors.avatar`
    // (that's the column every browsing screen actually reads) — keep it in
    // sync here rather than adding a second, separate provider-photo upload.
    if (input.avatar && (user.accountType === 'Doctor' || user.accountType === 'Provider')) {
      await db.update(doctors).set({ avatar: avatarUrl(user.avatar) }).where(eq(doctors.userId, user.id));
    }

    res.json(toUserJson(user));
  }),
);

/**
 * POST /auth/change-password — password change for a signed-in user.
 *
 * Requires the current password: an access token alone must not be enough to
 * lock the owner out of their own account.
 */
router.post(
  '/change-password',
  requireAuth,
  asyncHandler(async (req, res) => {
    const { currentPassword, newPassword } = z
      .object({ currentPassword: z.string().min(1), newPassword: z.string().min(6) })
      .parse(req.body);

    const db = getDb();
    const [user] = await db.select().from(users).where(eq(users.id, req.user!.id));
    if (!user) throw new HttpError(401, 'Session expired or invalid');
    if (!(await verifyPassword(currentPassword, user.passwordHash))) {
      throw new HttpError(400, 'Your current password is incorrect.');
    }

    await db
      .update(users)
      .set({ passwordHash: await hashPassword(newPassword) })
      .where(eq(users.id, user.id));

    res.json({ ok: true });
  }),
);

export default router;
