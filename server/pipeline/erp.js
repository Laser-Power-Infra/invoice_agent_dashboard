// ERP stage, ported from the n8n workflow: party lookup (query17), ERP lookup keys,
// source classification (query16), branch queries (12 / 13 / 14) and the branch
// validation + accounting code (run verbatim from n8nCode.js).
// SQL values are passed as parameters instead of n8n's string interpolation.
import mysql from 'mysql2/promise';
import { js42, js43, js47, js48, js52, js53, js54 } from './n8nCode.js';
import { gstinChecksumOk } from './checks.js';

let pool;
export function erpPool() {
  if (!pool) {
    pool = mysql.createPool({
      host: process.env.ERP_MYSQL_HOST, port: Number(process.env.ERP_MYSQL_PORT || 3306),
      user: process.env.ERP_MYSQL_USER, password: process.env.ERP_MYSQL_PASSWORD, database: process.env.ERP_MYSQL_DATABASE,
      ssl: process.env.ERP_MYSQL_SSL === 'false' ? undefined : { rejectUnauthorized: false },
      waitForConnections: true, connectionLimit: 4
    });
  }
  return pool;
}
const q = async (sql, params = []) => (await erpPool().query(sql, params))[0];

// n8n shim: $('Node').first().json / .all() / .item.json, and $input
function shim(nodes, input) {
  const wrap = arr => ({ first: () => ({ json: arr[0] ?? {} }), all: () => arr.map(json => ({ json })), item: { json: arr[0] ?? {} } });
  const $ = name => wrap(nodes[name] ?? []);
  return { $, $input: wrap(input) };
}
const runNode = (fn, nodes, input) => { const { $, $input } = shim(nodes, input); return fn($, $input)[0].json; };

// ---- Code in JavaScript38 + Execute a SQL query17: transporter -> party_db
export function cleanCompany(name) {
  let cleaned = String(name || '').replace(/^(M\/S\.?|MESSRS\.?|MR\.?|MRS\.?|MS\.?)\s*/i, '');
  cleaned = cleaned.replace(/\s+(PVT\.?\s*LTD\.?|PRIVATE\s+LIMITED|PVT\.?|LTD\.?|LIMITED|LLP|INC\.?|CORPORATION|CORP\.?|CO\.?)$/i, '');
  return cleaned.replace(/\s+/g, ' ').trim();
}
export async function lookupParty(transporterName) {
  const company = cleanCompany(transporterName);
  const rows = await q(`SELECT * FROM (
      SELECT id, party_code, party_name, slno, city, gstinno, country,
        REGEXP_REPLACE(REGEXP_REPLACE(UPPER(party_name), '\\\\b(PVT\\\\.?|PRIVATE|LTD\\\\.?|LIMITED|CO\\\\.?|COMPANY|INDIA)\\\\b', ''), '[^A-Z0-9]', '') AS db_norm,
        REGEXP_REPLACE(REGEXP_REPLACE(UPPER(?), '\\\\b(PVT\\\\.?|PRIVATE|LTD\\\\.?|LIMITED|CO\\\\.?|COMPANY|INDIA)\\\\b', ''), '[^A-Z0-9]', '') AS inv_norm
      FROM party_db) t
    WHERE LEFT(db_norm, LEAST(LENGTH(db_norm), LENGTH(inv_norm))) = LEFT(inv_norm, LEAST(LENGTH(db_norm), LENGTH(inv_norm)))
      AND LENGTH(db_norm) BETWEEN LENGTH(inv_norm) * 0.6 AND LENGTH(inv_norm) * 1.6
    ORDER BY ABS(LENGTH(db_norm) - LENGTH(inv_norm)) LIMIT 1`, [company]);
  return rows[0] || null;
}

// ---- Build ERP lookup keys (same normalisation as the n8n node)
const norm = v => String(v).toUpperCase().replace(/O/g, '0').replace(/I/g, '1').replace(/[^A-Z0-9]/g, '');
const flat = v => (Array.isArray(v) ? v.flat(Infinity) : [v]).filter(x => x !== null && x !== undefined && String(x).trim() !== '' && String(x).trim() !== '-');
export function lookupKeys(j) {
  const codes = new Set(), fos = new Set();
  for (const li of j.line_items || []) {
    for (const v of flat(li.gatepass_no).concat(flat(li.our_invoice_number))) { const n = norm(v).replace(/^1NV/, ''); if (n) codes.add(n); }
    for (const v of flat(li.fo_no)) { const n = norm(v); if (n) fos.add(n); }
  }
  for (const v of flat(j.fo_no)) { const n = norm(v); if (n) fos.add(n); }
  return {
    codes: [...codes], fos: [...fos],
    is_interlock: [...codes].some(c => /^L[12]/.test(c)) ? 1 : 0,
    prefer_interlock: /interlock/i.test(JSON.stringify(j.tnature || '')) ? 1 : 0
  };
}

