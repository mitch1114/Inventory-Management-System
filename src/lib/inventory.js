import { LOCKING, STAGE_LABEL } from "./constants";
import { uid, nowIso, todayIso, nextSoNumber, fmtNum } from "./utils";
import { lockedByProduct, preOrderCoverage, isHeldPreorder, priorityDate, backorderLevel } from "./preorderRelease.js";
import { snapshotLineCosts } from "./orderMargin";

export { preOrderCoverage };

// --- Core inventory engine ----------------------------------------------------
// available = onHand - locked - preOrderReserved
//   locked           = filled units in confirmed/picked/booked orders
//   preOrderReserved = on-hand stock set aside for held pre-orders' unfilled
//                      units (see preOrderCoverage in preorderRelease.js)
// onHand only decrements when "shipped"

const lineFilled = (l) => (l.qtyFilled != null ? l.qtyFilled : l.qty);
const lineBO = (l) => (l.qtyBackordered != null ? l.qtyBackordered : 0);

export function computeInventory(products, salesOrders) {
  const locked = lockedByProduct(salesOrders);
  const bord = {};
  const preLocked = {}; // pre-order units already filled (subset of locked)
  const preBO = {}; // pre-order units not yet filled
  (salesOrders || []).forEach((o) => {
    if (!LOCKING.has(o.fulfillmentStage)) return;
    const isPre = o.type === "preorder";
    (o.lines || []).forEach((l) => {
      const filled = lineFilled(l);
      const bo = lineBO(l);
      if (bo > 0) bord[l.productId] = (bord[l.productId] || 0) + bo;
      if (isPre) {
        if (filled > 0) preLocked[l.productId] = (preLocked[l.productId] || 0) + filled;
        if (bo > 0) preBO[l.productId] = (preBO[l.productId] || 0) + bo;
      }
    });
  });
  const { byProduct: reserved } = preOrderCoverage(products, salesOrders, locked);
  return products.map((p) => {
    const res = reserved[p.id] || 0;
    const lk = locked[p.id] || 0;
    return {
      ...p,
      locked: lk,
      // Backordered = units owed that NO stock covers (reserved pre-order
      // units are covered by on-hand stock, so they aren't short).
      backordered: Math.max(0, (bord[p.id] || 0) - res),
      preOrderReserved: res,
      // Shelf stock not committed to an active order -- what current orders
      // can fill from (they outrank held pre-orders)
      pickable: Math.max(0, p.onHand - lk),
      // Free to promise without shorting any pre-order
      available: Math.max(0, p.onHand - lk - res),
      preOrderLocked: preLocked[p.id] || 0,
      preOrderAwaiting: Math.max(0, (preBO[p.id] || 0) - res),
      preOrderUnits: (preLocked[p.id] || 0) + (preBO[p.id] || 0),
    };
  });
}

// Hover breakdown for the Pre-Orders inventory column
export const preOrderTip = (p) =>
  [
    `${fmtNum(p.preOrderUnits)} units on open pre-orders:`,
    p.preOrderReserved > 0 ? `• ${fmtNum(p.preOrderReserved)} reserved from on-hand stock (not available to other orders)` : "",
    p.preOrderLocked > 0 ? `• ${fmtNum(p.preOrderLocked)} already filled (counted in Locked)` : "",
    p.preOrderAwaiting > 0 ? `• ${fmtNum(p.preOrderAwaiting)} awaiting stock (auto-fill on receiving)` : "",
  ]
    .filter(Boolean)
    .join("\n");

