import { useState, useRef, useMemo } from "react";
import * as XLSX from "xlsx";
import { suggestPrebookPct } from "../lib/orderDiscount.js";
import { LOCKING, COL_ALIASES, CHANNELS, MIDSTATES_BILL_TO } from "../lib/constants";
import { computeInventory } from "../lib/inventory";
import { uid, fmt, fmtNum, fmtDate, nowIso, todayIso, toCSV, dlCSV, parseCSV, detectCol, findHeaderRow, nextSoNumber } from "../lib/utils";
import { parseAccOrderWriter, detectAccFormat } from "../lib/parseAccOrderWriter";
import { parseSpsOrder } from "../lib/parseSpsPdf";
import { buildScanIndex, matchScan } from "../lib/scan";
import { matchCustomer } from "../lib/historyImport";
import { sendStageNotifications, notifyAuditEntry } from "../lib/notify";
import { Modal, Field, Badge, IS, SS, BP, BS, BG } from "./ui";

// --- Local StepTab component -------------------------------------------------
function StepTab({ steps, current }) {
  return (
    <div style={{ display: "flex", gap: 0, marginBottom: 20 }}>
      {steps.map((s, i) => {
        const active = s.key === current;
        const done = steps.findIndex((st) => st.key === current) > i;
        return (
          <div
            key={s.key}
            style={{
              flex: 1,
              textAlign: "center",
              padding: "10px 6px",
              fontSize: 12,
              fontWeight: 700,
              color: active ? "#4F46E5" : done ? "#15803D" : "#94A3B8",
              borderBottom: `3px solid ${active ? "#4F46E5" : done ? "#BBF7D0" : "#E2E8F0"}`,
              background: active ? "#EEF2FF" : "transparent",
              transition: "all 0.15s",
            }}
          >
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                width: 22,
                height: 22,
                borderRadius: "50%",
                background: active ? "#4F46E5" : done ? "#15803D" : "#E2E8F0",
                color: active || done ? "#fff" : "#94A3B8",
                fontSize: 11,
                fontWeight: 800,
                marginRight: 6,
              }}
            >
              {done ? "\u2713" : i + 1}
            </span>
            {s.label}
          </div>
        );
      })}
    </div>
  );
}

// The order writer's comments/special-instructions cell often repeats the
// ship date ("Ship Date: 8/20/26", "Requested ship date ASAP") -- the order
// already carries a Requested Ship Date field, so strip it from the
// instructions text to avoid duplicate/conflicting dates on pick sheets.
export function stripShipDate(s) {
  return String(s || "")
    .replace(
      /(requested\s+|preferred\s+)?ship\s*date:?\s*(asap|(\d{1,2}[\/\-]\d{1,2}([\/\-]\d{2,4})?)|(\d{4}-\d{2}-\d{2})|([a-z]{3,9}\.?\s+\d{1,2}(st|nd|rd|th)?,?\s*\d{0,4}))?/gi,
      "",
    )
    .replace(/\s*[|;]\s*(?=[|;])/g, "")
    .replace(/^[\s|;,.:-]+|[\s|;,:-]+$/g, "")
    .replace(/\s{2,}/g, " ")
    .trim();
}

// --- Wizard steps definition -------------------------------------------------
const STEPS = [
  { key: "upload", label: "Upload File" },
  { key: "map", label: "Map Columns" },
  { key: "review", label: "Review & Import" },
  { key: "done", label: "Done" },
];

const ACC_STEPS = [
  { key: "upload", label: "Upload File" },
  { key: "acc-preview", label: "Review Order" },
  { key: "review", label: "Confirm & Import" },
  { key: "done", label: "Done" },
];

const AUTO_STEPS = [
  { key: "upload", label: "Upload File" },
  { key: "review", label: "Review & Import" },
  { key: "done", label: "Done" },
];

// Dealers reuse old order-writer files, so a stale date cell (sometimes years
// old) must not become the order -- and therefore the QBO invoice -- date.
// Anything more than 60 days old or over a year in the future imports as today;
// the date stays editable in the review step.
const saneOrderDate = (iso) => {
  if (!iso) return todayIso();
  const age = (Date.now() - new Date(iso + "T12:00:00").getTime()) / 86400000;
  return age > 60 || age < -365 ? todayIso() : iso;
};

