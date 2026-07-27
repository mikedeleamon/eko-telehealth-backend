/**
 * Flutterwave Transfers — moving money OUT to a provider's Nigerian bank
 * account. The charge side lives in flutterwave.ts; this is the payout side.
 *
 * Requires the same FLUTTERWAVE_SECRET_KEY, but note that Transfers is a
 * separately-permissioned product: a key that can take payments cannot
 * necessarily send them. If transfers 403 with the key working elsewhere,
 * payouts need enabling on the Flutterwave account (and the settlement
 * balance needs funding) — that is an account setting, not a code change.
 */
import { configured, env } from '../../config/env';
import { HttpError, ServiceNotConfiguredError } from '../../lib/errors';

const BASE = 'https://api.flutterwave.com/v3';

function authHeaders() {
  if (!configured.flutterwave()) {
    throw new ServiceNotConfiguredError('Flutterwave (set FLUTTERWAVE_SECRET_KEY)');
  }
  return {
    Authorization: `Bearer ${env.flutterwave.secretKey}`,
    'Content-Type': 'application/json',
  };
}

export interface Bank {
  code: string;
  name: string;
}

/**
 * GET /banks/NG — the bank list the provider picks from when saving a payout
 * destination. `code` is what a transfer's `account_bank` expects.
 */
export async function listNigerianBanks(): Promise<Bank[]> {
  const res = await fetch(`${BASE}/banks/NG`, { headers: authHeaders() });
  const data = (await res.json()) as { status?: string; message?: string; data?: { code: string; name: string }[] };
  if (!res.ok || data.status !== 'success' || !data.data) {
    throw new HttpError(502, data.message ?? 'Could not load bank list', data);
  }
  return data.data.map((b) => ({ code: b.code, name: b.name }));
}

/**
 * POST /accounts/resolve — confirm an account number belongs to the name the
 * provider claims, BEFORE any money moves. A Nigerian NUBAN typo usually
 * still resolves to a real (someone else's) account, so skipping this is how
 * you pay a stranger irreversibly.
 */
export async function resolveBankAccount(args: { accountNumber: string; bankCode: string }): Promise<{ accountName: string }> {
  const res = await fetch(`${BASE}/accounts/resolve`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({ account_number: args.accountNumber, account_bank: args.bankCode }),
  });
  const data = (await res.json()) as { status?: string; message?: string; data?: { account_name?: string } };
  if (!res.ok || data.status !== 'success' || !data.data?.account_name) {
    throw new HttpError(400, data.message ?? 'Could not verify that account number.', data);
  }
  return { accountName: data.data.account_name };
}

/**
 * POST /transfers — send NGN to a bank account.
 *
 * `reference` is our own payout reference and doubles as the idempotency
 * key: Flutterwave rejects a duplicate reference, which is what makes a
 * retry of an ambiguous request safe rather than a second payment.
 *
 * Returns 'processing' — a transfer is asynchronous. Final state arrives on
 * the transfer.completed webhook; never treat this response as settlement.
 */
export async function sendFlutterwaveTransfer(args: {
  reference: string;
  amount: number;
  bankCode: string;
  accountNumber: string;
  narration: string;
}): Promise<{ providerReference: string }> {
  const res = await fetch(`${BASE}/transfers`, {
    method: 'POST',
    headers: authHeaders(),
    body: JSON.stringify({
      account_bank: args.bankCode,
      account_number: args.accountNumber,
      amount: args.amount,
      currency: 'NGN',
      debit_currency: 'NGN',
      narration: args.narration,
      reference: args.reference,
    }),
  });
  const data = (await res.json()) as { status?: string; message?: string; data?: { id?: number | string } };
  if (!res.ok || data.status !== 'success' || data.data?.id == null) {
    throw new HttpError(502, data.message ?? 'Flutterwave transfer was not accepted', data);
  }
  return { providerReference: String(data.data.id) };
}