// adjustedLines: optional array of { productId, qtyFilled } to override fill quantities
export function advanceStage(data, orderId, newStage, shipInfo, adjustedLines) {
  const order = data.salesOrders.find((o) => o.id === orderId);
  if (!order) return data;
  // Guard against double-advancing (e.g. two users shipping the same order
  // would deduct onHand twice).
  if (order.fulfillmentStage === newStage) return data;

  // Build updated order lines if adjusted quantities were provided
  let updatedOrderLines = order.lines;
  if (adjustedLines) {
    const adjMap = {};
    adjustedLines.forEach((a) => { adjMap[a.productId] = a.qtyFilled; });
    updatedOrderLines = order.lines.map((l) => {
      if (adjMap[l.productId] == null) return l;
      const newFilled = Math.max(0, Math.min(l.qty, adjMap[l.productId]));
      return {
        ...l,
        qtyFilled: newFilled,
        qtyBackordered: l.qty - newFilled,
      };
    });
  }

  // Lock in each line's landed cost + FET at shipment so later cost updates
  // never rewrite this order's margin
  if (newStage === "shipped") updatedOrderLines = snapshotLineCosts(updatedOrderLines, data.products);

  let products = data.products;
  if (newStage === "shipped") {
    products = products.map((p) => {
      const deduct = updatedOrderLines
        .filter((l) => l.productId === p.id)
        .reduce((s, l) => s + (l.qtyFilled != null ? l.qtyFilled : l.qty), 0);
      return deduct > 0 ? { ...p, onHand: Math.max(0, p.onHand - deduct) } : p;
    });
  }
  const salesOrders = data.salesOrders.map((o) =>
    o.id === orderId
      ? { ...o, fulfillmentStage: newStage, lines: updatedOrderLines, shipment: shipInfo || o.shipment || {} }
      : o,
  );

  // Build audit description
  const totalOrdered = updatedOrderLines.reduce((s, l) => s + l.qty, 0);
  const totalFilled = updatedOrderLines.reduce((s, l) => s + (l.qtyFilled != null ? l.qtyFilled : l.qty), 0);
  const totalBO = updatedOrderLines.reduce((s, l) => s + (l.qtyBackordered != null ? l.qtyBackordered : 0), 0);
  const fillPct = totalOrdered > 0 ? Math.round((totalFilled / totalOrdered) * 100) : 100;

  let desc;
  if (newStage === "shipped") {
    desc = `Shipped ${order.orderNum} -> ${order.customer}${shipInfo && shipInfo.carrier ? " * " + shipInfo.carrier + (shipInfo.trackingNum ? " " + shipInfo.trackingNum : "") : ""}`;
  } else if (newStage === "picked" && adjustedLines) {
    desc = `${order.orderNum} -> ${STAGE_LABEL[newStage]} (${order.customer}) -- ${totalFilled}/${totalOrdered} units filled (${fillPct}%)${totalBO > 0 ? ` * ${totalBO} backordered` : ""}`;
  } else {
    desc = `${order.orderNum} -> ${STAGE_LABEL[newStage]} (${order.customer})`;
  }

  const auditLog = [
    ...(data.auditLog || []),
    {
      id: uid(),
      ts: nowIso(),
      type: newStage === "shipped" ? "shipped-log" : "stage-advance",
      entity: order.orderNum,
      description: desc,
    },
  ];
  return { ...data, products, salesOrders, auditLog };
}

// Resolve outstanding backorders on an order before it ships, so shipped
// orders never carry untracked backorders.
//
// policy "kill" (fill & kill): cancel the remainder. Ordered quantities stay on
//   the lines and the cancelled amount is recorded as qtyKilled, so fill-rate
//   reporting still reflects the shortfall after shipment.
// policy "split": move the remainder to a new confirmed sales order (numbered
//   like any other SO, tagged with backorderOf) that locks stock and auto-fills
//   from receiving like a normal order. Works on a backorder too (a 2nd
//   backorder): it keeps the original order's date for stock priority.
export function resolveBackorders(data, orderId, policy) {
  const order = data.salesOrders.find((o) => o.id === orderId);
  if (!order) return data;
  const boOf = (l) => (l.qtyBackordered != null ? l.qtyBackordered : 0);
  const boLines = (order.lines || []).filter((l) => boOf(l) > 0);
  if (boLines.length === 0) return data;
  const totalBO = boLines.reduce((s, l) => s + boOf(l), 0);

  if (policy === "kill") {
    const salesOrders = data.salesOrders.map((o) =>
      o.id === orderId
        ? {
            ...o,
            lines: o.lines.map((l) =>
              boOf(l) > 0
                ? { ...l, qtyBackordered: 0, qtyKilled: (l.qtyKilled || 0) + boOf(l) }
                : l,
            ),
          }
        : o,
    );
    return {
      ...data,
      salesOrders,
      auditLog: [
        ...(data.auditLog || []),
        {
          id: uid(),
          ts: nowIso(),
          type: "fill-kill",
          entity: order.orderNum,
          description: `Fill & kill: cancelled ${totalBO} backordered unit(s) on ${order.orderNum} (${order.customer}) at shipment`,
        },
      ],
    };
  }

  // policy "split" -- carve the remainder into a tracked backorder order
  const computed = computeInventory(data.products, data.salesOrders);
  const availMap = Object.fromEntries(computed.map((p) => [p.id, p.pickable]));
  const num = nextSoNumber(data);
  const orderNum = `SO-${String(num).padStart(4, "0")}`;
  const childLines = boLines.map((l) => {
    const avail = availMap[l.productId] || 0;
    const filled = Math.min(boOf(l), avail);
    availMap[l.productId] = avail - filled;
    return {
      productId: l.productId,
      qty: boOf(l),
      price: l.price,
      qtyFilled: filled,
      qtyBackordered: boOf(l) - filled,
    };
  });
  const complete = childLines.every((l) => l.qtyBackordered === 0);
  const child = {
    id: uid(),
    orderNum,
    customer: order.customer,
    date: todayIso(),
    fulfillmentStage: "confirmed",
    type: order.type || "standard",
    // A pre-order's carried-over remainder is already past its release
    ...(order.type === "preorder" ? { preorderReleasedAt: nowIso() } : {}),
    dealerPORef: order.dealerPORef || "",
    ...(order.channel ? { channel: order.channel } : {}),
    ...(order.shipToAddr ? { shipToAddr: order.shipToAddr } : {}),
    ...(order.showOrder ? { showOrder: order.showOrder } : {}),
    // The remainder is billed under the same program discount
    ...(order.invoiceDiscountPct != null ? { invoiceDiscountPct: order.invoiceDiscountPct } : {}),
    ...(order.invoiceDiscountNote ? { invoiceDiscountNote: order.invoiceDiscountNote } : {}),
    backorderOf: order.orderNum,
    backorderLevel: backorderLevel(order) + 1,
    backorderOfDate: priorityDate(order) || todayIso(),
    // Held out of the pick queue until every unit is in stock (see
    // markReadyBackorders); complete from the start -> straight to Confirmed
    ...(complete ? { backorderReadyAt: nowIso() } : { backorderWaiting: true }),
    lines: childLines,
    shipment: {},
    notes: `Backorder carried over from ${order.orderNum}`,
  };
  const salesOrders = data.salesOrders.map((o) =>
    o.id === orderId
      ? {
          ...o,
          lines: o.lines
            .map((l) => (boOf(l) > 0 ? { ...l, qty: l.qty - boOf(l), qtyBackordered: 0 } : l))
            // On a backorder being split again, fully short lines now live on
            // the new backorder -- don't leave empty rows on the pick sheet
            .filter((l) => !(o.backorderOf && l.qty === 0 && !l.qtyKilled)),
        }
      : o,
  );
  return {
    ...data,
    salesOrders: [...salesOrders, child],
    counters: { ...(data.counters || {}), so: num },
    auditLog: [
      ...(data.auditLog || []),
      {
        id: uid(),
        ts: nowIso(),
        type: "backorder-split",
        entity: orderNum,
        description: `Moved ${totalBO} backordered unit(s) from ${order.orderNum} to backorder order ${orderNum} (${order.customer})`,
      },
    ],
  };
}

