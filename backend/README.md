# Course Challenge Checkout Backend

Backend built with Express, Prisma, and SQLite implementing multi-rail checkout with Stripe and PayPal.

This repository is a **portfolio piece** showcasing production-minded checkout flows (idempotency, webhooks, and observability). I plan to **migrate from SQLite to Postgres** as I continue learning about production-ready systems and scalability.

> **AI acknowledgment:** The majority of the work on this project was created with the help of AI tools. I used AI for scaffolding, logic, iteration, and reviews while keeping final decisions, validation, and integration in my control. I cannot write code in JavaScript, TypeScript, HTML, or CSS beyond a begginers level, let alone at the level demonstrated in this build.

The checkout flow supports multiple products defined in `spec.json`.

## Architecture (written diagram)

```
Browser / Client
  ├─ POST /api/checkout/session        → validates request → DB write (buyer/order/items) → Stripe/PayPal init
  ├─ POST /api/checkout/payment-intent → validates request → DB write (buyer/order/items) → Stripe intent
  ├─ POST /api/checkout/stripe-checkout→ validates request → DB write (buyer/order/items) → Stripe session
  └─ POST /api/checkout/confirm        → fetches provider state → DB read-only status

Stripe / PayPal Webhooks
  ├─ POST /webhooks/stripe → signature verify → DB receipt + monotonic status update → notify MailerLite
  └─ POST /webhooks/paypal → signature verify → DB receipt + monotonic status update → notify MailerLite

MailerLite Webhooks
  └─ POST /webhooks/mailerlite → signature verify → DB marketing state update

SQLite (Prisma)
  └─ buyers / orders / items / webhook_events
```

## Setup

1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy environment template:
   ```bash
   cp .env.example .env
   ```
   Fill in the required keys (Stripe, PayPal, MailerLite). Provide both live and
   test credentials when available:
   - `STRIPE_SECRET_KEY` / `STRIPE_WEBHOOK_SECRET`
   - `STRIPE_PUBLISHABLE_KEY`
   - `STRIPE_TEST_SECRET_KEY` / `STRIPE_TEST_WEBHOOK_SECRET`
   - `STRIPE_TEST_PUBLISHABLE_KEY`
   - `PAYPAL_CLIENT_ID` / `PAYPAL_CLIENT_SECRET`
   - `PAYPAL_TEST_CLIENT_ID` / `PAYPAL_TEST_CLIENT_SECRET`
   - `PAYPAL_WEBHOOK_ID`
   - `ALLOWED_ORIGINS` (comma-separated list of front-end origins permitted to call the API; required)
   - Optionally set `TEST_MODE=true` to switch modes without changing code.
3. After setting `DATABASE_URL`, run a local schema sync:
   ```bash
   npx prisma migrate dev
   # or: npx prisma db push
   ```

## Running

```bash
npm run dev
```

The server listens on `http://localhost:3000`.

## API

### GET /api/checkout/config
Returns public checkout metadata (product catalog, pricing config, and publishable keys) for the front-end tester.

### POST /checkout/session
Creates an order and returns payment information. Send a JSON body matching `CheckoutFormSubmissionV2` in `spec.json`.

### POST /checkout/confirm
Confirm final payment status. Body:
```json
{ "orderId": "...", "rail": "stripe|paypal", "intentId": "..." }
```

### Webhooks
`/webhooks/stripe` and `/webhooks/paypal` are available for provider event notifications.
Both endpoints expect the raw JSON payload for signature verification. Configure
`PAYPAL_WEBHOOK_ID` so PayPal webhook signatures can be validated before orders
are updated.

## Testing Payments

### Interactive checkout tester
The server now serves a standalone sandbox UI at `http://localhost:3000/`. The form mirrors `CheckoutFormSubmissionV2` and
supports all payment methods:

1. Start the server (`npm run dev`).
2. Open `http://localhost:3000/` in a browser allowed by `ALLOWED_ORIGINS`.
3. Fill in the buyer, product, add-on, gift, billing, and consent sections.
4. Choose a payment rail (Stripe card/Apple Pay/Afterpay/Klarna or PayPal) and click **Create payment session**.
5. Complete the payment using Stripe test cards, Apple Pay / BNPL flows, or PayPal sandbox credentials.
6. Use the on-page capture button to finalize PayPal orders or allow Stripe to return and confirm automatically.

#### Understanding the "Stripe session ready" banner
When you submit the form with a Stripe-based payment method, the backend returns a `clientSecret` and the tester mounts Stripe's [Payment Element](https://stripe.com/docs/payments/payment-element). The green banner that reads "Stripe session ready. Use the embedded element to complete payment." simply indicates that this setup step succeeded—you still need to finish the payment inside the embedded Stripe element (card, Apple Pay, Klarna, etc.).

