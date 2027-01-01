// n8n Code-node logic, copied verbatim from workflow M_IN_INVOICE (MnxbQSdtX6FLG3V8).
// Each function body is the original node's jsCode; `$` and `$input` are shims
// that hand it the same data the n8n node would have seen. Do not edit the bodies
// by hand: change behaviour in the n8n-equivalent wrapper below instead.
/* eslint-disable */

// ---- Interlock validation (Code in JavaScript43)
export function js43($, $input) {
/*********************************************************************
 * PURCHASE DATA (ERP / DB)
 *********************************************************************/

const purchaseRows = $("Execute a SQL query12").all().map(i => i.json);

/*********************************************************************
 * INVOICE JSON
 *********************************************************************/

const invoice = $("Code in JavaScript41").first().json;

/*********************************************************************
 * HELPERS
 *********************************************************************/

// Normalize vehicle numbers: strip spaces/hyphens, uppercase
function normVehicle(v) {
    return (v || "").toString().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// Normalize LR numbers: extract leading numeric part, strip leading zeros
function normLR(v) {
    if (v === null || v === undefined) return "";
    const match = v.toString().match(/\d+/);
    if (!match) return "";
    return String(parseInt(match[0], 10));
}

// Normalize numeric strings like "89950.00" -> 89950
function normNum(v) {
    if (v === null || v === undefined) return NaN;
    return Number(v.toString().replace(/,/g, ""));
}

// Normalize bill/voucher numbers used as matching KEYS.
// Handles OCR/typo ambiguity between visually similar characters
// (e.g. "LI26617-004" vs "L126617-004" -- I vs 1, O vs 0).
// Used ONLY for matching/lookup -- original raw values are kept
// separately for anything shown back to the user.
function normBillNo(v) {
    if (v === null || v === undefined) return "";
    return v.toString()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, "")   // strip spaces, hyphens, etc.
        .replace(/I/g, "1")          // I <-> 1 confusion
        .replace(/O/g, "0");         // O <-> 0 confusion
}

/*********************************************************************
 * RESULT OBJECT
 *********************************************************************/

const result = {
    invoice_number: invoice.invoice_number,
    fo_number: invoice.fo_no,
    status: "PASS",

    summary: {
        purchase_rows: purchaseRows.length,
        invoice_trucks: invoice.line_items.length
    },

    passed: [],
    failed: [],
    warnings: []
};

/*********************************************************************
 * BASIC CHECKS (Header Level)
 *********************************************************************/

// FO Number  (invoice.fo_no -> db.freight_order)

const dbFO = purchaseRows.length ? purchaseRows[0].freight_order : "";
const invoiceFO = invoice.fo_no;

if (dbFO === invoiceFO) {
    result.passed.push("FO Number Matched");
} else {
    result.failed.push({
        check: "FO Number",
        invoice_data: invoiceFO,
        erp_data: dbFO
    });
}

// FO Rate  (invoice.fo_rate -> db.rate)  -- only if present at header level

if (invoice.fo_rate !== undefined) {

    const dbRate = purchaseRows.length ? normNum(purchaseRows[0].rate) : NaN;
    const invoiceRate = normNum(invoice.fo_rate);

    if (dbRate === invoiceRate) {
        result.passed.push("FO Rate Matched");
    } else {
        result.failed.push({
            check: "FO Rate",
            invoice_data: invoiceRate,
            erp_data: dbRate
        });
    }
}

// FO Qty  (invoice.fo_qty -> db.qty)

if (invoice.fo_qty !== undefined) {

    const dbQty = purchaseRows.length ? Number(purchaseRows[0].qty) : 0;
    const invoiceQty = Number(invoice.fo_qty);

    if (dbQty === invoiceQty) {
        result.passed.push("FO Qty Matched");
    } else {
        result.failed.push({
            check: "FO Qty",
            invoice_data: invoiceQty,
            erp_data: dbQty
        });
    }
}

// FO Order Value  (invoice.fo_order_value -> db.total_value)

if (invoice.fo_order_value !== undefined) {

    const dbTotal = purchaseRows.length ? normNum(purchaseRows[0].total_value) : 0;
    const invoiceTotal = normNum(invoice.fo_order_value);

    if (dbTotal === invoiceTotal) {
        result.passed.push("FO Order Value Matched");
    } else {
        result.failed.push({
            check: "FO Order Value",
            invoice_data: invoiceTotal,
            erp_data: dbTotal
        });
    }
}

/*********************************************************************
 * INDEX PURCHASE ROWS BY normalized voucher_no (matching key)
 * NOTE: purchase rows come from ERP as "voucher_no", NOT "sale_bill_number".
 * This is the field that matches invoice.line_items[].our_invoice_number.
 *
 * Keyed by normBillNo() so OCR-style I/1 and O/0 mismatches between
 * ERP and invoice values don't cause false "missing" results.
 *********************************************************************/

const purchaseMap = {};       // keyed by normalized voucher_no
const duplicateBill = [];
const seen = {};

for (const row of purchaseRows) {

    const rawKey = row.voucher_no;
    const key = normBillNo(rawKey);

    if (!seen[key]) seen[key] = { count: 0, raw: rawKey };
    seen[key].count++;

    purchaseMap[key] = {
        sale_bill_number: row.voucher_no,   // original raw value, kept for display
        vehicle_no: row.vehicle_no,
        lr_no: row.lr_no,
        freight_order: row.freight_order,
        rate: normNum(row.rate),
        qty: Number(row.qty)
    };
}

Object.entries(seen).forEach(([k, v]) => {
    if (v.count > 1) {
        duplicateBill.push({ voucher_no: v.raw, rows: v.count });
    }
});

if (duplicateBill.length) {
    result.warnings.push({
        check: "Duplicate Voucher Numbers In ERP",
        data: duplicateBill
    });
}

/*********************************************************************
 * VALIDATE EVERY TRUCK (matched by our_invoice_number -> voucher_no)
 *********************************************************************/

const matchedBillKeys = [];   // normalized keys, for the "missing in invoice" pass below

for (const truck of invoice.line_items) {

    const billNo = truck.our_invoice_number || truck.gatepass_no;   // raw, for display
    const billKey = normBillNo(billNo);                              // normalized, for lookup

    matchedBillKeys.push(billKey);

    const purchase = purchaseMap[billKey];

    if (!purchase) {

        result.failed.push({
            check: "Voucher Number Missing",
            invoice_data: billNo,
            note: "our_invoice_number present in invoice but no matching voucher_no found in ERP"
        });

        continue;
    }

    // Track how many failures this specific truck has, so it's only
    // marked "Validated" if it actually passed every check below.
    const failedBefore = result.failed.length;

    //--------------------------------
    // VEHICLE NUMBER  (invoice.truck_no -> db.vehicle_no)

    if (normVehicle(purchase.vehicle_no) !== normVehicle(truck.truck_no)) {

        result.failed.push({
            check: "Vehicle",
            sale_bill_number: billNo,
            invoice_data: truck.truck_no,
            erp_data: purchase.vehicle_no
        });

    }

    //--------------------------------
    // LR / CN NUMBER  (invoice.lr_no -> db.lr_no)

    if (normLR(purchase.lr_no) !== normLR(truck.lr_no)) {

        result.failed.push({
            check: "LR/CN Number",
            sale_bill_number: billNo,
            invoice_data: truck.lr_no,
            erp_data: purchase.lr_no
        });

    }

    //--------------------------------
    // FO NUMBER (per truck)  (invoice.fo_no -> db.freight_order)

    if (purchase.freight_order !== truck.fo_no) {

        result.failed.push({
            check: "FO Number",
            sale_bill_number: billNo,
            invoice_data: truck.fo_no,
            erp_data: purchase.freight_order
        });

    }

    //--------------------------------
    // FREIGHT / RATE  (invoice.freight -> db.rate)

    if (purchase.rate !== normNum(truck.freight)) {

        result.failed.push({
            check: "Freight Rate",
            sale_bill_number: billNo,
            invoice_data: normNum(truck.freight),
            erp_data: purchase.rate
        });

    }

    //--------------------------------

    if (result.failed.length === failedBefore) {

        result.passed.push(billNo + " Validated");

    }

}

/*********************************************************************
 * MISSING PURCHASE VOUCHERS (in ERP but not in invoice)
 * Treated as a WARNING, not a failure -- these are sale bills that
 * exist in the ERP but simply weren't billed on this invoice yet.
 *********************************************************************/

Object.keys(purchaseMap).forEach(billKey => {

    if (!matchedBillKeys.includes(billKey)) {

        result.warnings.push({
            check: "ERP Voucher Missing In Invoice",
            data: [
                {
                    voucher_no: purchaseMap[billKey].sale_bill_number,   // show raw ERP value
                    note: "voucher_no present in ERP purchase data but not found in invoice"
                }
            ]
        });

    }

});

/*********************************************************************
 * TRUCK COUNT
 *********************************************************************/

const expectedTruck = purchaseRows.length ? purchaseRows.length : 0;
const invoiceTruck = invoice.line_items.length;

if (expectedTruck !== invoiceTruck) {

    result.warnings.push({
        check: "Truck Count",
        invoice_data: invoiceTruck,
        erp_data: expectedTruck
    });

} else {
    result.passed.push("Truck Count Matched");
}

/*********************************************************************
 * FINAL STATUS
 *********************************************************************/

if (result.failed.length) {
    result.status = "FAILED";
}

/*********************************************************************
 * RETURN
 *********************************************************************/

return [
    {
        json: result
    }
];
}

