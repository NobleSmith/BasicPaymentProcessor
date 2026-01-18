/**
 * @file Factory for the PayPal webhook router. It wires together the generic
 * handler, Prisma persistence, signature validation, and notification helpers
 * so {@link ../server.ts} can mount the composed middleware.
 */

import { Router } from 'express';
import prisma from '../lib/prisma.js';
import { notifyOnPaid } from '../lib/mailer.js';
import { verifyPayPalWebhookSignature } from '../lib/paypal.js';
import { isPayPalEnabled } from '../config/payments.js';
import { createPayPalWebhookHandler, type PayPalWebhookDependencies } from './paypal-webhook-handler.js';

type DependencyOverrides = Partial<PayPalWebhookDependencies>;

/**
 * Builds a router that processes PayPal webhooks, allowing callers to override
 * dependencies for testing.
 */
export function createPayPalWebhookRouter(overrides: DependencyOverrides = {}) {
  const router = Router();
  router.use((req, res, next) => {
    if (!isPayPalEnabled()) {
      return res.status(503).json({
        error: 'PayPal webhooks disabled',
        message: 'PayPal is not configured yet. Webhook processing is unavailable.'
      });
    }
    return next();
  });
  const handler = createPayPalWebhookHandler({
    verifySignature: overrides.verifySignature ?? verifyPayPalWebhookSignature,
    prisma: overrides.prisma ?? prisma,
    notifyPaid: overrides.notifyPaid ?? notifyOnPaid
  });
  // Keep signature verification and webhook handling in one boundary so the raw-body
  // requirement stays centralized and Postgres-friendly dedupe remains consistent.
  router.post('/', handler);
  return router;
}

export default createPayPalWebhookRouter();
