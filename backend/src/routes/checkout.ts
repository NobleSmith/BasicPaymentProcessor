/**
 * @file Express router implementing the checkout API. It orchestrates schema
 * validation, order persistence, payment initiation, and post-purchase
 * notifications by coordinating helpers from `lib/` modules and the
 * environment-driven configuration in {@link ../config/payments.ts}.
 */

import { Router, Request, Response } from 'express';
import { Prisma } from '@prisma/client';
import Stripe from 'stripe';
import spec from '../config/spec.js';
import prisma from '../lib/prisma';
import { validateCheckout } from '../lib/validator';
import { computeAmount } from '../lib/pricing';
import { getStripeSecretKey, isPayPalEnabled } from '../config/payments';
import { createPayPalOrder } from '../lib/paypal';
import { subscribeBuyer } from '../lib/mailerlite';

/**
 * Router containing the checkout session and confirmation endpoints exposed by
 * {@link ../server.ts}.
 */
const router = Router();
const stripeSecretKey = getStripeSecretKey();
const stripe = stripeSecretKey ? new Stripe(stripeSecretKey, { apiVersion: '2022-11-15' }) : undefined;

type CardMetadataSource = {
  cardholderName?: string;
  last4?: string;
  brand?: string;
  expMonth?: number;
  expYear?: number;
  hasCvc?: boolean;
};

function buildCardMetadata(card: unknown): Record<string, string> {
  if (!card || typeof card !== 'object') {
    return {};
  }
  const source = card as CardMetadataSource;
  const metadata: Record<string, string> = {};
  if (source.cardholderName) {
    metadata.cardholder_name = String(source.cardholderName);
  }
  if (source.brand) {
    metadata.card_brand = String(source.brand);
  }
  if (source.last4) {
    metadata.card_last4 = String(source.last4).slice(-4);
  }
  if (typeof source.expMonth === 'number' && typeof source.expYear === 'number') {
    const month = Math.max(1, Math.min(12, source.expMonth));
    metadata.card_expiry = `${String(month).padStart(2, '0')}/${source.expYear}`;
  }
  if (source.hasCvc) {
    metadata.card_cvc_provided = 'true';
  }
  return metadata;
}

function getRequestOrigin(req: Request): string {
  const originHeader = req.headers.origin;
  if (typeof originHeader === 'string' && originHeader.length > 0) {
    return originHeader;
  }
  return `${req.protocol}://${req.get('host')}`;
}

function respondToPrismaError(res: Response, err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError) {
    res.status(500).json({ error: 'Database error', message: err.message, code: err.code });
    return true;
  }
  return false;
}

function resolveProduct(productId?: string) {
  if (productId) {
    const selected = spec.products.find((product) => product.id === productId);
    if (selected) {
      return selected;
    }
  }
  if (spec.products.length === 0) {
    throw new Error('No products configured');
  }
  return spec.products[0];
}

async function applyMarketingOptIn({
  buyer,
  productDef,
  marketingOptIn
}: {
  buyer: { id: string; email: string; firstName: string; lastName: string };
  productDef: { mailerliteGroup?: string } | undefined;
  marketingOptIn?: boolean;
}) {
  if (!marketingOptIn) {
    return;
  }

  const marketingUpdate: {
    marketingOptIn: boolean;
    mailerLiteSubscriberId?: string;
    marketingStatus?: string;
    marketingStatusAt?: Date;
  } = { marketingOptIn: true };

  const groupIds = new Set<string>();
  const newsletterGroupId = process.env.ML_GROUP_NEWSLETTER;
  if (newsletterGroupId) {
    groupIds.add(newsletterGroupId);
  }
  const productGroupKey = productDef?.mailerliteGroup;
  if (productGroupKey) {
    const productGroupId = process.env[productGroupKey];
    if (productGroupId) {
      groupIds.add(productGroupId);
    }
  }

  let subscriptionResult: Awaited<ReturnType<typeof subscribeBuyer>> | null = null;
  if (groupIds.size > 0) {
    try {
      subscriptionResult = await subscribeBuyer(buyer.email, buyer.firstName, buyer.lastName, Array.from(groupIds));
    } catch (err) {
      console.error('Failed to subscribe buyer to MailerLite');
    }
  }

  if (subscriptionResult?.id) {
    marketingUpdate.mailerLiteSubscriberId = subscriptionResult.id;
  }
  if (subscriptionResult?.status) {
    marketingUpdate.marketingStatus = subscriptionResult.status;
    marketingUpdate.marketingStatusAt = new Date();
  } else {
    marketingUpdate.marketingStatus = 'subscribed';
    marketingUpdate.marketingStatusAt = new Date();
  }

  await prisma.buyer.update({ where: { id: buyer.id }, data: marketingUpdate });
}

