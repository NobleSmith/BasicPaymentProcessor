/**
 * @file Pricing utilities that compute totals for checkout submissions. The
 * checkout router ({@link ../routes/checkout.ts}) relies on this helper and the
 * shared {@link ../../spec.json} metadata to determine the amount to charge and
 * persist to the database.
 */

import spec from '../config/spec.js';

type AddonSelection = { id: string; selected: boolean }[];

/**
 * Calculates subtotal, discount, tax, and total values for an order based on
 * the selected addons and coupon code.
 */
export function computeAmount(
  productPriceCents: number,
  addons: AddonSelection = [],
  coupon?: string
) {
  let subtotal = productPriceCents;
  for (const sel of addons) {
    const def = spec.addons.find((a) => a.id === sel.id);
    if (def && sel.selected) subtotal += def.priceCents;
  }
  let discount = 0;
  if (coupon) {
    const normalized = coupon.trim().toUpperCase().slice(0, spec.pricing.couponPolicy.maxLength);
    if (normalized === 'TEST10') discount = Math.round(subtotal * 0.1);
    else if (normalized === 'SAVE500') discount = 500;
  }
  const tax = 0;
  const total = subtotal - discount + tax;
  return { subtotal, discount, tax, total };
}
