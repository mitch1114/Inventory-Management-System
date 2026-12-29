import { filledUnits, shortUnits } from "../lib/inventory";
import { fmtNum } from "../lib/utils";
import { invoiceDiscountInfo } from "../lib/orderDiscount.js";
import { Modal, BP, BS } from "./ui";

// Confirms splitting a waiting backorder: in-stock units go to Confirmed on
// this order, the rest moves to a new backorder (splitShortBackorder).
export default function SplitBackorderModal({ order, prodMap, onClose, onConfirm }) {
  const now = filledUnits(order);
  const later = shortUnits(order);
  const disc = invoiceDiscountInfo(order);
  const th = { padding: "6px 10px", fontSize: 10, fontWeight: 700, color: "#64748B", textTransform: "uppercase", textAlign: "right" };
  const td = { padding: "6px 10px", fontSize: 12, borderTop: "1px solid #E2E8F0", textAlign: "right" };
  return (
    <Modal title={`Ship in-stock units on ${order.orderNum}`} onClose={onClose} width={620}>
      <div style={{ fontSize: 13, color: "#334155", marginBottom: 12, lineHeight: 1.5 }}>
        <strong>{fmtNum(now)} units</strong> move to Confirmed on {order.orderNum}, ready to pick.{" "}
        <strong>{fmtNum(later)} units</strong> go on a new backorder for {order.customer}, which keeps its place in line for
        incoming stock.
      </div>
      <div style={{ overflowX: "auto", border: "1px solid #E2E8F0", borderRadius: 8, marginBottom: 12 }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr style={{ background: "#F8FAFC" }}>
              <th style={{ ...th, textAlign: "left" }}>SKU</th>
              <th style={th}>Ship now</th>
              <th style={th}>New backorder</th>
            </tr>
          </thead>
          <tbody>
            {order.lines.map((l, i) => {
              const bo = l.qtyBackordered || 0;
              const fill = l.qtyFilled != null ? l.qtyFilled : l.qty;
              return (
                <tr key={i}>
                  <td style={{ ...td, textAlign: "left", fontFamily: "monospace" }}>{(prodMap[l.productId] || {}).sku || "?"}</td>
                  <td style={{ ...td, fontWeight: 700, color: fill > 0 ? "#15803D" : "#94A3B8" }}>{fill > 0 ? fmtNum(fill) : "--"}</td>
                  <td style={{ ...td, fontWeight: 700, color: bo > 0 ? "#C2410C" : "#94A3B8" }}>{bo > 0 ? fmtNum(bo) : "--"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {disc && (
        <div style={{ background: "#FEF3C7", border: "1px solid #F59E0B", borderRadius: 8, padding: "8px 12px", fontSize: 12, color: "#78350F", marginBottom: 12 }}>
          Both orders carry <strong>{disc.tag}</strong>.
        </div>
      )}
      <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
        <button style={BS} onClick={onClose}>
          Cancel
        </button>
        <button style={BP} disabled={now === 0 || later === 0} onClick={onConfirm}>
          Ship {fmtNum(now)}, backorder {fmtNum(later)}
        </button>
      </div>
    </Modal>
  );
}