/**
 * Initiates a checkout session. Validates the request, calculates pricing,
 * creates order records, and returns payment instructions for Stripe or PayPal.
 */
router.post('/session', async (req, res) => {
  if (!validateCheckout(req.body)) {
    return res.status(400).json({ errors: validateCheckout.errors });
  }
  const body = req.body as any;

  if (body.gift?.isGift && !body.gift.recipient?.email) {
    return res.status(400).json({ error: 'Recipient required for gifts' });
  }

  const productDef = spec.products.find((p) => p.id === body.product.id);
  if (!productDef) {
    return res.status(400).json({ error: 'Invalid product' });
  }

  const { subtotal: subtotalCents, discount: discountCents, tax: taxCents, total: totalCents } = computeAmount(
    productDef.priceCents,
    body.addons,
    body.payment.coupon
  );

  const method = body.payment.method;
  const paypalEnabled = isPayPalEnabled();
  const cardMetadata = buildCardMetadata(method === 'card' ? body.payment.card : undefined);
  if (method === 'afterpay_clearpay' || method === 'klarna') {
    const rule = spec.rules.bnplEligibility[method as 'afterpay_clearpay' | 'klarna'];
    if (totalCents < rule.minCents || totalCents > rule.maxCents) {
      return res.status(400).json({ error: 'Amount not eligible for BNPL' });
    }
  }

  const buyerEmail: string = body.buyer.email.trim();
  const buyerFirstName: string = body.buyer.firstName.trim();
  const buyerLastName: string = body.buyer.lastName.trim();

  let buyer: Awaited<ReturnType<typeof prisma.buyer.upsert>>;
  try {
    buyer = await prisma.buyer.upsert({
      where: { email: buyerEmail },
      update: { firstName: buyerFirstName, lastName: buyerLastName },
      create: { email: buyerEmail, firstName: buyerFirstName, lastName: buyerLastName }
    });
  } catch (err) {
    if (respondToPrismaError(res, err)) {
      return;
    }
    return res.status(500).json({ error: 'Database error', message: (err as Error).message });
  }

  await applyMarketingOptIn({
    buyer,
    productDef: productDef as { mailerliteGroup?: string },
    marketingOptIn: body.consents?.marketingOptIn === true
  });

  let giftId: string | undefined;
  if (body.gift) {
    const gift = await prisma.gift.create({
      data: {
        isGift: body.gift.isGift,
        recipientEmail: body.gift.recipient?.email,
        recipientFirstName: body.gift.recipient?.firstName,
        recipientLastName: body.gift.recipient?.lastName,
        note: body.gift.recipient?.note,
        deliverAt: body.gift.recipient?.deliverAt ? new Date(body.gift.recipient.deliverAt) : undefined
      }
    });
    giftId = gift.id;
  }

  const order = await prisma.order.create({
    data: {
      status: method === 'paypal' && !paypalEnabled ? 'paypal_pending_setup' : 'pending',
      rail: method === 'paypal' ? 'paypal' : 'stripe',
      subtotalCents,
      discountCents,
      taxCents,
      totalCents,
      currency: spec.meta.currency,
      couponCode: body.payment.coupon ? body.payment.coupon.toUpperCase() : null,
      buyerId: buyer.id,
      giftId
    }
  });

  await prisma.orderItem.create({
    data: {
      orderId: order.id,
      sku: productDef.id,
      name: productDef.name,
      unitPriceCents: productDef.priceCents,
      qty: 1
    }
  });
  for (const addon of body.addons || []) {
    if (addon.selected) {
      const def = spec.addons.find((a) => a.id === addon.id);
      if (def) {
        await prisma.orderItem.create({
          data: {
            orderId: order.id,
            sku: def.id,
            name: def.name,
            unitPriceCents: def.priceCents,
            qty: 1
          }
        });
      }
    }
  }

  if (method === 'paypal') {
    if (!paypalEnabled) {
      return res.status(400).json({
        error: 'PayPal not available yet',
        message: 'PayPal is not configured yet. Please choose another payment method or try again later.'
      });
    }
    const pp = await createPayPalOrder(totalCents, spec.meta.currency, order.id);
    const approvalUrl = pp.links?.find((l: any) => l.rel === 'approve')?.href;
    await prisma.order.update({ where: { id: order.id }, data: { paypalOrderId: pp.id } });
    return res.json({
      orderId: order.id,
      amountSummary: {
        subtotalCents,
        discountCents,
        taxCents,
        totalCents
      },
      payment: { rail: 'paypal', approvalUrl, orderId: pp.id }
    });
  }

  if (!stripe) {
    return res.status(500).json({ error: 'Stripe configuration missing' });
  }

  const intent = await stripe.paymentIntents.create(
    {
      amount: totalCents,
      currency: spec.meta.currency.toLowerCase(),
      metadata: { orderId: order.id, ...cardMetadata },
      automatic_payment_methods: { enabled: true }
    },
    {
      idempotencyKey: `order:${order.id}`
    }
  );
  await prisma.order.update({ where: { id: order.id }, data: { stripePaymentIntentId: intent.id } });
  return res.json({
    orderId: order.id,
    amountSummary: { subtotalCents, discountCents, taxCents, totalCents },
    payment: {
      rail: 'stripe',
      intentType: 'payment_intent',
      clientSecret: intent.client_secret,
      customerId: intent.customer as string,
      supportedWallets: ['apple_pay'],
      allowedApm: ['afterpay_clearpay', 'klarna']
    }
  });
});

