/**
 * @file Application bootstrap that wires together middleware, rate limiting,
 * and the various checkout and webhook routers. It composes modules from
 * `routes/`, `lib/`, and `config/` so the Express server can accept requests.
 */

import 'dotenv/config';
import express from 'express';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import path from 'node:path';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import checkout from './routes/checkout.js';
import stripeWebhooks from './routes/webhooks-stripe.js';
import paypalWebhooks from './routes/webhooks-paypal.js';
import mailerLiteWebhooks from './routes/webhooks-mailerlite.js';
import { idempotency } from './lib/idempotency';
import { createCorsErrorHandler, createCorsMiddleware, parseAllowedOrigins } from './config/cors';
import spec from './config/spec.js';
import { getPayPalClientId, getStripePublishableKey, testMode } from './config/payments.js';

const app = express();

const allowedOrigins = parseAllowedOrigins(process.env.ALLOWED_ORIGINS);
const corsMiddleware = createCorsMiddleware(allowedOrigins);
const corsErrorHandler = createCorsErrorHandler();

app.use(
  helmet({
    contentSecurityPolicy: false,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'cross-origin' }
  })
);
const currentDir = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.resolve(currentDir, '../public');
app.use(express.static(publicDir));

app.use(corsMiddleware);
app.use(corsErrorHandler);
app.use(idempotency);

/**
 * Produces a rate limiter configured with shared defaults for the various
 * high-sensitivity endpoints.
 */
const createLimiter = () =>
  rateLimit({
    windowMs: 60 * 1000,
    max: 60,
    standardHeaders: true,
    legacyHeaders: false
  });

const checkoutSessionLimiter = createLimiter();
const checkoutConfirmLimiter = createLimiter();
const stripeWebhookLimiter = createLimiter();
const paypalWebhookLimiter = createLimiter();
const mailerLiteWebhookLimiter = createLimiter();

app.use('/api/checkout/session', checkoutSessionLimiter);
app.use('/api/checkout/confirm', checkoutConfirmLimiter);
app.use('/webhooks/stripe', stripeWebhookLimiter);
app.use('/webhooks/paypal', paypalWebhookLimiter);
app.use('/webhooks/mailerlite', mailerLiteWebhookLimiter);

app.use('/api/checkout', express.json({ limit: '1mb' }), checkout);
app.use('/webhooks/stripe', express.raw({ type: 'application/json' }), stripeWebhooks);
app.use('/webhooks/paypal', express.raw({ type: 'application/json' }), paypalWebhooks);
app.use('/webhooks/mailerlite', express.raw({ type: 'application/json' }), mailerLiteWebhooks);

app.get('/api/checkout/config', (_, res) => {
  res.json({
    spec: {
      meta: spec.meta,
      products: spec.products,
      addons: spec.addons,
      payments: spec.payments,
      rules: spec.rules
    },
    stripePublishableKey: getStripePublishableKey(),
    paypalClientId: getPayPalClientId(),
    testMode
  });
});

// Basic health check endpoint to confirm the server is running.
app.get('/', (_, res) => res.send('ok'));

/**
 * Ensures Prisma migrations have been applied before the HTTP server starts.
 * This prevents runtime failures (e.g. missing tables) when developers forget
 * to run `prisma migrate deploy` locally. SQLite is fast enough that applying
 * migrations on boot keeps start-up simple without noticeable overhead.
 */
function runMigrations(): Promise<void> {
  const prismaBinary = path.join(
    process.cwd(),
    'node_modules',
    '.bin',
    `prisma${process.platform === 'win32' ? '.cmd' : ''}`
  );
  const prismaBinaryExists = fs.existsSync(prismaBinary);

  const executable = prismaBinaryExists
    ? prismaBinary
    : process.platform === 'win32'
      ? 'npx.cmd'
      : 'npx';
  const args = prismaBinaryExists ? ['migrate', 'deploy'] : ['prisma', 'migrate', 'deploy'];

  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { stdio: 'inherit' });
    child.on('exit', (code) => {
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(`Prisma migrate exited with code ${code ?? 'unknown'}`));
      }
    });
    child.on('error', reject);
  });
}

const port = process.env.PORT || 3000;
// Start the HTTP server only after the database schema is ready.
runMigrations()
  .then(() => {
    app.listen(port, () => {
      console.log(`Server listening on ${port}`);
    });
  })
  .catch((error) => {
    console.error('Failed to apply Prisma migrations. Server not started.', error);
    process.exit(1);
  });
