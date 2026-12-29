import { useState } from "react";
import { invoiceDiscountInfo, setInvoiceDiscount } from "../lib/orderDiscount.js";
import { uid, nowIso } from "../lib/utils";
import { IS, BP, BS } from "./ui";

// Amber "invoice needs a discount" box for pre-orders, show orders and orders
// with an invoice discount (see lib/orderDiscount). Renders nothing otherwise.
export default function InvoiceDiscountCallout({ order, style }) {
  const d = invoiceDiscountInfo(order);
  if (!d) return null;
  return (
    <div
      style={{
        background: "#FEF3C7",
        border: "2px solid #F59E0B",
        borderRadius: 10,
        padding: "10px 14px",
        marginBottom: 14,
        fontSize: 12,
        color: "#78350F",
        ...style,
      }}
    >
      <div style={{ fontWeight: 800, color: "#92400E", fontSize: 13, marginBottom: 4 }}>⚠ {d.title}</div>
      {d.lines.map((l, i) => (
        <div key={i} style={{ marginTop: 2, lineHeight: 1.45 }}>
          {l}
        </div>
      ))}
    </div>
  );
}

// Compact tag for cards / list rows ("PRE-ORDER 7% OFF", "SHOW ORDER" ...)
export function InvoiceDiscountTag({ order }) {
  const d = invoiceDiscountInfo(order);
  if (!d || !d.tag) return null;
  return (
    <span
      title={[d.title, ...d.lines].join("\n")}
      style={{
        display: "inline-block",
        background: "#FEF3C7",
        border: "1px solid #F59E0B",
        color: "#92400E",
        borderRadius: 20,
        padding: "1px 8px",
        fontSize: 10,
        fontWeight: 800,
        whiteSpace: "nowrap",
        cursor: "help",
      }}
    >
      {d.tag}
    </span>
  );
}

// Callout + inline editor for the invoice discount, usable at ANY stage --
// invoicing happens after shipment, when the order edit form is closed.
export function InvoiceDiscountEditor({ order, setData }) {
  const [editing, setEditing] = useState(false);
  const [pct, setPct] = useState("");
  const [note, setNote] = useState("");
  const d = invoiceDiscountInfo(order);
  const hasPct = order.invoiceDiscountPct != null && order.invoiceDiscountPct !== "";

  const open = () => {
    setPct(hasPct ? String(Math.round(order.invoiceDiscountPct * 1000) / 10) : "");
    setNote(order.invoiceDiscountNote || (order.type === "preorder" ? "Prebook discount" : ""));
    setEditing(true);
  };
  const save = () => {
    const next = pct !== "" && !isNaN(+pct) ? Math.max(0, +pct) / 100 : undefined;
    const reason = note.trim() || (order.type === "preorder" ? "Prebook discount" : "Discount");
    const fmtPct = (v) => (v != null ? `${Math.round(v * 1000) / 10}%` : "(none)");
    setData((dd) => {
      const { salesOrders, updatedBackorders } = setInvoiceDiscount(dd.salesOrders, order.id, next, reason);
      return {
        ...dd,
        salesOrders,
        auditLog: [
          ...(dd.auditLog || []),
          {
            id: uid(),
            ts: nowIso(),
            type: "adjustment",
            entity: order.orderNum,
            description: `Invoice discount on ${order.orderNum} (${order.customer}): ${fmtPct(hasPct ? order.invoiceDiscountPct : undefined)} -> ${fmtPct(next)}${next != null ? ` ${reason}` : ""}${updatedBackorders.length > 0 ? ` (also on backorder ${updatedBackorders.join(", ")})` : ""}`,
          },
        ],
      };
    });
    setEditing(false);
  };

  const editLink = (
    <button
      onClick={open}
      style={{ background: "none", border: "none", padding: 0, color: "#6D28D9", fontWeight: 700, fontSize: 11, cursor: "pointer", fontFamily: "inherit", textDecoration: "underline" }}
    >
      {hasPct ? "Edit discount" : "Add invoice discount"}
    </button>
  );

  return (
    <div style={{ marginBottom: 14 }}>
      {d ? (
        <InvoiceDiscountCallout order={order} style={{ marginBottom: 4 }} />
      ) : (
        <div style={{ fontSize: 12, color: "#64748B", marginBottom: 4 }}>Invoice discount: none (standard pricing).</div>
      )}
      {!editing && editLink}
      {editing && (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 6, background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 8, padding: "8px 10px" }}>
          <input
            type="number"
            min="0"
            max="50"
            step="0.5"
            value={pct}
            onChange={(e) => setPct(e.target.value)}
            placeholder="%"
            aria-label="Invoice discount percent"
            style={{ ...IS, width: 80, padding: "4px 8px" }}
          />
          <span style={{ fontSize: 12 }}>%</span>
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Reason, e.g. Prebook discount"
            aria-label="Invoice discount reason"
            style={{ ...IS, width: 220, padding: "4px 8px" }}
          />
          <button style={{ ...BP, padding: "5px 12px", fontSize: 12 }} onClick={save}>
            Save
          </button>
          <button style={{ ...BS, padding: "5px 12px", fontSize: 12 }} onClick={() => setEditing(false)}>
            Cancel
          </button>
          <span style={{ fontSize: 11, color: "#92400E", flexBasis: "100%" }}>
            Blank = no discount{order.type === "preorder" ? " (pre-order stays flagged for review); 0 = confirmed none" : ""}. Applied on the
            invoice and QBO export; line prices stay as is. Open backorders of this order get the same discount.
          </span>
        </div>
      )}
    </div>
  );
}
