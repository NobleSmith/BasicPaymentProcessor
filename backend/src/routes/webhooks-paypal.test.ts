/**
 * @file Tests covering the PayPal webhook handler. These checks validate that
 * {@link ./paypal-webhook-handler.ts} updates orders correctly and rejects
 * invalid signatures when wired into the production router.
 */

import assert from 'node:assert/strict';
import type { IncomingHttpHeaders } from 'http';
import { Prisma } from '@prisma/client';
import { createPayPalWebhookHandler } from './paypal-webhook-handler.js';

type Handler = ReturnType<typeof createPayPalWebhookHandler>;

type PrismaStub = {
  order: {
    findUnique: (args: { where: { paypalOrderId: string }; include?: { buyer: true; items: true } }) => Promise<any>;
    updateMany: (args: {
      where: { id: string; OR?: Array<{ status?: { not: string }; paidAt?: null }> };
      data: { status?: string; paidAt?: Date; notifiedAt?: Date };
    }) => Promise<{ count: number }>;
  };
  webhookEvent: {
    create: (args: { data: { provider: string; eventId: string; type?: string; orderId?: string | null } }) => Promise<{ id: string }>;
  };
  $transaction: <T>(fn: (tx: PrismaStub) => Promise<T>) => Promise<T>;
};

/**
 * Minimal mock response supporting the subset of Express APIs exercised during
 * webhook handling.
 */
class MockResponse {
  statusCode = 200;
  body: unknown;
  headers: Record<string, unknown> = {};

  status(code: number) {
    this.statusCode = code;
    return this;
  }

  json(payload: unknown) {
    this.body = payload;
    this.headers['content-type'] = 'application/json; charset=utf-8';
    return this;
  }

  send(payload: unknown) {
    this.body = payload;
    return this;
  }
}

/**
 * Builds a mock request with a JSON buffer body to simulate PayPal callbacks.
 */
function createRequest(body: object, headers: IncomingHttpHeaders = {}) {
  return {
    body: Buffer.from(JSON.stringify(body), 'utf8'),
    headers
  };
}

/**
 * Ensures completed capture events update the order status and trigger
 * notifications.
 */