const NCOL = c => `UPPER(REGEXP_REPLACE(REPLACE(REPLACE(UPPER(${c}),'O','0'),'I','1'), '[^A-Za-z0-9]', ''))`;
const inList = arr => (arr.length ? arr : ['#NONE#']);

// ---- Execute a SQL query16: INTERLOCK / SALES / PURCHASE / NOT FOUND
export async function classify(k) {
  if (k.is_interlock) return 'INTERLOCK';
  const fos = inList(k.fos), codes = inList(k.codes);
  const [[s]] = [await q(`SELECT
      EXISTS(SELECT 1 FROM sales_reg_data WHERE ${NCOL('freight_order')} IN (?) OR ${NCOL('sale_bill_number')} IN (?)) AS in_sales,
      EXISTS(SELECT 1 FROM purchase_invoice_data_interlock WHERE ${NCOL('freight_order')} IN (?)) AS in_interlock,
      EXISTS(SELECT 1 FROM grn_data WHERE ${NCOL('freight_order')} IN (?) OR ${NCOL('bill_number')} IN (?)) AS in_grn`,
    [fos, codes, fos, fos, codes])];
  if (s.in_sales && s.in_interlock) return k.prefer_interlock ? 'INTERLOCK' : 'SALES';
  if (s.in_sales) return 'SALES';
  if (s.in_grn) return 'PURCHASE';
  if (s.in_interlock) return 'INTERLOCK';
  return 'NOT FOUND';
}

// ---- Branch ERP rows (queries 12 / 13 / 14)
export async function branchRows(source, inv, k) {
  if (source === 'INTERLOCK') return q(`SELECT p.voucher_no, p.party_code, p.party_name, p.item_code, p.item_name, p.transport_code, p.transport_name,
      p.vehicle_no, p.lr_no, p.from_place, p.to_place, p.freight_order, f.lift_rate AS rate, f.qty AS qty, (f.lift_rate * f.qty) AS total_value,
      f.weight, f.actual_charges
    FROM purchase_invoice_data_interlock p LEFT JOIN fo_engine f ON p.freight_order = f.freight_order_number
    WHERE p.freight_order = ? ORDER BY p.voucher_no`, [inv.fo_no]);
  if (source === 'PURCHASE') return q(`SELECT g.grn_number, g.freight_order, g.bill_number, g.transporter, g.transporter_name, g.vehicle_no, g.lr_no, g.lr_date,
      g.waybill_number, g.challan_qty, g.reached_qty_in_um, g.accepted_qty_in_um, f.lift_rate AS rate, f.qty, (f.lift_rate * f.qty) AS total_value,
      f.weight, f.actual_charges
    FROM grn_data g LEFT JOIN fo_engine f ON g.freight_order = f.freight_order_number
    WHERE ${NCOL('g.freight_order')} IN (?) OR ${NCOL('g.bill_number')} IN (?) ORDER BY g.grn_number`, [inList(k.fos), inList(k.codes)]);
  if (source === 'SALES') return q(`SELECT f.freight_order_number, f.lift_rate AS rate, f.qty, (f.lift_rate * f.qty) AS total_value, f.weight, f.actual_charges,
      s.sale_bill_number, s.transporter_name, s.vehicle_no, s.lr_no, s.lr_date, s.from_place, s.to_place, s.freight_order, s.freight_order_rate,
      (SELECT SUM(sub.lift_rate) FROM fo_engine sub WHERE sub.freight_order_number = f.freight_order_number) AS total_rate
    FROM fo_engine f LEFT JOIN sales_reg_data s ON f.freight_order_number = s.freight_order
    WHERE f.freight_order_number = ? ORDER BY s.sale_bill_number`, [inv.fo_no]);
  return [];
}

