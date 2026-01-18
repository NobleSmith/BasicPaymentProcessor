/**
 * @file Core Stripe webhook processing logic. The exported helper updates order
 * records via Prisma and triggers MailerLite notifications.
 */

import Stripe from 'stripe';
import { Prisma } from '@prisma/client';
import type { NotifiableOrder } from '../lib/mailer.js';

type PrismaOrderClient = {
  findUnique: (args: {
    where: { id?: string; stripePaymentIntentId?: string };
    include?: { buyer: true; items: true };
  }) => Promise<StripeOrderRecord | null>;
  update: (args: { where: { id: string }; data: { status: string } }) => Promise<StripeOrderRecord>;
  updateMany: (args: {
    where: { id: string; OR?: Array<{ status?: { not: string }; paidAt?: null }> | undefined; notifiedAt?: null };
    data: { status?: string; paidAt?: Date; notifiedAt?: Date };
  }) => Promise<{ count: number }>;
};

type PrismaWebhookEventClient = {
  create: (args: {
    data: { provider: string; eventId: string; type?: string; orderId?: string | null };
  }) => Promise<{ id: string }>;
};

export type StripeWebhookDependencies = {
  prisma: {
    order: PrismaOrderClient;
    webhookEvent: PrismaWebhookEventClient;
    $transaction: <T>(
      fn: (tx: { order: PrismaOrderClient; webhookEvent: PrismaWebhookEventClient }) => Promise<T>
    ) => Promise<T>;
  };
  notifyPaid: (order: NotifiableOrder) => Promise<void> | void;
};

type StripeOrderRecord = NotifiableOrder & {
  id: string;
  status: string;
  paidAt: Date | null;
  notifiedAt: Date | null;
};

type StripeStatusTier = 'failed' | 'pending' | 'paid' | 'refunded' | 'unknown';

const STRIPE_STATUS_TIER: Record<string, StripeStatusTier> = {
  failed: 'failed',
  pending: 'pending',
  processing: 'pending',
  created: 'pending',
  approved: 'pending',
  succeeded: 'paid',
  paid: 'paid',
  refunded: 'refunded'
};

const STRIPE_STATUS_RANK: Record<StripeStatusTier, number> = {
  unknown: 0,
  failed: 1,
  pending: 2,
  paid: 3,
  refunded: 4
};

// Status ranks enforce monotonic status updates, a no-regrets approach for
// out-of-order webhook delivery across Postgres/SQLite.
function getStatusRank(status?: string | null): number {
  if (!status) return STRIPE_STATUS_RANK.unknown;
  return STRIPE_STATUS_RANK[STRIPE_STATUS_TIER[status] ?? 'unknown'];
}

function getMetadataOrderId(metadata: Stripe.Metadata | null | undefined): string | undefined {
  const value = metadata?.orderId;
  if (typeof value === 'string' && value.trim()) {
    return value;
  }
  return undefined;
}

async function recordWebhookReceipt({
  prisma,
  provider,
  eventId,
  type,
  orderId
}: {
  prisma: { webhookEvent: PrismaWebhookEventClient };
  provider: string;
  eventId: string;
  type?: string;
  orderId?: string | null;
}) {
  // Receipt dedupe relies on external ID uniqueness enforced by the database.
  // This is Postgres-friendly and guards against duplicate notifications.
  try {
    await prisma.webhookEvent.create({
      data: { provider, eventId, type, orderId: orderId ?? null }
    });
    return { duplicate: false };
  } catch (err) {
    if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
      return { duplicate: true };
    }
    throw err;
  }
}

async function findOrderByStripeIntent(
  tx: PrismaOrderClient,
  orderId: string | undefined,
  intentId: string,
  includeDetails = false
) {
  if (orderId) {
    return tx.findUnique({
      where: { id: orderId },
      include: includeDetails ? { buyer: true, items: true } : undefined
    });
  }
  return tx.findUnique({
    where: { stripePaymentIntentId: intentId },
    include: includeDetails ? { buyer: true, items: true } : undefined
  });
}

async function findOrderByCharge(
  tx: PrismaOrderClient,
  orderId: string | undefined,
  paymentIntentId: string | undefined
) {
  if (orderId) {
    return tx.findUnique({ where: { id: orderId } });
  }
  if (!paymentIntentId) {
    return null;
  }
  return tx.findUnique({ where: { stripePaymentIntentId: paymentIntentId } });
}

