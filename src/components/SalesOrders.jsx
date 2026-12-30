import { useState, useMemo } from "react";
import { STAGES, STAGE_LABEL, STAGE_NEXT, STAGE_BTN, LOCKING, CHANNELS, MIDSTATES_BILL_TO } from "../lib/constants";
import { computeInventory, advanceStage, resolveBackorders, splitShortBackorder, preOrderCoverage } from "../lib/inventory";
import { isHeldPreorder, backorderLabel } from "../lib/preorderRelease.js";
import BackorderPolicyPicker from "./BackorderPolicyPicker";
import { uid, fmt, fmtNum, fmtDate, nowIso, todayIso, toCSV, dlCSV } from "../lib/utils";
import { isQboConnected, fetchInvoices, createInvoiceForOrder } from "../lib/qbo";
import { pushOutcomePatch, pushOrder } from "../lib/shipstation";
import { sendShippedEmail, sendStageNotifications, notifyAuditEntry } from "../lib/notify";
import { billableFreight, freightThreshold } from "../lib/freight";
import { orderMargin, marginColor } from "../lib/orderMargin";
import { invoiceDiscountInfo } from "../lib/orderDiscount.js";
import OrderMarginPanel from "./OrderMarginPanel";
import ShipmentEditModal from "./ShipmentEditModal";
import { InvoiceDiscountTag, InvoiceDiscountEditor } from "./InvoiceDiscountCallout";
import { matchCustomer } from "../lib/historyImport";
import { Badge, Modal, Field, Table, TR, TD, IS, SS, BP, BS, BD, BAq, BG } from "./ui";
import DealerPOImport from "./DealerPOImport";
import OrderEditModal from "./OrderEditModal";

// Ship date shown in the orders list: the actual date once shipped, otherwise
// the date the customer asked for. "" when there is neither.
const listShipDate = (o) => {
  const actual = (o.shipment && o.shipment.shipDate) || "";
  return (o.fulfillmentStage === "shipped" ? actual : o.requestedShipDate || actual).slice(0, 10);
};

// Display label for a sales channel value (falls back to the raw value)
const channelLabel = (v) => {
  const c = CHANNELS.find((ch) => ch.value === v);
  return c ? c.label : v;
};

// --- QBO invoice PDF -------------------------------------------------------------
// Opens a print window with one clean invoice page per order (print -> Save as
// PDF) so the bookkeeper can enter/attach them in QuickBooks. Payment terms
// come from the customer record (default Net 30) and drive the due date;
// freight appears ONLY when the billing rules say the customer pays (dealers
// under $1,000 merchandise, distributors under $4,000; never on backorders).
const termsDays = (terms) => {
  const m = /net\s*(\d+)/i.exec(terms || "");
  if (m) return Number(m[1]);
  if (/due on receipt|cod/i.test(terms || "")) return 0;
  return 30;
};

function printQboInvoices(orders, prodMap, customers) {
  const esc = (s) =>
    String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  // Multi-line address rendering: stored with newlines or " | " separators
  const addrHtml = (s) => esc(s).replace(/\n|\s*\|\s*/g, "<br/>");
  const mdY = (iso) => {
    if (!iso) return "";
    const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
    return `${m}/${d}/${y}`;
  };
  const plusDays = (iso, days) => {
    const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
    const dt = new Date(y, m - 1, d + days);
    return `${dt.getMonth() + 1}/${dt.getDate()}/${dt.getFullYear()}`;
  };

  const pages = orders
    .filter((o) => o.fulfillmentStage !== "cancelled")
    .map((o) => {
      const cust = customers.find(
        (c) => c.name.toLowerCase().trim() === String(o.customer || "").toLowerCase().trim(),
      ) || matchCustomer(o.customer, customers);
      // Terms come from the customer record; without one, distributors
      // default to Net 60 (house policy), everyone else Net 30.
      const terms =
        (cust && cust.paymentTerms) ||
        (cust && String(cust.type || "").startsWith("distributor") ? "Net 60" : "Net 30");
      const invDate = (o.shipment && o.shipment.shipDate) || o.date;
      // Buying-group members (Runnings, Farm & Home...) bill through the
      // group's remit-to; everyone else bills to their own record.
      const isBuyingGroup = (cust && cust.type === "buying-group") || o.channel === "buying-group";
      const billTo = isBuyingGroup
        ? (cust && cust.billToAddress) || MIDSTATES_BILL_TO
        : `${o.customer}${cust && cust.billToAddress ? `\n${cust.billToAddress}` : ""}`;
      const rows = o.lines
        .map((l) => {
          const qty = l.qtyFilled != null ? l.qtyFilled : l.qty;
          if (qty <= 0) return "";
          const prod = prodMap[l.productId];
          return `<tr>
            <td class="mono">${esc(prod ? prod.sku : "")}</td>
            <td>${esc(prod ? prod.name : "--")}</td>
            <td class="num">${qty}</td>
            <td class="num">$${(l.price || 0).toFixed(2)}</td>
            <td class="num">$${(qty * (l.price || 0)).toFixed(2)}</td>
          </tr>`;
        })
        .join("");
      const merch = o.lines.reduce(
        (s, l) => s + (l.qtyFilled != null ? l.qtyFilled : l.qty) * (l.price || 0),
        0,
      );
      const billable = billableFreight(o);
      // Program discount (e.g. prebook) -- line prices are standard pricing
      const discPct = Number(o.invoiceDiscountPct) || 0;
      const discAmt = Math.round(merch * discPct * 100) / 100;
      const discLabel = `${o.invoiceDiscountNote || (o.type === "preorder" ? "Prebook discount" : "Discount")} (${Math.round(discPct * 1000) / 10}%)`;
      const total = merch - discAmt + billable;
      // Discount status, always stated -- this PDF is what gets entered/
      // imported into QuickBooks, so "no discount" must be explicit too.
      const disc = invoiceDiscountInfo(o);
      const discMeta =
        discAmt > 0
          ? `${esc(discLabel)} = -$${discAmt.toFixed(2)}`
          : disc && disc.needsReview
            ? "CHECK: pre-order, prebook discount not recorded"
            : o.showOrder
              ? "Show order pricing included in rates"
              : "None";
      const discBox =
        discAmt > 0
          ? `<div class="discbox"><b>${esc(discLabel.toUpperCase())} APPLIES: -$${discAmt.toFixed(2)}</b><br/>Line rates below are standard pricing; the discount is the separate "Discount" line. Invoice total after discount: $${total.toFixed(2)}.${o.showOrder ? " Show order pricing is already included in the rates." : ""}</div>`
          : disc && disc.needsReview
            ? `<div class="discbox"><b>PRE-ORDER -- PREBOOK DISCOUNT NOT RECORDED</b><br/>Rates are standard pricing. Confirm the customer's prebook program discount before entering this invoice.</div>`
            : o.showOrder
              ? `<div class="discbox"><b>SHOW ORDER -- show pricing already included in the line rates.</b> Do not apply an additional discount.</div>`
              : "";
      return `<div class="invoice">
        <div class="head">
          <div>
            <div class="co">ACC Crappie Stix</div>
            <div class="coaddr">3744 Wagon Wheel Road, Suite A<br/>Springdale, AR 72762</div>
          </div>
          <div class="inv">
            <div class="invtitle">INVOICE</div>
            <table class="meta">
              <tr><td>Order #</td><td class="mono">${esc(o.orderNum)}</td></tr>
              <tr><td>Customer PO</td><td class="mono">${esc(o.dealerPORef || "--")}</td></tr>
              <tr><td>Invoice date</td><td>${esc(mdY(invDate))}</td></tr>
              <tr><td><strong>Terms</strong></td><td><strong>${esc(terms)}</strong></td></tr>
              <tr><td>Due date</td><td>${esc(plusDays(invDate, termsDays(terms)))}</td></tr>
              <tr><td><strong>Discount</strong></td><td><strong>${discMeta}</strong></td></tr>
            </table>
          </div>
        </div>
        ${discBox}
        <div class="parties">
          <div><div class="lbl">Bill To</div>${addrHtml(billTo)}${isBuyingGroup ? `<div class="for">For: ${esc(o.customer)}</div>` : ""}</div>
          <div><div class="lbl">Ship To</div>${isBuyingGroup ? `${esc(o.customer)}<br/>` : ""}${addrHtml(o.shipToAddr || (cust && cust.address) || "--")}</div>
        </div>
        <table class="lines">
          <thead><tr><th>SKU</th><th>Description</th><th class="num">Qty</th><th class="num">Rate</th><th class="num">Amount</th></tr></thead>
          <tbody>
            ${rows}
            ${discAmt > 0 ? `<tr><td class="mono">Discount</td><td>${esc(discLabel)}</td><td class="num">1</td><td class="num">-$${discAmt.toFixed(2)}</td><td class="num">-$${discAmt.toFixed(2)}</td></tr>` : ""}
            ${billable > 0 ? `<tr><td class="mono">Shipping</td><td>Freight / shipping charges</td><td class="num">1</td><td class="num">$${billable.toFixed(2)}</td><td class="num">$${billable.toFixed(2)}</td></tr>` : ""}
          </tbody>
        </table>
        <div class="totals">
          ${billable > 0 || discAmt > 0 ? `<div>Merchandise: $${merch.toFixed(2)}</div>` : ""}
          ${discAmt > 0 ? `<div>${esc(discLabel)}: -$${discAmt.toFixed(2)}</div>` : ""}
          ${billable > 0 ? `<div>Shipping: $${billable.toFixed(2)}</div>` : ""}
          <div class="grand">Total: $${total.toFixed(2)}</div>
        </div>
        ${
          o.shipment && o.shipment.shippingCost > 0 && billable === 0
            ? `<div class="note">Shipping ($${o.shipment.shippingCost.toFixed(2)}) paid by ACC -- ${o.backorderOf ? "backorder" : "order over the freight threshold"}. Not billed.</div>`
            : ""
        }
      </div>`;
    })
    .join("");
  if (!pages) return false;

  // Document title becomes the suggested filename in the browser's
  // Save-as-PDF dialog: "Customer Name YYYY-MM-DD" for a single order.
  const active = orders.filter((o) => o.fulfillmentStage !== "cancelled");
  const docTitle =
    active.length === 1
      ? `${String(active[0].customer || "Invoice").replace(/[\\/:*?"<>|]/g, "")} ${((active[0].shipment && active[0].shipment.shipDate) || active[0].date || "").slice(0, 10)}`.trim()
      : `QBO Invoices ${todayIso()}`;

  const html = `<!DOCTYPE html><html><head><title>${docTitle.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</title>
<style>
  body { font-family: Arial, Helvetica, sans-serif; margin: 36px; color: #111; font-size: 13px; }
  .invoice { page-break-after: always; }
  .invoice:last-child { page-break-after: auto; }
  .head { display: flex; justify-content: space-between; margin-bottom: 22px; }
  .co { font-size: 20px; font-weight: bold; }
  .coaddr { color: #444; font-size: 12px; margin-top: 4px; line-height: 1.5; }
  .invtitle { font-size: 22px; font-weight: bold; letter-spacing: 0.08em; text-align: right; margin-bottom: 8px; }
  .meta td { padding: 2px 0 2px 18px; font-size: 12px; text-align: right; }
  .meta td:first-child { color: #555; }
  .parties { display: grid; grid-template-columns: 1fr 1fr; gap: 24px; margin-bottom: 18px; font-size: 12px; line-height: 1.5; }
  .lbl { font-size: 10px; font-weight: bold; text-transform: uppercase; color: #666; margin-bottom: 3px; letter-spacing: 0.06em; }
  .lines { width: 100%; border-collapse: collapse; }
  .lines th, .lines td { border: 1px solid #999; padding: 6px 8px; text-align: left; }
  .lines th { background: #eee; font-size: 10px; text-transform: uppercase; }
  .mono { font-family: monospace; }
  .num { text-align: right; font-family: monospace; }
  .totals { margin-top: 12px; text-align: right; font-size: 13px; line-height: 1.7; }
  .grand { font-size: 16px; font-weight: bold; }
  .note { margin-top: 10px; font-size: 11px; color: #555; font-style: italic; text-align: right; }
  .discbox { border: 2px solid #111; background: #f3f3f3; padding: 8px 12px; margin: 0 0 14px; font-size: 12px; line-height: 1.5; }
  .for { margin-top: 5px; font-size: 11px; color: #555; font-style: italic; }
</style></head><body>${pages}
<script>window.onload = function(){ window.print(); };</script>
</body></html>`;
  const w = window.open("", "_blank");
  if (w) {
    w.document.write(html);
    w.document.close();
  }
  return true;
}

