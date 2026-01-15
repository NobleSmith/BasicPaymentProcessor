/**
 * @file Express router handling Stripe webhook events. It verifies signatures
 * using configuration from {@link ../config/payments.ts}, updates order status
 * via Prisma, and triggers MailerLite notifications.
 */

import { Router } from 'express';
import Stripe from 'stripe';
import prisma from '../lib/prisma';
import { notifyOnPaid } from '../lib/mailer';
import { getStripeSecretKey, getStripeWebhookSecret } from '../config/payments';
import { processStripeWebhookEvent, type StripeWebhookDependencies } from './stripe-webhook-handler.js';

const stripeSecretKey = getStripeSecretKey();
const stripe = stripeSecretKey ? new Stripe(stripeSecretKey, { apiVersion: '2022-11-15' }) : undefined;

const router = Router();


/**
 * Processes Stripe webhook events, updating orders for successful payments,
 * failures, and refunds.
 */
router.post('/', async (req, res) => {
  if (!stripe) {
    return res.status(500).send('Stripe not configured');
  }

  const secret = getStripeWebhookSecret();
  if (!secret) {
    return res.status(500).send('Stripe webhook secret not configured');
  }

  const signature = req.headers['stripe-signature'];
  if (typeof signature !== 'string') {
    return res.status(400).send('Missing Stripe signature');
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(req.body as Buffer, signature, secret);
  } catch (err) {
    return res.status(400).send(`Webhook Error: ${(err as Error).message}`);
  }

  try {
    await processStripeWebhookEvent({
      event,
      prisma: prisma as unknown as StripeWebhookDependencies['prisma'],
      notifyPaid: notifyOnPaid
    });
  } catch (err) {
    console.error('Failed to process Stripe webhook event');
    return res.status(500).send('Failed to process event');
  }

  return res.json({ received: true });
});

export default router;
