/**
 * @file Express router that processes MailerLite webhook events. It updates
 * buyer marketing records via Prisma using helpers from {@link ../lib/prisma.ts}
 * and verifies signatures with {@link ../lib/mailerlite.ts}.
 */

import { Router } from 'express';
import type { Prisma } from '@prisma/client';
import prisma from '../lib/prisma';
import { verifyMailerLiteSignature } from '../lib/mailerlite';

type MailerLiteEventType =
  | 'subscriber.subscribed'
  | 'subscriber.unsubscribed'
  | 'subscriber.bounced'
  | 'subscriber.junk'
  | 'subscriber.unconfirmed';

type MailerLiteWebhookPayload = {
  type: MailerLiteEventType | string | undefined;
  data?: {
    id?: string;
    email?: string;
    status?: string;
    state?: string;
  };
};

const statusMap: Record<MailerLiteEventType, string> = {
  'subscriber.subscribed': 'subscribed',
  'subscriber.unsubscribed': 'unsubscribed',
  'subscriber.bounced': 'bounced',
  'subscriber.junk': 'junk',
  'subscriber.unconfirmed': 'unconfirmed'
};

const router = Router();

/**
 * Handles MailerLite subscriber lifecycle events, synchronizing marketing
 * status fields on buyer records when valid signatures are supplied.
 */
router.post('/', async (req, res) => {
  const secret = process.env.MAILERLITE_WEBHOOK_SECRET;
  if (!secret) {
    console.error('MailerLite webhook secret is not configured');
    return res.status(500).json({ error: 'MailerLite webhook secret not configured' });
  }

  if (!Buffer.isBuffer(req.body)) {
    console.error('MailerLite webhook received a non-buffer request body');
    return res.status(400).json({ error: 'Invalid payload body' });
  }

  const rawBody = req.body;
  const signature = req.get('X-MailerLite-Signature')?.trim();
  if (!signature || !verifyMailerLiteSignature(rawBody, signature, secret)) {
    return res.status(400).json({ error: 'Invalid signature' });
  }

  let payload: MailerLiteWebhookPayload;
  try {
    payload = JSON.parse(rawBody.toString('utf8')) as MailerLiteWebhookPayload;
  } catch (err) {
    console.error('MailerLite webhook payload could not be parsed as JSON');
    return res.status(400).json({ error: 'Invalid JSON payload' });
  }

  const subscriberId = typeof payload.data?.id === 'string' ? payload.data.id : undefined;
  const email = typeof payload.data?.email === 'string' ? payload.data.email.trim() : undefined;

  if (!email && !subscriberId) {
    return res.json({ received: true });
  }

  const eventType = typeof payload.type === 'string' ? payload.type.toLowerCase() : undefined;
  const candidateStatuses = [
    eventType ? statusMap[eventType as MailerLiteEventType] : undefined,
    payload.data?.status,
    payload.data?.state
  ];
  const normalizedStatus =
    candidateStatuses
      .map((status) => (typeof status === 'string' ? status.trim().toLowerCase() : undefined))
      .find((status): status is string => Boolean(status)) ?? 'unknown';

  const marketingOptIn = normalizedStatus === 'subscribed' || normalizedStatus === 'active';

  const updateData: Prisma.BuyerUpdateManyMutationInput = {
    marketingStatus: normalizedStatus,
    marketingStatusAt: new Date(),
    marketingOptIn,
    ...(subscriberId ? { mailerLiteSubscriberId: subscriberId } : {})
  };

  const whereClauses: Prisma.BuyerWhereInput[] = [];
  if (email) {
    whereClauses.push({ email });
  }
  if (subscriberId) {
    whereClauses.push({ mailerLiteSubscriberId: subscriberId });
  }

  const where: Prisma.BuyerWhereInput =
    whereClauses.length === 1 ? whereClauses[0] : { OR: whereClauses };

  try {
    const result = await prisma.buyer.updateMany({ where, data: updateData });
    if (result.count === 0) {
      console.warn('MailerLite webhook did not match any buyer record', { eventType: payload.type });
    }
  } catch (err) {
    console.error(
      'MailerLite webhook buyer update failed',
      err instanceof Error ? err.message : err
    );
    return res.status(500).json({ error: 'Failed to persist MailerLite webhook' });
  }

  return res.json({ received: true });
});

export default router;