#### Apple&nbsp;Pay testing tips
- Apple Pay only appears in the Payment Element when the browser supports the Payment Request API **and** has an Apple Pay wallet configured. In practice this means Safari on macOS/iOS/iPadOS with a card provisioned in Wallet, or Chromium browsers that expose the [`paymentRequestButton`](https://stripe.com/docs/js/payment_request/create) capability.
- Laptops or browsers that do not meet the above criteria will fall back to card entry tabs; this is expected and the green banner is the final step you will see there.
- The backend creates Payment Intents with Stripe’s automatic payment methods enabled, so wallets such as Apple Pay are allowed once Stripe recognises the domain. If Safari still shows only card entry even though Wallet is configured, verify that the domain you are loading the tester from (including `localhost`) is [registered for Apple Pay in the Stripe Dashboard](https://stripe.com/docs/stripe-js/payment-request-button#apple-pay). Stripe hides the Apple Pay tab when domain verification is missing, even in test mode.
- Use the browser console to look for `ApplePaySession`/`paymentRequest` warnings—they usually indicate HTTPS or domain-verification issues. The tester serves from `http://localhost:3000`, which Safari treats as a secure origin, but any other hostname must be HTTPS.
- To verify Apple Pay in test mode without changing hardware, you can:
  - Open the tester on Safari where Apple Pay is already set up (your iPhone/iPad/Mac). Creating a payment session in this environment will show the Apple Pay tab/button in the Payment Element once the domain has been verified with Stripe.
  - Use the Stripe Dashboard's **Payment Element preview** (Developers → Payment Element) which simulates Apple Pay availability.
  - Pair your Mac with an iPhone/Apple Watch via **Wallet & Apple Pay** settings so the Mac can hand off the Apple Pay authorization to the device.
- When Apple Pay is available, clicking the Apple Pay tab triggers the native sheet. Complete the flow with Stripe's test Wallet cards; the tester will then continue to the confirmation step just like a card payment.
- Test mode uses the same Payment Element integration as live mode; once the domain check passes, Stripe will surface the Apple Pay sheet and process test-wallet transactions end to end. There is no fallback to card-only just because the intent was created in test mode.

The tester also surfaces request/response payloads in a debug drawer so you can verify the exact JSON exchanged with the API.

### Stripe via API
1. Start the server.
2. Create a session via curl if you prefer raw calls.
3. Use Stripe test cards to complete the payment.

#### Stripe test cards
When the backend is in test mode Stripe is connected to their sandbox APIs.
Use the following card data when prompted by Stripe Checkout or the embedded
Elements form:

- **Basic approval**: `4242 4242 4242 4242`, any future expiry (e.g. `12/34`),
  any three-digit CVC, and any ZIP/postal code.
- **3D Secure challenge**: `4000 0025 0000 3155` to trigger the modal and
  confirm the challenge with `Complete authentication`.
- **Card decline**: `4000 0000 0000 9995` to test failure states.

Apple Pay and BNPL options (Afterpay/Clearpay, Klarna) rely on Stripe's test
mode as well—use Stripe's [test clock and documentation](https://stripe.com/docs/testing)
to simulate additional outcomes if your flow needs them.

### PayPal via API
1. Start the server.
2. Create a session with `payment.method` set to `paypal`.
3. Follow the returned `approvalUrl` to approve and capture.

#### PayPal sandbox accounts
PayPal payments are routed through the sandbox when test credentials are set.
Create sandbox buyer and business accounts in the
[PayPal Developer Dashboard](https://developer.paypal.com/dashboard/accounts).
Log in with the buyer account when redirected to paypal.com during checkout.
Use the generated sandbox card (or bank) credentials from the dashboard to
approve the payment; no real funds move in this environment.

## Notes
- Toggle between live and sandbox credentials by editing
  `src/config/payments.ts` (`testMode = true`) or defining the `TEST_MODE`
  environment variable. When test mode is enabled the backend uses Stripe test
  keys and PayPal's sandbox API endpoints.
- Rate limiting: 60 requests/minute per IP for `/api/checkout/session`, `/api/checkout/confirm`, `/webhooks/stripe`, `/webhooks/paypal`, and `/webhooks/mailerlite`.
- Idempotency: supply `Idempotency-Key` header on POST requests to reuse responses. Tune cache limits with the
  `IDEMPOTENCY_CACHE_MAX` (entries) and `IDEMPOTENCY_CACHE_TTL_MS` (milliseconds) environment variables.
- MailerLite: on successful payment the buyer is subscribed to configured groups.
- CORS allowlist: set `ALLOWED_ORIGINS` to every front-end origin that should reach the API. Requests with credentials from
  any other origin are rejected with HTTP 403.
