/**
 * @file Tests covering the Stripe webhook handler. These checks validate that
 * {@link ./webhooks-stripe.ts} updates orders safely, deduplicates events, and
 * ignores out-of-order failures.
 */

import assert from 'node:assert/strict';
import { Prisma } from '@prisma/client';
import type Stripe from 'stripe';
import { processStripeWebhookEvent } from './stripe-webhook-handler.js';

type PrismaStub = {
  order: {
    findUnique: (args: {
      where: { id?: string; stripePaymentIntentId?: string };
      include?: { buyer: true; items: true };
    }) => Promise<any>;
    update: (args: { where: { id: string }; data: { status: string } }) => Promise<any>;
    updateMany: (args: {
      where: { id: string; OR?: Array<{ status?: { not: string }; paidAt?: null }>; notifiedAt?: null };
      data: { status?: string; paidAt?: Date; notifiedAt?: Date };
    }) => Promise<{ count: number }>;
  };
  webhookEvent: {
    create: (args: { data: { provider: string; eventId: string; type?: string; orderId?: string | null } }) => Promise<{ id: string }>;
  };
  $transaction: <T>(fn: (tx: PrismaStub) => Promise<T>) => Promise<T>;
};

function buildPaymentIntentEvent(type: string, intent: Stripe.PaymentIntent): Stripe.Event {
  return {
    id: `evt-${type}`,
    type,
    data: { object: intent }
  } as unknown as Stripe.Event;
}

function buildChargeRefundedEvent(charge: Stripe.Charge): Stripe.Event {
  return {
    id: 'evt-refund',
    type: 'charge.refunded',
    data: { object: charge }
  } as unknown as Stripe.Event;
}