/**
 * Creates a Stripe PaymentIntent for the Payment Element demo flow.
 */
router.post('/payment-intent', async (req, res) => {
  const { productId, buyer, consents, coupon } = req.body as {
    productId?: string;
    buyer?: { email?: string; firstName?: string; lastName?: string };
    consents?: { marketingOptIn?: boolean };
    coupon?: string | null;
  };

  if (!buyer?.email || !buyer.firstName || !buyer.lastName) {
    return res.status(400).json({ error: 'Buyer name and email are required' });
  }

  const productDef = resolveProduct(productId);
  const { subtotal: subtotalCents, discount: discountCents, tax: taxCents, total: totalCents } = computeAmount(
    productDef.priceCents,
    [],
    coupon ?? undefined
  );

  let buyerRecord: Awaited<ReturnType<typeof prisma.buyer.upsert>>;
  try {
    buyerRecord = await prisma.buyer.upsert({
      where: { email: buyer.email.trim() },
      update: { firstName: buyer.firstName.trim(), lastName: buyer.lastName.trim() },
      create: { email: buyer.email.trim(), firstName: buyer.firstName.trim(), lastName: buyer.lastName.trim() }
    });
  } catch (err) {
    if (respondToPrismaError(res, err)) {
      return;
    }
    return res.status(500).json({ error: 'Database error', message: (err as Error).message });
  }

  await applyMarketingOptIn({
    buyer: buyerRecord,
    productDef: productDef as { mailerliteGroup?: string },
    marketingOptIn: consents?.marketingOptIn === true
  });

  const order = await prisma.order.create({
    data: {
      status: 'pending',
      rail: 'stripe',
      subtotalCents,
      discountCents,
      taxCents,
      totalCents,
      currency: spec.meta.currency,
      couponCode: coupon ? coupon.toUpperCase() : null,
      buyerId: buyerRecord.id
    }
  });

  await prisma.orderItem.create({
    data: {
      orderId: order.id,
      sku: productDef.id,
      name: productDef.name,
      unitPriceCents: productDef.priceCents,
      qty: 1
    }
  });

  if (!stripe) {
    return res.status(500).json({ error: 'Stripe configuration missing' });
  }

  const intent = await stripe.paymentIntents.create(
    {
      amount: totalCents,
      currency: spec.meta.currency.toLowerCase(),
      metadata: { orderId: order.id },
      automatic_payment_methods: { enabled: true }
    },
    { idempotencyKey: `order:${order.id}` }
  );

  await prisma.order.update({ where: { id: order.id }, data: { stripePaymentIntentId: intent.id } });

  return res.json({
    orderId: order.id,
    clientSecret: intent.client_secret,
    amountSummary: { subtotalCents, discountCents, taxCents, totalCents },
    currency: spec.meta.currency
  });
});

/**
 * Creates a Stripe Checkout Session for the hosted checkout flow.
 */
