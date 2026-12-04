import { invoiceDiscountInfo } from "../lib/orderDiscount.js";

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
