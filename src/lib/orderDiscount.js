// --- Invoice discounts --------------------------------------------------------------
// Line prices on an order are the standard price list (dealer / distributor /
// buying group / retailer), so a program discount has to be applied on the
// INVOICE. This module describes what the invoice needs, for the team emails
// (Hannah invoices in QuickBooks from the "Shipment Booked" email), the order
// screens and the QBO PDF:
//
//   - invoiceDiscountPct / invoiceDiscountNote on the order: a discount still
//     to apply on the invoice (e.g. a 7% prebook discount)
//   - showOrder: show-order pricing, already applied to the line prices at
//     import (5% off existing products, 10% off NEW)
//   - type "preorder" with no discount recorded: flagged so the program
//     discount gets confirmed instead of silently missed
//
// Shared by the browser app and the server cron -- no imports.

// 2027 prebook program tiers (pricing workbook "Programs" sheet). Chosen by
// the order's merchandise value as a starting suggestion; the tier really
// follows the customer's total seasonal commitment, so it stays editable.
export const PREBOOK_TIERS = {
  dealer: [
    [5000, 0.1],
    [2500, 0.07],
    [1000, 0.05],
  ],
  distributor: [
    [25000, 0.07],
    [10000, 0.05],
    [5000, 0.03],
  ],
};

const filledQty = (l) => (l.qtyFilled != null ? l.qtyFilled : l.qty);
export const orderMerch = (o, { ordered = false } = {}) =>
  (o.lines || []).reduce((s, l) => s + (ordered ? l.qty : filledQty(l)) * (l.price || 0), 0);

const channelKey = (o) => {
  const c = String(o.channel || o.type || "").toLowerCase();
  if (c.startsWith("distributor")) return "distributor";
  if (c === "dealer" || c === "" || c === "standard" || c === "preorder") return "dealer";
  return null; // buying group / big box: account-specific programs
};

/** Suggested prebook discount (fraction) for an order value, or null. */
export function suggestPrebookPct(channel, merch) {
  const tiers = PREBOOK_TIERS[channelKey({ channel })];
  if (!tiers) return null;
  const t = tiers.find(([min]) => merch >= min);
  return t ? t[1] : 0;
}

export const pctLabel = (p) => `${Math.round((p || 0) * 1000) / 10}%`;
const money = (n) => `$${(n || 0).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/**
 * What the invoice needs for this order.
 * @returns {null | {
 *   tag: string,            // short subject/badge tag, e.g. "PRE-ORDER 7% OFF"
 *   title: string,          // callout heading
 *   lines: string[],        // callout detail lines
 *   pct: number,            // discount to apply on the invoice (0 if none)
 *   amount: number,         // that discount in dollars (on shipped/filled units)
 *   needsReview: boolean,   // pre-order with no discount recorded
 * }}
 */
export function invoiceDiscountInfo(order) {
  if (!order) return null;
  const isPre = order.type === "preorder";
  const pct = Number(order.invoiceDiscountPct) || 0;
  const recorded = order.invoiceDiscountPct != null && order.invoiceDiscountPct !== "";
  if (!isPre && !order.showOrder && pct <= 0) return null;

  const merch = orderMerch(order);
  const amount = Math.round(merch * pct * 100) / 100;
  const lines = [];
  const tags = [];
  let title;

  if (pct > 0) {
    const what = order.invoiceDiscountNote || (isPre ? "Prebook discount" : "Discount");
    title = `APPLY ${pctLabel(pct)} ${what.toUpperCase()} ON THE INVOICE`;
    lines.push(
      `${what}: ${pctLabel(pct)} off ${money(merch)} merchandise = -${money(amount)} (invoice total ${money(merch - amount)} before freight).`,
      "Line prices on this order are standard pricing -- the discount is NOT in them.",
    );
    tags.push(`${isPre ? "PRE-ORDER " : ""}${pctLabel(pct)} OFF`);
  } else if (isPre) {
    const sugg = suggestPrebookPct(order.channel, orderMerch(order, { ordered: true }));
    title = recorded ? "PRE-ORDER -- NO DISCOUNT (confirmed)" : "PRE-ORDER -- CONFIRM PREBOOK DISCOUNT";
    lines.push(
      recorded
        ? "Prebook discount was set to 0% on this order. Line prices are standard pricing."
        : `No prebook discount is recorded on this order. Line prices are standard pricing -- check the customer's prebook program before invoicing${sugg ? ` (tier for this order size: ${pctLabel(sugg)})` : ""}.`,
    );
    tags.push(recorded ? "PRE-ORDER" : "PRE-ORDER: CHECK DISCOUNT");
  }

  if (order.showOrder) {
    if (!title) title = "SHOW ORDER PRICING";
    lines.push(
      "Show order: show pricing (5% off existing products, 10% off NEW products) is ALREADY applied to the line prices -- do not discount again.",
    );
    tags.push("SHOW ORDER");
  }

  return {
    tag: tags.join(" + "),
    title,
    lines,
    pct,
    amount,
    needsReview: isPre && !recorded,
  };
}
