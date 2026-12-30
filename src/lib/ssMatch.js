// --- ShipStation order numbers & shipment matching ------------------------------
// ShipStation orders are numbered by the dealer's PO. A backorder has the same
// PO as the order it came from, so it gets its own number ("95477-SO-0116");
// otherwise its shipment can't be told apart from the original's.
//
// Shared by the browser app and server/shipstation -- no imports.

export const ssOrderNumberFor = (o) =>
  o.backorderOf && o.dealerPORef ? `${o.dealerPORef}-${o.orderNum}` : o.dealerPORef || o.orderNum;

// The number to look an order up by: what was used at push time, if pushed
export const ssLookupNumber = (o) => o.ssOrderNumber || ssOrderNumberFor(o);

// PO numbers get reused over the years, so a number match alone can turn up a
// shipment from long before our order existed. The slack allows for orders that
// were entered here a little after they shipped.
const SLACK_DAYS = 30;
const predates = (s, order) => {
  if (!s.shipDate || !order.date) return false;
  const days = (Date.parse(order.date.slice(0, 10)) - Date.parse(s.shipDate.slice(0, 10))) / 86400000;
  return days > SLACK_DAYS;
};

// Everything ShipStation shipped under the order's number, minus shipments that
// are too old to be this order's. Null when nothing is left.
function shipmentFor(s, order) {
  const groups = s.byOrder && s.byOrder.length > 0 ? s.byOrder : [s];
  const own = groups.filter((g) => !predates(g, order));
  if (own.length === 0) return null;
  if (own.length === groups.length) return s;
  const latest = own.reduce((a, b) => ((a.shipDate || "") >= (b.shipDate || "") ? a : b));
  return {
    ...latest,
    orderNumber: s.orderNumber,
    trackingNum: own.map((g) => g.trackingNum).filter(Boolean).join(","),
    shippingCost: Math.round(own.reduce((t, g) => t + (g.shippingCost || 0), 0) * 100) / 100,
    shipmentCount: own.reduce((t, g) => t + (g.shipmentCount || 1), 0),
  };
}

/**
 * Pair synced ShipStation shipments with our booked/shipped orders.
 * When several of our orders share a ShipStation number (backorders pushed
 * before they had their own), only a shipment ShipStation ties to that exact
 * order counts -- never the other order's tracking and cost. Shipments older
 * than the order (a reused PO number) are ignored.
 * @returns {{ order: Object, shipment: Object }[]}
 */
export function matchShipments(shipments, salesOrders) {
  const byNum = {};
  (salesOrders || []).forEach((o) => {
    if (o.fulfillmentStage !== "booked" && o.fulfillmentStage !== "shipped") return;
    const n = ssLookupNumber(o);
    (byNum[n] = byNum[n] || []).push(o);
  });
  const out = [];
  (shipments || []).forEach((s) => {
    const orders = byNum[s.orderNumber] || [];
    if (orders.length === 1) {
      const shipment = shipmentFor(s, orders[0]);
      if (shipment) out.push({ order: orders[0], shipment });
      return;
    }
    orders.forEach((order) => {
      const own = (s.byOrder || []).find(
        (b) =>
          (b.orderKey && b.orderKey === order.id) ||
          (b.shipstationOrderId && String(b.shipstationOrderId) === String(order.shipstationOrderId)),
      );
      if (own) out.push({ order, shipment: { ...own, orderNumber: s.orderNumber } });
    });
  });
  return out;
}
