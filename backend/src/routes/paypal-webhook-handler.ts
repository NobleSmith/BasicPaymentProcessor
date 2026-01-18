/**
 * @file Core PayPal webhook processing logic. The exported factory is used by
 * {@link ./webhooks-paypal.ts} to instantiate a route that updates order
 * records via Prisma and triggers MailerLite notifications through
 * {@link ../lib/mailer.ts}.
 */

import type { Request, Response } from 'express';
import type { IncomingHttpHeaders } from 'http';
import type { NotifiableOrder } from '../lib/mailer.js';
import { Prisma } from '@prisma/client';

type PrismaOrderClient = {
  findUnique<T extends Prisma.OrderFindUniqueArgs>(
    args: Prisma.SelectSubset<T, Prisma.OrderFindUniqueArgs>
  ): Promise<Prisma.OrderGetPayload<T> | null>;
  updateMany(args: {
    where: { id: string; OR?: Array<{ status?: { not: string }; paidAt?: null }> };
    data: { status?: string; paidAt?: Date; notifiedAt?: Date };
  }): Promise<{ count: number }>;
};

type PrismaWebhookEventClient = {
  create(args: {
    data: { provider: string; eventId: string; type?: string; orderId?: string | null };
  }): Promise<{ id: string }>;
};

export type PayPalWebhookDependencies = {
  verifySignature: (headers: IncomingHttpHeaders, event: PayPalEvent) => Promise<boolean>;
  prisma: {
    order: PrismaOrderClient;
    webhookEvent: PrismaWebhookEventClient;
    $transaction: <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) => Promise<T>;
  };
  notifyPaid: (order: NotifiableOrder) => Promise<void> | void;
};

export type PayPalEvent = {
  id?: unknown;
  event_type?: string;
  resource?: {
    id?: unknown;
    order_id?: unknown;
    supplementary_data?: {
      related_ids?: {
        order_id?: unknown;
      };
    };
  } & Record<string, unknown>;
};

type StatusUpdate = {
  status: string;
  notify: boolean;
};

export const STATUS_BY_EVENT: Record<string, StatusUpdate> = {
  'CHECKOUT.ORDER.APPROVED': { status: 'processing', notify: false },
  'PAYMENT.CAPTURE.COMPLETED': { status: 'succeeded', notify: true },
  'PAYMENT.CAPTURE.DENIED': { status: 'failed', notify: false },
  'PAYMENT.CAPTURE.REFUNDED': { status: 'refunded', notify: false },
  'PAYMENT.CAPTURE.REVERSED': { status: 'refunded', notify: false }
};

type PayPalStatusTier = 'failed' | 'pending' | 'paid' | 'refunded' | 'unknown';

type PayPalOrderRecord = NotifiableOrder & {
  id: string;
  status: string;
  paidAt: Date | null;
  notifiedAt: Date | null;
};

const STATUS_TIER: Record<string, PayPalStatusTier> = {
  failed: 'failed',
  denied: 'failed',
  canceled: 'failed',
  pending: 'pending',
  processing: 'pending',
  approved: 'pending',
  created: 'pending',
  succeeded: 'paid',
  paid: 'paid',
  completed: 'paid',
  refunded: 'refunded'
};

const STATUS_RANK: Record<PayPalStatusTier, number> = {
  unknown: 0,
  failed: 1,
  pending: 2,
  paid: 3,
  refunded: 4
};

function getStatusRank(status?: string | null): number {
  if (!status) return STATUS_RANK.unknown;
  return STATUS_RANK[STATUS_TIER[status] ?? 'unknown'];
}

