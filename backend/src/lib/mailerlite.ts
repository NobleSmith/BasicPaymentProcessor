/**
 * @file Low-level MailerLite client utilities. These helpers are consumed by
 * {@link ./mailer.ts} to subscribe buyers after successful payments and by the
 * MailerLite webhook route {@link ../routes/webhooks-mailerlite.ts} for
 * signature verification.
 */

import crypto from 'crypto';

type SubscribeBuyerResult = { id: string | null; status: string | null };

const MAILERLITE_API_BASE = 'https://api.mailerlite.com/api/v2';

/**
 * Calls the MailerLite subscribers API to ensure a buyer is assigned to the
 * requested groups, returning the subscriber identifier and status when
 * successful.
 */
export async function subscribeBuyer(
  email: string,
  firstName: string,
  lastName: string,
  groups: string[]
): Promise<SubscribeBuyerResult | null> {
  const apiKey = process.env.MAILERLITE_API_KEY;
  if (!apiKey || groups.length === 0) {
    return null;
  }

  const headers = {
    'Content-Type': 'application/json',
    'X-MailerLite-ApiKey': apiKey
  } as const;
  const name = [firstName, lastName].filter(Boolean).join(' ').trim();
  const payload = {
    email,
    name: name || undefined,
    groups
  };

  const response = await fetch(`${MAILERLITE_API_BASE}/subscribers`, {
    method: 'POST',
    headers,
    body: JSON.stringify(payload)
  });
  const body = await response.json().catch(() => ({}));

  if (!response.ok) {
    if (response.status === 409 || response.status === 422) {
      const existingRes = await fetch(`${MAILERLITE_API_BASE}/subscribers/${encodeURIComponent(email)}`, {
        method: 'GET',
        headers
      });
      const existingBody = await existingRes.json().catch(() => ({}));
      if (existingRes.ok) {
        return {
          id: typeof existingBody.id === 'string' ? existingBody.id : null,
          status:
            typeof existingBody.status === 'string'
              ? existingBody.status
              : typeof existingBody.state === 'string'
              ? existingBody.state
              : null
        };
      }
    }
    throw new Error(body?.message || body?.error?.message || 'Failed to subscribe buyer to MailerLite');
  }

  return {
    id: typeof body.id === 'string' ? body.id : null,
    status:
      typeof body.status === 'string'
        ? body.status
        : typeof body.state === 'string'
        ? body.state
        : null
  };
}

/**
 * Validates the webhook signature supplied by MailerLite so that
 * {@link ../routes/webhooks-mailerlite.ts} can reject tampered requests.
 */
export function verifyMailerLiteSignature(
  rawBody: Buffer | string,
  signatureHeader: string | undefined,
  secret: string | undefined
): boolean {
  if (!secret || !signatureHeader) {
    return false;
  }

  const bodyBuffer =
    typeof rawBody === 'string'
      ? Buffer.from(rawBody, 'utf8')
      : Buffer.isBuffer(rawBody)
      ? rawBody
      : Buffer.from('');

  const expected = `sha256=${crypto.createHmac('sha256', secret).update(bodyBuffer).digest('hex')}`;
  const received = signatureHeader.trim();

  if (expected.length !== received.length) {
    return false;
  }

  return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(received));
}