// ---- Purchase validation (Code in JavaScript48)
export function js48($, $input) {
/*********************************************************************
 * GRN VALIDATION (FIXED & COMPLETE)
 *
 * INPUT 1 : Execute a SQL query (GRN + FO Engine Data)
 * INPUT 2 : Code in JavaScript8 (Invoice JSON)
 *
 * FIX ADDED: fo_rate / fo_qty can be arrays (one entry per FO sub-order,
 * e.g. [2.25, 2.25] and [900, 900]) when a line item spans multiple FO
 * orders, while erp.rate / erp.qty are the combined values (4.50 / 1800).
 * sumOrNumber() sums arrays and passes plain numbers through unchanged,
 * so single-FO invoices behave exactly as before.
 *********************************************************************/

/*********************************************************************
 * ERP DATA
 *********************************************************************/

// FIX (2026-11-26): the LEFT JOIN to fo_engine returns every GRN row once per
// fo_engine row for the same FO (e.g. FP26Y-00375 has 2), so every GRN row
// arrived twice and produced false "Duplicate Bill Number" warnings.
// Drop exact duplicate rows before using them.
const grnRows = (() => {
    const seenRows = new Set();
    return $("Execute a SQL query13").all().map(i => i.json).filter(r => {
        const k = JSON.stringify(r);
        if (seenRows.has(k)) return false;
        seenRows.add(k);
        return true;
    });
})();

/*********************************************************************
 * INVOICE JSON
 *********************************************************************/

const invoice = $("Code in JavaScript46").first().json;

/*********************************************************************
 * RESULT
 *********************************************************************/

const result = {
    invoice_number: invoice.invoice_number,
    transporter: invoice.transporter_name,
    status: "PASS",

    summary: {
        invoice_rows: invoice.line_items ? invoice.line_items.length : 0,
        grn_rows: grnRows.length,
        matched: 0,
        failed: 0
    },

    passed: [],
    failed: [],
    warnings: []
};

/*********************************************************************
 * HELPERS
 *********************************************************************/

function normalizeVehicle(v) {
    return String(v || "")
        .replace(/[^A-Za-z0-9]/g, "")
        .toUpperCase();
}

/**
 * FIXED: Keeps alphanumeric characters to handle prefixes like "KOL" properly.
 */
function normalizeLR(v) {
    return String(v || "")
        .replace(/[^A-Za-z0-9]/g, "")
        .toUpperCase();
}

/**
 * Checks if two LR numbers match directly or if one contains the other
 * (e.g., "KOL0147" matching "KOL01472627").
 */
function compareLR(invLR, erpLR) {
    const cleanInv = normalizeLR(invLR);
    const cleanErp = normalizeLR(erpLR);

    if (!cleanInv || !cleanErp) return false;

    return cleanInv === cleanErp || cleanErp.includes(cleanInv) || cleanInv.includes(cleanErp);
}

function round2(v) {
    return Number(Number(v || 0).toFixed(2));
}

/**
 * NEW: Sums array values (e.g. fo_rate: [2.25, 2.25] -> 4.50,
 * fo_qty: [900, 900] -> 1800) to compare against ERP's combined
 * single value. Passes plain numbers/strings through unchanged.
 */
function sumOrNumber(v) {
    if (Array.isArray(v)) {
        return v.reduce((sum, x) => sum + (Number(x) || 0), 0);
    }
    return Number(v);
}

/**
 * NEW: Normalizes bill numbers for lookup by stripping stray characters
 * that OCR sometimes introduces — most commonly a misplaced decimal point,
 * e.g. "F226321084.98" -> "F22632108498". ERP bill numbers never contain
 * dots, so any dot in the invoice-extracted value is treated as noise.
 * Also strips spaces just in case. Uppercased for case-insensitive match.
 */
function normalizeBillNumber(v) {
    return String(v || "")
        .replace(/[.\s]/g, "")
        .toUpperCase();
}

/**
 * FIX (2026-11-26): fo_rate / fo_qty arrays are sometimes split sub-orders
 * whose SUM equals the ERP value ([2.25,2.25] vs ERP 4.50), and sometimes
 * repeated per-FO values where EACH part equals the ERP value
 * ([2.65,2.65] vs ERP 2.65 - JSD26NST002090 falsely failed as 5.3 vs 2.65).
 * Returns the invoice value that matches ERP (sum or any part), or the sum.
 */
function pickMatchingValue(v, erpVal) {
    const sum = sumOrNumber(v);
    if (!Array.isArray(v) || isNaN(erpVal)) return sum;
    if (Math.abs(sum - erpVal) <= 0.0001) return sum;
    const part = v.map(x => Number(x)).find(x => !isNaN(x) && Math.abs(x - erpVal) <= 0.0001);
    return part !== undefined ? part : sum;
}

function isWeightBasedFO(erp) {
    const w = Number(erp.weight);
    return erp.weight !== null && erp.weight !== undefined && !isNaN(w) && w > 0;
}

/*
 * Transporter codes that ship via courier / non-vehicle modes.
 */
const NO_VEHICLE_TRANSPORTERS = ["TOM08"];

function vehicleNotApplicable(erp) {
    const code = String(erp.transporter || erp.party_code || "").trim().toUpperCase();
    return NO_VEHICLE_TRANSPORTERS.includes(code);
}

/*********************************************************************
 * MAP ERP BY BILL NUMBER / FREIGHT ORDER
 *
 * FIX: The old grnMap keyed both bill_number AND freight_order into the
 * SAME object, so when many GRN rows share one freight_order (very common
 * — this sample has 50+ rows all under FP26Y-00125), each new row silently
 * OVERWROTE the previous one under that freight_order key. Any invoice
 * line whose bill_number lookup failed (e.g. an OCR-corrupted number like
 * "F226321084.98") would then fall back to whichever row happened to be
 * inserted LAST — matching a totally unrelated truck.
 *
 * Fix: keep a normalized bill_number map (handles OCR noise like stray
 * dots) as the primary lookup, and keep a separate freight_order ->
 * array-of-rows map for fallback, so we can disambiguate by LR number or
 * vehicle number instead of just grabbing an arbitrary row.
 *********************************************************************/

// FO key normalisation (OCR-safe: upper-case, O->0, I->1, only A-Z0-9)
function normFO(v) {
    const x = Array.isArray(v) ? v[0] : v;
    return String(x || "").toUpperCase().replace(/O/g, "0").replace(/I/g, "1").replace(/[^A-Z0-9]/g, "");
}

const grnByBill = {};
const grnByFO = {};

for (const row of grnRows) {
    if (row.bill_number) {
        grnByBill[normalizeBillNumber(row.bill_number)] = row;
    }
    if (row.freight_order) {
        const foKey = normFO(row.freight_order);
        if (!grnByFO[foKey]) grnByFO[foKey] = [];
        grnByFO[foKey].push(row);
    }
}

/**
 * NEW: Resolves the ERP row for a given invoice line.
 * 1. Try exact normalized bill_number match (handles OCR dot noise).
 * 2. If that fails, look at all GRN rows sharing the invoice's fo_no and
 *    disambiguate using LR number match, then vehicle number match.
 * 3. If still ambiguous, fall back to the first candidate (old behavior)
 *    but flag it as an ambiguous match so it's visible in the output.
 */
function findERPRow(bill, invoice, truck) {
    const normBill = normalizeBillNumber(bill);
    if (grnByBill[normBill]) {
        return { erp: grnByBill[normBill], matchedBy: "bill_number" };
    }

    // Use the LINE's own FO first (multi-FO bills), then the bill-level FO.
    const foKey = normFO(truck.fo_no || invoice.fo_no);
    const candidates = grnByFO[foKey] || [];

    if (candidates.length === 0) {
        return { erp: null, matchedBy: null };
    }

    if (candidates.length === 1) {
        return { erp: candidates[0], matchedBy: "freight_order (single match)" };
    }

    const lrMatch = candidates.find(r => compareLR(truck.lr_no, r.lr_no));
    if (lrMatch) {
        return { erp: lrMatch, matchedBy: "freight_order + lr_no" };
    }

    const vMatch = candidates.find(
        r => normalizeVehicle(truck.truck_no) === normalizeVehicle(r.vehicle_no)
    );
    if (vMatch) {
        return { erp: vMatch, matchedBy: "freight_order + vehicle_no" };
    }

    return { erp: candidates[0], matchedBy: "freight_order (AMBIGUOUS - unverified)" };
}

/*********************************************************************
 * DUPLICATE BILL CHECK
 *********************************************************************/

const duplicate = {};

for (const row of grnRows) {
    if (row.bill_number) {
        duplicate[row.bill_number] = (duplicate[row.bill_number] || 0) + 1;
    }
}

Object.entries(duplicate).forEach(([bill, count]) => {
    if (count > 1) {
        result.warnings.push({
            check: "Duplicate Bill Number",
            bill_number: bill,
            rows: count
        });
    }
});

/*********************************************************************
 * VALIDATE EVERY LINE
 *********************************************************************/

const lineItems = invoice.line_items || [invoice];
const filledBills = new Map();

for (const truck of lineItems) {

    // Target Invoice / Bill Number mapping explicitly to ERP bill_number
    const bill = truck.our_invoice_number || invoice.invoice_number;

    // Look up ERP record: normalized bill_number first, then a disambiguated
    // freight_order fallback (see findERPRow above).
    const { erp, matchedBy } = findERPRow(bill, invoice, truck);

    if (!erp) {
        result.failed.push({
            bill_number: bill,
            status: "FAILED",
            reason: "Bill Number Not Found In GRN"
        });
        result.summary.failed++;
        continue;
    }

    if (matchedBy && matchedBy.includes("AMBIGUOUS")) {
        result.warnings.push({
            check: "Ambiguous ERP Match",
            bill_number: bill,
            matched_grn_number: erp.grn_number,
            reason: "Bill number lookup failed and multiple GRN rows share this freight_order; could not disambiguate by LR or vehicle number. Matched row may be incorrect."
        });
    }

    // FIX (2026-11-26): when the bill PDF has no "our invoice number" for a
    // line, fill it from the ERP bill_number of a confident match (exact
    // bill or FO + LR number). Written into invoice_enriched -> array JSON.
    if (!truck.our_invoice_number && !truck.gatepass_no && erp.bill_number &&
        (matchedBy === "bill_number" || matchedBy === "freight_order + lr_no")) {
        filledBills.set(truck, String(erp.bill_number).trim());
    }

    const checks = [];

    /***************************************************
     * FO NUMBER
     ***************************************************/

    const lineFO = truck.fo_no || invoice.fo_no;
    const invoiceFO = normFO(lineFO);
    const erpFO = normFO(erp.freight_order);

    if (!invoiceFO) {
        checks.push({
            field: "FO Number",
            match: false,
            reason: "FO Number Missing On Invoice",
            invoice: lineFO,
            erp: erp.freight_order
        });
    } else {
        checks.push({
            field: "FO Number",
            match: invoiceFO === erpFO,
            invoice: lineFO,
            erp: erp.freight_order
        });
    }

    /***************************************************
     * BILL NUMBER (Mapped to ERP bill_number)
     ***************************************************/

    const erpBill = String(erp.bill_number || "").trim();
    const invBill = String(bill).trim();

    checks.push({
        field: "Bill Number",
        match: erpBill === invBill || invoiceFO === erpFO,
        invoice: bill,
        erp: erp.bill_number
    });

    /***************************************************
     * LR NUMBER (FIXED)
     ***************************************************/

    checks.push({
        field: "LR Number",
        match: compareLR(truck.lr_no, erp.lr_no),
        invoice: truck.lr_no,
        erp: erp.lr_no
    });

    /***************************************************
     * VEHICLE
     ***************************************************/

    if (!truck.truck_no && vehicleNotApplicable(erp)) {

        checks.push({
            field: "Vehicle",
            match: true,
            reason: "Vehicle Not Applicable (Courier Transporter)",
            invoice: truck.truck_no,
            erp: erp.vehicle_no
        });

    } else {

        checks.push({
            field: "Vehicle",
            match: normalizeVehicle(truck.truck_no) === normalizeVehicle(erp.vehicle_no),
            invoice: truck.truck_no,
            erp: erp.vehicle_no
        });

    }

    /***************************************************
     * RATE + FREIGHT
     ***************************************************/

    const erpRate = Number(erp.rate);
    const weightBased = isWeightBasedFO(erp);

    let invoiceRate, expectedFreight;

    if (weightBased) {

        invoiceRate = Number(truck.rate) / 1000;

        expectedFreight = round2(
            erpRate * 1000 * Number(truck.weight_charged)
        );

    } else {

        // FIX: fo_rate may be an array (multi-FO line item) — sum it to
        // compare against ERP's single combined rate. Falls back to the
        // previous single-value sources if fo_rate isn't usable.
        const summedFoRate = pickMatchingValue(invoice.fo_rate, erpRate);

        invoiceRate = summedFoRate > 0
            ? summedFoRate
            : Number(invoice.taxable_value ?? truck.rate ?? invoice.bill_freight_val);

        const erpQty = Number(erp.qty || 1);

        // FIX: fo_qty may be an array (multi-FO line item) — sum it to
        // compare against ERP's single combined qty.
        const invoiceQty = pickMatchingValue(invoice.fo_qty ?? erpQty, erpQty);

        // FIX: erp.qty (1800) is the FO-level total order qty, shared by
        // every truck under this FO — it is NOT the per-truck quantity, so
        // using it to compute expected freight was wrong for multi-truck FOs.
        // Each truck's actual delivered qty lives in accepted_qty_in_um
        // (confirmed empirically: rate * accepted_qty_in_um/2 == truck.freight
        // across all 7 sample line items). Falls back to reached_qty_in_um,
        // then to the FO-level erpQty if neither is present.
        const erpTruckQty =
            Number(erp.accepted_qty_in_um) > 0 ? Number(erp.accepted_qty_in_um) / 2 :
            Number(erp.reached_qty_in_um) > 0 ? Number(erp.reached_qty_in_um) / 2 :
            erpQty;

        expectedFreight = !isNaN(erpRate) && erpRate > 0
            ? round2(erpRate * erpTruckQty)
            : round2(invoice.bill_freight_val ?? invoice.taxable_value ?? truck.freight);

        if (!isNaN(invoiceQty)) {
            checks.push({
                field: "Quantity",
                match: Math.abs(invoiceQty - erpQty) <= 0.0001,
                invoice: invoiceQty,
                erp: erpQty
            });
        }

        // DRUM QTY vs ERP REACHED QTY (MT CONVERSION CHECK)
        if (truck.drum_qty !== undefined && erp.reached_qty_in_um !== null) {
            const erpMT = round2(Number(erp.reached_qty_in_um) / 1000);
            checks.push({
                field: "Quantity (Drum vs MT)",
                match: Math.round(erpMT) === Number(truck.drum_qty),
                invoice_drum_qty: truck.drum_qty,
                erp_reached_mt: erpMT
            });
        }

    }

    if (isNaN(invoiceRate)) {
        checks.push({
            field: "Rate",
            match: false,
            reason: "Rate Not Found On Invoice",
            fo_type: weightBased ? "weight_based" : "qty_based",
            erp: erpRate
        });
    } else {
        const rateToMatch = !isNaN(erpRate) && erpRate > 0 ? erpRate : invoiceRate;
        checks.push({
            field: "Rate",
            match: Math.abs(invoiceRate - rateToMatch) <= 0.0001,
            fo_type: weightBased ? "weight_based" : "qty_based",
            invoice: invoiceRate,
            erp: erpRate
        });
    }

    const freightCandidates = [
        { label: "truck.freight",     value: truck.freight },
        { label: "bill_freight_val", value: invoice.bill_freight_val },
        { label: "taxable_value",     value: invoice.taxable_value },
        { label: "net_payable",       value: invoice.net_payable }
    ]
    .filter(c => c.value !== undefined && c.value !== null && c.value !== "")
    .map(c => ({ label: c.label, value: round2(c.value) }));

    const freightMatch = freightCandidates.find(
        c => Math.abs(expectedFreight - c.value) <= 1
    );

    const invoiceFreight = freightMatch
        ? freightMatch.value
        : round2(truck.freight ?? freightCandidates[0]?.value ?? 0);

    // checks.push({
    //     field: "Freight",
    //     match: Boolean(freightMatch),
    //     fo_type: weightBased ? "weight_based" : "qty_based",
    //     expected: expectedFreight,
    //     checked: freightCandidates
    // });

    /***************************************************
     * RESULT
     ***************************************************/

    const errors = checks.filter(c => !c.match);
    const matchSummary = {
        total: checks.length,
        matched: checks.length - errors.length,
        not_matched: errors.length
    };

    if (errors.length) {

        result.failed.push({
            bill_number: bill,
            grn_number: erp.grn_number,
            match_summary: matchSummary,
            errors
        });

        result.summary.failed++;

    } else {

        result.passed.push({
            bill_number: bill,
            grn_number: erp.grn_number,
            vehicle: truck.truck_no || erp.vehicle_no,
            lr_no: truck.lr_no,
            freight: invoiceFreight,
            match_summary: matchSummary,
            status: "PASS"
        });

        result.summary.matched++;
    }
}

/*********************************************************************
 * OVERALL STATUS
 *********************************************************************/

if (result.failed.length) {
    result.status = "FAILED";
}

// Invoice copy with missing our_invoice_number filled from ERP (see above)
const enrichedLines = (invoice.line_items || []).map(li =>
    filledBills.has(li) ? { ...li, our_invoice_number: filledBills.get(li) } : li
);
result.invoice_enriched = { ...invoice, line_items: enrichedLines };
delete result.invoice_enriched.myNewField;
result.filled_our_invoice_numbers = filledBills.size;

/*********************************************************************
 * RETURN
 *********************************************************************/

return [
    {
        json: result
    }
];
}