// --- OrderDrawer (detail panel) ------------------------------------------------
function OrderDrawer({ order, data, setData, onClose, onEdit }) {
  const [shipModal, setShipModal] = useState(false);
  const [editShipment, setEditShipment] = useState(false);
  const [boPolicy, setBoPolicy] = useState("kill"); // what to do with backorders at ship time
  const [autoStatus, setAutoStatus] = useState(""); // ShipStation / QBO automation status message
  const [pushing, setPushing] = useState(false);
  const [shipForm, setShipForm] = useState({
    carrier: "",
    trackingNum: "",
    shipDate: todayIso(),
    shippingCost: "",
  });

  // Ship form -> shipment object: shippingCost input is a string; store a
  // number only when the field was filled in.
  const normShipForm = (f) => ({
    carrier: f.carrier,
    trackingNum: f.trackingNum,
    shipDate: f.shipDate,
    ...(f.shippingCost !== "" && f.shippingCost != null
      ? { shippingCost: +f.shippingCost || 0 }
      : {}),
  });

  const prodMap = useMemo(
    () => Object.fromEntries(data.products.map((p) => [p.id, p])),
    [data.products],
  );

  const computedProds = useMemo(
    () => computeInventory(data.products, data.salesOrders),
    [data.products, data.salesOrders],
  );

  const computedMap = useMemo(
    () => Object.fromEntries(computedProds.map((p) => [p.id, p])),
    [computedProds],
  );

  if (!order) return null;

  const nextStage = STAGE_NEXT[order.fulfillmentStage];
  const isCancelled = order.fulfillmentStage === "cancelled";
  const isShipped = order.fulfillmentStage === "shipped";

  const totalUnits = order.lines.reduce(
    (s, l) => s + (l.qtyFilled != null ? l.qtyFilled : l.qty),
    0,
  );
  const totalValue = order.lines.reduce(
    (s, l) => s + (l.qtyFilled != null ? l.qtyFilled : l.qty) * l.price,
    0,
  );
  const totalBO = order.lines.reduce(
    (s, l) => s + (l.qtyBackordered != null ? l.qtyBackordered : 0),
    0,
  );

  // --- Stage advance ---
  const showAutoStatus = (msg) => {
    setAutoStatus(msg);
    setTimeout(() => setAutoStatus(""), 6000);
  };

  // Push to ShipStation and record the outcome on the order (a failure's
  // reason stays visible in this drawer and on the board card until a push
  // succeeds). Used by the stage automation and the drawer's Push now button.
  const pushToShipStation = (orderToPush) => {
    setPushing(true);
    pushOrder(orderToPush, data.products, data.customers)
      .then((result) => {
        if (result.success) {
          showAutoStatus(`Pushed ${order.orderNum} to ShipStation`);
          setData((d) => ({
            ...d,
            salesOrders: d.salesOrders.map((so) =>
              so.id === order.id ? { ...so, ...pushOutcomePatch(result) } : so,
            ),
            auditLog: [
              ...(d.auditLog || []),
              {
                id: uid(),
                ts: nowIso(),
                type: "shipstation-push",
                entity: order.orderNum,
                description: `Pushed ${order.orderNum} to ShipStation (ID: ${result.shipstationOrderId})`,
              },
            ],
          }));
        } else {
          // Surface the full reason and audit-log it -- a swallowed push
          // failure leaves the order missing from ShipStation silently.
          const why = `${result.error || "Unknown error"}${result.detail ? ` -- ${result.detail}` : ""}`;
          showAutoStatus(`ShipStation push failed: ${why}`);
          setData((d) => ({
            ...d,
            salesOrders: d.salesOrders.map((so) =>
              so.id === order.id ? { ...so, ...pushOutcomePatch(result, why) } : so,
            ),
            auditLog: [
              ...(d.auditLog || []),
              {
                id: uid(),
                ts: nowIso(),
                type: "shipstation-push",
                entity: order.orderNum,
                description: `FAILED to push ${order.orderNum} to ShipStation: ${why}`,
              },
            ],
          }));
        }
      })
      .catch((err) => showAutoStatus(`ShipStation push failed: ${err.message}`))
      .finally(() => setPushing(false));
  };

  // Same stage automation as PipelineView: push to ShipStation when the
  // order reaches "picked" (fallback at "booked" for orders not yet pushed) and
  // auto-create a QBO invoice. Fire-and-forget -- never blocks the advance.
  const runStageAutomation = (stage) => {
    const advancedOrder = { ...order, fulfillmentStage: stage };

    // Fire-and-forget teammate stage notification -- never blocks the advance.
    // The shipped path goes through confirmShip (which never calls this), so
    // each transition notifies exactly once. Outcome is audit-logged so email
    // failures aren't silent.
    try {
      sendStageNotifications(advancedOrder, stage, data.notificationRules).then((r) => {
        const entry = notifyAuditEntry(order.orderNum, stage, r);
        if (entry) setData((d) => ({ ...d, auditLog: [...(d.auditLog || []), entry] }));
      });
    } catch (_e) {
      /* ignore */
    }

    if ((stage === "picked" || stage === "booked") && !order.shipstationOrderId) {
      pushToShipStation(advancedOrder);
    }

    if (stage === "booked" && isQboConnected() && !order.qboInvoice) {
      createInvoiceForOrder(advancedOrder, prodMap).then((result) => {
        if (result && result.success) {
          const skippedNote =
            result.skippedSkus && result.skippedSkus.length > 0
              ? ` -- skipped SKUs with no QBO item: ${result.skippedSkus.join(", ")}`
              : "";
          setData((d) => ({
            ...d,
            salesOrders: d.salesOrders.map((so) =>
              so.id === order.id
                ? { ...so, qboInvoice: { ...result.invoice, status: "open" } }
                : so,
            ),
            auditLog: [
              ...(d.auditLog || []),
              {
                id: uid(),
                ts: nowIso(),
                type: "qbo-invoice",
                entity: order.orderNum,
                description: `Created QBO invoice #${result.invoice.docNumber} for ${order.orderNum} (unsent draft)${skippedNote}`,
              },
            ],
          }));
        } else if (result && !result.skipped) {
          showAutoStatus("QBO invoice creation failed -- create manually");
        }
      });
    }
  };

  const doAdvance = (info) => {
    if (!nextStage) return;
    setData((d) => {
      const next = advanceStage(d, order.id, nextStage, info || null);
      // A backorder picked short: what's missing becomes a new backorder now
      return nextStage === "picked" ? splitShortBackorder(next, order.id) : next;
    });
    runStageAutomation(nextStage);
  };

  const handleStageClick = () => {
    if (nextStage === "shipped") {
      setShipForm({
        carrier: (order.shipment && order.shipment.carrier) || "",
        trackingNum: (order.shipment && order.shipment.trackingNum) || "",
        shipDate: todayIso(),
        shippingCost:
          order.shipment && order.shipment.shippingCost != null
            ? String(order.shipment.shippingCost)
            : "",
      });
      // A backorder's remainder is still owed -- keep it unless told otherwise
      setBoPolicy(order.backorderOf ? "split" : "kill");
      setShipModal(true);
    } else {
      doAdvance();
    }
  };

  const confirmShip = () => {
    // Resolve any outstanding backorders (fill & kill or split) before shipping
    setData((d) => advanceStage(resolveBackorders(d, order.id, boPolicy), order.id, "shipped", normShipForm(shipForm)));
    setShipModal(false);
    // Fire-and-forget shipped notifications -- never block or fail the ship
    // flow. confirmShip bypasses runStageAutomation, so the teammate "shipped"
    // notification is sent here (exactly once per transition). Customer
    // emails are gated behind the Settings toggle (off by default).
    if (data.customerShippedEmails) {
      try {
        sendShippedEmail({ ...order, shipment: normShipForm(shipForm) }, data.customers);
      } catch (_e) {
        /* ignore */
      }
    }
    try {
      sendStageNotifications(
        { ...order, fulfillmentStage: "shipped", shipment: normShipForm(shipForm) },
        "shipped",
        data.notificationRules,
      ).then((r) => {
        const entry = notifyAuditEntry(order.orderNum, "shipped", r);
        if (entry) setData((d) => ({ ...d, auditLog: [...(d.auditLog || []), entry] }));
      });
    } catch (_e) {
      /* ignore */
    }
  };

  // --- Cancel order ---
  const cancelOrder = () => {
    if (!confirm(`Cancel ${order.orderNum}? This will release locked inventory.`)) return;
    setData((d) => ({
      ...d,
      salesOrders: d.salesOrders.map((o) =>
        o.id === order.id ? { ...o, fulfillmentStage: "cancelled" } : o,
      ),
      auditLog: [
        ...(d.auditLog || []),
        {
          id: uid(),
          ts: nowIso(),
          type: "cancelled",
          entity: order.orderNum,
          description: `Cancelled ${order.orderNum} (${order.customer})`,
        },
      ],
    }));
  };

  // --- Permanent delete: removes the order from ALL sales data (lists, counts,
  // revenue, fill rate). Unlike Cancel, no record remains except an audit entry.
  const deleteOrder = () => {
    const shippedWarning =
      order.fulfillmentStage === "shipped"
        ? "\n\nThis order was SHIPPED -- deleting removes its revenue and history from every report (on-hand stock is NOT restored)."
        : order.fulfillmentStage !== "cancelled"
          ? "\n\nAny inventory locked by this order will be released."
          : "";
    if (
      !confirm(
        `PERMANENTLY DELETE ${order.orderNum} (${order.customer})?${shippedWarning}\n\nThis cannot be undone.`,
      )
    )
      return;
    setData((d) => ({
      ...d,
      salesOrders: d.salesOrders.filter((o) => o.id !== order.id),
      auditLog: [
        ...(d.auditLog || []),
        {
          id: uid(),
          ts: nowIso(),
          type: "adjustment",
          entity: order.orderNum,
          description: `Deleted ${order.orderNum} (${order.customer}) -- ${order.lines.length} lines, stage was ${order.fulfillmentStage}`,
        },
      ],
    }));
    onClose();
  };

  // --- CSV export ---
  const exportCSV = () => {
    const rows = order.lines.map((l) => {
      const p = prodMap[l.productId];
      return {
        SKU: p ? p.sku : l.productId,
        Product: p ? p.name : "--",
        Qty: l.qty,
        Filled: l.qtyFilled != null ? l.qtyFilled : l.qty,
        Backordered: l.qtyBackordered != null ? l.qtyBackordered : 0,
        Price: l.price,
        ExtPrice: (l.qtyFilled != null ? l.qtyFilled : l.qty) * l.price,
      };
    });
    const csv = toCSV(rows, ["SKU", "Product", "Qty", "Filled", "Backordered", "Price", "ExtPrice"]);
    dlCSV(csv, `${order.orderNum}-lines.csv`);
  };

  return (
    <div
      style={{
        position: "fixed",
        top: 0,
        right: 0,
        width: 620,
        height: "100vh",
        background: "#FFFFFF",
        borderLeft: "1px solid #E2E8F0",
        boxShadow: "-4px 0 24px rgba(0,0,0,0.08)",
        zIndex: 900,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
      }}
    >
      {/* Header */}
      <div
        style={{
          padding: "18px 22px",
          borderBottom: "1px solid #E2E8F0",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          background: "#F8FAFC",
          flexShrink: 0,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <span
            style={{
              fontFamily: "monospace",
              fontWeight: 800,
              fontSize: 16,
              color: "#6D28D9",
            }}
          >
            {order.orderNum}
          </span>
          <Badge
            status={order.fulfillmentStage}
            label={STAGE_LABEL[order.fulfillmentStage] || order.fulfillmentStage}
          />
          {order.type === "preorder" && <Badge status="preorder" label="Pre-order" />}
          {order.type === "distributor" && <Badge status="distributor" label="Distributor" />}
          {order.showOrder && <Badge status="show-order" label="Show" />}
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          {!isCancelled && !isShipped && (
            <button style={{ ...BS, padding: "6px 12px", fontSize: 12 }} onClick={onEdit}>
              Edit
            </button>
          )}
          <button
            onClick={onClose}
            style={{
              background: "#F1F5F9",
              border: "1px solid #E2E8F0",
              color: "#64748B",
              cursor: "pointer",
              fontSize: 16,
              borderRadius: 8,
              width: 32,
              height: 32,
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
            }}
          >
            &times;
          </button>
        </div>
      </div>

      {/* Body */}
      <div style={{ flex: 1, overflow: "auto", padding: "18px 22px" }}>
        {/* ShipStation / QBO automation status */}
        {autoStatus && (
          <div
            style={{
              background: autoStatus.includes("failed") ? "#FEF2F2" : "#F0FDF4",
              border: `1px solid ${autoStatus.includes("failed") ? "#FECACA" : "#BBF7D0"}`,
              borderRadius: 10,
              padding: "8px 14px",
              marginBottom: 14,
              fontSize: 12,
              fontWeight: 600,
              color: autoStatus.includes("failed") ? "#DC2626" : "#15803D",
            }}
          >
            {autoStatus}
          </div>
        )}

        {/* Not in ShipStation: retry + the last failure reason */}
        {(order.fulfillmentStage === "picked" || order.fulfillmentStage === "booked") && !order.shipstationOrderId && (
          <div
            style={{
              background: "#FEF2F2",
              border: "1px solid #FECACA",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 14,
              fontSize: 12,
              color: "#991B1B",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 10 }}>
              <strong>Not in ShipStation</strong>
              <button
                style={{ ...BS, padding: "4px 12px", fontSize: 11 }}
                disabled={pushing}
                onClick={() => pushToShipStation(order)}
              >
                {pushing ? "Pushing..." : "Push now"}
              </button>
            </div>
            {order.ssPushError && !pushing && (
              <div style={{ marginTop: 6, lineHeight: 1.45, wordBreak: "break-word" }}>
                Last attempt failed ({new Date(order.ssPushError.at).toLocaleString()}): {order.ssPushError.message}
              </div>
            )}
          </div>
        )}

        {!isCancelled && <InvoiceDiscountEditor order={order} setData={setData} />}

        {/* Order info grid */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "10px 20px",
            marginBottom: 18,
          }}
        >
          <div>
            <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
              Customer
            </div>
            <div style={{ fontSize: 14, fontWeight: 600, color: "#0F172A" }}>
              {order.customer}
            </div>
          </div>
          <div>
            <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
              Order Date
            </div>
            <div style={{ fontSize: 14, color: "#334155" }}>{fmtDate(order.date)}</div>
          </div>
          {order.requestedShipDate && (
            <div>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
                Requested Ship
              </div>
              <div style={{ fontSize: 14, color: "#334155" }}>
                {fmtDate(order.requestedShipDate)}
              </div>
            </div>
          )}
          {order.dealerPORef && (
            <div>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
                Dealer PO Ref
              </div>
              <div style={{ fontSize: 14, fontFamily: "monospace", color: "#334155" }}>
                {order.dealerPORef}
              </div>
            </div>
          )}
          <div>
            <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
              Type
            </div>
            <div style={{ fontSize: 14, color: "#334155" }}>
              {order.type || "standard"}
            </div>
          </div>
        </div>

        {/* Summary strip */}
        <div
          style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr 1fr",
            gap: 10,
            marginBottom: 18,
          }}
        >
          <div
            style={{
              background: "#F8FAFC",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              padding: "10px 14px",
              textAlign: "center",
            }}
          >
            <div style={{ fontSize: 18, fontWeight: 800, color: "#0F172A" }}>
              {fmtNum(totalUnits)}
            </div>
            <div style={{ fontSize: 10, color: "#64748B", fontWeight: 600, textTransform: "uppercase" }}>
              Units Filled
            </div>
          </div>
          <div
            style={{
              background: "#F8FAFC",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              padding: "10px 14px",
              textAlign: "center",
            }}
          >
            <div style={{ fontSize: 18, fontWeight: 800, color: "#0F172A" }}>
              {fmt(totalValue)}
            </div>
            <div style={{ fontSize: 10, color: "#64748B", fontWeight: 600, textTransform: "uppercase" }}>
              Order Value
            </div>
          </div>
          <div
            style={{
              background: totalBO > 0 ? "#FFF7ED" : "#F8FAFC",
              border: `1px solid ${totalBO > 0 ? "#FED7AA" : "#E2E8F0"}`,
              borderRadius: 10,
              padding: "10px 14px",
              textAlign: "center",
            }}
          >
            <div
              style={{
                fontSize: 18,
                fontWeight: 800,
                color: totalBO > 0 ? "#EA580C" : "#0F172A",
              }}
            >
              {fmtNum(totalBO)}
            </div>
            <div style={{ fontSize: 10, color: "#64748B", fontWeight: 600, textTransform: "uppercase" }}>
              Backordered
            </div>
          </div>
        </div>

        {/* Shipment info (editable once shipped -- e.g. a rebooked BOL) */}
        {((order.shipment && order.shipment.carrier) || isShipped) && (
          <div
            style={{
              background: "#F0FDF4",
              border: "1px solid #BBF7D0",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 18,
              fontSize: 13,
              color: "#15803D",
              position: "relative",
              paddingRight: isShipped ? 120 : 14,
            }}
          >
            {isShipped && (
              <button
                onClick={() => setEditShipment(true)}
                style={{ position: "absolute", top: 8, right: 10, ...BS, padding: "4px 10px", fontSize: 11 }}
              >
                Edit shipment
              </button>
            )}
            <strong>Shipment:</strong> {(order.shipment && order.shipment.carrier) || "no carrier entered"}
            {order.shipment && order.shipment.trackingNum ? ` -- ${order.shipment.trackingNum}` : ""}
            {order.shipment && order.shipment.shipDate ? ` -- ${fmtDate(order.shipment.shipDate)}` : ""}
            {order.shipment && order.shipment.shippingCost != null && (
              <span style={{ fontWeight: 700 }}>
                {" "}-- Shipping cost: {fmt(order.shipment.shippingCost)}
                {order.shipment.shippingCost > 0 && (
                  <span style={{ fontWeight: 600 }}>
                    {order.backorderOf
                      ? " (ACC pays -- backorder)"
                      : `${billableFreight(order) > 0 ? " (BILLED to customer -- under " : " (ACC pays -- order over "}${fmt(freightThreshold(order))})`}
                  </span>
                )}
              </span>
            )}
          </div>
        )}

        {editShipment && (
          <ShipmentEditModal order={order} setData={setData} onClose={() => setEditShipment(false)} />
        )}

        <OrderMarginPanel order={order} products={data.products} />

        {/* Linked QBO Invoice */}
        {order.qboInvoice && (
          <div
            style={{
              background: "#F0FDF4",
              border: "1px solid #BBF7D0",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 18,
              fontSize: 13,
              color: "#15803D",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
            }}
          >
            <div>
              <strong>QB Invoice:</strong> #{order.qboInvoice.docNumber || order.qboInvoice.qboId}
              {" -- "}{fmt(order.qboInvoice.totalAmount)}
              {order.qboInvoice.status === "paid" && (
                <span style={{ marginLeft: 8, fontSize: 10, fontWeight: 700, background: "#DCFCE7", padding: "2px 8px", borderRadius: 8 }}>
                  PAID
                </span>
              )}
              {order.qboInvoice.balance > 0 && (
                <span style={{ marginLeft: 8, fontSize: 11, color: "#EA580C" }}>
                  ({fmt(order.qboInvoice.balance)} due)
                </span>
              )}
            </div>
          </div>
        )}

        {/* Notes */}
        {order.notes && (
          <div
            style={{
              background: "#FEFCE8",
              border: "1px solid #FDE68A",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 18,
              fontSize: 13,
              color: "#854D0E",
            }}
          >
            <strong>Notes:</strong> {order.notes}
          </div>
        )}

        {/* Special instructions */}
        {order.specialInstructions && (
          <div
            style={{
              background: "#FFFBEB",
              border: "1px solid #FDE68A",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 18,
              fontSize: 13,
              color: "#92400E",
            }}
          >
            <strong>Comments:</strong> {order.specialInstructions}
          </div>
        )}

        {/* Stage progression */}
        {!isCancelled && !isShipped && nextStage && (
          <div style={{ marginBottom: 18, display: "flex", gap: 8 }}>
            <button style={BP} onClick={handleStageClick}>
              {STAGE_BTN[order.fulfillmentStage]} &rarr;
            </button>
            <button style={BD} onClick={deleteOrder}>
              Delete Order
            </button>
            <button style={BD} onClick={cancelOrder}>
              Cancel Order
            </button>
          </div>
        )}
        {isCancelled && (
          <div
            style={{
              background: "#FEF2F2",
              border: "1px solid #FECACA",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 18,
              fontSize: 13,
              color: "#B91C1C",
              fontWeight: 600,
              display: "flex",
              alignItems: "center",
              gap: 12,
            }}
          >
            <span style={{ flex: 1 }}>This order has been cancelled.</span>
            <button style={{ ...BD, whiteSpace: "nowrap" }} onClick={deleteOrder}>
              Delete Order
            </button>
          </div>
        )}
        {isShipped && (
          <div style={{ marginBottom: 18, display: "flex", justifyContent: "flex-end" }}>
            <button style={BD} onClick={deleteOrder}>
              Delete Order
            </button>
          </div>
        )}

        {/* Line items table */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            marginBottom: 10,
          }}
        >
          <div
            style={{
              fontWeight: 700,
              fontSize: 13,
              color: "#334155",
            }}
          >
            Line Items ({order.lines.length})
          </div>
          <div style={{ display: "flex", gap: 6 }}>
            <button
              style={{ ...BS, padding: "5px 12px", fontSize: 11 }}
              onClick={exportCSV}
            >
              Export CSV
            </button>
            <button
              style={{ ...BS, padding: "5px 12px", fontSize: 11 }}
              onClick={() => printQboInvoices([order], prodMap, data.customers || [])}
            >
              Export for QBO (PDF)
            </button>
          </div>
        </div>

        <div
          style={{
            background: "#FFFFFF",
            border: "1px solid #E2E8F0",
            borderRadius: 10,
            overflow: "hidden",
          }}
        >
          <table style={{ width: "100%", borderCollapse: "collapse" }}>
            <thead>
              <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0" }}>
                {["SKU", "Product", "Qty", "Filled", "BO", "Price", "Ext"].map((h) => (
                  <th
                    key={h}
                    style={{
                      padding: "9px 10px",
                      textAlign: "left",
                      fontSize: 10,
                      fontWeight: 700,
                      color: "#94A3B8",
                      textTransform: "uppercase",
                      letterSpacing: "0.08em",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {h}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {order.lines.map((l, i) => {
                const p = prodMap[l.productId];
                const filled = l.qtyFilled != null ? l.qtyFilled : l.qty;
                const bo = l.qtyBackordered != null ? l.qtyBackordered : 0;
                const cp = computedMap[l.productId];
                return (
                  <tr
                    key={i}
                    style={{
                      borderBottom: "1px solid #F1F5F9",
                      background: i % 2 === 0 ? "transparent" : "#FAFAFA",
                    }}
                  >
                    <td
                      style={{
                        padding: "9px 10px",
                        fontSize: 11,
                        fontFamily: "monospace",
                        fontWeight: 600,
                        color: "#6D28D9",
                      }}
                    >
                      {p ? p.sku : l.productId}
                    </td>
                    <td style={{ padding: "9px 10px", fontSize: 12, color: "#334155" }}>
                      {p ? p.name : "--"}
                      {cp && LOCKING.has(order.fulfillmentStage) && (
                        <div style={{ fontSize: 10, color: "#94A3B8" }}>
                          {fmtNum(cp.pickable)} on shelf
                        </div>
                      )}
                    </td>
                    <td style={{ padding: "9px 10px", fontSize: 13, color: "#0F172A", fontWeight: 600 }}>
                      {l.qty}
                    </td>
                    <td style={{ padding: "9px 10px", fontSize: 13, color: "#15803D", fontWeight: 600 }}>
                      {filled}
                    </td>
                    <td
                      style={{
                        padding: "9px 10px",
                        fontSize: 13,
                        fontWeight: 600,
                        color: bo > 0 ? "#EA580C" : "#94A3B8",
                      }}
                    >
                      {bo > 0 ? bo : "--"}
                    </td>
                    <td
                      style={{
                        padding: "9px 10px",
                        fontSize: 12,
                        fontFamily: "monospace",
                        color: "#374151",
                      }}
                    >
                      {fmt(l.price)}
                    </td>
                    <td
                      style={{
                        padding: "9px 10px",
                        fontSize: 12,
                        fontFamily: "monospace",
                        fontWeight: 600,
                        color: "#0F172A",
                      }}
                    >
                      {fmt(filled * l.price)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {/* Total row */}
          <div
            style={{
              display: "flex",
              justifyContent: "flex-end",
              padding: "10px 14px",
              borderTop: "1px solid #E2E8F0",
              background: "#F8FAFC",
              fontWeight: 700,
              fontSize: 14,
              color: "#0F172A",
            }}
          >
            Total: {fmt(totalValue)}
          </div>
        </div>
      </div>

      {/* Ship confirmation modal */}
      {shipModal && (
        <Modal
          title={`Ship ${order.orderNum}`}
          onClose={() => setShipModal(false)}
          width={480}
        >
          <div
            style={{
              background: "#F0FDF4",
              border: "1px solid #BBF7D0",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 16,
              fontSize: 13,
              color: "#15803D",
            }}
          >
            Marking <strong>Shipped</strong> will permanently deduct{" "}
            <strong>{fmtNum(totalUnits)}</strong> units from on-hand inventory.
          </div>
          {totalBO > 0 && (
            <BackorderPolicyPicker count={totalBO} value={boPolicy} onChange={setBoPolicy} />
          )}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px" }}>
            <Field label="Carrier">
              <input
                style={IS}
                value={shipForm.carrier}
                onChange={(e) =>
                  setShipForm((f) => ({ ...f, carrier: e.target.value }))
                }
                placeholder="UPS, FedEx, USPS..."
              />
            </Field>
            <Field label="Ship Date">
              <input
                style={IS}
                type="date"
                value={shipForm.shipDate}
                onChange={(e) =>
                  setShipForm((f) => ({ ...f, shipDate: e.target.value }))
                }
              />
            </Field>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 16px" }}>
            <Field label="Tracking Number">
              <input
                style={IS}
                value={shipForm.trackingNum}
                onChange={(e) =>
                  setShipForm((f) => ({ ...f, trackingNum: e.target.value }))
                }
                placeholder="Optional"
              />
            </Field>
            <Field label="Shipping Cost ($)">
              <input
                style={IS}
                type="number"
                step="0.01"
                min="0"
                value={shipForm.shippingCost}
                onChange={(e) =>
                  setShipForm((f) => ({ ...f, shippingCost: e.target.value }))
                }
                placeholder="Auto-filled from ShipStation if blank"
              />
            </Field>
          </div>
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 8 }}>
            <button style={BS} onClick={() => setShipModal(false)}>
              Cancel
            </button>
            <button style={BP} onClick={confirmShip}>
              Confirm Shipment
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

// --- SalesOrders (main component) ----------------------------------------------
export default function SalesOrders({ data, setData }) {
  const [search, setSearch] = useState("");
  const [stageFilter, setStageFilter] = useState("all");
  // Held pre-orders (not yet released to the pick queue) can number in the
  // dozens -- let the list hide them (remembered per browser). The "Held
  // Pre-Orders" tab always shows them.
  const [hidePre, setHidePre] = useState(() => {
    try {
      return localStorage.getItem("acc_orders_hide_pre") === "1";
    } catch (_) {
      return false;
    }
  });
  const toggleHidePre = () =>
    setHidePre((v) => {
      try {
        localStorage.setItem("acc_orders_hide_pre", v ? "0" : "1");
      } catch (_) {}
      return !v;
    });
  const isOpenPre = isHeldPreorder;
  // Pre-order units covered by reserved on-hand stock aren't really short
  const preCoverage = useMemo(
    () => preOrderCoverage(data.products, data.salesOrders).byLine,
    [data.products, data.salesOrders],
  );
  const [selected, setSelected] = useState(null); // order object for drawer
  const [editingOrder, setEditingOrder] = useState(null); // order being edited
  const [showImport, setShowImport] = useState(false);

  // Invoice linking
  const [invoiceModal, setInvoiceModal] = useState(null); // order to view invoice for
  const [invoicePicker, setInvoicePicker] = useState(null); // order to pick invoice for
  const [invoiceCandidates, setInvoiceCandidates] = useState(null);
  const [invoiceFetching, setInvoiceFetching] = useState(false);
  const [invoiceError, setInvoiceError] = useState(null);

  const prodMap = useMemo(
    () => Object.fromEntries(data.products.map((p) => [p.id, p])),
    [data.products],
  );

  // --- Invoice linking helpers --------------------------------------------------
  const doFetchInvoiceForOrder = async (order) => {
    setInvoicePicker(order);
    setInvoiceFetching(true);
    setInvoiceError(null);
    setInvoiceCandidates(null);
    try {
      // Search QBO invoices around the order date range
      const result = await fetchInvoices({
        startDate: order.date,
        maxResults: 50,
      });
      setInvoiceCandidates(result.salesOrders || []);
    } catch (err) {
      setInvoiceError(err.message);
    }
    setInvoiceFetching(false);
  };

  const linkInvoice = (order, invoice) => {
    setData((d) => ({
      ...d,
      salesOrders: d.salesOrders.map((o) =>
        o.id === order.id
          ? {
              ...o,
              qboInvoice: {
                qboId: invoice.qboId,
                docNumber: invoice.qboDocNumber,
                customer: invoice.customer,
                date: invoice.date,
                totalAmount: invoice.totalAmount,
                balance: invoice.balance,
                status: invoice.status,
                lines: invoice.lines,
              },
            }
          : o,
      ),
    }));
    setInvoicePicker(null);
    setInvoiceCandidates(null);
  };

  // List sort: the active column shows a solid arrow, the other a grey "↕"
  // Until a header is clicked, the Shipped tab lists the latest shipments first
  // and every other tab goes by order number.
  const [pickedSort, setSort] = useState(null);
  const sort = useMemo(
    () => pickedSort || { key: stageFilter === "shipped" ? "ship" : "num", dir: "desc" },
    [pickedSort, stageFilter],
  );
  const sortHeader = (label, key) => ({
    label,
    dir: sort.key === key ? sort.dir : null,
    onSort: () => setSort({ key, dir: sort.key === key && sort.dir === "desc" ? "asc" : "desc" }),
    title:
      sort.key !== key
        ? `Sort by ${label.toLowerCase()}, newest first`
        : sort.dir === "desc"
          ? "Newest first. Click for oldest first"
          : "Oldest first. Click for newest first",
  });

  // Filtered + sorted orders
  const filtered = useMemo(() => {
    const q = search.toLowerCase();
    return data.salesOrders
      .filter((o) => {
        if (stageFilter === "preorder") {
          if (!isOpenPre(o)) return false;
        } else {
          if (stageFilter !== "all" && o.fulfillmentStage !== stageFilter) return false;
          if (hidePre && isOpenPre(o)) return false;
        }
        if (!q) return true;
        return (
          o.orderNum.toLowerCase().includes(q) ||
          o.customer.toLowerCase().includes(q) ||
          (o.dealerPORef || "").toLowerCase().includes(q) ||
          (o.notes || "").toLowerCase().includes(q) ||
          o.fulfillmentStage.toLowerCase().includes(q)
        );
      })
      .sort((a, b) => {
        // Ship date column sort; orders without a ship date always go last
        if (sort.key === "ship") {
          const sa = listShipDate(a);
          const sb = listShipDate(b);
          if (sa !== sb) {
            if (!sa) return 1;
            if (!sb) return -1;
            return sort.dir === "desc" ? sb.localeCompare(sa) : sa.localeCompare(sb);
          }
        }
        // Newest order number first (SO-#### descending); non-standard
        // numbers sort after, by date.
        const n = (o) => {
          const m = /^SO-(\d+)$/.exec(o.orderNum || "");
          return m ? Number(m[1]) : -1;
        };
        const diff = n(b) - n(a) || (b.date || "").localeCompare(a.date || "");
        return sort.key === "num" && sort.dir === "asc" ? -diff : diff;
      });
  }, [data.salesOrders, search, stageFilter, hidePre, sort]);

  // Stage counts for filter tabs
  const stageCounts = useMemo(() => {
    const c = { all: data.salesOrders.length };
    STAGES.forEach((s) => {
      c[s] = data.salesOrders.filter((o) => o.fulfillmentStage === s).length;
    });
    c.cancelled = data.salesOrders.filter((o) => o.fulfillmentStage === "cancelled").length;
    c.preorder = data.salesOrders.filter(isOpenPre).length;
    return c;
  }, [data.salesOrders]);

  // --- QBO invoice PDF for the currently filtered orders --------------------------
  const exportQboPdf = () => {
    printQboInvoices(filtered, prodMap, data.customers || []);
  };

  const exportAllCSV = () => {
    const rows = filtered.map((o) => {
      const units = o.lines.reduce(
        (s, l) => s + (l.qtyFilled != null ? l.qtyFilled : l.qty),
        0,
      );
      const value = o.lines.reduce(
        (s, l) => s + (l.qtyFilled != null ? l.qtyFilled : l.qty) * l.price,
        0,
      );
      return {
        OrderNum: o.orderNum,
        Customer: o.customer,
        Date: o.date,
        Stage: o.fulfillmentStage,
        Type: o.type || "standard",
        DealerPO: o.dealerPORef || "",
        Lines: o.lines.length,
        Units: units,
        Value: value,
        ShippingFee:
          o.shipment && o.shipment.shippingCost != null
            ? o.shipment.shippingCost.toFixed(2)
            : "",
        FreightBilled: billableFreight(o) > 0 ? billableFreight(o).toFixed(2) : "",
        ...(() => {
          const m = orderMargin(o, prodMap);
          const ok = o.fulfillmentStage !== "cancelled" && m.complete;
          return {
            InvoiceDiscount: m.discount > 0 ? m.discount.toFixed(2) : "",
            COGS: ok ? m.cogs.toFixed(2) : "",
            FET: ok ? m.fet.toFixed(2) : "",
            GrossProfit: ok ? m.profit.toFixed(2) : "",
            MarginPct: ok && m.marginPct != null ? (m.marginPct * 100).toFixed(1) : "",
          };
        })(),
        Notes: o.notes || "",
      };
    });
    const csv = toCSV(rows, [
      "OrderNum", "Customer", "Date", "Stage", "Type", "DealerPO", "Lines", "Units", "Value", "ShippingFee", "FreightBilled", "InvoiceDiscount", "COGS", "FET", "GrossProfit", "MarginPct", "Notes",
    ]);
    dlCSV(csv, "sales-orders.csv");
  };

  // --- Render -------------------------------------------------------------------
  const filterTabs = [
    { key: "all", label: "All" },
    ...STAGES.map((s) => ({ key: s, label: STAGE_LABEL[s] })),
    { key: "cancelled", label: "Cancelled" },
    { key: "preorder", label: "Held Pre-Orders" },
  ];

  return (
    <div>
      {/* Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          marginBottom: 18,
        }}
      >
        <div>
          <h2 style={{ fontSize: 22, fontWeight: 800, color: "#0F172A", margin: 0 }}>
            Sales Orders
          </h2>
          <p style={{ color: "#64748B", margin: "4px 0 0", fontSize: 13 }}>
            {data.salesOrders.length} order{data.salesOrders.length !== 1 ? "s" : ""}{" "}
            &middot; {filtered.length} shown
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input
            style={{ ...IS, width: 220 }}
            placeholder="Search orders..."
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <button style={{ ...BS, fontSize: 12 }} onClick={exportAllCSV}>
            Export CSV
          </button>
          <button style={{ ...BS, fontSize: 12 }} onClick={exportQboPdf}>
            Export for QBO (PDF)
          </button>
          <button style={BAq} onClick={() => setShowImport(true)}>
            Import New Dealer / Distributor PO
          </button>
        </div>
      </div>

      {/* Stage filter tabs */}
      <div
        style={{
          display: "flex",
          gap: 4,
          marginBottom: 16,
          flexWrap: "wrap",
        }}
      >
        {filterTabs.map((tab) => (
          <button
            key={tab.key}
            onClick={() => setStageFilter(tab.key)}
            style={{
              padding: "6px 14px",
              borderRadius: 8,
              border: "1px solid",
              borderColor: stageFilter === tab.key ? "#6D28D9" : "#E2E8F0",
              background: stageFilter === tab.key ? "#F5F3FF" : "#FFFFFF",
              color: stageFilter === tab.key ? "#6D28D9" : "#64748B",
              fontWeight: 600,
              fontSize: 12,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            {tab.label} ({stageCounts[tab.key] || 0})
          </button>
        ))}
        {stageCounts.preorder > 0 && stageFilter !== "preorder" && (
          <label
            style={{
              marginLeft: "auto",
              display: "flex",
              alignItems: "center",
              gap: 6,
              fontSize: 12,
              color: "#6D28D9",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            <input type="checkbox" checked={hidePre} onChange={toggleHidePre} />
            Hide held pre-orders ({stageCounts.preorder})
          </label>
        )}
      </div>

      {/* Orders table */}
      <Table
        headers={[
          sortHeader("Order #", "num"), "PO #", "Customer", "Date", sortHeader("Ship Date", "ship"),
          "Stage", "Invoice", "Type", "Lines", "Value", "Notes",
        ]}
        empty={filtered.length === 0 ? "No sales orders match your filters." : null}
      >
        {filtered.map((o, i) => {
          // Show ordered totals here (not filled) so fully-backordered orders
          // like pre-orders don't read as "0 units / $0.00" in the list.
          const units = o.lines.reduce((s, l) => s + l.qty, 0);
          const value = o.lines.reduce((s, l) => s + l.qty * l.price, 0);
          const boUnits = o.lines.reduce(
            (s, l, li) =>
              s +
              Math.max(
                0,
                (l.qtyBackordered != null ? l.qtyBackordered : 0) - (preCoverage[`${o.id}:${li}`] || 0),
              ),
            0,
          );
          const hasBO = boUnits > 0;
          const killedUnits = o.lines.reduce((s, l) => s + (l.qtyKilled || 0), 0);
          return (
            <TR
              key={o.id}
              i={i}
              hl={selected && selected.id === o.id}
            >
              <TD mono accent="#6D28D9" s={{ whiteSpace: "nowrap" }}>
                <span
                  style={{ cursor: "pointer", textDecoration: "underline" }}
                  onClick={() => setSelected(o)}
                >
                  {o.orderNum}
                </span>
              </TD>
              <TD mono>{o.dealerPORef || "--"}</TD>
              <TD>
                <span
                  style={{ cursor: "pointer" }}
                  onClick={() => setSelected(o)}
                >
                  {o.customer}
                </span>
              </TD>
              <TD>{fmtDate(o.date)}</TD>
              <TD s={{ whiteSpace: "nowrap" }}>
                {listShipDate(o) ? fmtDate(listShipDate(o)) : <span style={{ color: "#CBD5E1" }}>--</span>}
                {listShipDate(o) && o.fulfillmentStage !== "shipped" && (
                  <div style={{ fontSize: 10, color: "#94A3B8" }}>{o.requestedShipDate ? "requested" : "planned"}</div>
                )}
              </TD>
              <TD>
                <Badge
                  status={o.fulfillmentStage}
                  label={STAGE_LABEL[o.fulfillmentStage] || o.fulfillmentStage}
                />
              </TD>
              <TD>
                {o.qboInvoice ? (
                  <span
                    onClick={() => setInvoiceModal(o)}
                    style={{
                      cursor: "pointer",
                      color: "#15803D",
                      fontWeight: 700,
                      fontSize: 12,
                      fontFamily: "monospace",
                      textDecoration: "underline",
                      textUnderlineOffset: 2,
                    }}
                  >
                    #{o.qboInvoice.docNumber || o.qboInvoice.qboId}
                  </span>
                ) : o.fulfillmentStage === "shipped" && isQboConnected() ? (
                  <button
                    onClick={(e) => {
                      e.stopPropagation();
                      doFetchInvoiceForOrder(o);
                    }}
                    style={{
                      background: "#F0FDF4",
                      border: "1px solid #BBF7D0",
                      borderRadius: 6,
                      padding: "3px 10px",
                      color: "#15803D",
                      fontWeight: 600,
                      fontSize: 11,
                      cursor: "pointer",
                      fontFamily: "inherit",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Link Invoice
                  </button>
                ) : (
                  <span style={{ color: "#CBD5E1", fontSize: 12 }}>--</span>
                )}
              </TD>
              <TD>
                <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                  {o.type && o.type !== "standard" && (
                    <Badge status={o.type} label={o.type} />
                  )}
                  {o.channel && (
                    <Badge status={o.channel} label={channelLabel(o.channel)} />
                  )}
                  {o.showOrder && <Badge status="show-order" label="Show" />}
                  <InvoiceDiscountTag order={o} />
                  {hasBO && <Badge status="backordered" label="BO" />}
                  {o.backorderOf && (
                    <Badge status="backordered" label={backorderLabel(o)} />
                  )}
                </div>
              </TD>
              <TD>
                {o.lines.length} item{o.lines.length !== 1 ? "s" : ""} &middot;{" "}
                {fmtNum(units)} units
                {hasBO && (
                  <span style={{ color: "#F97316", fontWeight: 600 }}>
                    {" "}({fmtNum(boUnits)} BO)
                  </span>
                )}
                {killedUnits > 0 && (
                  <span style={{ color: "#94A3B8", fontWeight: 600 }}>
                    {" "}({fmtNum(killedUnits)} killed)
                  </span>
                )}
              </TD>
              <TD mono>
                {fmt(value)}
                {(() => {
                  if (o.fulfillmentStage === "cancelled") return null;
                  const m = orderMargin(o, prodMap);
                  if (!m.complete || m.marginPct == null) return null;
                  return (
                    <div
                      title={`${o.fulfillmentStage === "shipped" ? "" : "Expected "}gross margin ${fmt(m.profit)} (after landed cost, FET${m.freightKnown ? ", freight" : ""})`}
                      style={{ fontSize: 10, fontWeight: 700, color: marginColor(m.marginPct) }}
                    >
                      {(m.marginPct * 100).toFixed(1)}% margin
                    </div>
                  );
                })()}
              </TD>
              <TD>
                <span
                  style={{
                    fontSize: 12,
                    color: "#94A3B8",
                    maxWidth: 90,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    display: "inline-block",
                  }}
                >
                  {o.notes || "--"}
                </span>
              </TD>
            </TR>
          );
        })}
      </Table>

      {/* Order drawer */}
      {selected && (
        <>
          {/* Backdrop */}
          <div
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(15,23,42,0.18)",
              zIndex: 899,
            }}
            onClick={() => setSelected(null)}
          />
          <OrderDrawer
            order={
              // Always get the latest version from data
              data.salesOrders.find((o) => o.id === selected.id) || selected
            }
            data={data}
            setData={setData}
            onClose={() => setSelected(null)}
            onEdit={() => {
              const latest = data.salesOrders.find((o) => o.id === selected.id) || selected;
              setEditingOrder(latest);
            }}
          />
        </>
      )}

      {/* Edit Modal -- shared with the Order Board; handles re-allocating
          filled/backordered quantities when lines change on a locked order */}
      {editingOrder && (
        <OrderEditModal
          order={editingOrder}
          data={data}
          setData={setData}
          onClose={() => setEditingOrder(null)}
        />
      )}

      {/* Dealer PO Import */}
      {showImport && (
        <DealerPOImport
          data={data}
          setData={setData}
          onClose={() => setShowImport(false)}
        />
      )}

      {/* Invoice Detail Modal */}
      {invoiceModal && invoiceModal.qboInvoice && (
        <Modal
          title={`Invoice #${invoiceModal.qboInvoice.docNumber || invoiceModal.qboInvoice.qboId}`}
          onClose={() => setInvoiceModal(null)}
          width={640}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "1fr 1fr",
              gap: "10px 20px",
              marginBottom: 18,
            }}
          >
            <div>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
                Customer
              </div>
              <div style={{ fontSize: 14, fontWeight: 600, color: "#0F172A" }}>
                {invoiceModal.qboInvoice.customer}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
                Invoice Date
              </div>
              <div style={{ fontSize: 14, color: "#334155" }}>
                {fmtDate(invoiceModal.qboInvoice.date)}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
                Linked Order
              </div>
              <div style={{ fontSize: 14, fontFamily: "monospace", fontWeight: 600, color: "#6D28D9" }}>
                {invoiceModal.orderNum}
              </div>
            </div>
            <div>
              <div style={{ fontSize: 10, fontWeight: 700, color: "#94A3B8", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 3 }}>
                Status
              </div>
              <span
                style={{
                  fontSize: 11,
                  fontWeight: 700,
                  padding: "2px 10px",
                  borderRadius: 10,
                  background: invoiceModal.qboInvoice.status === "paid" ? "#F0FDF4" : invoiceModal.qboInvoice.status === "overdue" ? "#FEF2F2" : "#EFF6FF",
                  color: invoiceModal.qboInvoice.status === "paid" ? "#15803D" : invoiceModal.qboInvoice.status === "overdue" ? "#DC2626" : "#2563EB",
                  textTransform: "uppercase",
                }}
              >
                {invoiceModal.qboInvoice.status}
              </span>
            </div>
          </div>

          {/* Summary strip */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10, marginBottom: 18 }}>
            <div
              style={{
                background: "#F0FDF4",
                border: "1px solid #BBF7D0",
                borderRadius: 10,
                padding: "10px 14px",
                textAlign: "center",
              }}
            >
              <div style={{ fontSize: 18, fontWeight: 800, color: "#15803D" }}>
                {fmt(invoiceModal.qboInvoice.totalAmount)}
              </div>
              <div style={{ fontSize: 10, color: "#64748B", fontWeight: 600, textTransform: "uppercase" }}>
                Total Amount
              </div>
            </div>
            <div
              style={{
                background: invoiceModal.qboInvoice.balance > 0 ? "#FFF7ED" : "#F8FAFC",
                border: `1px solid ${invoiceModal.qboInvoice.balance > 0 ? "#FED7AA" : "#E2E8F0"}`,
                borderRadius: 10,
                padding: "10px 14px",
                textAlign: "center",
              }}
            >
              <div style={{ fontSize: 18, fontWeight: 800, color: invoiceModal.qboInvoice.balance > 0 ? "#EA580C" : "#15803D" }}>
                {fmt(invoiceModal.qboInvoice.balance)}
              </div>
              <div style={{ fontSize: 10, color: "#64748B", fontWeight: 600, textTransform: "uppercase" }}>
                Balance Due
              </div>
            </div>
          </div>

          {/* Invoice line items */}
          <div style={{ fontWeight: 700, fontSize: 13, color: "#334155", marginBottom: 10 }}>
            Invoiced Items ({invoiceModal.qboInvoice.lines.length})
          </div>
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              overflow: "hidden",
            }}
          >
            <table style={{ width: "100%", borderCollapse: "collapse" }}>
              <thead>
                <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0" }}>
                  {["Item", "Qty", "Price", "Amount"].map((h) => (
                    <th
                      key={h}
                      style={{
                        padding: "9px 12px",
                        textAlign: h === "Amount" || h === "Price" ? "right" : "left",
                        fontSize: 10,
                        fontWeight: 700,
                        color: "#94A3B8",
                        textTransform: "uppercase",
                        letterSpacing: "0.08em",
                      }}
                    >
                      {h}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {invoiceModal.qboInvoice.lines.map((l, i) => (
                  <tr
                    key={i}
                    style={{
                      borderBottom: "1px solid #F1F5F9",
                      background: i % 2 === 0 ? "transparent" : "#FAFAFA",
                    }}
                  >
                    <td style={{ padding: "9px 12px", fontSize: 13, color: "#334155" }}>
                      {l.qboItemName || "Unknown Item"}
                    </td>
                    <td style={{ padding: "9px 12px", fontSize: 13, fontWeight: 600, color: "#0F172A" }}>
                      {l.qty}
                    </td>
                    <td style={{ padding: "9px 12px", fontSize: 12, fontFamily: "monospace", color: "#374151", textAlign: "right" }}>
                      {fmt(l.price)}
                    </td>
                    <td style={{ padding: "9px 12px", fontSize: 12, fontFamily: "monospace", fontWeight: 600, color: "#0F172A", textAlign: "right" }}>
                      {fmt(l.amount || l.qty * l.price)}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div
              style={{
                display: "flex",
                justifyContent: "flex-end",
                padding: "10px 14px",
                borderTop: "1px solid #E2E8F0",
                background: "#F8FAFC",
                fontWeight: 700,
                fontSize: 14,
                color: "#15803D",
              }}
            >
              Total: {fmt(invoiceModal.qboInvoice.totalAmount)}
            </div>
          </div>

          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end", marginTop: 18 }}>
            <button
              style={BD}
              onClick={() => {
                if (!window.confirm("Unlink this invoice from the order?")) return;
                setData((d) => ({
                  ...d,
                  salesOrders: d.salesOrders.map((o) =>
                    o.id === invoiceModal.id ? { ...o, qboInvoice: undefined } : o,
                  ),
                }));
                setInvoiceModal(null);
              }}
            >
              Unlink Invoice
            </button>
            <button style={BS} onClick={() => setInvoiceModal(null)}>
              Close
            </button>
          </div>
        </Modal>
      )}

      {/* Invoice Picker Modal */}
      {invoicePicker && (
        <Modal
          title={`Link Invoice to ${invoicePicker.orderNum}`}
          onClose={() => {
            setInvoicePicker(null);
            setInvoiceCandidates(null);
            setInvoiceError(null);
          }}
          width={700}
        >
          <div
            style={{
              background: "#F8FAFC",
              borderRadius: 10,
              padding: "10px 14px",
              marginBottom: 16,
              fontSize: 12,
              color: "#475569",
            }}
          >
            Select the QuickBooks invoice that matches <strong>{invoicePicker.orderNum}</strong> ({invoicePicker.customer}, {fmtDate(invoicePicker.date)})
          </div>

          {invoiceError && (
            <div
              style={{
                padding: "8px 14px",
                borderRadius: 8,
                fontSize: 12,
                fontWeight: 600,
                background: "#FEF2F2",
                color: "#B91C1C",
                border: "1px solid #FECACA",
                marginBottom: 14,
              }}
            >
              {invoiceError}
            </div>
          )}

          {invoiceFetching && (
            <div style={{ textAlign: "center", padding: 30, color: "#64748B", fontSize: 13 }}>
              Fetching invoices from QuickBooks...
            </div>
          )}

          {invoiceCandidates && invoiceCandidates.length === 0 && (
            <div style={{ textAlign: "center", padding: 30, color: "#94A3B8", fontSize: 13 }}>
              No invoices found. Make sure the invoice exists in QuickBooks Online.
            </div>
          )}

          {invoiceCandidates && invoiceCandidates.length > 0 && (
            <div style={{ maxHeight: 400, overflow: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ background: "#F8FAFC", borderBottom: "1px solid #E2E8F0" }}>
                    <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700, color: "#64748B", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.07em" }}>Invoice #</th>
                    <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700, color: "#64748B", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.07em" }}>Customer</th>
                    <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700, color: "#64748B", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.07em" }}>Date</th>
                    <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: 700, color: "#64748B", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.07em" }}>Amount</th>
                    <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: 700, color: "#64748B", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.07em" }}>Status</th>
                    <th style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, color: "#64748B", fontSize: 10, textTransform: "uppercase", letterSpacing: "0.07em" }}></th>
                  </tr>
                </thead>
                <tbody>
                  {invoiceCandidates.map((inv, i) => {
                    const customerMatch =
                      inv.customer.toLowerCase() === invoicePicker.customer.toLowerCase();
                    return (
                      <tr
                        key={inv.qboId}
                        style={{
                          borderBottom: "1px solid #F1F5F9",
                          background: customerMatch ? "#F0FDF4" : i % 2 === 0 ? "transparent" : "#FAFAFA",
                        }}
                      >
                        <td style={{ padding: "8px 10px", fontWeight: 600, fontFamily: "monospace" }}>
                          {inv.qboDocNumber || inv.qboId}
                        </td>
                        <td style={{ padding: "8px 10px" }}>
                          {inv.customer}
                          {customerMatch && (
                            <span style={{ marginLeft: 6, fontSize: 9, fontWeight: 700, color: "#15803D", background: "#DCFCE7", padding: "1px 6px", borderRadius: 6 }}>
                              MATCH
                            </span>
                          )}
                        </td>
                        <td style={{ padding: "8px 10px", color: "#64748B" }}>{fmtDate(inv.date)}</td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontFamily: "monospace", fontWeight: 600, color: "#15803D" }}>
                          ${inv.totalAmount.toFixed(2)}
                        </td>
                        <td style={{ padding: "8px 10px" }}>
                          <span
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              padding: "2px 8px",
                              borderRadius: 10,
                              background: inv.status === "paid" ? "#F0FDF4" : inv.status === "overdue" ? "#FEF2F2" : "#EFF6FF",
                              color: inv.status === "paid" ? "#15803D" : inv.status === "overdue" ? "#DC2626" : "#2563EB",
                              textTransform: "uppercase",
                            }}
                          >
                            {inv.status}
                          </span>
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "center" }}>
                          <button
                            onClick={() => linkInvoice(invoicePicker, inv)}
                            style={{
                              ...BG,
                              padding: "4px 12px",
                              fontSize: 11,
                            }}
                          >
                            Link
                          </button>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 14 }}>
            <button
              style={BS}
              onClick={() => {
                setInvoicePicker(null);
                setInvoiceCandidates(null);
                setInvoiceError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}
