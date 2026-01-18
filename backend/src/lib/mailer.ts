/**
 * @file Notification helpers that sync buyer information with MailerLite when
 * orders succeed. The functions here are invoked from checkout and webhook
 * routes ({@link ../routes/checkout.ts}, {@link ../routes/webhooks-stripe.ts},
 * {@link ../routes/webhooks-paypal.ts}) and rely on the MailerLite client in
 * {@link ./mailerlite.ts} plus product metadata from {@link ../../spec.json}.
 */

import spec from '../config/spec.js';
import { subscribeBuyer as subscribeBuyerToMailerLite } from './mailerlite';

type Buyer = {
  id: string;
  email: string;
  firstName: string;
  lastName: string;
  marketingOptIn?: boolean | null;
  mailerLiteSubscriberId?: string | null;
  marketingStatus?: string | null;
};

export type NotifiableOrder = {
  buyer: Buyer;
  items: { sku: string }[];
};

/**
 * Subscribes a buyer to the provided MailerLite groups using environment
 * variables. Used internally by higher-level notification helpers.
 */
async function subscribeToMailerLite(buyer: Buyer, groupEnvKeys: string[]) {
  const groupIds = groupEnvKeys
    .map((key) => (key ? process.env[key] : undefined))
    .filter((id): id is string => Boolean(id));
  if (groupIds.length === 0) return;
  try {
    await subscribeBuyerToMailerLite(buyer.email, buyer.firstName, buyer.lastName, groupIds);
  } catch (err) {
    console.error('Failed to subscribe buyer to MailerLite groups');
  }
}

/**
 * Adds a buyer to the MailerLite group associated with a purchased product and
 * optionally the global marketing newsletter. Called by checkout and webhook
 * routes after successful payments.
 */
export async function notifyOnPaid(order: NotifiableOrder) {
  const primaryProductSku = order.items.find((item) =>
    spec.products.some((product) => product.id === item.sku)
  )?.sku;
  if (primaryProductSku) {
    const product = spec.products.find((p) => p.id === primaryProductSku) as any;
    if (product?.mailerliteGroup) {
      await subscribeToMailerLite(order.buyer, [product.mailerliteGroup]);
    }
  }

  if (order.buyer.marketingOptIn && !order.buyer.mailerLiteSubscriberId && !order.buyer.marketingStatus) {
    await subscribeToNewsletter(order.buyer);
  }
}

/**
 * Subscribes a buyer to the general newsletter group defined in the shared
 * spec file.
 */
export async function subscribeToNewsletter(buyer: Buyer) {
  if (!spec.esp.groups.newsletter) return;
  await subscribeToMailerLite(buyer, [spec.esp.groups.newsletter]);
}