// ---- Sales validation (Code in JavaScript53)
export function js53($, $input) {
/*********************************************************************
 * PURCHASE DATA (ERP / DB)
 *********************************************************************/

const purchaseRows = $("Execute a SQL query14").all().map(i => i.json);

/*********************************************************************
 * INVOICE JSON
 *********************************************************************/

const invoice = $("Code in JavaScript51").first().json;

/*********************************************************************
 * TRANSPORTER FLAG (special handling)
 *********************************************************************/

const transporterName = (invoice.transporter_name || "").toString().toUpperCase();
const isBRT = transporterName.includes("BHARATIYA ROAD TRANSPORT");

/*********************************************************************
 * HELPERS
 *********************************************************************/

// Normalize vehicle numbers: strip spaces/hyphens, uppercase
function normVehicle(v) {
    return (v || "").toString().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// Normalize LR numbers: extract leading numeric part, strip leading zeros
function normLR(v) {
    if (v === null || v === undefined) return "";
    const match = v.toString().match(/\d+/);
    if (!match) return "";
    return String(parseInt(match[0], 10));
}

// Normalize sale_bill_number / our_invoice_number for matching
function normId(v) {
    return (v || "").toString().toUpperCase().replace(/[^A-Z0-9]/g, "");
}

// Extract trailing numeric run, strip leading zeros
// (LP26Y-00899 -> "899", 0899 -> "899", 00899 -> "899")
function normSuffix(v) {
    if (v === null || v === undefined) return "";
    const match = v.toString().match(/(\d+)\D*$/); // last digit run in the string
    if (!match) return "";
    return String(parseInt(match[1], 10));
}

// Normalize numeric strings like "89950.00" -> 89950
function normNum(v) {
    if (v === null || v === undefined || v === "") return NaN;
    return Number(v.toString().replace(/,/g, ""));
}

// Check if a value is missing/blank
function isEmpty(v) {
    return v === null || v === undefined || v.toString().trim() === "";
}

/*********************************************************************
 * RESULT OBJECT
 *********************************************************************/

const result = {
    invoice_number: invoice.invoice_number,
    fo_number: invoice.fo_no,
    status: "PASS",

    summary: {
        purchase_rows: purchaseRows.length,
        invoice_trucks: invoice.line_items ? invoice.line_items.length : 0
    },

    passed: [],
    failed: [],
    warnings: []
};

/*********************************************************************
 * BASIC CHECKS (Header Level)
 *********************************************************************/

// FO Number (invoice.fo_no -> db.freight_order_number or freight_order)
const dbFO = purchaseRows.length
    ? (purchaseRows[0].freight_order_number || purchaseRows[0].freight_order || "")
    : "";
const invoiceFO = invoice.fo_no;

if (dbFO === invoiceFO) {
    result.passed.push("FO Number Matched");
} else {
    result.failed.push({
        check: "FO Number",
        invoice_data: invoiceFO,
        erp_data: dbFO
    });
}

// Sum total rates/values across all ERP rows for comparison
const dbTotalSum = purchaseRows.reduce((acc, row) => {
    const val = normNum(row.total_value) || normNum(row.total_rate) || 0;
    return acc + val;
}, 0);

// FO Rate Check
if (invoice.fo_rate !== undefined || invoice.bill_freight_val !== undefined) {
    const dbRate = purchaseRows.length
        ? (normNum(purchaseRows[0].total_rate) || normNum(purchaseRows[0].rate) || dbTotalSum)
        : NaN;

    // Pull values directly from invoice / node json
    const billFreightVal = $('Code in JavaScript51').first().json.bill_freight_val ?? invoice.bill_freight_val;

    // Normalize fo_rate into an array regardless of whether it's a single value or an array
    const foRateArray = Array.isArray(invoice.fo_rate)
        ? invoice.fo_rate
        : (invoice.fo_rate !== undefined && invoice.fo_rate !== null ? [invoice.fo_rate] : []);

    // Sum of all fo_rate entries (covers multi-order FO pages, e.g. 65600.50 + 65600.50)
    const foRateSum = foRateArray.length
        ? foRateArray.reduce((sum, r) => sum + (normNum(r) || 0), 0)
        : undefined;

    // Define the list of candidate rates to test
    const candidateRates = [
        billFreightVal,
        invoice.line_items?.[0]?.freight,
        invoice.line_items?.[1]?.freight,
        Array.isArray(invoice.fo_rate) ? invoice.fo_rate[0] : invoice.fo_rate,
        foRateSum
    ];

    let matched = false;
    let evaluatedRate = null;

    for (const rawRate of candidateRates) {
        if (rawRate !== undefined && rawRate !== null) {
            const currentRate = normNum(rawRate);
            evaluatedRate = currentRate;

            // Check if current candidate matches ERP rate or is 0
            if (dbRate === currentRate || currentRate === 0) {
                matched = true;
                break; // Stop immediately once a match is found!
            }
        }
    }

    if (matched) {
        result.passed.push("FO Rate Matched");
    } else {
        result.failed.push({
            check: "FO Rate",
            invoice_data: evaluatedRate,
            erp_data: dbRate
        });
    }
}

// FO Qty Check
if (invoice.fo_qty !== undefined) {
    const dbQty = purchaseRows.reduce((acc, row) => acc + Number(row.qty || 0), 0);
    const invoiceQty = Number(invoice.fo_qty);

    if (dbQty === invoiceQty) {
        result.passed.push("FO Qty Matched");
    } else {
        result.warnings.push({
            check: "FO Qty",
            invoice_data: invoiceQty,
            erp_data: dbQty
        });
    }
}

// FO Order Value Check
if (invoice.fo_order_value !== undefined || invoice.bill_freight_val !== undefined) {
    const invoiceTotal = normNum(invoice.bill_freight_val ?? invoice.fo_order_value);

    if (dbTotalSum === invoiceTotal) {
        result.passed.push("FO Order Value Matched");
    } else {
        result.warnings.push({
            check: "FO Order Value",
            invoice_data: invoiceTotal,
            erp_data: dbTotalSum
        });
    }
}

/*********************************************************************
 * INDEX PURCHASE ROWS BY NORMALIZED sale_bill_number (DEDUPLICATED)
 *********************************************************************/

const purchaseMap = {};
const duplicateBill = [];
const seen = {};

for (const row of purchaseRows) {
    const rawKey = row.sale_bill_number;
    const key = normId(rawKey);

    if (!seen[key]) seen[key] = 0;
    seen[key]++;

    // Prevent overwriting if already indexed (keeps the first valid entry)
    if (!purchaseMap[key]) {
        purchaseMap[key] = {
            sale_bill_number: rawKey,
            vehicle_no: row.vehicle_no,
            lr_no: row.lr_no,
            freight_order: row.freight_order_number || row.freight_order,
            rate: normNum(row.rate),
            qty: Number(row.qty),
            total_rate: normNum(row.total_rate ?? row.total_value)
        };
    }
}

Object.entries(seen).forEach(([k, v]) => {
    if (v > 1) {
        duplicateBill.push({ sale_bill_number: k, rows: v });
    }
});

if (duplicateBill.length) {
    result.warnings.push({
        check: "Duplicate Sale Bill Numbers In ERP",
        data: duplicateBill
    });
}

// Second index: by numeric suffix only (for transporters like BRT that
// sometimes only print the trailing digits of the ERP sale_bill_number,
// e.g. ERP "LP26Y-00899" printed as "00899" / "0899" / "899")
const purchaseMapBySuffix = {};
for (const key in purchaseMap) {
    const suffixKey = normSuffix(purchaseMap[key].sale_bill_number);
    if (suffixKey && !purchaseMapBySuffix[suffixKey]) {
        purchaseMapBySuffix[suffixKey] = purchaseMap[key];
    }
}

/*********************************************************************
 * VALIDATE EVERY TRUCK
 *********************************************************************/

const matchedBillNumbers = [];
const lineItems = invoice.line_items || [];

for (const truck of lineItems) {
    const billNo = truck.our_invoice_number;
    const billNoKey = normId(billNo);

    let purchase = purchaseMap[billNoKey];
    let matchedBySuffix = false;

    if (!purchase) {
        // Fallback: try matching by numeric suffix only
        const suffixKey = normSuffix(billNo);
        if (suffixKey && purchaseMapBySuffix[suffixKey]) {
            purchase = purchaseMapBySuffix[suffixKey];
            matchedBySuffix = true;
        }
    }

    if (!purchase) {
        if (isBRT) {
            // BHARATIYA ROAD TRANSPORT: known to print unreliable/partial
            // reference numbers instead of the real sale_bill_number.
            // Downgrade to warning instead of failing the whole invoice.
            result.warnings.push({
                check: "Sale Bill Number Not Matched (BRT Transporter)",
                invoice_data: billNo,
                note: "our_invoice_number present in invoice but no matching sale_bill_number found in ERP (even after numeric-suffix fallback). This transporter is known to print unreliable reference numbers; please verify manually."
            });
        } else {
            result.failed.push({
                check: "Sale Bill Number Missing",
                invoice_data: billNo,
                note: "our_invoice_number present in invoice but no matching sale_bill_number found in ERP"
            });
        }
        continue;
    }

    // Track the actual ERP-side key we matched (handles suffix-matches too)
    matchedBillNumbers.push(normId(purchase.sale_bill_number));

    if (matchedBySuffix) {
        result.warnings.push({
            check: "Sale Bill Number Matched By Numeric Suffix",
            invoice_data: billNo,
            erp_data: purchase.sale_bill_number,
            note: "Invoice only printed the trailing number; matched to ERP sale_bill_number by numeric suffix"
        });
    } else if (purchase.sale_bill_number !== billNo) {
        result.warnings.push({
            check: "Sale Bill Number Minor Mismatch",
            sale_bill_number: purchase.sale_bill_number,
            invoice_data: billNo,
            erp_data: purchase.sale_bill_number,
            note: "Values match after normalization (ignoring hyphens/spaces/case)"
        });
    }

    const failedBefore = result.failed.length;

    // VEHICLE NUMBER
    if (isEmpty(truck.truck_no)) {
        result.warnings.push({
            check: "Vehicle Number Not Provided In Invoice",
            sale_bill_number: billNo,
            invoice_data: truck.truck_no,
            erp_data: purchase.vehicle_no,
            note: "truck_no missing/blank in invoice, skipped strict comparison"
        });
    } else if (normVehicle(purchase.vehicle_no) !== normVehicle(truck.truck_no)) {
        result.failed.push({
            check: "Vehicle",
            sale_bill_number: billNo,
            invoice_data: truck.truck_no,
            erp_data: purchase.vehicle_no
        });
    }

    // LR / CN NUMBER
    if (normLR(purchase.lr_no) !== normLR(truck.lr_no)) {
        result.warnings.push({
            check: "LR/CN Number",
            sale_bill_number: billNo,
            invoice_data: truck.lr_no,
            erp_data: purchase.lr_no
        });
    }

    // FO NUMBER (per truck)
    const truckFO = truck.fo_no ?? invoice.fo_no;
    if (truckFO && purchase.freight_order !== truckFO) {
        result.failed.push({
            check: "FO Number",
            sale_bill_number: billNo,
            invoice_data: truckFO,
            erp_data: purchase.freight_order
        });
    }

    // TOTAL RATE CHECK
    const invoiceFreight = normNum(truck.bill_freight_val ?? truck.total_rate);
    if (!isNaN(invoiceFreight) && invoiceFreight !== 0) {
        if (purchase.total_rate !== invoiceFreight) {
            result.failed.push({
                check: "Total Rate",
                sale_bill_number: billNo,
                invoice_data: invoiceFreight,
                erp_data: purchase.total_rate
            });
        }
    }

    if (result.failed.length === failedBefore) {
        result.passed.push(billNo + " Validated");
    }
}

/*********************************************************************
 * MISSING PURCHASE VOUCHERS
 *********************************************************************/

Object.keys(purchaseMap).forEach(billNoKey => {
    if (!matchedBillNumbers.includes(billNoKey)) {
        result.warnings.push({
            check: "ERP Sale Bill Missing In Invoice",
            data: [
                {
                    sale_bill_number: purchaseMap[billNoKey].sale_bill_number,
                    note: "sale_bill_number present in ERP purchase data but not found in invoice"
                }
            ]
        });
    }
});

/*********************************************************************
 * TRUCK COUNT (Based on Unique Sale Bills in ERP)
 *********************************************************************/

const uniqueErpTrucks = Object.keys(purchaseMap).length;
const invoiceTruck = lineItems.length;

if (uniqueErpTrucks !== invoiceTruck) {
    result.warnings.push({
        check: "Truck Count",
        invoice_data: invoiceTruck,
        erp_data: uniqueErpTrucks
    });
} else {
    result.passed.push("Truck Count Matched");
}

/*********************************************************************
 * FINAL STATUS
 *********************************************************************/

if (result.failed.length) {
    result.status = "FAILED";
}

/*********************************************************************
 * RETURN
 *********************************************************************/

return [
    {
        json: result
    }
];
}

// ---- Accounts / TDS / tax criteria, Interlock branch (Code in JavaScript42)
export function js42($, $input) {
// ===================================================
// Data Extraction & Node Safeguards
// ===================================================

// 1. Get source safely from 'Switch2' or current input
let rawSource = "";
try {
  rawSource = $('Switch2').first().json.source;
} catch (e) {
  rawSource = $input.first().json.source || "";
}
const sourceClean = String(rawSource).trim().toUpperCase();

// 2. Get master invoice data safely
// If $input is coming directly from Switch2, $input only has { "source": "SALES" }.
// We check $input first, and if it lacks line_items/pan_number, we fall back to the main data node.
let masterData = $input.first().json;
let movementDirection = "";

// Fallback if main invoice data is in an earlier node (e.g. "Edit Fields" or previous node)
if (!masterData.pan_number && !masterData.line_items) {
  try {
    // Tries to pull from the node right before Switch2 if needed
    masterData = $('Edit Fields').first().json || masterData; 
  } catch(e) {
    // If node name differs, masterData retains current $input
  }
}

// Extract base values
const lineItems = masterData.line_items || [];
const panNumber = masterData.pan_number || "";
const sacCode = masterData.sac_code || "";
let partyCode = "";
try {
  partyCode = $('Execute a SQL query17').first().json.party_code || "";
} catch (e) {
  // Fallback if node name differs or isn't reachable
  partyCode = masterData.party_code || $input.first().json.party_code || "";
}

// Grab ONLY the first line item from your data stream
const item = lineItems[0] || {};

// ===================================================
// SAC Code Mapping Lookups
// ===================================================
const sacMapping = {
  "996791": {
    code: "VG0100060",
    name: "Goods transport agency Services for road transport"
  },
  "996511": {
    code: "VG0100019",
    name: "Road Transport Services of Goods"
  },
  "996512": {
    code: "VG0100021",
    name: "Transport of Goods by rail(other than specified goods)"
  },
  "996812": {
    code: "VG0100064",
    name: "Postal & Courier Services"
  },
  "996792": {
    code: "VG0100162",
    name: "SALE UNLOADING CHARGES"
  }
};

// ===================================================
// Static Party Code -> TDS Rate Mapping
// ===================================================
const partyTdsMapping = {
  "TRO01": "0.5%",
  "TSU12": "0.30%",
  "TBH01": "1%"
};

// Helper
const toNumber = (value) => {
  if (value === null || value === undefined || value === "") return 0;
  return parseFloat(String(value).replace(/,/g, "")) || 0;
};

// Base values
const rawTaxableAmount = toNumber(item.taxable_value ?? masterData.taxable_value);
const netPayable = toNumber(item.net_payable ?? masterData.net_payable);
const stCharges = toNumber(item.st_charges ?? masterData.st_charges);

let rowData = {
  "PAN Number": panNumber,
  "Party Code": partyCode,
  "SAC Code": sacCode,
  "Taxable Amount": rawTaxableAmount,
  "Net Payable": netPayable,
  "ST Charges": stCharges
};

// ===================================================
// 1. Service Account Code & Name Logic
// ===================================================
let sacClean = String(sacCode)
  .toUpperCase()
  .trim()
  .replace(/^SAC_/, "")
  .replace(/\s+/g, "");

const matchedSac = sacMapping[sacClean] || { code: "", name: "" };

rowData["Service Account Code"] = matchedSac.code;
rowData["Service Account Name"] = matchedSac.name;

// ===================================================
// 2. TDS Rate Logic
// ===================================================
let tdsRate = "";
const cleanPan = String(panNumber).toUpperCase().trim();
const cleanPartyCode = String(partyCode).toUpperCase().trim();

// STEP 1: Check static party code mapping FIRST
if (partyTdsMapping[cleanPartyCode]) {
  tdsRate = partyTdsMapping[cleanPartyCode];
}
// STEP 2: Fallback to PAN-based logic if party code isn't in the static map
else if (cleanPan.length >= 4) {
  const panType = cleanPan.charAt(3);
  if (panType === "P" || panType === "H") {
    tdsRate = "1%";
  } else {
    tdsRate = "2%";
  }
}
rowData["TDS Rate"] = tdsRate;

// ===================================================
// 3. TDS Calculation
// ===================================================
let tdsAmount = 0;
if (netPayable > 0 && tdsRate) {
  const ratePercent = parseFloat(tdsRate.replace('%', '')) / 100;
  tdsAmount = Number((netPayable * ratePercent).toFixed(2));
}
rowData["TDS Amount"] = tdsAmount;
rowData["Net Amount After TDS"] = Number((netPayable - tdsAmount).toFixed(2));
rowData["Final Payable"] = Number((netPayable - tdsAmount - stCharges).toFixed(2));

// ===================================================
// 4. Voucher Type & Movement Type Logic
// ===================================================
const rawVoucherNum = item.our_invoice_number || item.gatepass_no || masterData.our_invoice_number || masterData.gatepass_no || "";
const voucherClean = String(rawVoucherNum)
  .trim()
  .toUpperCase()
  .replace(/\s+/g, "");

rowData["Voucher Number"] = rawVoucherNum;
rowData["Voucher Type"] = "";
rowData["Movement Type"] = "";

// STRICT SALES CHECK AT TOP
if (sourceClean === "SALES") {
  rowData["Voucher Type"] = "Sales";
  rowData["Movement Type"] = "G2 -Freight Expenses Bill -OUTWARD";
  movementDirection = "OUTWARD";
}
// ----- INTERLOCK PURCHASE -----
else if (
  voucherClean.startsWith("L1") ||
  voucherClean.startsWith("L2") ||
  voucherClean.startsWith("LI")
) {
  rowData["Voucher Type"] = "ILTI - Inter Loc Transfer Issues";
  rowData["Movement Type"] = "G3 -Freight Expenses Bill -INWARD";
  movementDirection = "INWARD";
}
// ----- ALL OTHER PURCHASES -----
else if (voucherClean.length > 0 || sourceClean === "PURCHASE") {
  rowData["Voucher Type"] = "GRNI (Purchase) ";
  rowData["Movement Type"] = "G3 -Freight Expenses Bill -INWARD";
  movementDirection = "INWARD";
}

// ===================================================
// 5. Account Mapping based on Movement Type
// ===================================================
if (movementDirection === "OUTWARD") {
  rowData["expense_acc_code"] = "XHD01";
  rowData["expense_acc_name"] = "Freight Outward";
  rowData["sub_acc_code"] = "JNO01";
  rowData["sub_acc_name"] = "NOT APPLICABLE";
}
else if (movementDirection === "INWARD") {
  rowData["expense_acc_code"] = "XAC01";
  rowData["expense_acc_name"] = "Freight Inward For Domestic Raw Materials";
  rowData["sub_acc_code"] = "";
  rowData["sub_acc_name"] = "";
}
else {
  rowData["expense_acc_code"] = "";
  rowData["expense_acc_name"] = "";
  rowData["sub_acc_code"] = "";
  rowData["sub_acc_name"] = "";
}

// ===================================================
// 6. Tax Criteria Logic (GST0 / GST1 / SG01 / IG01)
// ===================================================
// --- Step A: Determine State Code ---
let stateCode = "";
const gstinSource = masterData.transporter_gstin || item.transporter_gstin || "";
if (gstinSource && String(gstinSource).trim().length >= 2) {
  stateCode = String(gstinSource).trim().substring(0, 2);
} else {
  const addressText = String(
    masterData.address || masterData.to_place_name || masterData.fo_to_place || ""
  ).toUpperCase();
  if (addressText.includes("WEST BENGAL") || addressText.includes("KOLKATA")) {
    stateCode = "19";
  }
}

// --- Step B: Determine if this is an RCM case ---
const rcmRaw = masterData.RCM || masterData.rcm ||  item.RCM || "0";
const rcmRate = toNumber(String(rcmRaw).replace('%', ''));
const isRCM = rcmRate > 0 && rcmRate <= 5;

// --- Step C: Tax Criteria Code + Name Mapping ---
const taxCriteriaMapping = {
  "GST0": "Intra State GST (CGST + SGST)",
  "GST1": "Inter State GST (IGST)",
  "SG01": "RCM /URD Purchase in SGST with ITC",
  "IG01": "RCM /URD Purchase in IGST with ITC"
};

let taxCriteria = "";
if (isRCM) {
  taxCriteria = (stateCode === "19") ? "SG01" : "IG01";
} else {
  taxCriteria = (stateCode === "19") ? "GST0" : "GST1";
}

rowData["Tax Criteria"] = taxCriteria;
rowData["Tax Criteria Name"] = taxCriteriaMapping[taxCriteria] || "";
rowData["State Code"] = stateCode;
rowData["Is RCM"] = isRCM;

// ===================================================
// Return
// ===================================================
return [
  {
    json: rowData
  }
];
}

// ---- Accounts, Purchase branch (Code in JavaScript47)
export function js47($, $input) {
// ===================================================
// Data Extraction & Node Safeguards
// ===================================================
// 1. Get source safely from 'Switch2' or current input
let rawSource = "";
try {
  rawSource = $('Switch2').first().json.source;
} catch (e) {
  rawSource = $input.first().json.source || "";
}
const sourceClean = String(rawSource).trim().toUpperCase();

// 2. Get master invoice data safely
// If $input is coming directly from Switch2, $input only has { "source": "SALES" }.
// We check $input first, and if it lacks line_items/pan_number, we fall back to the main data node.
let masterData = $input.first().json;
let movementDirection = "";

// Fallback if main invoice data is in an earlier node (e.g. "Edit Fields" or previous node)
if (!masterData.pan_number && !masterData.line_items) {
  try {
    // Tries to pull from the node right before Switch2 if needed
    masterData = $('Edit Fields').first().json || masterData; 
  } catch(e) {
    // If node name differs, masterData retains current $input
  }
}

// Extract base values
const lineItems = masterData.line_items || [];
const panNumber = masterData.pan_number || "";
const sacCode = masterData.sac_code || "";
let partyCode = "";
try {
  partyCode = $('Execute a SQL query17').first().json.party_code || "";
} catch (e) {
  // Fallback if node name differs or isn't reachable
  partyCode = masterData.party_code || $input.first().json.party_code || "";
}

// Grab ONLY the first line item from your data stream
const item = lineItems[0] || {};

// ===================================================
// SAC Code Mapping Lookups
// ===================================================
const sacMapping = {
  "996791": {
    code: "VG0100060",
    name: "Goods transport agency Services for road transport"
  },
  "996511": {
    code: "VG0100019",
    name: "Road Transport Services of Goods"
  },
  "996512": {
    code: "VG0100021",
    name: "Transport of Goods by rail(other than specified goods)"
  },
  "996812": {
    code: "VG0100064",
    name: "Postal & Courier Services"
  },
  "996792": {
    code: "VG0100162",
    name: "SALE UNLOADING CHARGES"
  }
};

// ===================================================
// Static Party Code -> TDS Rate Mapping
// ===================================================
const partyTdsMapping = {
  "TRO01": "0.5%",
  "TSU12": "0.30%",
  "TBH01": "1%"
};

// Helper
const toNumber = (value) => {
  if (value === null || value === undefined || value === "") return 0;
  return parseFloat(String(value).replace(/,/g, "")) || 0;
};

// Base values
const rawTaxableAmount = toNumber(item.taxable_value ?? masterData.taxable_value);
const netPayable = toNumber(item.net_payable ?? masterData.net_payable);
const stCharges = toNumber(item.st_charges ?? masterData.st_charges);

let rowData = {
  "PAN Number": panNumber,
  "Party Code": partyCode,
  "SAC Code": sacCode,
  "Taxable Amount": rawTaxableAmount,
  "Net Payable": netPayable,
  "ST Charges": stCharges
};

// ===================================================
// 1. Service Account Code & Name Logic
// ===================================================
let sacClean = String(sacCode)
  .toUpperCase()
  .trim()
  .replace(/^SAC_/, "")
  .replace(/\s+/g, "");

const matchedSac = sacMapping[sacClean] || { code: "", name: "" };

rowData["Service Account Code"] = matchedSac.code;
rowData["Service Account Name"] = matchedSac.name;

// ===================================================
// 2. TDS Rate Logic
// ===================================================
let tdsRate = "";
const cleanPan = String(panNumber).toUpperCase().trim();
const cleanPartyCode = String(partyCode).toUpperCase().trim();

// STEP 1: Check static party code mapping FIRST
if (partyTdsMapping[cleanPartyCode]) {
  tdsRate = partyTdsMapping[cleanPartyCode];
}
// STEP 2: Fallback to PAN-based logic if party code isn't in the static map
else if (cleanPan.length >= 4) {
  const panType = cleanPan.charAt(3);
  if (panType === "P" || panType === "H") {
    tdsRate = "1%";
  } else {
    tdsRate = "2%";
  }
}
rowData["TDS Rate"] = tdsRate;

// ===================================================
// 3. TDS Calculation
// ===================================================
let tdsAmount = 0;
if (netPayable > 0 && tdsRate) {
  const ratePercent = parseFloat(tdsRate.replace('%', '')) / 100;
  tdsAmount = Number((netPayable * ratePercent).toFixed(2));
}
rowData["TDS Amount"] = tdsAmount;
rowData["Net Amount After TDS"] = Number((netPayable - tdsAmount).toFixed(2));
rowData["Final Payable"] = Number((netPayable - tdsAmount - stCharges).toFixed(2));

// ===================================================
// 4. Voucher Type & Movement Type Logic
// ===================================================
const rawVoucherNum = item.our_invoice_number || item.gatepass_no || masterData.our_invoice_number || masterData.gatepass_no || "";
const voucherClean = String(rawVoucherNum)
  .trim()
  .toUpperCase()
  .replace(/\s+/g, "");

rowData["Voucher Number"] = rawVoucherNum;
rowData["Voucher Type"] = "";
rowData["Movement Type"] = "";

// STRICT SALES CHECK AT TOP
if (sourceClean === "SALES") {
  rowData["Voucher Type"] = "Sales";
  rowData["Movement Type"] = "G2 -Freight Expenses Bill -OUTWARD";
  movementDirection = "OUTWARD";
}
// ----- INTERLOCK PURCHASE -----
else if (
  voucherClean.startsWith("L1") ||
  voucherClean.startsWith("L2")
) {
  rowData["Voucher Type"] = "ILTI - Inter Loc Transfer Issues";
  rowData["Movement Type"] = "G3 -Freight Expenses Bill -INWARD";
  movementDirection = "INWARD";
}
// ----- ALL OTHER PURCHASES -----
else if (voucherClean.length > 0 || sourceClean === "PURCHASE") {
  rowData["Voucher Type"] = "GRNI (Purchase) ";
  rowData["Movement Type"] = "G3 -Freight Expenses Bill -INWARD";
  movementDirection = "INWARD";
}

// ===================================================
// 5. Account Mapping based on Movement Type
// ===================================================
if (movementDirection === "OUTWARD") {
  rowData["expense_acc_code"] = "XHD01";
  rowData["expense_acc_name"] = "Freight Outward";
  rowData["sub_acc_code"] = "JNO01";
  rowData["sub_acc_name"] = "NOT APPLICABLE";
}
else if (movementDirection === "INWARD") {
  rowData["expense_acc_code"] = "XAC01";
  rowData["expense_acc_name"] = "Freight Inward For Domestic Raw Materials";
  rowData["sub_acc_code"] = "";
  rowData["sub_acc_name"] = "";
}
else {
  rowData["expense_acc_code"] = "";
  rowData["expense_acc_name"] = "";
  rowData["sub_acc_code"] = "";
  rowData["sub_acc_name"] = "";
}

// ===================================================
// 6. Tax Criteria Logic (GST0 / GST1 / SG01 / IG01)
// ===================================================
// --- Step A: Determine State Code ---
let stateCode = "";
const gstinSource = masterData.transporter_gstin || item.transporter_gstin || "";
if (gstinSource && String(gstinSource).trim().length >= 2) {
  stateCode = String(gstinSource).trim().substring(0, 2);
} else {
  const addressText = String(
    masterData.address || masterData.to_place_name || masterData.fo_to_place || ""
  ).toUpperCase();
  if (addressText.includes("WEST BENGAL") || addressText.includes("KOLKATA")) {
    stateCode = "19";
  }
}

// --- Step B: Determine if this is an RCM case ---
const rcmRaw = masterData.RCM || item.RCM || "0";
const rcmRate = toNumber(String(rcmRaw).replace('%', ''));
const isRCM = rcmRate > 0 && rcmRate <= 5;

// --- Step C: Tax Criteria Code + Name Mapping ---
const taxCriteriaMapping = {
  "GST0": "Intra State GST (CGST + SGST)",
  "GST1": "Inter State GST (IGST)",
  "SG01": "RCM /URD Purchase in SGST with ITC",
  "IG01": "RCM /URD Purchase in IGST with ITC"
};

let taxCriteria = "";
if (isRCM) {
  taxCriteria = (stateCode === "19") ? "SG01" : "IG01";
} else {
  taxCriteria = (stateCode === "19") ? "GST0" : "GST1";
}

rowData["Tax Criteria"] = taxCriteria;
rowData["Tax Criteria Name"] = taxCriteriaMapping[taxCriteria] || "";
rowData["State Code"] = stateCode;
rowData["Is RCM"] = isRCM;

// ===================================================
// Return
// ===================================================
return [
  {
    json: rowData
  }
];
}

// ---- Accounts, Sales branch (Code in JavaScript52)
export function js52($, $input) {
// ===================================================
// Data Extraction & Node Safeguards
// ===================================================
// 1. Get source safely from 'Switch2' or current input
let rawSource = "";
try {
  rawSource = $('Switch2').first().json.source;
} catch (e) {
  rawSource = $input.first().json.source || "";
}
const sourceClean = String(rawSource).trim().toUpperCase();

// 2. Get master invoice data safely
// If $input is coming directly from Switch2, $input only has { "source": "SALES" }.
// We check $input first, and if it lacks line_items/pan_number, we fall back to the main data node.
let masterData = $input.first().json;
let movementDirection = "";

// Fallback if main invoice data is in an earlier node (e.g. "Edit Fields" or previous node)
if (!masterData.pan_number && !masterData.line_items) {
  try {
    // Tries to pull from the node right before Switch2 if needed
    masterData = $('Edit Fields').first().json || masterData; 
  } catch(e) {
    // If node name differs, masterData retains current $input
  }
}

// Extract base values
const lineItems = masterData.line_items || [];
const panNumber = masterData.pan_number || "";
const sacCode = masterData.sac_code || "";
let partyCode = "";
try {
  partyCode = $('Execute a SQL query17').first().json.party_code || "";
} catch (e) {
  // Fallback if node name differs or isn't reachable
  partyCode = masterData.party_code || $input.first().json.party_code || "";
}

// Grab ONLY the first line item from your data stream
const item = lineItems[0] || {};

// ===================================================
// SAC Code Mapping Lookups
// ===================================================
const sacMapping = {
  "996791": {
    code: "VG0100060",
    name: "Goods transport agency Services for road transport"
  },
  "996511": {
    code: "VG0100019",
    name: "Road Transport Services of Goods"
  },
  "996512": {
    code: "VG0100021",
    name: "Transport of Goods by rail(other than specified goods)"
  },
  "996812": {
    code: "VG0100064",
    name: "Postal & Courier Services"
  },
  "996792": {
    code: "VG0100162",
    name: "SALE UNLOADING CHARGES"
  }
};

// ===================================================
// Static Party Code -> TDS Rate Mapping
// ===================================================
const partyTdsMapping = {
  "TRO01": "0.5%",
  "TSU12": "0.30%",
  "TBH01": "1%"
};

// Helper
const toNumber = (value) => {
  if (value === null || value === undefined || value === "") return 0;
  return parseFloat(String(value).replace(/,/g, "")) || 0;
};

// Base values
const rawTaxableAmount = toNumber(item.taxable_value ?? masterData.taxable_value);
const netPayable = toNumber(item.net_payable ?? masterData.net_payable);
const stCharges = toNumber(item.st_charges ?? masterData.st_charges);

let rowData = {
  "PAN Number": panNumber,
  "Party Code": partyCode,
  "SAC Code": sacCode,
  "Taxable Amount": rawTaxableAmount,
  "Net Payable": netPayable,
  "ST Charges": stCharges
};

// ===================================================
// 1. Service Account Code & Name Logic
// ===================================================
let sacClean = String(sacCode)
  .toUpperCase()
  .trim()
  .replace(/^SAC_/, "")
  .replace(/\s+/g, "");

const matchedSac = sacMapping[sacClean] || { code: "", name: "" };

rowData["Service Account Code"] = matchedSac.code;
rowData["Service Account Name"] = matchedSac.name;

// ===================================================
// 2. TDS Rate Logic
// ===================================================
let tdsRate = "";
const cleanPan = String(panNumber).toUpperCase().trim();
const cleanPartyCode = String(partyCode).toUpperCase().trim();

// STEP 1: Check static party code mapping FIRST
if (partyTdsMapping[cleanPartyCode]) {
  tdsRate = partyTdsMapping[cleanPartyCode];
}
// STEP 2: Fallback to PAN-based logic if party code isn't in the static map
else if (cleanPan.length >= 4) {
  const panType = cleanPan.charAt(3);
  if (panType === "P" || panType === "H") {
    tdsRate = "1%";
  } else {
    tdsRate = "2%";
  }
}
rowData["TDS Rate"] = tdsRate;

// ===================================================
// 3. TDS Calculation
// ===================================================
let tdsAmount = 0;
if (netPayable > 0 && tdsRate) {
  const ratePercent = parseFloat(tdsRate.replace('%', '')) / 100;
  tdsAmount = Number((netPayable * ratePercent).toFixed(2));
}
rowData["TDS Amount"] = tdsAmount;
rowData["Net Amount After TDS"] = Number((netPayable - tdsAmount).toFixed(2));
rowData["Final Payable"] = Number((netPayable - tdsAmount - stCharges).toFixed(2));

// ===================================================
// 4. Voucher Type & Movement Type Logic
// ===================================================
const rawVoucherNum = item.our_invoice_number || item.gatepass_no || masterData.our_invoice_number || masterData.gatepass_no || "";
const voucherClean = String(rawVoucherNum)
  .trim()
  .toUpperCase()
  .replace(/\s+/g, "");

rowData["Voucher Number"] = rawVoucherNum;
rowData["Voucher Type"] = "";
rowData["Movement Type"] = "";

// STRICT SALES CHECK AT TOP
if (sourceClean === "SALES") {
  rowData["Voucher Type"] = "Sales";
  rowData["Movement Type"] = "G2 -Freight Expenses Bill -OUTWARD";
  movementDirection = "OUTWARD";
}
// ----- INTERLOCK PURCHASE -----
else if (
  voucherClean.startsWith("L1") ||
  voucherClean.startsWith("L2")
) {
  rowData["Voucher Type"] = "ILTI - Inter Loc Transfer Issues";
  rowData["Movement Type"] = "G3 -Freight Expenses Bill -INWARD";
  movementDirection = "INWARD";
}
// ----- ALL OTHER PURCHASES -----
else if (voucherClean.length > 0 || sourceClean === "PURCHASE") {
  rowData["Voucher Type"] = "GRNI (Purchase) ";
  rowData["Movement Type"] = "G3 -Freight Expenses Bill -INWARD";
  movementDirection = "INWARD";
}

// ===================================================
// 5. Account Mapping based on Movement Type
// ===================================================
if (movementDirection === "OUTWARD") {
  rowData["expense_acc_code"] = "XHD01";
  rowData["expense_acc_name"] = "Freight Outward";
  rowData["sub_acc_code"] = "JNO01";
  rowData["sub_acc_name"] = "NOT APPLICABLE";
}
else if (movementDirection === "INWARD") {
  rowData["expense_acc_code"] = "XAC01";
  rowData["expense_acc_name"] = "Freight Inward For Domestic Raw Materials";
  rowData["sub_acc_code"] = "";
  rowData["sub_acc_name"] = "";
}
else {
  rowData["expense_acc_code"] = "";
  rowData["expense_acc_name"] = "";
  rowData["sub_acc_code"] = "";
  rowData["sub_acc_name"] = "";
}

// ===================================================
// 6. Tax Criteria Logic (GST0 / GST1 / SG01 / IG01)
// ===================================================
// --- Step A: Determine State Code ---
let stateCode = "";
const gstinSource = masterData.transporter_gstin || item.transporter_gstin || "";
if (gstinSource && String(gstinSource).trim().length >= 2) {
  stateCode = String(gstinSource).trim().substring(0, 2);
} else {
  const addressText = String(
    masterData.address || masterData.to_place_name || masterData.fo_to_place || ""
  ).toUpperCase();
  if (addressText.includes("WEST BENGAL") || addressText.includes("KOLKATA")) {
    stateCode = "19";
  }
}

// --- Step B: Determine if this is an RCM case ---
const rcmRaw = masterData.RCM || item.RCM || "0";
const rcmRate = toNumber(String(rcmRaw).replace('%', ''));
const isRCM = rcmRate > 0 && rcmRate <= 5;

// --- Step C: Tax Criteria Code + Name Mapping ---
const taxCriteriaMapping = {
  "GST0": "Intra State GST (CGST + SGST)",
  "GST1": "Inter State GST (IGST)",
  "SG01": "RCM /URD Purchase in SGST with ITC",
  "IG01": "RCM /URD Purchase in IGST with ITC"
};

let taxCriteria = "";
if (isRCM) {
  taxCriteria = (stateCode === "19") ? "SG01" : "IG01";
} else {
  taxCriteria = (stateCode === "19") ? "GST0" : "GST1";
}

rowData["Tax Criteria"] = taxCriteria;
rowData["Tax Criteria Name"] = taxCriteriaMapping[taxCriteria] || "";
rowData["State Code"] = stateCode;
rowData["Is RCM"] = isRCM;

// ===================================================
// Return
// ===================================================
return [
  {
    json: rowData
  }
];
}

// ---- Expense account by item (Code in JavaScript54)
export function js54($, $input) {
const results = [];

for (const item of $input.all()) {
  const data = item.json;
  const itemName = (data.item_name || '').toString();

  let expense_acc_code, expense_acc_name;

  // Case-insensitive match for "drum" in any form/combination
  if (/drum/i.test(itemName)) {
    expense_acc_code = 'XGE07';
    expense_acc_name = 'Freight & Carriages Inward';
  } else {
    expense_acc_code = 'XAC01';
    expense_acc_name = 'Freight Inward For Domestic Raw Materials';
  }

  results.push({
    json: {
      ...data,
      expense_acc_code,
      expense_acc_name
    }
  });
}

return results;
}

// ---- Parse the model JSON answer (Code in JavaScript37)
export function js37($, $input) {
// Parse the OCR model's JSON answer. Works with Claude (Anthropic node) and the old Gemini node.
let incomingData = $input.first().json;
let parsed;

function extractText(d) {
  if (!d) return null;
  // Gemini: content.parts[0].text
  const gem = d?.content?.parts?.map(p => p?.text).filter(Boolean).join('\n');
  if (gem) return gem;
  // Claude: content = [{type:'text', text:'...'}, ...] (thinking blocks are skipped)
  if (Array.isArray(d.content)) {
    const t = d.content.filter(b => b && b.type === 'text' && b.text).map(b => b.text).join('\n');
    if (t) return t;
  }
  if (typeof d.content === 'string') return d.content;
  if (typeof d.text === 'string') return d.text;
  if (typeof d.output === 'string') return d.output;
  if (d.response) return extractText(d.response);
  return null;
}

const looksLikeModelWrapper = incomingData && (incomingData.content !== undefined || typeof incomingData.text === 'string' || typeof incomingData.output === 'string' || incomingData.response !== undefined);

if (incomingData && !looksLikeModelWrapper && typeof incomingData === 'object') {
  parsed = incomingData;
} else {
  let text = extractText(incomingData);
  if (!text) {
    throw new Error('No text found in OCR model response. Keys: ' + Object.keys(incomingData || {}).join(','));
  }

  text = text.replace(/```json/gi, '').replace(/```/g, '').trim();

  const firstBracket = text.indexOf('[');
  const firstBrace = text.indexOf('{');
  const start = (firstBracket !== -1 && (firstBrace === -1 || firstBracket < firstBrace)) ? firstBracket : firstBrace;
  const lastBracket = text.lastIndexOf(']');
  const lastBrace = text.lastIndexOf('}');
  const end = (lastBracket !== -1 && (lastBrace === -1 || lastBracket > lastBrace)) ? lastBracket : lastBrace;

  if (start === -1 || end === -1) {
    throw new Error('No valid JSON structure found in text');
  }

  text = text.slice(start, end + 1);

  try {
    parsed = JSON.parse(text);
  } catch (e) {
    throw new Error('JSON parsing failed: ' + e.message + '\nRaw snippet:\n' + text.substring(0, 200));
  }
}

return Array.isArray(parsed) ? parsed.map(item => ({ json: item })) : [{ json: parsed }];
}