router.post('/stripe-checkout', async (req, res) => {
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe configuration missing' });
  }

  const { productId, buyer, consents, coupon } = req.body as {
    productId?: string;
    buyer?: { email?: string; firstName?: string; lastName?: string };
    consents?: { marketingOptIn?: boolean };
    coupon?: string | null;
  };

  if (!buyer?.email || !buyer.firstName || !buyer.lastName) {
    return res.status(400).json({ error: 'Buyer name and email are required' });
  }

  const productDef = resolveProduct(productId);
  const { subtotal: subtotalCents, discount: discountCents, tax: taxCents, total: totalCents } = computeAmount(
    productDef.priceCents,
    [],
    coupon ?? undefined
  );

  let buyerRecord: Awaited<ReturnType<typeof prisma.buyer.upsert>>;
  try {
    buyerRecord = await prisma.buyer.upsert({
      where: { email: buyer.email.trim() },
      update: { firstName: buyer.firstName.trim(), lastName: buyer.lastName.trim() },
      create: { email: buyer.email.trim(), firstName: buyer.firstName.trim(), lastName: buyer.lastName.trim() }
    });
  } catch (err) {
    if (respondToPrismaError(res, err)) {
      return;
    }
    return res.status(500).json({ error: 'Database error', message: (err as Error).message });
  }

  await applyMarketingOptIn({
    buyer: buyerRecord,
    productDef: productDef as { mailerliteGroup?: string },
    marketingOptIn: consents?.marketingOptIn === true
  });

  const order = await prisma.order.create({
    data: {
      status: 'pending',
      rail: 'stripe',
      subtotalCents,
      discountCents,
      taxCents,
      totalCents,
      currency: spec.meta.currency,
      couponCode: coupon ? coupon.toUpperCase() : null,
      buyerId: buyerRecord.id
    }
  });

  await prisma.orderItem.create({
    data: {
      orderId: order.id,
      sku: productDef.id,
      name: productDef.name,
      unitPriceCents: productDef.priceCents,
      qty: 1
    }
  });

  const origin = getRequestOrigin(req);
  const successUrl = new URL('/success.html', origin);
  successUrl.searchParams.set('session_id', '{CHECKOUT_SESSION_ID}');
  const cancelUrl = new URL('/index.html', origin);
  cancelUrl.searchParams.set('canceled', 'true');

  const session = await stripe.checkout.sessions.create({
    mode: 'payment',
    customer_email: buyerRecord.email,
    line_items: [
      {
        price_data: {
          currency: spec.meta.currency.toLowerCase(),
          unit_amount: totalCents,
          product_data: {
            name: productDef.name
          }
        },
        quantity: 1
      }
    ],
    success_url: successUrl.toString(),
    cancel_url: cancelUrl.toString(),
    metadata: { orderId: order.id },
    payment_intent_data: {
      metadata: { orderId: order.id }
    }
  });

  const intentId = typeof session.payment_intent === 'string' ? session.payment_intent : session.payment_intent?.id;
  if (intentId) {
    await prisma.order.update({ where: { id: order.id }, data: { stripePaymentIntentId: intentId } });
  }

  return res.json({ sessionId: session.id, url: session.url, orderId: order.id });
});

/**
 * Retrieves Stripe session details for the success page.
 */
router.get('/stripe-session/:sessionId', async (req, res) => {
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe configuration missing' });
  }

  const session = await stripe.checkout.sessions.retrieve(req.params.sessionId, {
    expand: ['payment_intent']
  });

  const orderId = session.metadata?.orderId;
  const order = orderId
    ? await prisma.order.findUnique({ where: { id: orderId }, include: { buyer: true, items: true } })
    : null;

  return res.json({
    session: {
      id: session.id,
      amountTotal: session.amount_total,
      currency: session.currency,
      customerEmail: session.customer_details?.email ?? session.customer_email,
      paymentStatus: session.payment_status
    },
    order
  });
});

/**
 * Retrieves Stripe PaymentIntent details for the Payment Element flow.
 */
router.get('/stripe-payment-intent/:intentId', async (req, res) => {
  if (!stripe) {
    return res.status(500).json({ error: 'Stripe configuration missing' });
  }

  const intent = await stripe.paymentIntents.retrieve(req.params.intentId);
  const order = await prisma.order.findFirst({
    where: { stripePaymentIntentId: intent.id },
    include: { buyer: true, items: true }
  });

  return res.json({
    intent: {
      id: intent.id,
      amount: intent.amount,
      currency: intent.currency,
      status: intent.status
    },
    order
  });
});

/**
 * Confirms payment completion for an order, returning read-only status details
 * without mutating stored order records.
 */
router.post('/confirm', async (req, res) => {
  const { orderId, rail, intentId } = req.body as {
    orderId?: string;
    rail: string;
    intentId: string;
  };

  let status = 'failed';
  let order: any = null;
  try {
    if (rail === 'stripe') {
      if (!stripe) {
        return res.status(500).json({ error: 'Stripe configuration missing' });
      }
      const pi = await stripe.paymentIntents.retrieve(intentId);
      status = pi.status;
      order = await prisma.order.findFirst({
        where: { stripePaymentIntentId: pi.id },
        include: { buyer: true, items: true }
      });
      if (!order && pi.metadata?.orderId) {
        order = await prisma.order.findUnique({
          where: { id: pi.metadata.orderId },
          include: { buyer: true, items: true }
        });
      }
    } else if (rail === 'paypal') {
      order = orderId
        ? await prisma.order.findUnique({ where: { id: orderId }, include: { buyer: true, items: true } })
        : await prisma.order.findFirst({ where: { paypalOrderId: intentId }, include: { buyer: true, items: true } });
      status = order?.status ?? 'pending';
    } else {
      return res.status(400).json({ error: 'Unsupported payment rail' });
    }
  } catch (err) {
    return res.status(502).json({ error: (err as Error).message });
  }

  if (!order) {
    return res.status(404).json({ error: 'Order not found' });
  }

  return res.json({ status, receiptUrl: null, accessUrl: null, order });
});

export default router;