async function testProcessesCompletedCapture() {
  const updated: { status: string; orderId: string }[] = [];
  const order = {
    id: 'order-1',
    status: 'pending',
    paidAt: null as Date | null,
    notifiedAt: null as Date | null,
    buyer: { email: 'test@example.com', firstName: 'Test', lastName: 'User', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  const prisma: PrismaStub = {
    order: {
      async findUnique() {
        return order;
      },
      async updateMany(args) {
        if (args.data.status) {
          order.status = args.data.status;
        }
        if (args.data.paidAt) {
          order.paidAt = args.data.paidAt;
        }
        if (args.data.notifiedAt) {
          order.notifiedAt = args.data.notifiedAt;
        }
        if (args.data.status) {
          updated.push({ status: order.status, orderId: args.where.id });
        }
        return { count: 1 };
      }
    },
    webhookEvent: {
      async create() {
        return { id: 'evt-1' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  let notifiedCount = 0;
  const handler: Handler = createPayPalWebhookHandler({
    verifySignature: async () => true,
    prisma: prisma as any,
    notifyPaid: async (_order) => {
      notifiedCount += 1;
    }
  });

  const request = createRequest({
    id: 'evt-1',
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      supplementary_data: { related_ids: { order_id: 'ORDER-123' } }
    }
  });
  const response = new MockResponse();

  await handler(request as any, response as any);

  assert.equal(response.statusCode, 200);
  assert.deepEqual(response.body, { received: true });
  assert.deepEqual(updated, [{ status: 'succeeded', orderId: 'order-1' }]);
  assert.equal(notifiedCount, 1);
  console.log('✓ processes completed PayPal capture and notifies buyer');
}

/**
 * Confirms that webhook requests with failing signature verification are
 * rejected before any side effects occur.
 */
async function testRejectsInvalidSignature() {
  const handler: Handler = createPayPalWebhookHandler({
    verifySignature: async () => false,
    prisma: {
      order: {
        async findUnique() {
          throw new Error('should not find');
        },
        async updateMany() {
          throw new Error('should not update');
        }
      },
      webhookEvent: {
        async create() {
          throw new Error('should not create');
        }
      },
      async $transaction() {
        throw new Error('should not transact');
      }
    } as any,
    notifyPaid: async (_order) => {
      throw new Error('should not notify');
    }
  });

  const request = createRequest({
    id: 'evt-2',
    event_type: 'PAYMENT.CAPTURE.DENIED',
    resource: { supplementary_data: { related_ids: { order_id: 'ORDER-456' } } }
  });
  const response = new MockResponse();

  await handler(request as any, response as any);

  assert.equal(response.statusCode, 400);
  assert.equal(response.body, 'Invalid PayPal signature');
  console.log('✓ rejects PayPal webhook with invalid signature');
}

async function testDeduplicatesWebhookEvents() {
  const order = {
    id: 'order-dup',
    status: 'pending',
    paidAt: null as Date | null,
    notifiedAt: null as Date | null,
    buyer: { email: 'dup@example.com', firstName: 'Dup', lastName: 'User', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  const seen = new Set<string>();
  const prisma: PrismaStub = {
    order: {
      async findUnique() {
        return order;
      },
      async updateMany(args) {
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
  const handler: Handler = createPayPalWebhookHandler({
    verifySignature: async () => true,
    prisma: prisma as any,
    notifyPaid: async () => {
      notifiedCount += 1;
    }
  });

  const request = createRequest({
    id: 'evt-dup',
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      supplementary_data: { related_ids: { order_id: 'ORDER-123' } }
    }
  });

  await handler(request as any, new MockResponse() as any);
  await handler(request as any, new MockResponse() as any);

  assert.equal(notifiedCount, 1);
  assert.equal(order.notifiedAt !== null, true);
  console.log('✓ deduplicates PayPal webhook events');
}

async function testConcurrentDuplicateWebhookDeliveriesNotifyOnce() {
  const order = {
    id: 'order-concurrent',
    status: 'processing',
    paypalOrderId: 'pp_order_concurrent',
    paidAt: null as Date | null,
    notifiedAt: null as Date | null,
    buyer: { email: 'concurrent@example.com', firstName: 'Concurrent', lastName: 'User', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  const createdEvents: string[] = [];
  const seen = new Set<string>();
  const prisma: PrismaStub = {
    order: {
      async findUnique() {
        return order;
      },
      async updateMany(args) {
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
      async create(args) {
        if (seen.has(args.data.eventId)) {
          throw new Prisma.PrismaClientKnownRequestError('Duplicate', {
            code: 'P2002',
            clientVersion: 'test'
          });
        }
        seen.add(args.data.eventId);
        createdEvents.push(args.data.eventId);
        return { id: 'evt-concurrent' };
      }
    },
    async $transaction(fn) {
      return fn(prisma);
    }
  };

  let notifiedCount = 0;
  const handler: Handler = createPayPalWebhookHandler({
    verifySignature: async () => true,
    prisma: prisma as any,
    notifyPaid: async () => {
      notifiedCount += 1;
    }
  });

  const payload = {
    id: 'wh_concurrent_dupe',
    event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: {
      supplementary_data: { related_ids: { order_id: 'pp_order_concurrent' } }
    }
  };
  const requestA = createRequest(payload);
  const requestB = createRequest(payload);

  await Promise.all([
    handler(requestA as any, new MockResponse() as any),
    handler(requestB as any, new MockResponse() as any)
  ]);

  assert.equal(notifiedCount, 1);
  assert.equal(order.status, 'succeeded');
  assert.equal(order.paidAt !== null, true);
  assert.equal(order.notifiedAt !== null, true);
  assert.equal(createdEvents.length, 1);
  assert.equal(createdEvents[0], 'wh_concurrent_dupe');
  console.log('✓ PayPal concurrent duplicate webhook deliveries notify only once');
}

async function testOutOfOrderWebhookDoesNotRegress() {
  const order = {
    id: 'order-ooo',
    status: 'succeeded',
    paidAt: new Date(),
    notifiedAt: null as Date | null,
    buyer: { email: 'order@example.com', firstName: 'Order', lastName: 'User', marketingOptIn: false },
    items: [{ sku: 'primary-challenge' }]
  };
  const prisma: PrismaStub = {
    order: {
      async findUnique() {
        return order;
      },
      async updateMany(args) {
        if (args.data.status) {
          order.status = args.data.status;
        }
        if (args.data.paidAt) {
          order.paidAt = args.data.paidAt;
        }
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

  const handler: Handler = createPayPalWebhookHandler({
    verifySignature: async () => true,
    prisma: prisma as any,
    notifyPaid: async () => {}
  });

  const request = createRequest({
    id: 'evt-denied',
    event_type: 'PAYMENT.CAPTURE.DENIED',
    resource: { supplementary_data: { related_ids: { order_id: 'ORDER-123' } } }
  });

  await handler(request as any, new MockResponse() as any);

  assert.equal(order.status, 'succeeded');
  console.log('✓ ignores out-of-order PayPal webhook that would regress status');
}

void (async () => {
  await testProcessesCompletedCapture();
  await testRejectsInvalidSignature();
  await testDeduplicatesWebhookEvents();
  await testConcurrentDuplicateWebhookDeliveriesNotifyOnce();
  await testOutOfOrderWebhookDoesNotRegress();
})();