export async function processStripeWebhookEvent({
  event,
  prisma: prismaClient,
  notifyPaid
}: {
  event: Stripe.Event;
  prisma: StripeWebhookDependencies['prisma'];
  notifyPaid: StripeWebhookDependencies['notifyPaid'];
}) {
  if (event.type === 'payment_intent.succeeded') {
    const intent = event.data.object as Stripe.PaymentIntent;
    const orderId = getMetadataOrderId(intent.metadata);
    const now = new Date();
    const outcome = await prismaClient.$transaction(async (tx) => {
      // Single-writer DB transaction: record receipt + mutate order so we avoid
      // double-processing and keep monotonic status guarantees intact.
      const order = await findOrderByStripeIntent(tx.order, orderId, intent.id);
      const receipt = await recordWebhookReceipt({
        prisma: { webhookEvent: tx.webhookEvent },
        provider: 'stripe',
        eventId: event.id,
        type: event.type,
        orderId: order?.id ?? orderId
      });
      if (receipt.duplicate) {
        return { outcome: 'duplicate', orderId: order?.id ?? orderId ?? null, order: null };
      }
      if (!order) {
        return { outcome: 'not_found', orderId: orderId ?? null, order: null };
      }

      const currentRank = getStatusRank(order.status);
      const nextRank = getStatusRank('succeeded');
      // Monotonic status: Stripe events can arrive out of order, so never let a late success regress terminal states.
      if (nextRank < currentRank || STRIPE_STATUS_TIER[order.status] === 'failed') {
        return { outcome: 'ignored', orderId: order.id, order: null };
      }

      // Receipt dedupe alone doesn't prevent double mail; claim notification with a nullable timestamp.
      await tx.order.updateMany({
        where: {
          id: order.id,
          OR: [{ status: { not: 'succeeded' } }, { paidAt: null }]
        },
        data: {
          status: 'succeeded',
          paidAt: order.paidAt ?? now
        }
      });
      const claim = await tx.order.updateMany({
        where: { id: order.id, notifiedAt: null },
        data: { notifiedAt: now }
      });
      const paidOrder =
        claim.count === 1
          ? await tx.order.findUnique({
              where: { id: order.id },
              include: { buyer: true, items: true }
            })
          : null;
      return { outcome: 'applied', orderId: order.id, order: paidOrder };
    });

    let notified = false;
    if (outcome.outcome === 'applied' && outcome.order) {
      // Notification claim ensures exactly-once email even if the webhook is replayed.
      notified = true;
      await notifyPaid(outcome.order);
    }

    console.info('stripe webhook processed', {
      provider: 'stripe',
      eventId: event.id,
      eventType: event.type,
      paymentIntentId: intent.id,
      orderId: outcome.orderId,
      outcome: outcome.outcome,
      notified
    });
  } else if (event.type === 'payment_intent.payment_failed') {
    const intent = event.data.object as Stripe.PaymentIntent;
    const orderId = getMetadataOrderId(intent.metadata);
    const outcome = await prismaClient.$transaction(async (tx) => {
      // Receipt dedupe + monotonic status prevents out-of-order failure events from regressing paid orders.
      const order = await findOrderByStripeIntent(tx.order, orderId, intent.id);
      const receipt = await recordWebhookReceipt({
        prisma: { webhookEvent: tx.webhookEvent },
        provider: 'stripe',
        eventId: event.id,
        type: event.type,
        orderId: order?.id ?? orderId
      });
      if (receipt.duplicate || !order) {
        return {
          outcome: receipt.duplicate ? 'duplicate' : 'not_found',
          orderId: order?.id ?? orderId ?? null
        };
      }
      const currentRank = getStatusRank(order.status);
      const nextRank = getStatusRank('failed');
      if (nextRank < currentRank) {
        return { outcome: 'ignored', orderId: order.id };
      }
      if (order.status !== 'failed') {
        await tx.order.update({ where: { id: order.id }, data: { status: 'failed' } });
        return { outcome: 'applied', orderId: order.id };
      }
      return { outcome: 'ignored', orderId: order.id };
    });

    console.info('stripe webhook processed', {
      provider: 'stripe',
      eventId: event.id,
      eventType: event.type,
      paymentIntentId: intent.id,
      orderId: outcome.orderId,
      outcome: outcome.outcome,
      notified: false
    });
  } else if (event.type === 'charge.refunded') {
    const charge = event.data.object as Stripe.Charge;
    const orderId = getMetadataOrderId(charge.metadata);
    const paymentIntentId =
      typeof charge.payment_intent === 'string'
        ? charge.payment_intent
        : charge.payment_intent?.id;
    const outcome = await prismaClient.$transaction(async (tx) => {
      // Refunds follow the same monotonic status guard so partial or stale events don't regress state.
      const order = await findOrderByCharge(tx.order, orderId, paymentIntentId);
      const receipt = await recordWebhookReceipt({
        prisma: { webhookEvent: tx.webhookEvent },
        provider: 'stripe',
        eventId: event.id,
        type: event.type,
        orderId: order?.id ?? orderId
      });
      if (receipt.duplicate || !order) {
        return {
          outcome: receipt.duplicate ? 'duplicate' : 'not_found',
          orderId: order?.id ?? orderId ?? null
        };
      }
      const currentRank = getStatusRank(order.status);
      const nextRank = getStatusRank('refunded');
      if (nextRank < currentRank) {
        return { outcome: 'ignored', orderId: order.id };
      }
      if (order.status !== 'refunded') {
        await tx.order.update({ where: { id: order.id }, data: { status: 'refunded' } });
        return { outcome: 'applied', orderId: order.id };
      }
      return { outcome: 'ignored', orderId: order.id };
    });

    console.info('stripe webhook processed', {
      provider: 'stripe',
      eventId: event.id,
      eventType: event.type,
      paymentIntentId,
      chargeId: charge.id,
      orderId: outcome.orderId,
      outcome: outcome.outcome,
      notified: false
    });
  }
}