// ---- ERP-assisted repair of known OCR confusions (rule path only).
// A row value is replaced by an ERP value only when exactly ONE ERP candidate for this
// FO differs from it by a single known-confusable character. Every change is logged.
const CONF = [['Y', 'X'], ['Y', 'V'], ['0', '1'], ['O', 'D'], ['Z', 'T'], ['Z', '2'], ['S', '5'], ['B', '8'], ['S', 'B'], ['O', '0'], ['I', '1'], ['L', '1']];
export function confusableOneEdit(a, b) {
  a = String(a || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); b = String(b || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!a || !b || a === b) return false;
  if (a.length === b.length) {
    const d = [...a].map((c, i) => [c, b[i]]).filter(([x, y]) => x !== y);
    return d.length === 1 && CONF.some(([x, y]) => (d[0][0] === x && d[0][1] === y) || (d[0][0] === y && d[0][1] === x));
  }
  // one dropped character (OCR loses thin glyphs such as "Y")
  const [s, l] = a.length < b.length ? [a, b] : [b, a];
  if (l.length - s.length !== 1) return false;
  for (let i = 0; i < l.length; i++) if (l.slice(0, i) + l.slice(i + 1) === s) return /[YIJL1]/.test(l[i]);
  return false;
}
const canon = v => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
export function erpAssist(inv, rows, source) {
  const fixes = [];
  const codeField = source === 'INTERLOCK' ? 'voucher_no' : 'sale_bill_number';
  const pick = (val, cands) => {
    if (!val || cands.some(c => canon(c) === canon(val))) return null;
    const hit = [...new Set(cands.filter(Boolean))].filter(c => confusableOneEdit(val, c));
    return hit.length === 1 ? hit[0] : null;
  };
  for (const [i, r] of (inv.line_items || []).entries()) {
    if (!Array.isArray(r.our_invoice_number)) {
      const c = pick(r.our_invoice_number, rows.map(x => x[codeField]));
      if (c) { fixes.push({ row: i + 1, field: 'our_invoice_number', ocr: r.our_invoice_number, erp: c }); r.our_invoice_number = c; }
    }
    const erpRow = rows.find(x => canon(x[codeField]) === canon(r.our_invoice_number));
    for (const [f, col] of [['truck_no', 'vehicle_no'], ['lr_no', 'lr_no']]) {
      const cands = erpRow ? [erpRow[col]] : rows.map(x => x[col]);
      const c = pick(r[f], cands);
      if (c) { fixes.push({ row: i + 1, field: f, ocr: r[f], erp: c }); r[f] = f === 'truck_no' ? canon(c) : c; }
    }
  }
  return fixes;
}

// ---- Full ERP stage for one extracted invoice (Gemini-schema JSON).
export async function runErp(invoice, { assist = false } = {}) {
  const party = invoice.transporter_name ? await lookupParty(invoice.transporter_name) : null;
  let keys = lookupKeys(invoice);
  const source = await classify(keys);
  let rows = await branchRows(source, invoice, keys);
  let fixes = [];
  if (assist && rows.length) {
    fixes = erpAssist(invoice, rows, source);
    if (fixes.length) { keys = lookupKeys(invoice); if (source === 'PURCHASE') rows = await branchRows(source, invoice, keys); }
  }
  // n8n SQL nodes have "Always Output Data" on: an empty result still passes one empty item
  const nodeRows = rows.length ? rows : [{}];
  const nodes = {
    'Code in JavaScript37': [invoice], 'Code in JavaScript41': [invoice], 'Code in JavaScript46': [invoice], 'Code in JavaScript51': [invoice],
    'Execute a SQL query12': nodeRows, 'Execute a SQL query13': nodeRows, 'Execute a SQL query14': nodeRows,
    'Execute a SQL query17': party ? [party] : [{}], 'Switch2': [{ source }], 'Build ERP lookup keys': [keys]
  };
  let validation = null, accounts = null;
  if (source !== 'NOT FOUND') {
    validation = runNode({ INTERLOCK: js43, PURCHASE: js48, SALES: js53 }[source], nodes, [invoice]);
    accounts = runNode({ INTERLOCK: js42, PURCHASE: js47, SALES: js52 }[source], nodes, [invoice]);
  }
  // Extra check (not in n8n): the transporter name on the bill and its GSTIN must be the same party
  if (validation) await partyGstinCheck(invoice, party, validation);
  // JS54 runs on the interlock ERP rows (item_name comes from the ERP), like n8n
  const expense = runNode(js54, nodes, source === 'INTERLOCK' ? nodeRows : [invoice]);
  return { source, party, keys, erpRows: rows, fixes, validation, accounts, expense, nodes, passed: !!validation && validation.status === 'PASS' };
}

export async function closeErp() { if (pool) { await pool.end(); pool = null; } }