// =============================================================================
// DealerPOImport component
// =============================================================================
export default function DealerPOImport({ data, setData, onClose }) {
  const [step, setStep] = useState("upload");
  const [rawRows, setRawRows] = useState([]);
  const [fileHeaders, setFileHeaders] = useState([]);
  const [colMap, setColMap] = useState({});
  const [parsedMeta, setParsedMeta] = useState(null);
  const [dealerInfo, setDealerInfo] = useState({
    customer: "",
    poRef: "",
    date: todayIso(),
    notes: "",
  });
  const [lines, setLines] = useState([]);
  const [error, setError] = useState("");
  const [importMode, setImportMode] = useState(""); // "csv" | "acc"
  const [autoMapped, setAutoMapped] = useState(false); // true when columns were auto-detected
  const [orderKind, setOrderKind] = useState("regular"); // "regular" | "preorder"
  const [channel, setChannel] = useState("dealer"); // sales channel (see CHANNELS)
  const [requestedShipDate, setRequestedShipDate] = useState("");
  const [specialInstructions, setSpecialInstructions] = useState("");
  const [showOrder, setShowOrder] = useState(false); // show-order pricing discount
  // Prebook discount % for pre-orders ("" = use the suggested tier). Applied on
  // the invoice -- line prices stay standard.
  const [prebookPct, setPrebookPct] = useState("");
  const fileRef = useRef();

  const computedProds = useMemo(
    () => computeInventory(data.products, data.salesOrders),
    [data.products, data.salesOrders],
  );

  // --- Product lookup by SKU (case-insensitive, trimmed) ---------------------
  const skuMap = useMemo(() => {
    const m = {};
    data.products.forEach((p) => {
      m[p.sku.toLowerCase().trim()] = p;
    });
    return m;
  }, [data.products]);

  const findProduct = (sku) => {
    if (!sku) return null;
    const key = String(sku).toLowerCase().trim();
    if (skuMap[key]) return skuMap[key];
    // Tip SKU variants: order writers write e.g. SPS-762S-MF-C-TIP or
    // JS-102-M-MS-SPG-TIP for the catalog's SPS-762S-MF-TIP / JS-102-M-MS-TIP
    // (one tip fits both the C and SPG rod variants).
    if (key.endsWith("-tip")) {
      const normalized = key.replace(/-(c|spg)-tip$/, "-tip");
      if (skuMap[normalized]) return skuMap[normalized];
    }
    return null;
  };

  // --- Build lines from raw data (used for auto-map and manual map) ----------
  const buildLinesFromData = (rows, map) => {
    if (!map.sku || !map.qty) return null;
    const built = rows
      .map((row) => {
        const sku = String(row[map.sku] || "").trim();
        const qty = parseInt(String(row[map.qty] || "0").replace(/\s/g, "")) || 0;
        const price = map.price ? parseFloat(row[map.price]) || 0 : 0;
        const name = map.name ? String(row[map.name] || "").trim() : "";
        if (!sku || qty <= 0) return null;
        const prod = findProduct(sku);
        const cp = prod ? computedProds.find((c) => c.id === prod.id) : null;
        return {
          sku,
          qty,
          cost: price,
          msrp: 0,
          desc: name || (prod ? prod.name : ""),
          productId: prod ? prod.id : "",
          productName: prod ? prod.name : "",
          available: cp ? cp.pickable : 0,
          sellPrice: prod ? prod.sellPrice : price,
          matched: !!prod,
        };
      })
      .filter(Boolean);
    return built.length > 0 ? built : null;
  };

  // --- File upload handler ---------------------------------------------------
  const handleFile = (file) => {
    setError("");
    if (!file) return;

    const ext = file.name.split(".").pop().toLowerCase();

    if (ext === "csv") {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const rows = parseCSV(e.target.result);
          if (rows.length === 0) {
            setError("CSV file is empty or has no data rows.");
            return;
          }
          const headers = Object.keys(rows[0]);
          setRawRows(rows);
          setFileHeaders(headers);

          // Auto-detect columns
          const autoMap = {};
          autoMap.sku = detectCol(headers, COL_ALIASES.sku) || "";
          autoMap.qty = detectCol(headers, COL_ALIASES.qty) || "";
          autoMap.price = detectCol(headers, COL_ALIASES.price) || "";
          autoMap.name = detectCol(headers, COL_ALIASES.name) || "";
          autoMap.poRef = detectCol(headers, COL_ALIASES.poRef) || "";
          setColMap(autoMap);

          // Auto-detect PO ref from first row if mapped
          if (autoMap.poRef && rows[0][autoMap.poRef]) {
            setDealerInfo((d) => ({ ...d, poRef: String(rows[0][autoMap.poRef]).trim() }));
          }

          setImportMode("csv");

          // Auto-skip map step when SKU + Qty columns detected
          if (autoMap.sku && autoMap.qty) {
            const built = buildLinesFromData(rows, autoMap);
            if (built) {
              setLines(built);
              setAutoMapped(true);
              setStep("review");
              return;
            }
          }
          setStep("map");
        } catch (err) {
          setError("Failed to parse CSV: " + err.message);
        }
      };
      reader.readAsText(file);
    } else if (ext === "xlsx" || ext === "xls") {
      const reader = new FileReader();
      reader.onload = (e) => {
        try {
          const wb = XLSX.read(e.target.result, { type: "array", cellDates: true });
          const ws = wb.Sheets[wb.SheetNames[0]];
          const sheetData = XLSX.utils.sheet_to_json(ws, { header: 1, defval: "" });

          // Check if this is the ACC Order Writer format
          if (detectAccFormat(sheetData)) {
            const meta = parseAccOrderWriter(sheetData);
            if (!meta) {
              setError("Recognized ACC Order Writer format but failed to parse product rows.");
              return;
            }
            setParsedMeta(meta);
            setChannel(["distributor", "buying-group"].includes(meta.fileType) ? meta.fileType : "dealer");
            setRequestedShipDate(meta.shipDate || "");
            setSpecialInstructions(stripShipDate(meta.comments));
            setDealerInfo({
              customer: meta.customerName || "",
              poRef: meta.poNumber || "",
              date: saneOrderDate(meta.orderDate),
              notes: [
                meta.buyerName ? `Buyer: ${meta.buyerName}` : "",
                meta.buyerEmail ? meta.buyerEmail : "",
                meta.shipToAddr ? `Ship To: ${meta.shipToAddr}` : "",
              ]
                .filter(Boolean)
                .join(" | "),
            });

            // Pre-match ordered products to inventory
            const matched = meta.orderedProducts.map((p) => {
              const prod = findProduct(p.sku);
              const cp = prod ? computedProds.find((c) => c.id === prod.id) : null;
              return {
                ...p,
                productId: prod ? prod.id : "",
                productName: prod ? prod.name : "",
                available: cp ? cp.pickable : 0,
                sellPrice: prod ? prod.sellPrice : p.msrp,
                matched: !!prod,
              };
            });
            setLines(matched);
            setImportMode("acc");
            setStep("acc-preview");
            return;
          }

          // Generic XLSX -- scan for header row (may not be row 1)
          const hdrResult = findHeaderRow(sheetData, COL_ALIASES);
          let jsonRows;
          if (hdrResult && hdrResult.headerRowIdx > 0) {
            // Header row found below row 1 -- re-parse using that row as header
            jsonRows = XLSX.utils.sheet_to_json(ws, { defval: "", range: hdrResult.headerRowIdx });
          } else {
            // First row is the header (normal flat table)
            jsonRows = XLSX.utils.sheet_to_json(ws, { defval: "" });
          }
          if (!jsonRows || jsonRows.length === 0) {
            setError("Spreadsheet has no data rows.");
            return;
          }
          const headers = Object.keys(jsonRows[0]);
          setRawRows(jsonRows);
          setFileHeaders(headers);

          const autoMap = {};
          autoMap.sku = detectCol(headers, COL_ALIASES.sku) || "";
          autoMap.qty = detectCol(headers, COL_ALIASES.qty) || "";
          autoMap.price = detectCol(headers, COL_ALIASES.price) || "";
          autoMap.name = detectCol(headers, COL_ALIASES.name) || "";
          autoMap.poRef = detectCol(headers, COL_ALIASES.poRef) || "";
          setColMap(autoMap);

          if (autoMap.poRef && jsonRows[0][autoMap.poRef]) {
            setDealerInfo((d) => ({ ...d, poRef: String(jsonRows[0][autoMap.poRef]).trim() }));
          }

          setImportMode("csv");

          // Auto-skip map step when SKU + Qty columns detected
          if (autoMap.sku && autoMap.qty) {
            const built = buildLinesFromData(jsonRows, autoMap);
            if (built) {
              setLines(built);
              setAutoMapped(true);
              setStep("review");
              return;
            }
          }
          setStep("map");
        } catch (err) {
          setError("Failed to parse spreadsheet: " + err.message);
        }
      };
      reader.readAsArrayBuffer(file);
    } else if (ext === "pdf") {
      // SPS Commerce EDI order PDF (Scheels, MidwayUSA, ...). Lines are
      // matched to products by UPC/GTIN first -- the one field every SPS
      // partner layout carries -- with SKU text as fallback.
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          // pdf.js loads lazily so the PDF engine stays out of the main bundle
          const pdfjs = await import("pdfjs-dist");
          const workerUrl = (await import("pdfjs-dist/build/pdf.worker.min.mjs?url")).default;
          pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
          const doc = await pdfjs.getDocument({ data: e.target.result }).promise;
          const pages = [];
          for (let i = 1; i <= doc.numPages; i++) {
            const tc = await (await doc.getPage(i)).getTextContent();
            pages.push(tc.items.map((it) => ({ x: it.transform[4], y: it.transform[5], str: it.str })));
          }
          const meta = parseSpsOrder(pages);
          if (!meta || meta.lines.length === 0) {
            setError(
              "Couldn't read this PDF as an SPS Commerce order. Expected the SPS \"Order\" layout with UPC/GTIN line items.",
            );
            return;
          }

          const scanIdx = buildScanIndex(data.products);
          const matched = meta.lines.map((l) => {
            const pidByUpc = l.upc ? matchScan(scanIdx, l.upc) : null;
            const prod = pidByUpc
              ? data.products.find((p) => p.id === pidByUpc)
              : findProduct(l.sku);
            const cp = prod ? computedProds.find((c) => c.id === prod.id) : null;
            return {
              sku: l.sku || l.buyerSku || l.upc,
              qty: l.qty,
              cost: l.price,
              msrp: 0,
              desc: l.desc || (prod ? prod.name : ""),
              productId: prod ? prod.id : "",
              productName: prod ? prod.name : "",
              available: cp ? cp.pickable : 0,
              sellPrice: prod ? prod.sellPrice : l.price,
              matched: !!prod,
            };
          });

          setParsedMeta({
            fileType: "dealer",
            poNumber: meta.poNumber,
            buyerName: meta.buyerName,
            buyerEmail: meta.buyerEmail,
            shipToAddr: meta.shipToAddr,
          });
          setChannel("dealer");
          // No ship date on the PO (e.g. Sportsman's) -> ship by the requested
          // delivery date; the auto-release still puts it in the pick queue 10
          // days ahead of that.
          const shipBy = meta.requestedShipDate || meta.requestedDeliveryDate || "";
          setRequestedShipDate(shipBy);
          // A ship window months out (Scheels program / new-store orders) is a
          // pre-order: hold the units instead of allocating stock that would
          // sit locked until the window. Still switchable in the review step.
          const daysOut = shipBy
            ? (new Date(shipBy + "T12:00:00").getTime() - Date.now()) / 86400000
            : 0;
          setOrderKind(daysOut > 45 ? "preorder" : "regular");
          setSpecialInstructions(
            [
              meta.poType ? `SPS PO Type: ${meta.poType}` : "",
              meta.requestedDeliveryDate ? `Requested delivery: ${fmtDate(meta.requestedDeliveryDate)}` : "",
              meta.cancelDate ? `Cancel date: ${fmtDate(meta.cancelDate)}` : "",
            ]
              .filter(Boolean)
              .join(" | "),
          );
          setDealerInfo({
            customer: meta.customer || "",
            poRef: meta.poNumber || "",
            date: saneOrderDate(meta.orderDate),
            notes: [
              "SPS Commerce EDI order",
              meta.buyerName ? `Buyer: ${meta.buyerName}` : "",
              meta.buyerEmail || "",
              meta.shipToAddr ? `Ship To: ${meta.shipToAddr}` : "",
            ]
              .filter(Boolean)
              .join(" | "),
          });
          setLines(matched);
          setImportMode("sps");
          setAutoMapped(true);
          setStep("review");
        } catch (err) {
          setError("Failed to parse PDF: " + err.message);
        }
      };
      reader.readAsArrayBuffer(file);
    } else {
      setError("Unsupported file type. Please upload a .csv, .xlsx, or SPS Commerce .pdf file.");
    }
  };

  // --- Build lines from CSV column mapping (manual map step) -----------------
  const buildLinesFromMap = () => {
    if (!colMap.sku || !colMap.qty) {
      setError("SKU and Quantity columns are required.");
      return;
    }
    const built = buildLinesFromData(rawRows, colMap);
    if (!built) {
      setError("No valid lines found. Check that SKU and Qty columns are correctly mapped.");
      return;
    }
    setLines(built);
    setError("");
    setStep("review");
  };

  // --- Line pricing: show orders get 10% off NEW products, 5% off the rest ----
  // Base price is what we charge the dealer/distributor: the order writer's
  // cost column (or the file's price column for generic CSVs). MSRP is only a
  // fallback when no wholesale price is present.
  const linePrice = (l) => {
    const base = l.cost || l.sellPrice || 0;
    if (!showOrder) return base;
    const isNew = String(l.status || "").trim().toUpperCase() === "NEW";
    return Math.round(base * (isNew ? 0.9 : 0.95) * 100) / 100;
  };

  // --- Create the sales order ------------------------------------------------
  const doImport = () => {
    const validLines = lines.filter((l) => l.matched && l.qty > 0);
    if (validLines.length === 0) {
      setError("No matched products to import.");
      return;
    }

    const num = nextSoNumber(data);
    const orderNum = `SO-${String(num).padStart(4, "0")}`;

    const isPreorder = orderKind === "preorder";
    const orderLines = validLines.map((l) => {
      const cp = computedProds.find((c) => c.id === l.productId);
      const avail = cp ? cp.pickable : 0;
      // Pre-orders reserve nothing now -- everything backorders and auto-fills
      // when stock is received.
      const filled = isPreorder ? 0 : Math.min(l.qty, avail);
      const bo = l.qty - filled;
      return {
        productId: l.productId,
        qty: l.qty,
        price: linePrice(l),
        qtyFilled: filled,
        qtyBackordered: bo,
      };
    });

    const totalUnits = orderLines.reduce((s, l) => s + l.qty, 0);
    const totalBO = orderLines.reduce((s, l) => s + l.qtyBackordered, 0);
    const totalCost = validLines.reduce((s, l) => s + l.qty * (l.cost || 0), 0);

    // Canonicalize to an existing customer record (fuzzy name match) so the
    // order carries the record's exact name -- name variants ("Fish USA" vs
    // "FishUSA") would otherwise miss the customer's ship-to address at push
    // time and spawn duplicate customer records.
    const matchedCust = matchCustomer(dealerInfo.customer, data.customers || []);
    const canonicalCustomer = matchedCust
      ? matchedCust.name
      : (dealerInfo.customer || "Unknown Dealer").trim();

    const order = {
      id: uid(),
      orderNum,
      customer: canonicalCustomer,
      date: dealerInfo.date || todayIso(),
      fulfillmentStage: "confirmed",
      type: isPreorder ? "preorder" : "standard",
      channel,
      dealerPORef: dealerInfo.poRef || "",
      requestedShipDate: requestedShipDate || "",
      specialInstructions: specialInstructions || "",
      // Ship-to parsed from the PO itself (ACC order writer / SPS PDF) --
      // the ShipStation push prefers this over the customer record.
      shipToAddr: (parsedMeta && parsedMeta.shipToAddr) || "",
      lines: orderLines,
      shipment: {},
      notes: dealerInfo.notes || "",
      ...(showOrder ? { showOrder: true } : {}),
      ...(isPreorder && effectivePrebookPct != null
        ? { invoiceDiscountPct: effectivePrebookPct, invoiceDiscountNote: "Prebook discount" }
        : {}),
    };

    const kindLabel = isPreorder
      ? ` as PRE-ORDER${effectivePrebookPct != null ? ` (${Math.round(effectivePrebookPct * 1000) / 10}% prebook discount on invoice)` : " (prebook discount not set)"}`
      : "";
    const showLabel = showOrder ? " * SHOW ORDER pricing" : "";
    const desc = parsedMeta
      ? `Imported PO ${dealerInfo.poRef || "?"} from ${canonicalCustomer}${kindLabel} -- ${validLines.length} lines * ${fmtNum(totalUnits)} units * ${fmt(totalCost)} ${parsedMeta.fileType} cost${parsedMeta.buyerName ? " * Buyer: " + parsedMeta.buyerName : ""}${showLabel}`
      : `Imported ${dealerInfo.poRef || "dealer PO"} from ${canonicalCustomer}${kindLabel} -- ${fmtNum(totalUnits)} units${showLabel}`;

    setData((d) => {
      const customerName = canonicalCustomer;
      const existing = matchCustomer(customerName, d.customers || []);

      // Auto-create customer if not in the database
      let customers = d.customers || [];
      const newCustLogs = [];
      if (!existing && customerName && customerName !== "Unknown Dealer") {
        // Normalize the writer's file type to a valid customer type and apply
        // the standard terms: distributors are Net 60, everyone else Net 30.
        const rawType = parsedMeta ? parsedMeta.fileType : "dealer";
        const custType = rawType === "distributor" ? "distributor-t1" : rawType;
        const newCust = {
          id: uid(),
          name: customerName,
          type: custType,
          paymentTerms: custType.startsWith("distributor") ? "Net 60" : "Net 30",
          email: parsedMeta && parsedMeta.buyerEmail ? parsedMeta.buyerEmail : "",
          phone: "",
          address: parsedMeta && parsedMeta.shipToAddr ? parsedMeta.shipToAddr : "",
          // Buying-group members always bill through the group's remit-to
          ...(custType === "buying-group" ? { billToAddress: MIDSTATES_BILL_TO } : {}),
        };
        customers = [...customers, newCust];
        newCustLogs.push({
          id: uid(),
          ts: nowIso(),
          type: "adjustment",
          entity: customerName,
          description: `Auto-added customer "${customerName}" (${newCust.type}) from PO import`,
        });
      } else if (existing && !existing.address && parsedMeta && parsedMeta.shipToAddr) {
        // Existing customer with no ship-to on file: fill it from the PO so
        // future ShipStation pushes work without manual entry (blank only --
        // never overwrites an address someone entered).
        customers = customers.map((c) =>
          c.id === existing.id ? { ...c, address: parsedMeta.shipToAddr } : c,
        );
        newCustLogs.push({
          id: uid(),
          ts: nowIso(),
          type: "adjustment",
          entity: customerName,
          description: `Filled blank ship-to address for "${customerName}" from PO ${dealerInfo.poRef || ""}`,
        });
      }

      return {
        ...d,
        customers,
        salesOrders: [...d.salesOrders, order],
        counters: { ...d.counters, so: num },
        auditLog: [
          ...(d.auditLog || []),
          {
            id: uid(),
            ts: nowIso(),
            type: "dealer-import",
            entity: orderNum,
            description: desc,
          },
          ...newCustLogs,
        ],
      };
    });

    // Fire-and-forget teammate notification for the new Confirmed order --
    // never blocks or fails the import. The outcome (sent or failed + why) is
    // recorded in the audit log so silent email problems are visible.
    try {
      sendStageNotifications(order, "confirmed", data.notificationRules).then((r) => {
        const entry = notifyAuditEntry(order.orderNum, "confirmed", r);
        if (entry) setData((d) => ({ ...d, auditLog: [...(d.auditLog || []), entry] }));
      });
    } catch (_) {
      /* ignore */
    }

    setStep("done");
  };

  // --- Reset -----------------------------------------------------------------
  const reset = () => {
    setStep("upload");
    setRawRows([]);
    setFileHeaders([]);
    setColMap({});
    setParsedMeta(null);
    setDealerInfo({ customer: "", poRef: "", date: todayIso(), notes: "" });
    setLines([]);
    setError("");
    setOrderKind("regular");
    setChannel("dealer");
    setRequestedShipDate("");
    setSpecialInstructions("");
    setShowOrder(false);
    setPrebookPct("");
    setImportMode("");
    setAutoMapped(false);
  };

  // --- Active step set for rendering -----------------------------------------
  const activeSteps = importMode === "acc" ? ACC_STEPS : autoMapped ? AUTO_STEPS : STEPS;

  // --- Stats for review step -------------------------------------------------
  const matchedLines = lines.filter((l) => l.matched);
  const unmatchedLines = lines.filter((l) => !l.matched);
  const totalUnits = matchedLines.reduce((s, l) => s + l.qty, 0);
  const totalCost = matchedLines.reduce((s, l) => s + l.qty * (l.cost || 0), 0);
  const orderValue = matchedLines.reduce((s, l) => s + l.qty * linePrice(l), 0);
  // Prebook discount: typed value, else the program tier for this order size
  // (dealer / distributor only -- other channels have account programs)
  const suggestedPrebook = suggestPrebookPct(channel, orderValue);
  const effectivePrebookPct =
    prebookPct !== "" && !isNaN(+prebookPct)
      ? Math.max(0, +prebookPct) / 100
      : suggestedPrebook;

  // ===========================================================================
  // RENDER
  // ===========================================================================
  return (
    <Modal title="Import New Dealer / Distributor PO" onClose={onClose} width={820}>
      <StepTab steps={activeSteps} current={step} />

      {error && (
        <div
          style={{
            background: "#FEF2F2",
            border: "1px solid #FECACA",
            borderRadius: 8,
            padding: "10px 14px",
            marginBottom: 16,
            fontSize: 13,
            color: "#B91C1C",
            fontWeight: 600,
          }}
        >
          {error}
        </div>
      )}

      {/* ================================================================== */}
      {/* STEP: UPLOAD                                                       */}
      {/* ================================================================== */}
      {step === "upload" && (
        <div>
          <div
            style={{
              border: "2px dashed #CBD5E1",
              borderRadius: 12,
              padding: "48px 24px",
              textAlign: "center",
              cursor: "pointer",
              background: "#F8FAFC",
              transition: "border-color 0.15s",
            }}
            onClick={() => fileRef.current && fileRef.current.click()}
            onDragOver={(e) => {
              e.preventDefault();
              e.currentTarget.style.borderColor = "#6D28D9";
            }}
            onDragLeave={(e) => {
              e.currentTarget.style.borderColor = "#CBD5E1";
            }}
            onDrop={(e) => {
              e.preventDefault();
              e.currentTarget.style.borderColor = "#CBD5E1";
              const f = e.dataTransfer.files[0];
              if (f) handleFile(f);
            }}
          >
            <div style={{ fontSize: 36, marginBottom: 8 }}>&#128194;</div>
            <div style={{ fontSize: 15, fontWeight: 700, color: "#0F172A", marginBottom: 4 }}>
              Drop a file here or click to browse
            </div>
            <div style={{ fontSize: 12, color: "#64748B" }}>
              Supports: ACC Order Writer (.xlsx), SPS Commerce EDI order (.pdf), generic CSV / Excel
            </div>
            <input
              ref={fileRef}
              type="file"
              accept=".csv,.xlsx,.xls,.pdf"
              style={{ display: "none" }}
              onChange={(e) => {
                const f = e.target.files[0];
                if (f) handleFile(f);
              }}
            />
          </div>

          <div
            style={{
              marginTop: 20,
              background: "#F0F9FF",
              border: "1px solid #BAE6FD",
              borderRadius: 10,
              padding: "14px 18px",
              fontSize: 12,
              color: "#0369A1",
            }}
          >
            <div style={{ fontWeight: 700, marginBottom: 6 }}>Supported formats:</div>
            <ul style={{ margin: 0, paddingLeft: 18, lineHeight: 1.8 }}>
              <li>
                <strong>ACC Order Writer</strong> -- auto-detected. Reads customer info, PO#,
                buyer details, and all product lines with pricing.
              </li>
              <li>
                <strong>SPS Commerce EDI order (.pdf)</strong> -- auto-detected (Scheels,
                MidwayUSA...). Reads PO#, dates, ship-to store, and matches every line by
                UPC/GTIN.
              </li>
              <li>
                <strong>CSV / Excel</strong> -- map columns for SKU and Quantity. Price and
                description are optional.
              </li>
            </ul>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* STEP: MAP (generic CSV / XLSX)                                     */}
      {/* ================================================================== */}
      {step === "map" && (
        <div>
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              padding: "16px 20px",
              marginBottom: 18,
            }}
          >
            <div
              style={{
                fontSize: 14,
                fontWeight: 700,
                color: "#0F172A",
                marginBottom: 12,
              }}
            >
              Map Columns
            </div>
            <div style={{ fontSize: 12, color: "#64748B", marginBottom: 14 }}>
              Found <strong>{rawRows.length}</strong> rows with{" "}
              <strong>{fileHeaders.length}</strong> columns. Map the required columns below.
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 18px" }}>
              <Field label="SKU Column *">
                <select
                  style={SS}
                  value={colMap.sku || ""}
                  onChange={(e) => setColMap((m) => ({ ...m, sku: e.target.value }))}
                >
                  <option value="">-- select --</option>
                  {fileHeaders.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Quantity Column *">
                <select
                  style={SS}
                  value={colMap.qty || ""}
                  onChange={(e) => setColMap((m) => ({ ...m, qty: e.target.value }))}
                >
                  <option value="">-- select --</option>
                  {fileHeaders.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Price Column">
                <select
                  style={SS}
                  value={colMap.price || ""}
                  onChange={(e) => setColMap((m) => ({ ...m, price: e.target.value }))}
                >
                  <option value="">-- none --</option>
                  {fileHeaders.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </Field>
              <Field label="Description Column">
                <select
                  style={SS}
                  value={colMap.name || ""}
                  onChange={(e) => setColMap((m) => ({ ...m, name: e.target.value }))}
                >
                  <option value="">-- none --</option>
                  {fileHeaders.map((h) => (
                    <option key={h} value={h}>
                      {h}
                    </option>
                  ))}
                </select>
              </Field>
            </div>
          </div>

          {/* Dealer info */}
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              padding: "16px 20px",
              marginBottom: 18,
            }}
          >
            <div style={{ fontSize: 14, fontWeight: 700, color: "#0F172A", marginBottom: 12 }}>
              Order Info
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 18px" }}>
              <Field label="Customer / Dealer Name *">
                <input
                  style={IS}
                  value={dealerInfo.customer}
                  onChange={(e) => setDealerInfo((d) => ({ ...d, customer: e.target.value }))}
                  placeholder="e.g. Bass Pro Shops"
                />
              </Field>
              <Field label="Dealer PO Reference">
                <input
                  style={IS}
                  value={dealerInfo.poRef}
                  onChange={(e) => setDealerInfo((d) => ({ ...d, poRef: e.target.value }))}
                  placeholder="e.g. BPS-55021"
                />
              </Field>
              <Field label="Order Date">
                <input
                  style={IS}
                  type="date"
                  value={dealerInfo.date}
                  onChange={(e) => setDealerInfo((d) => ({ ...d, date: e.target.value }))}
                />
              </Field>
              <Field label="Notes">
                <input
                  style={IS}
                  value={dealerInfo.notes}
                  onChange={(e) => setDealerInfo((d) => ({ ...d, notes: e.target.value }))}
                  placeholder="Optional"
                />
              </Field>
            </div>
          </div>

          {/* Preview */}
          {colMap.sku && colMap.qty && (
            <div
              style={{
                background: "#FFFFFF",
                border: "1px solid #E2E8F0",
                borderRadius: 10,
                padding: "16px 20px",
                marginBottom: 18,
                maxHeight: 260,
                overflow: "auto",
              }}
            >
              <div style={{ fontSize: 12, fontWeight: 700, color: "#64748B", marginBottom: 8 }}>
                Preview (first 10 rows)
              </div>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ background: "#F1F5F9" }}>
                    <th style={{ padding: "6px 10px", textAlign: "left", color: "#64748B" }}>SKU</th>
                    <th style={{ padding: "6px 10px", textAlign: "left", color: "#64748B" }}>Qty</th>
                    {colMap.price && (
                      <th style={{ padding: "6px 10px", textAlign: "left", color: "#64748B" }}>Price</th>
                    )}
                    {colMap.name && (
                      <th style={{ padding: "6px 10px", textAlign: "left", color: "#64748B" }}>
                        Description
                      </th>
                    )}
                    <th style={{ padding: "6px 10px", textAlign: "left", color: "#64748B" }}>Match</th>
                  </tr>
                </thead>
                <tbody>
                  {rawRows.slice(0, 10).map((row, i) => {
                    const sku = String(row[colMap.sku] || "").trim();
                    const prod = findProduct(sku);
                    return (
                      <tr key={i} style={{ borderBottom: "1px solid #F1F5F9" }}>
                        <td
                          style={{
                            padding: "6px 10px",
                            fontFamily: "monospace",
                            fontSize: 11,
                          }}
                        >
                          {sku}
                        </td>
                        <td style={{ padding: "6px 10px" }}>{row[colMap.qty]}</td>
                        {colMap.price && (
                          <td style={{ padding: "6px 10px" }}>{row[colMap.price]}</td>
                        )}
                        {colMap.name && (
                          <td style={{ padding: "6px 10px" }}>{row[colMap.name]}</td>
                        )}
                        <td style={{ padding: "6px 10px" }}>
                          {prod ? (
                            <Badge status="confirmed" label="Matched" />
                          ) : (
                            <Badge status="cancelled" label="No match" />
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}

          {/* Footer */}
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button style={BS} onClick={reset}>
              Back
            </button>
            <button
              style={BP}
              onClick={buildLinesFromMap}
              disabled={!colMap.sku || !colMap.qty}
            >
              Continue to Review
            </button>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* STEP: ACC-PREVIEW (ACC Order Writer format)                        */}
      {/* ================================================================== */}
      {step === "acc-preview" && parsedMeta && (
        <div>
          {/* Order metadata */}
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              padding: "16px 20px",
              marginBottom: 18,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
              <div style={{ fontSize: 14, fontWeight: 700, color: "#0F172A" }}>
                ACC Order Writer -- {parsedMeta.fileType === "distributor" ? "Distributor" : parsedMeta.fileType === "buying-group" ? "Buying Group" : "Dealer"} PO
              </div>
              <Badge
                status={parsedMeta.fileType || "dealer"}
                label={parsedMeta.fileType === "distributor" ? "Distributor" : parsedMeta.fileType === "buying-group" ? "Buying Group" : "Dealer"}
              />
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 18px" }}>
              <Field label="Customer Name">
                <input
                  style={IS}
                  value={dealerInfo.customer}
                  onChange={(e) => setDealerInfo((d) => ({ ...d, customer: e.target.value }))}
                />
              </Field>
              <Field label="PO Number">
                <input
                  style={IS}
                  value={dealerInfo.poRef}
                  onChange={(e) => setDealerInfo((d) => ({ ...d, poRef: e.target.value }))}
                />
              </Field>
              <Field label="Order Date">
                <input
                  style={IS}
                  type="date"
                  value={dealerInfo.date}
                  onChange={(e) => setDealerInfo((d) => ({ ...d, date: e.target.value }))}
                />
              </Field>
              <Field label="Ship Date">
                <input
                  style={IS}
                  type="date"
                  value={requestedShipDate}
                  onChange={(e) => setRequestedShipDate(e.target.value)}
                />
              </Field>
            </div>

            {/* Buyer info */}
            {(parsedMeta.buyerName || parsedMeta.buyerEmail) && (
              <div
                style={{
                  background: "#F8FAFC",
                  borderRadius: 8,
                  padding: "10px 14px",
                  marginTop: 4,
                  fontSize: 12,
                  color: "#475569",
                }}
              >
                <strong>Buyer:</strong> {parsedMeta.buyerName || "--"}
                {parsedMeta.buyerEmail && ` | ${parsedMeta.buyerEmail}`}
                {parsedMeta.shipToAddr && (
                  <>
                    <br />
                    <strong>Ship To:</strong> {parsedMeta.shipToAddr}
                  </>
                )}
              </div>
            )}

            <Field label="Notes">
              <textarea
                style={{ ...IS, minHeight: 40, resize: "vertical", marginTop: 4 }}
                value={dealerInfo.notes}
                onChange={(e) => setDealerInfo((d) => ({ ...d, notes: e.target.value }))}
              />
            </Field>

            <Field label="Comments">
              <textarea
                style={{ ...IS, minHeight: 40, resize: "vertical", marginTop: 4 }}
                value={specialInstructions}
                onChange={(e) => setSpecialInstructions(e.target.value)}
                placeholder="From the order writer's Comments field"
              />
            </Field>
          </div>

          {/* Product lines preview table */}
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              overflow: "hidden",
              marginBottom: 18,
            }}
          >
            <div
              style={{
                padding: "12px 16px",
                borderBottom: "1px solid #E2E8F0",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <div style={{ fontSize: 13, fontWeight: 700, color: "#0F172A" }}>
                Ordered Products ({lines.length})
              </div>
              <div style={{ fontSize: 12, color: "#64748B" }}>
                {matchedLines.length} matched &middot;{" "}
                {unmatchedLines.length > 0 && (
                  <span style={{ color: "#DC2626" }}>{unmatchedLines.length} unmatched</span>
                )}
                {unmatchedLines.length === 0 && (
                  <span style={{ color: "#15803D" }}>all matched</span>
                )}
              </div>
            </div>

            <div style={{ maxHeight: 340, overflow: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ background: "#F1F5F9" }}>
                    <th style={{ padding: "8px 12px", textAlign: "left", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      SKU
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "left", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Description
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Qty
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Cost
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      MSRP
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Ext
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "center", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Match
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr
                      key={i}
                      style={{
                        borderBottom: "1px solid #F1F5F9",
                        background: l.matched ? "transparent" : "#FEF2F2",
                      }}
                    >
                      <td
                        style={{
                          padding: "7px 12px",
                          fontFamily: "monospace",
                          fontSize: 11,
                          fontWeight: 600,
                          color: l.matched ? "#6D28D9" : "#DC2626",
                        }}
                      >
                        {l.sku}
                      </td>
                      <td style={{ padding: "7px 12px", color: "#374151" }}>{l.desc}</td>
                      <td
                        style={{
                          padding: "7px 12px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#0F172A",
                        }}
                      >
                        {l.qty}
                      </td>
                      <td style={{ padding: "7px 12px", textAlign: "right", color: "#475569" }}>
                        {fmt(l.cost)}
                      </td>
                      <td style={{ padding: "7px 12px", textAlign: "right", color: "#475569" }}>
                        {fmt(l.msrp)}
                      </td>
                      <td
                        style={{
                          padding: "7px 12px",
                          textAlign: "right",
                          fontWeight: 600,
                          color: "#0F172A",
                        }}
                      >
                        {fmt(l.qty * l.cost)}
                      </td>
                      <td style={{ padding: "7px 12px", textAlign: "center" }}>
                        {l.matched ? (
                          <Badge status="confirmed" label="OK" />
                        ) : (
                          <Badge status="cancelled" label="No match" />
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Totals */}
            <div
              style={{
                padding: "10px 16px",
                borderTop: "1px solid #E2E8F0",
                background: "#F8FAFC",
                display: "flex",
                justifyContent: "space-between",
                fontSize: 13,
                fontWeight: 700,
              }}
            >
              <span style={{ color: "#64748B" }}>
                {fmtNum(totalUnits)} units across {matchedLines.length} matched lines
              </span>
              <span style={{ color: "#0F172A" }}>
                {parsedMeta.fileType === "distributor" ? "Dist" : "Dealer"} Total: {fmt(totalCost)}
              </span>
            </div>
          </div>

          {/* Unmatched warning */}
          {unmatchedLines.length > 0 && (
            <div
              style={{
                background: "#FFF7ED",
                border: "1px solid #FED7AA",
                borderRadius: 10,
                padding: "12px 16px",
                marginBottom: 18,
                fontSize: 12,
                color: "#9A3412",
              }}
            >
              <strong>{unmatchedLines.length} SKU{unmatchedLines.length !== 1 ? "s" : ""}</strong>{" "}
              not found in inventory and will be skipped:{" "}
              {unmatchedLines.map((l) => l.sku).join(", ")}
            </div>
          )}

          {/* Footer */}
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button style={BS} onClick={reset}>
              Back
            </button>
            <button style={BP} onClick={() => setStep("review")}>
              Continue to Import
            </button>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* STEP: REVIEW (final confirmation before import)                    */}
      {/* ================================================================== */}
      {step === "review" && (
        <div>
          {/* Auto-mapped success banner */}
          {importMode === "csv" && autoMapped && (
            <div
              style={{
                background: "#F0FDF4",
                border: "1px solid #BBF7D0",
                borderRadius: 10,
                padding: "10px 14px",
                marginBottom: 16,
                fontSize: 12,
                color: "#15803D",
              }}
            >
              Columns auto-detected:{" "}
              <strong>SKU</strong> &rarr; {colMap.sku}
              {colMap.qty && <>, <strong>Qty</strong> &rarr; {colMap.qty}</>}
              {colMap.price && <>, <strong>Price</strong> &rarr; {colMap.price}</>}
              {colMap.name && <>, <strong>Description</strong> &rarr; {colMap.name}</>}
            </div>
          )}

          {/* Editable order info for CSV imports (auto-mapped or manual) */}
          {importMode === "csv" && (
            <div
              style={{
                background: "#FFFFFF",
                border: "1px solid #E2E8F0",
                borderRadius: 10,
                padding: "16px 20px",
                marginBottom: 18,
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 700, color: "#0F172A", marginBottom: 12 }}>
                Order Info
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0 18px" }}>
                <Field label="Customer / Dealer Name *">
                  <input
                    style={IS}
                    value={dealerInfo.customer}
                    onChange={(e) => setDealerInfo((d) => ({ ...d, customer: e.target.value }))}
                    placeholder="e.g. Bass Pro Shops"
                  />
                </Field>
                <Field label="Dealer PO Reference">
                  <input
                    style={IS}
                    value={dealerInfo.poRef}
                    onChange={(e) => setDealerInfo((d) => ({ ...d, poRef: e.target.value }))}
                    placeholder="e.g. BPS-55021"
                  />
                </Field>
                <Field label="Order Date">
                  <input
                    style={IS}
                    type="date"
                    value={dealerInfo.date}
                    onChange={(e) => setDealerInfo((d) => ({ ...d, date: e.target.value }))}
                  />
                </Field>
                <Field label="Notes">
                  <input
                    style={IS}
                    value={dealerInfo.notes}
                    onChange={(e) => setDealerInfo((d) => ({ ...d, notes: e.target.value }))}
                    placeholder="Optional"
                  />
                </Field>
                <Field label="Channel">
                  <select style={SS} value={channel} onChange={(e) => setChannel(e.target.value)}>
                    {CHANNELS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </Field>
                <Field label="Requested Ship Date">
                  <input
                    style={IS}
                    type="date"
                    value={requestedShipDate}
                    onChange={(e) => setRequestedShipDate(e.target.value)}
                  />
                </Field>
              </div>
            </div>
          )}

          {/* Read-only summary for ACC imports */}
          {importMode === "acc" && (
            <div
              style={{
                background: "#FFFFFF",
                border: "1px solid #E2E8F0",
                borderRadius: 10,
                padding: "16px 20px",
                marginBottom: 18,
              }}
            >
              <div style={{ fontSize: 14, fontWeight: 700, color: "#0F172A", marginBottom: 12 }}>
                Import Summary
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div style={{ fontSize: 12, color: "#64748B" }}>
                  <strong>Customer:</strong> {dealerInfo.customer || "--"}
                </div>
                <div style={{ fontSize: 12, color: "#64748B" }}>
                  <strong>PO Ref:</strong> {dealerInfo.poRef || "--"}
                </div>
                <div style={{ fontSize: 12, color: "#64748B" }}>
                  <strong>Date:</strong> {fmtDate(dealerInfo.date)}
                </div>
                <div style={{ fontSize: 12, color: "#64748B", display: "flex", alignItems: "center", gap: 8 }}>
                  <strong>Channel:</strong>
                  <select
                    style={{ ...SS, width: "auto", padding: "4px 8px", fontSize: 12 }}
                    value={channel}
                    onChange={(e) => setChannel(e.target.value)}
                  >
                    {CHANNELS.map((c) => (
                      <option key={c.value} value={c.value}>
                        {c.label}
                      </option>
                    ))}
                  </select>
                </div>
                <div style={{ fontSize: 12, color: "#64748B" }}>
                  <strong>Requested Ship:</strong>{" "}
                  {requestedShipDate ? fmtDate(requestedShipDate) : "--"}
                </div>
              </div>
              {dealerInfo.notes && (
                <div
                  style={{
                    fontSize: 12,
                    color: "#64748B",
                    marginTop: 8,
                    background: "#F8FAFC",
                    padding: "8px 12px",
                    borderRadius: 6,
                  }}
                >
                  <strong>Notes:</strong> {dealerInfo.notes}
                </div>
              )}
              {specialInstructions && (
                <div
                  style={{
                    fontSize: 12,
                    color: "#92400E",
                    marginTop: 8,
                    background: "#FFFBEB",
                    border: "1px solid #FDE68A",
                    padding: "8px 12px",
                    borderRadius: 6,
                  }}
                >
                  <strong>Comments:</strong> {specialInstructions}
                </div>
              )}
            </div>
          )}

          {/* Order type: regular (allocates stock now) vs pre-order (all to backorder) */}
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              padding: "12px 16px",
              marginBottom: 18,
            }}
          >
            <div style={{ fontSize: 13, fontWeight: 700, color: "#0F172A", marginBottom: 8 }}>
              Order Type
            </div>
            <div style={{ display: "flex", gap: 18, flexWrap: "wrap" }}>
              {[
                {
                  key: "regular",
                  title: "Regular order",
                  desc: "Fills from available stock now; any shortfall goes to backorder.",
                },
                {
                  key: "preorder",
                  title: "Pre-order",
                  desc: "Reserves nothing now -- all units go to backorder and auto-fill when stock arrives.",
                },
              ].map((opt) => (
                <label
                  key={opt.key}
                  style={{
                    display: "flex",
                    gap: 8,
                    alignItems: "flex-start",
                    cursor: "pointer",
                    flex: "1 1 260px",
                    background: orderKind === opt.key ? "#F5F3FF" : "transparent",
                    border: `1px solid ${orderKind === opt.key ? "#C4B5FD" : "#E2E8F0"}`,
                    borderRadius: 8,
                    padding: "8px 10px",
                  }}
                >
                  <input
                    type="radio"
                    name="import-order-kind"
                    checked={orderKind === opt.key}
                    onChange={() => setOrderKind(opt.key)}
                    style={{ marginTop: 2 }}
                  />
                  <span>
                    <span style={{ fontSize: 13, fontWeight: 700, color: "#0F172A" }}>{opt.title}</span>
                    <span style={{ fontSize: 12, color: "#64748B", display: "block", marginTop: 1 }}>
                      {opt.desc}
                    </span>
                  </span>
                </label>
              ))}
            </div>

            {/* Show-order pricing discount */}
            <label
              style={{
                display: "flex",
                gap: 8,
                alignItems: "flex-start",
                cursor: "pointer",
                marginTop: 10,
                background: showOrder ? "#FFFBEB" : "transparent",
                border: `1px solid ${showOrder ? "#FDE68A" : "#E2E8F0"}`,
                borderRadius: 8,
                padding: "8px 10px",
              }}
            >
              <input
                type="checkbox"
                checked={showOrder}
                onChange={(e) => setShowOrder(e.target.checked)}
                style={{ marginTop: 2 }}
              />
              <span>
                <span style={{ fontSize: 13, fontWeight: 700, color: "#0F172A" }}>
                  Show Order pricing
                </span>
                <span style={{ fontSize: 12, color: "#64748B", display: "block", marginTop: 1 }}>
                  5% off existing products, 10% off NEW products
                </span>
              </span>
            </label>
          </div>

          {/* Line items with availability check */}
          <div
            style={{
              background: "#FFFFFF",
              border: "1px solid #E2E8F0",
              borderRadius: 10,
              overflow: "hidden",
              marginBottom: 18,
            }}
          >
            <div
              style={{
                padding: "12px 16px",
                borderBottom: "1px solid #E2E8F0",
                fontSize: 13,
                fontWeight: 700,
                color: "#0F172A",
              }}
            >
              Line Items ({matchedLines.length} matched)
            </div>
            <div style={{ maxHeight: 300, overflow: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 12 }}>
                <thead>
                  <tr style={{ background: "#F1F5F9" }}>
                    <th style={{ padding: "8px 12px", textAlign: "left", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      SKU
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "left", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Product
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Ordered
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Available
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Filled
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Backorder
                    </th>
                    <th style={{ padding: "8px 12px", textAlign: "right", color: "#64748B", fontSize: 10, fontWeight: 700, textTransform: "uppercase" }}>
                      Price
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {matchedLines.map((l, i) => {
                    const cp = computedProds.find((c) => c.id === l.productId);
                    const avail = cp ? cp.pickable : 0;
                    const filled = orderKind === "preorder" ? 0 : Math.min(l.qty, avail);
                    const bo = l.qty - filled;
                    return (
                      <tr
                        key={i}
                        style={{
                          borderBottom: "1px solid #F1F5F9",
                          background: bo > 0 ? "#FFF7ED" : "transparent",
                        }}
                      >
                        <td
                          style={{
                            padding: "7px 12px",
                            fontFamily: "monospace",
                            fontSize: 11,
                            fontWeight: 600,
                            color: "#6D28D9",
                          }}
                        >
                          {l.sku}
                        </td>
                        <td style={{ padding: "7px 12px", color: "#374151" }}>
                          {l.productName || l.desc}
                        </td>
                        <td
                          style={{
                            padding: "7px 12px",
                            textAlign: "right",
                            fontWeight: 700,
                            color: "#0F172A",
                          }}
                        >
                          {l.qty}
                        </td>
                        <td style={{ padding: "7px 12px", textAlign: "right", color: "#64748B" }}>
                          {fmtNum(avail)}
                        </td>
                        <td
                          style={{
                            padding: "7px 12px",
                            textAlign: "right",
                            fontWeight: 700,
                            color: "#15803D",
                          }}
                        >
                          {filled}
                        </td>
                        <td
                          style={{
                            padding: "7px 12px",
                            textAlign: "right",
                            fontWeight: bo > 0 ? 700 : 400,
                            color: bo > 0 ? "#DC2626" : "#64748B",
                          }}
                        >
                          {bo > 0 ? bo : "--"}
                        </td>
                        <td style={{ padding: "7px 12px", textAlign: "right", color: "#475569" }}>
                          {fmt(linePrice(l))}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {/* Totals bar */}
            <div
              style={{
                padding: "10px 16px",
                borderTop: "1px solid #E2E8F0",
                background: "#F8FAFC",
                display: "flex",
                justifyContent: "space-between",
                fontSize: 13,
                fontWeight: 700,
              }}
            >
              <span style={{ color: "#64748B" }}>
                {fmtNum(totalUnits)} units &middot; {matchedLines.length} lines
                {showOrder && (
                  <span style={{ color: "#92400E" }}> &middot; Show Order pricing applied</span>
                )}
              </span>
              <span style={{ color: "#0F172A" }}>{fmt(orderValue)}</span>
            </div>
          </div>

          {/* Pre-order note */}
          {orderKind === "preorder" && (
            <div
              style={{
                background: "#F5F3FF",
                border: "1px solid #C4B5FD",
                borderRadius: 10,
                padding: "12px 16px",
                marginBottom: 18,
                fontSize: 12,
                color: "#5B21B6",
              }}
            >
              <strong>Pre-order:</strong> no stock is reserved now. All units go to backorder and
              auto-fill as inventory is received via Purchase Orders.
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 10, flexWrap: "wrap" }}>
                <strong style={{ color: "#4C1D95" }}>Prebook discount</strong>
                <input
                  type="number"
                  min="0"
                  max="50"
                  step="0.5"
                  value={prebookPct !== "" ? prebookPct : suggestedPrebook != null ? String(Math.round(suggestedPrebook * 1000) / 10) : ""}
                  onChange={(e) => setPrebookPct(e.target.value)}
                  placeholder="%"
                  style={{ ...IS, width: 80, padding: "4px 8px" }}
                />
                <span>%</span>
                <span style={{ color: "#6D28D9" }}>
                  {suggestedPrebook != null
                    ? `Suggested ${Math.round(suggestedPrebook * 1000) / 10}% for a ${fmt(orderValue)} ${channel} order (${channel === "distributor" ? "3% at $5k, 5% at $10k, 7% at $25k" : "5% at $1k, 7% at $2.5k, 10% at $5k"}). Use the customer's full seasonal commitment if it's higher.`
                    : "No standard prebook tier for this channel -- enter the account's program discount, or leave blank to flag it for review."}
                </span>
              </div>
              <div style={{ marginTop: 6, color: "#6D28D9" }}>
                Line prices stay standard; the discount is called out on the order and in the invoicing email.
              </div>
            </div>
          )}

          {/* Backorder warning */}
          {orderKind !== "preorder" && matchedLines.some((l) => {
            const cp = computedProds.find((c) => c.id === l.productId);
            return l.qty > (cp ? cp.pickable : 0);
          }) && (
            <div
              style={{
                background: "#FFF7ED",
                border: "1px solid #FED7AA",
                borderRadius: 10,
                padding: "12px 16px",
                marginBottom: 18,
                fontSize: 12,
                color: "#9A3412",
              }}
            >
              <strong>Some items exceed available inventory.</strong> These will be partially filled
              and the remainder placed on backorder. Backorders are auto-filled when inventory is
              received via Purchase Orders.
            </div>
          )}

          {/* Unmatched lines summary */}
          {unmatchedLines.length > 0 && (
            <div
              style={{
                background: "#FEF2F2",
                border: "1px solid #FECACA",
                borderRadius: 10,
                padding: "12px 16px",
                marginBottom: 18,
                fontSize: 12,
                color: "#B91C1C",
              }}
            >
              <strong>{unmatchedLines.length} SKU{unmatchedLines.length !== 1 ? "s" : ""}</strong>{" "}
              could not be matched and will be skipped:{" "}
              {unmatchedLines.map((l) => l.sku).join(", ")}
            </div>
          )}

          {/* Footer */}
          <div style={{ display: "flex", gap: 10, justifyContent: "flex-end" }}>
            <button
              style={BS}
              onClick={() => setStep(importMode === "acc" ? "acc-preview" : autoMapped ? "upload" : "map")}
            >
              Back
            </button>
            <button
              style={{
                ...BG,
                background: "linear-gradient(135deg,#15803D,#16A34A)",
                color: "#fff",
                border: "none",
              }}
              onClick={doImport}
              disabled={matchedLines.length === 0}
            >
              Import as Sales Order
            </button>
          </div>
        </div>
      )}

      {/* ================================================================== */}
      {/* STEP: DONE                                                         */}
      {/* ================================================================== */}
      {step === "done" && (
        <div style={{ textAlign: "center", padding: "24px 0" }}>
          <div
            style={{
              width: 56,
              height: 56,
              borderRadius: "50%",
              background: "#F0FDF4",
              border: "2px solid #BBF7D0",
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              fontSize: 28,
              marginBottom: 14,
            }}
          >
            &#10003;
          </div>
          <div style={{ fontSize: 18, fontWeight: 800, color: "#0F172A", marginBottom: 6 }}>
            Import Complete
          </div>
          <div style={{ fontSize: 13, color: "#64748B", marginBottom: 8 }}>
            Created sales order for <strong>{dealerInfo.customer}</strong>
            {dealerInfo.poRef && (
              <>
                {" "}
                (PO: <span style={{ fontFamily: "monospace", color: "#6D28D9" }}>{dealerInfo.poRef}</span>)
              </>
            )}
          </div>
          <div style={{ fontSize: 13, color: "#64748B", marginBottom: 24 }}>
            {fmtNum(totalUnits)} units across {matchedLines.length} lines &middot;{" "}
            {fmt(totalCost)}
          </div>

          <div style={{ display: "flex", gap: 10, justifyContent: "center" }}>
            <button style={BS} onClick={onClose}>
              Close
            </button>
            <button style={BP} onClick={reset}>
              Import Another
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}
