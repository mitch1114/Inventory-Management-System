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

/**
 * Pair synced ShipStation shipments with our booked/shipped orders.
 * When several of our orders share a ShipStation number (backorders pushed
 * before they had their own), only a shipment ShipStation ties to that exact
 * order counts -- never the other order's tracking and cost.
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
      out.push({ order: orders[0], shipment: s });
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