async function testDeduplicatesStripeEvents() {
  const order = {
    id: 'order-dup',
    status: 'pending',
    paidAt: null as Date | null,
    notifiedAt: null as Date | null,
    stripePaymentIntentId: 'pi-dup',
    buyer: { email: 'dup@example.com', firstName: 'Dup', lastName: 'User', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  const seen = new Set<string>();
  let updateManyCalls = 0;

  const prisma: PrismaStub = {
    order: {
      async findUnique(args) {
        if (args.where.id === order.id || args.where.stripePaymentIntentId === order.stripePaymentIntentId) {
          if (args.include) {
            return order;
          }
          return order;
        }
        return null;
      },
      async update(args) {
        if (args.where.id === order.id) {
          order.status = args.data.status;
        }
        return order;
      },
      async updateMany(args) {
        if (args.where.id !== order.id) {
          return { count: 0 };
        }
        if (args.where.OR) {
          const shouldUpdate = args.where.OR.some((clause) => {
            if (clause.status?.not) {
              return order.status !== clause.status.not;
            }
            if (clause.paidAt === null) {
              return order.paidAt === null;
            }
            return false;
          });
          if (!shouldUpdate) {
            return { count: 0 };
          }
        }
        if (Object.prototype.hasOwnProperty.call(args.where, 'notifiedAt')) {
          if (order.notifiedAt !== null) {
            return { count: 0 };
          }
        }
        if (args.data.status) {
          order.status = args.data.status;
        }
        if (args.data.paidAt) {
          order.paidAt = args.data.paidAt;
        }
        if (args.data.notifiedAt) {
          order.notifiedAt = args.data.notifiedAt;
        }
        updateManyCalls += 1;
        return { count: 1 };
      }
    },
    webhookEvent: {
      async create(args) {
        if (seen.has(args.data.eventId)) {
          throw new Prisma.PrismaClientKnownRequestError('Duplicate', {
            code: 'P2002',
            clientVersion: 'test'
          });
        }
        seen.add(args.data.eventId);
        return { id: 'evt-rec' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  let notifiedCount = 0;
  const intent = {
    id: 'pi-dup',
    metadata: { orderId: order.id }
  } as unknown as Stripe.PaymentIntent;
  const event = buildPaymentIntentEvent('payment_intent.succeeded', intent);

  await processStripeWebhookEvent({ event, prisma: prisma as any, notifyPaid: async () => { notifiedCount += 1; } });
  await processStripeWebhookEvent({ event, prisma: prisma as any, notifyPaid: async () => { notifiedCount += 1; } });

  assert.equal(order.status, 'succeeded');
  assert.equal(order.paidAt !== null, true);
  assert.equal(order.notifiedAt !== null, true);
  assert.equal(notifiedCount, 1);
  assert.equal(updateManyCalls, 2);
  console.log('✓ deduplicates Stripe webhook events');
}

async function testOutOfOrderStripeFailureDoesNotRegress() {
  const order = {
    id: 'order-ooo',
    status: 'succeeded',
    paidAt: new Date(),
    notifiedAt: null as Date | null,
    stripePaymentIntentId: 'pi-ooo'
  };
  const prisma: PrismaStub = {
    order: {
      async findUnique() {
        return order;
      },
      async update(args) {
        if (args.where.id === order.id) {
          order.status = args.data.status;
        }
        return order;
      },
      async updateMany() {
        return { count: 1 };
      }
    },
    webhookEvent: {
      async create() {
        return { id: 'evt-ooo' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  const intent = {
    id: 'pi-ooo',
    metadata: { orderId: order.id }
  } as unknown as Stripe.PaymentIntent;
  const event = buildPaymentIntentEvent('payment_intent.payment_failed', intent);

  await processStripeWebhookEvent({ event, prisma: prisma as any, notifyPaid: async () => {} });

  assert.equal(order.status, 'succeeded');
  console.log('✓ ignores out-of-order Stripe failure webhook');
}

async function testStripeRefundsAfterSuccess() {
  const order = {
    id: 'order-refund',
    status: 'succeeded',
    paidAt: new Date(),
    notifiedAt: new Date(),
    stripePaymentIntentId: 'pi-refund'
  };
  const prisma: PrismaStub = {
    order: {
      async findUnique() {
        return order;
      },
      async update(args) {
        if (args.where.id === order.id) {
          order.status = args.data.status;
        }
        return order;
      },
      async updateMany() {
        return { count: 1 };
      }
    },
    webhookEvent: {
      async create() {
        return { id: 'evt-refund-rec' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  const charge = {
    metadata: { orderId: order.id },
    payment_intent: order.stripePaymentIntentId
  } as unknown as Stripe.Charge;
  const event = buildChargeRefundedEvent(charge);

  let notifiedCount = 0;
  await processStripeWebhookEvent({ event, prisma: prisma as any, notifyPaid: async () => { notifiedCount += 1; } });

  assert.equal(order.status, 'refunded');
  assert.equal(notifiedCount, 0);
  console.log('✓ processes Stripe refunds after success');
}

async function testRefundedOrderIgnoresPaymentSuccess() {
  const order = {
    id: 'order-refunded-success',
    status: 'refunded',
    paidAt: new Date(),
    notifiedAt: new Date(),
    stripePaymentIntentId: 'pi-refunded-success',
    buyer: { email: 'refund@example.com', firstName: 'Refunded', lastName: 'Buyer', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  let updateManyCalls = 0;
  const prisma: PrismaStub = {
    order: {
      async findUnique(args) {
        if (args.where.id === order.id || args.where.stripePaymentIntentId === order.stripePaymentIntentId) {
          return order;
        }
        return null;
      },
      async update(args) {
        if (args.where.id === order.id) {
          order.status = args.data.status;
        }
        return order;
      },
      async updateMany() {
        updateManyCalls += 1;
        return { count: 1 };
      }
    },
    webhookEvent: {
      async create() {
        return { id: 'evt-refunded-success' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  const intent = {
    id: order.stripePaymentIntentId,
    metadata: { orderId: order.id }
  } as unknown as Stripe.PaymentIntent;
  const event = buildPaymentIntentEvent('payment_intent.succeeded', intent);

  let notifiedCount = 0;
  await processStripeWebhookEvent({ event, prisma: prisma as any, notifyPaid: async () => { notifiedCount += 1; } });

  assert.equal(order.status, 'refunded');
  assert.equal(updateManyCalls, 0);
  assert.equal(notifiedCount, 0);
  console.log('✓ ignores payment success after refund');
}

async function testFailedOrderIgnoresPaymentSuccess() {
  const paidAt = new Date();
  const notifiedAt = new Date();
  const order = {
    id: 'order-failed-success',
    status: 'failed',
    paidAt,
    notifiedAt,
    stripePaymentIntentId: 'pi-failed-success',
    buyer: { email: 'failed@example.com', firstName: 'Failed', lastName: 'Buyer', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  let updateManyCalls = 0;
  const prisma: PrismaStub = {
    order: {
      async findUnique(args) {
        if (args.where.id === order.id || args.where.stripePaymentIntentId === order.stripePaymentIntentId) {
          return order;
        }
        return null;
      },
      async update(args) {
        if (args.where.id === order.id) {
          order.status = args.data.status;
        }
        return order;
      },
      async updateMany(args) {
        updateManyCalls += 1;
        if (args.data.status) {
          order.status = args.data.status;
        }
        if (args.data.paidAt) {
          order.paidAt = args.data.paidAt;
        }
        if (args.data.notifiedAt) {
          order.notifiedAt = args.data.notifiedAt;
        }
        return { count: 1 };
      }
    },
    webhookEvent: {
      async create() {
        return { id: 'evt-failed-success' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  const intent = {
    id: order.stripePaymentIntentId,
    metadata: { orderId: order.id }
  } as unknown as Stripe.PaymentIntent;
  const event = buildPaymentIntentEvent('payment_intent.succeeded', intent);

  let notifiedCount = 0;
  await processStripeWebhookEvent({ event, prisma: prisma as any, notifyPaid: async () => { notifiedCount += 1; } });

  assert.equal(order.status, 'failed');
  assert.equal(order.paidAt?.getTime(), paidAt.getTime());
  assert.equal(order.notifiedAt?.getTime(), notifiedAt.getTime());
  assert.equal(updateManyCalls, 0);
  assert.equal(notifiedCount, 0);
  console.log('✓ ignores payment success after failure');
}

async function testStripeSuccessAfterRefundDoesNotRegress() {
  const paidAt = new Date('2024-01-02T03:04:05.000Z');
  const notifiedAt = new Date('2024-01-03T04:05:06.000Z');
  const order = {
    id: 'order-late-success',
    status: 'refunded',
    paidAt,
    notifiedAt,
    stripePaymentIntentId: 'pi_test_123',
    buyer: { email: 'late-success@example.com', firstName: 'Late', lastName: 'Success', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  const prisma: PrismaStub = {
    order: {
      async findUnique(args) {
        if (args.where.id === order.id || args.where.stripePaymentIntentId === order.stripePaymentIntentId) {
          return order;
        }
        return null;
      },
      async update(args) {
        if (args.where.id === order.id) {
          order.status = args.data.status;
        }
        return order;
      },
      async updateMany() {
        return { count: 1 };
      }
    },
    webhookEvent: {
      async create() {
        return { id: 'evt-late-success-rec' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  const intent = {
    id: order.stripePaymentIntentId,
    metadata: {}
  } as unknown as Stripe.PaymentIntent;
  const event = {
    id: 'evt_late_success',
    type: 'payment_intent.succeeded',
    data: { object: intent }
  } as unknown as Stripe.Event;

  let notifiedCount = 0;
  await processStripeWebhookEvent({ event, prisma: prisma as any, notifyPaid: async () => { notifiedCount += 1; } });

  assert.equal(order.status, 'refunded');
  assert.equal(order.paidAt?.getTime(), paidAt.getTime());
  assert.equal(order.notifiedAt?.getTime(), notifiedAt.getTime());
  assert.equal(notifiedCount, 0);
  console.log('✓ Stripe: success after refund does not regress');
}

void (async () => {
  await testDeduplicatesStripeEvents();
  await testOutOfOrderStripeFailureDoesNotRegress();
  await testStripeRefundsAfterSuccess();
  await testRefundedOrderIgnoresPaymentSuccess();
  await testFailedOrderIgnoresPaymentSuccess();
  await testStripeSuccessAfterRefundDoesNotRegress();
})();