function isPaidStatus(status?: string | null): boolean {
  if (!status) return false;
  return STATUS_TIER[status] === 'paid';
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
  // Receipt dedupe uses external ID uniqueness; no extra logic, just DB enforcement
  // that works in SQLite now and scales to Postgres later.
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

/**
 * Extracts an order identifier from the different shapes PayPal may send in a
 * webhook event.
 */
export function extractPayPalOrderId(event: PayPalEvent): string | undefined {
  const resource = event.resource;
  if (!resource) return undefined;

  const relatedId = resource.supplementary_data?.related_ids?.order_id;
  if (typeof relatedId === 'string' && relatedId.trim()) {
    return relatedId;
  }

  if (typeof resource.order_id === 'string' && resource.order_id.trim()) {
    return resource.order_id;
  }

  if (typeof resource.id === 'string' && resource.id.trim() && event.event_type?.startsWith('CHECKOUT.ORDER')) {
    return resource.id;
  }

  return undefined;
}

/**
 * Builds an Express handler that validates webhook signatures, updates order
 * status via Prisma, and optionally notifies downstream systems when captures
 * succeed.
 */
export function createPayPalWebhookHandler(deps: PayPalWebhookDependencies) {
  return async function handlePayPalWebhook(req: Request, res: Response) {
    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody)) {
      return res.status(400).send('Expected raw PayPal body');
    }

    // Keep the raw body boundary intact so signature verification is reliable.
    let event: PayPalEvent;
    try {
      event = JSON.parse(rawBody.toString('utf8')) as PayPalEvent;
    } catch (err) {
      return res.status(400).send('Invalid JSON payload');
    }

    let isValid = false;
    try {
      isValid = await deps.verifySignature(req.headers, event);
    } catch (err) {
      console.error('Failed to verify PayPal webhook signature', err);
      return res.status(500).send('Failed to verify PayPal signature');
    }

    if (!isValid) {
      return res.status(400).send('Invalid PayPal signature');
    }

    // Order ID extraction is defensive against PayPal's varying payload shapes.
    const paypalOrderId = extractPayPalOrderId(event);
    const update = paypalOrderId ? STATUS_BY_EVENT[event.event_type ?? ''] : undefined;
    const eventId = typeof event.id === 'string' ? event.id : undefined;
    const eventType = event.event_type;

    if (!eventId || !paypalOrderId || !update) {
      return res.json({ received: true });
    }

    try {
      const now = new Date();
      const outcome = await deps.prisma.$transaction(async (tx) => {
        // Single-writer transaction: receipt dedupe + status update to avoid duplicates.
        const order = (await tx.order.findUnique({
          where: { paypalOrderId } as any,
          include: { buyer: true, items: true }
        })) as PayPalOrderRecord | null;
        const receipt = await recordWebhookReceipt({
          prisma: tx as unknown as { webhookEvent: PrismaWebhookEventClient },
          provider: 'paypal',
          eventId,
          type: eventType,
          orderId: order?.id
        });
        if (receipt.duplicate) {
          return { outcome: 'duplicate', orderId: null, order: null, notify: false };
        }

        if (!order) {
          return { outcome: 'not_found', orderId: null, order: null, notify: false };
        }

        const currentRank = getStatusRank(order.status);
        const nextRank = getStatusRank(update.status);
        // Monotonic status keeps out-of-order webhooks from regressing order state.
        if (nextRank < currentRank) {
          return { outcome: 'ignored', orderId: order.id, order: null, notify: false };
        }

        const shouldSetPaidAt = isPaidStatus(update.status) && !order.paidAt;
        const result = await tx.order.updateMany({
          where: {
            id: order.id,
            OR: [{ status: { not: update.status } }, { paidAt: null }]
          },
          data: {
            status: update.status,
            paidAt: shouldSetPaidAt ? now : order.paidAt ?? undefined
          }
        });

        if (result.count === 0) {
          return { outcome: 'ignored', orderId: order.id, order: null, notify: false };
        }

        if (!update.notify) {
          return { outcome: 'applied', orderId: order.id, order: null, notify: false };
        }

        // Notification claim avoids double-sending when multiple captures replay.
        const claim = await tx.order.updateMany({
          where: { id: order.id, notifiedAt: null },
          data: { notifiedAt: now }
        });
        return {
          outcome: 'applied',
          orderId: order.id,
          order: claim.count === 1 ? order : null,
          notify: claim.count === 1
        };
      });

      console.info('paypal webhook processed', {
        provider: 'paypal',
        eventId,
        eventType,
        paypalOrderId,
        orderId: outcome.orderId,
        outcome: outcome.outcome,
        notified: outcome.notify
      });

      if (outcome.notify && outcome.order) {
        await deps.notifyPaid(outcome.order);
      }
    } catch (err) {
      console.error('Failed to process PayPal webhook event', err);
      return res.status(500).send('Failed to process event');
    }

    return res.json({ received: true });
  };
}