// Units on an order that can ship now / that are still short
export const filledUnits = (o) => (o.lines || []).reduce((s, l) => s + lineFilled(l), 0);
export const shortUnits = (o) => (o.lines || []).reduce((s, l) => s + lineBO(l), 0);

/**
 * Backorder a backorder: keep the in-stock units on this order (now complete,
 * so it goes to the pick queue) and move what's still short to a new backorder.
 * No-op for regular orders, complete backorders, and ones with nothing to ship.
 */
export function splitShortBackorder(data, orderId) {
  const o = data.salesOrders.find((x) => x.id === orderId);
  if (!o || !o.backorderOf || filledUnits(o) === 0 || shortUnits(o) === 0) return data;
  return resolveBackorders(data, orderId, "split");
}

export function autoAllocate(data, receivedLines) {
  let { salesOrders, auditLog } = data;
  const logs = [];
  const orders = salesOrders.map((o) => ({ ...o, lines: o.lines.map((l) => ({ ...l })) }));
  for (const { productId, qty: incoming } of receivedLines) {
    let pool = incoming;
    const targets = orders
      .map((o, i) => ({ o, i }))
      .filter(
        ({ o }) =>
          LOCKING.has(o.fulfillmentStage) &&
          // Held pre-orders don't take hard fills -- received stock they need
          // is reserved for them automatically (preOrderCoverage)
          !isHeldPreorder(o) &&
          o.lines.some(
            (l) => l.productId === productId && (l.qtyBackordered != null ? l.qtyBackordered : 0) > 0,
          ),
      )
      .sort((a, b) => priorityDate(a.o).localeCompare(priorityDate(b.o)));
    for (const { o, i } of targets) {
      if (pool <= 0) break;
      orders[i].lines = orders[i].lines.map((l) => {
        if (l.productId !== productId) return l;
        const bo = l.qtyBackordered != null ? l.qtyBackordered : 0;
        const fill = Math.min(pool, bo);
        pool -= fill;
        return {
          ...l,
          qtyFilled: (l.qtyFilled != null ? l.qtyFilled : 0) + fill,
          qtyBackordered: bo - fill,
        };
      });
      if (
        orders[i].lines.every(
          (l) => (l.qtyBackordered != null ? l.qtyBackordered : 0) === 0,
        )
      )
        logs.push({
          id: uid(),
          ts: nowIso(),
          type: "auto-allocated",
          entity: o.orderNum,
          description: `Auto-filled backorder ${o.orderNum} for ${o.customer}`,
        });
    }
  }
  return { ...data, salesOrders: orders, auditLog: [...(auditLog || []), ...logs] };
}