// ---- Candidate ERP rows for the layout-free extractor: every sales / interlock row that
// belongs to an FO printed in the PDF, or whose bill code appears in the text.
export async function erpCandidates({ fos = [], codes = [] }) {
  const f = inList(fos), c = inList(codes.map(norm));
  const sales = await q(`SELECT 'SALES' AS src, sale_bill_number AS code, vehicle_no, lr_no, lr_date, freight_order, from_place, to_place
    FROM sales_reg_data WHERE freight_order IN (?) OR ${NCOL('sale_bill_number')} IN (?)`, [f, c]);
  const inter = await q(`SELECT 'INTERLOCK' AS src, voucher_no AS code, vehicle_no, lr_no, NULL AS lr_date, freight_order, from_place, to_place
    FROM purchase_invoice_data_interlock WHERE (freight_order <> '' AND freight_order IN (?)) OR ${NCOL('voucher_no')} IN (?)`, [f, c]);
  return [...sales, ...inter];
}
export async function partyByGstin(gstin) {
  if (!gstin) return null;
  return (await q(`SELECT party_code, party_name, gstinno FROM party_db WHERE UPPER(REPLACE(gstinno,' ','')) = ? LIMIT 1`, [gstin]))[0] || null;
}

// ---- "Is this really absent from the ERP?" (rules-only NOT FOUND decision).
// Besides the exact n8n lookup (classify), looks for ERP records whose code differs from a
// printed code by ONE character (a digit OCR may have misread). Sale bills are numbered in
// sequence, so such neighbours always exist: one only counts when it belongs to this bill,
// i.e. its FO or its truck is also printed on the PDF. Any such record means the bill may
// exist after all, and the caller must not conclude NOT FOUND without AI.
export async function erpNearMiss(ids, billText) {
  const pats = [...new Set(ids.map(norm))].slice(0, 25).flatMap(v => [...v].map((_, i) => v.slice(0, i) + '_' + v.slice(i + 1)));
  if (!pats.length) return [];
  const like = col => pats.map(() => `${NCOL(col)} LIKE ?`).join(' OR ');
  const sql = [
    `SELECT sale_bill_number AS v, freight_order AS fo, vehicle_no AS veh FROM sales_reg_data WHERE ${like('sale_bill_number')} OR ${like('freight_order')}`,
    `SELECT voucher_no AS v, freight_order AS fo, vehicle_no AS veh FROM purchase_invoice_data_interlock WHERE ${like('freight_order')} OR ${like('voucher_no')}`,
    `SELECT bill_number AS v, freight_order AS fo, vehicle_no AS veh FROM grn_data WHERE ${like('bill_number')} OR ${like('freight_order')}`
  ].join(' UNION ALL ') + ' LIMIT 500';
  const text = norm(billText || '');
  const printed = new Set(ids.map(norm));
  return (await q(sql, Array(6).fill(pats).flat()))
    .filter(r => (r.fo && printed.has(norm(r.fo))) || (r.veh && norm(r.veh).length >= 6 && text.includes(norm(r.veh))))
    .map(r => r.v);
}

// ---- Party name vs GSTIN. The GSTIN is looked up in party_db; if it belongs to another party
// than the name printed on the bill, the bill FAILS (shown under "Failed" in the AI SUMMRY).
const nameKey = v => cleanCompany(v).toUpperCase().replace(/\b(PVT|PRIVATE|LTD|LIMITED|CO|COMPANY|INDIA|THE|AND|M\/S)\b\.?/g, ' ').replace(/[^A-Z0-9 ]/g, ' ').split(/\s+/).filter(w => w.length > 1);
function sameName(a, b) {
  const x = nameKey(a), y = nameKey(b);
  if (!x.length || !y.length) return false;
  if (x.join('') === y.join('')) return true;
  const hit = x.filter(w => y.some(z => z === w || (w.length >= 4 && (z.startsWith(w) || w.startsWith(z)))));
  return hit.length / Math.min(x.length, y.length) >= 0.6;
}
async function partyGstinCheck(invoice, party, validation) {
  const gst = String(invoice.transporter_gstin || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const name = invoice.transporter_name;
  if (!gst || !name || !gstinChecksumOk(gst)) return;
  const owner = await partyByGstin(gst);
  validation.passed ||= []; validation.warnings ||= []; validation.failed ||= [];
  if (!owner) {
    validation.warnings.push({ check: 'Transporter GSTIN Not In Party Master', invoice_data: gst, erp_data: 'not found', note: 'GSTIN not in party_db, party name could not be confirmed' });
    return;
  }
  const byName = party && party.party_code === owner.party_code;
  const sameGst = party && String(party.gstinno || '').toUpperCase().replace(/[^A-Z0-9]/g, '') === gst;
  if (byName || sameGst || sameName(name, owner.party_name)) { validation.passed.push('Party Name & GSTIN Matched'); return; }
  validation.failed.push({ check: 'Party Name / GSTIN Mismatch', invoice_data: `${name} / ${gst}`, erp_data: `${owner.party_name} (${owner.party_code})`,
    note: `GSTIN ${gst} belongs to ${owner.party_name}, not to ${name}` });
  validation.status = 'FAILED';
}
