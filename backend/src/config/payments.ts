/**
 * @file Centralized payment configuration helpers. These utilities expose
 * Stripe and PayPal credentials to the checkout router and webhook handlers in
 * {@link ../routes/checkout.ts}, {@link ../routes/webhooks-stripe.ts}, and
 * {@link ../lib/paypal.ts}, allowing runtime environment variables to control
 * which gateways and secrets are used.
 */

/**
 * Indicates whether the application should use sandbox credentials. The flag
 * is read by the checkout router and Stripe/PayPal webhook handlers to select
 * the appropriate API keys for outgoing requests.
 */
export let testMode = true;
/**
 * Set `testMode` to `true` to run the backend with Stripe and PayPal sandbox
 * credentials. The `TEST_MODE` environment variable will override this value
 * when present so deployments can switch modes without code edits.
 */
if (process.env.TEST_MODE !== undefined) {
  testMode = process.env.TEST_MODE === 'true';
}

/**
 * Resolves the Stripe secret or test secret from the environment. Used by
 * {@link getStripeSecretKey} so higher level helpers can stay agnostic to the
 * environment variable names.
 */
function getStripeEnvKey(name: 'STRIPE_SECRET_KEY' | 'STRIPE_TEST_SECRET_KEY') {
  return process.env[name] || '';
}

/**
 * Returns the Stripe secret key for the active mode. Consumed by
 * {@link ../routes/checkout.ts} and {@link ../routes/webhooks-stripe.ts} when
 * initializing the Stripe SDK.
 */
export function getStripeSecretKey(): string {
  return testMode ? getStripeEnvKey('STRIPE_TEST_SECRET_KEY') : getStripeEnvKey('STRIPE_SECRET_KEY');
}

/**
 * Supplies the webhook signing secret so {@link ../routes/webhooks-stripe.ts}
 * can verify incoming Stripe events.
 */
export function getStripeWebhookSecret(): string {
  return testMode
    ? process.env.STRIPE_TEST_WEBHOOK_SECRET || ''
    : process.env.STRIPE_WEBHOOK_SECRET || '';
}

/**
 * Provides the PayPal API base URL for the selected mode, enabling
 * {@link ../lib/paypal.ts} to hit either sandbox or live endpoints.
 */
export function getPayPalApiBase(): string {
  return testMode ? 'https://api-m.sandbox.paypal.com' : 'https://api-m.paypal.com';
}

type PayPalCredentials = { clientId: string; clientSecret: string };

/**
 * Reads the PayPal client credentials from the environment so the helpers in
 * {@link ../lib/paypal.ts} and {@link ../routes/checkout.ts} can authenticate
 * API requests.
 */
export function getPayPalCredentials(): PayPalCredentials {
  if (testMode) {
    return {
      clientId: process.env.PAYPAL_TEST_CLIENT_ID || '',
      clientSecret: process.env.PAYPAL_TEST_CLIENT_SECRET || ''
    };
  }
  return {
    clientId: process.env.PAYPAL_CLIENT_ID || '',
    clientSecret: process.env.PAYPAL_CLIENT_SECRET || ''
  };
}

/**
 * Indicates whether PayPal payments and webhooks are configured. Defaults to
 * `false` unless PayPal credentials and webhook IDs are available, or the
 * `PAYPAL_ENABLED` environment variable is set explicitly.
 */
export function isPayPalEnabled(): boolean {
  if (process.env.PAYPAL_ENABLED !== undefined) {
    return process.env.PAYPAL_ENABLED === 'true';
  }
  const { clientId, clientSecret } = getPayPalCredentials();
  const webhookId = process.env.PAYPAL_WEBHOOK_ID || '';
  return Boolean(clientId && clientSecret && webhookId);
}

export const PAYPAL_ENABLED = isPayPalEnabled();

/**
 * Returns the publishable Stripe key for the active mode so front-end clients
 * can initialize Stripe.js without embedding secrets in static assets.
 */
export function getStripePublishableKey(): string {
  return testMode
    ? process.env.STRIPE_TEST_PUBLISHABLE_KEY || ''
    : process.env.STRIPE_PUBLISHABLE_KEY || '';
}

/**
 * Exposes the PayPal client ID for the selected environment. Static front-end
 * pages use this to display contextual messaging without leaking secrets.
 */
export function getPayPalClientId(): string {
  return getPayPalCredentials().clientId;
}
