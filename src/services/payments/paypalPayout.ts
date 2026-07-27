/**
 * PayPal Payouts — paying an international provider who has no Nigerian bank
 * account. The charge side lives in paypal.ts; this is the payout side.
 *
 * Uses the same PAYPAL_CLIENT_ID / PAYPAL_SECRET, but Payouts is a
 * separately-permissioned product: the app must have Payouts enabled in the
 * PayPal developer dashboard and the funding account must hold a balance. A
 * key that can capture orders cannot necessarily send payouts — that's an
 * account setting, not a code change.
 *
 * PayPal cannot settle NGN, so the NGN ledger amount is converted the same
 * way the charge side converts it (env.paypal.currency / ngnRate), keeping
 * one conversion convention across money in and money out.
 */
import { configured, env } from '../../config/env';
import { HttpError, ServiceNotConfiguredError } from '../../lib/errors';
import { paypalAccessToken, paypalBaseUrl } from './paypal';

/** NGN → the PayPal settlement currency, mirroring the charge-side convention. */
export function convertNgnForPaypal(amountNgn: number): { amount: number; currency: string } {
  const converted = amountNgn / env.paypal.ngnRate;
  return { amount: Math.round(converted * 100) / 100, currency: env.paypal.currency };
}

/**
 * POST /v1/payments/payouts — send a single-item payout batch.
 *
 * `reference` becomes sender_batch_id, which PayPal treats as an
 * idempotency key: replaying it returns the original batch instead of
 * paying twice. Returns 'processing' — the terminal state arrives on a
 * PAYMENT.PAYOUTS-ITEM.* webhook, so never read this as settlement.
 */
export async function sendPaypalPayout(args: {
  reference: string;
  amountNgn: number;
  recipientEmail: string;
  note: string;
}): Promise<{ providerReference: string; sentAmount: number; sentCurrency: string }> {
  if (!configured.paypal()) {
    throw new ServiceNotConfiguredError('PayPal (set PAYPAL_CLIENT_ID and PAYPAL_SECRET)');
  }
  const { amount, currency } = convertNgnForPaypal(args.amountNgn);
  const token = await paypalAccessToken();

  const res = await fetch(`${paypalBaseUrl()}/v1/payments/payouts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      sender_batch_header: {
        sender_batch_id: args.reference,
        email_subject: 'You have a payment from Eko Telehealth',
        email_message: args.note,
      },
      items: [
        {
          recipient_type: 'EMAIL',
          receiver: args.recipientEmail,
          amount: { value: amount.toFixed(2), currency },
          note: args.note,
          sender_item_id: args.reference,
        },
      ],
    }),
  });
  const data = (await res.json()) as {
    batch_header?: { payout_batch_id?: string };
    message?: string;
    name?: string;
  };
  if (!res.ok || !data.batch_header?.payout_batch_id) {
    throw new HttpError(502, data.message ?? data.name ?? 'PayPal payout was not accepted', data);
  }
  return {
    providerReference: data.batch_header.payout_batch_id,
    sentAmount: amount,
    sentCurrency: currency,
  };
}
