/**
 * @file PayPal API helpers used throughout the checkout flow. The checkout
 * router ({@link ../routes/checkout.ts}) calls these utilities to create and
 * capture orders, while the webhook pipeline ({@link ../routes/paypal-webhook-handler.ts}
 * and {@link ../routes/webhooks-paypal.ts}) relies on the signature verification
 * helper. Configuration is provided by {@link ../config/payments.ts}.
 */

import { IncomingHttpHeaders } from 'http';
import { getPayPalApiBase, getPayPalCredentials } from '../config/payments';

type PayPalAccess = { apiBase: string; accessToken: string };

type PayPalAccessCache = PayPalAccess & { expiresAt: number };

// Cache the OAuth token to reduce webhook verification overhead and improve throughput.
let cachedPayPalAccess: PayPalAccessCache | null = null;
let refreshPromise: Promise<PayPalAccess> | null = null;

/**
 * Exchanges the configured client credentials for an OAuth access token. Used
 * internally prior to each API call.
 */
async function getPayPalAccessToken(): Promise<PayPalAccess> {
  const bufferMs = 60_000;
  const now = Date.now();
  if (cachedPayPalAccess && cachedPayPalAccess.expiresAt - bufferMs > now) {
    return cachedPayPalAccess;
  }
  if (refreshPromise) {
    return refreshPromise;
  }

  const { clientId, clientSecret } = getPayPalCredentials();
  if (!clientId || !clientSecret) {
    throw new Error('Missing PayPal credentials');
  }
  const auth = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
  const apiBase = getPayPalApiBase();

  refreshPromise = (async () => {
    const tokenRes = await fetch(`${apiBase}/v1/oauth2/token`, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${auth}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json'
      },
      body: 'grant_type=client_credentials'
    });
    const tokenBody = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenBody.access_token) {
      const message = tokenBody.error_description || tokenBody.message || 'Unable to obtain PayPal access token';
      throw new Error(message);
    }
    const expiresInSeconds = typeof tokenBody.expires_in === 'number' ? tokenBody.expires_in : 300;
    const expiresAt = Date.now() + expiresInSeconds * 1000;
    cachedPayPalAccess = { apiBase, accessToken: tokenBody.access_token as string, expiresAt };
    return cachedPayPalAccess;
  })();

  try {
    return await refreshPromise;
  } finally {
    refreshPromise = null;
  }
}

/**
 * Creates a PayPal order for the given amount and currency, returning the API
 * response so checkout handlers can surface approval links to clients.
 */
export async function createPayPalOrder(totalCents: number, currencyCode: string, orderId: string) {
  const { apiBase, accessToken } = await getPayPalAccessToken();
  const orderRes = await fetch(`${apiBase}/v2/checkout/orders`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'PayPal-Request-Id': `pp-create:${orderId}`
    },
    body: JSON.stringify({
      intent: 'CAPTURE',
      purchase_units: [
        { amount: { currency_code: currencyCode, value: (totalCents / 100).toFixed(2) } }
      ]
    })
  });
  const orderBody = await orderRes.json().catch(() => ({}));
  if (!orderRes.ok) {
    const message = orderBody.message || orderBody.details?.[0]?.issue || 'Failed to create PayPal order';
    throw new Error(message);
  }
  return orderBody;
}

/**
 * Captures a previously created PayPal order and returns the resulting
 * transaction payload so routes can inspect settlement status.
 */
export async function capturePayPalOrder(paypalOrderId: string) {
  const { apiBase, accessToken } = await getPayPalAccessToken();
  const captureRes = await fetch(`${apiBase}/v2/checkout/orders/${paypalOrderId}/capture`, {
    method: 'POST',
    headers: {
      Accept: 'application/json',
      'Content-Type': 'application/json',
      Authorization: `Bearer ${accessToken}`,
      'PayPal-Request-Id': `pp-capture:${paypalOrderId}`
    }
  });
  const captureBody = await captureRes.json().catch(() => ({}));
  if (!captureRes.ok) {
    const message = captureBody.message || captureBody.details?.[0]?.issue || 'Failed to capture PayPal order';
    throw new Error(message);
  }
  return captureBody;
}

/**
 * Verifies that a webhook request originated from PayPal by calling the
 * official verification endpoint. Used by {@link ../routes/paypal-webhook-handler.ts}.
 */
export async function verifyPayPalWebhookSignature(headers: IncomingHttpHeaders, eventBody: unknown) {
  const transmissionId = headers['paypal-transmission-id'];
  const timestamp = headers['paypal-transmission-time'];
  const signature = headers['paypal-transmission-sig'];
  const certUrl = headers['paypal-cert-url'];
  const authAlgo = headers['paypal-auth-algo'];
  const webhookId = process.env.PAYPAL_WEBHOOK_ID;

  if (
    typeof transmissionId !== 'string' ||
    typeof timestamp !== 'string' ||
    typeof signature !== 'string' ||
    typeof certUrl !== 'string' ||
    typeof authAlgo !== 'string'
  ) {
    throw new Error('Missing PayPal webhook headers');
  }
  if (!webhookId) {
    throw new Error('Missing PayPal webhook ID');
  }

  const { apiBase, accessToken } = await getPayPalAccessToken();
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 5_000);
  let verifyRes: Response;
  try {
    verifyRes = await fetch(`${apiBase}/v1/notifications/verify-webhook-signature`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${accessToken}` },
      body: JSON.stringify({
        auth_algo: authAlgo,
        cert_url: certUrl,
        transmission_id: transmissionId,
        transmission_sig: signature,
        transmission_time: timestamp,
        webhook_id: webhookId,
        webhook_event: eventBody
      }),
      signal: controller.signal
    });
  } catch (error) {
    if (error instanceof Error && error.name === 'AbortError') {
      throw new Error('PayPal verification timed out');
    }
    throw error;
  } finally {
    clearTimeout(timeoutId);
  }
  const verifyBody = await verifyRes.json().catch(() => ({}));
  if (!verifyRes.ok) {
    const message = verifyBody.message || 'Failed to verify PayPal webhook signature';
    throw new Error(message);
  }
  return verifyBody.verification_status === 'SUCCESS';
}
