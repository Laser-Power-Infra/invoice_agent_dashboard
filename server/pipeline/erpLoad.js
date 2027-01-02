// Loads the ERP master sheets (N8n_ALL INVOICE DETAILS) into the ERP MySQL tables the
// invoice pipeline reads. Replaces the n8n workflow "Invoice Loading erp to db", which
// crashed on the 32k-row GRN sheet after it had already emptied the table.
//
// - Reads only the needed columns, as raw cell values (the GRN sheet formats quantities
//   as dates, e.g. "2/2/1900" for 34).
// - Cleans and validates every row; incomplete rows are skipped and counted.
// - Keeps the previous and the current financial year (from 1 April of the previous FY).
// - Loads into `<table>_new`, then swaps it in with one RENAME TABLE. A failure leaves the
//   live table untouched, and a load that is much smaller than the live table is refused.
import mysql from 'mysql2/promise';
import { google } from 'googleapis';

export const ERP_SHEET_ID = process.env.ERP_SHEET_ID || '1LU3TUiFCP0RhHYSYrMook8tPmQ6PeNqX_vS7FENh_R0';

// ---------- value cleaning ----------
const BAD = /^(null|undefined|nan|n\/a|#n\/a|#ref!|#value!|#div\/0!|#name\?|#num!|#error!|error|-)$/i;
const MONTHS = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };

export function text(v, max = 255) {
  if (v === null || v === undefined) return null;
  const s = String(v).replace(/\s+/g, ' ').trim();
  if (s === '' || BAD.test(s)) return null;
  return s.slice(0, max);
}

export function num(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const s = text(v);
  if (s === null) return null;
  const n = Number(s.replace(/,/g, ''));
  return Number.isFinite(n) ? n : null;
}

const pad = n => String(n).padStart(2, '0');
const ymd = (y, m, d) => {
  if (y < 100) y += 2000;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  if (y < 2000 || y > 2100) return null;
  return `${y}-${pad(m)}-${pad(d)}`;
};

// Date cell -> 'yyyy-mm-dd'. Numbers are sheet serial days; text dates come in several
// shapes ('2-Jan-2027', '03-Dec-26', '12/31/2026' (US), '2027-01-01', '31-12-2026').
export function date(v) {
  if (typeof v === 'number' && Number.isFinite(v)) {
    const dt = new Date(Date.UTC(1899, 11, 30) + Math.floor(v) * 86400000);
    return ymd(dt.getUTCFullYear(), dt.getUTCMonth() + 1, dt.getUTCDate());
  }
  const s = text(v);
  if (s === null) return null;
  let m;
  if ((m = s.match(/^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})/))) return ymd(+m[1], +m[2], +m[3]);
  if ((m = s.match(/^(\d{1,2})[- ]([A-Za-z]{3})[A-Za-z]*[- ,]+(\d{2,4})$/))) {
    const mo = MONTHS[m[2].toLowerCase()];
    return mo ? ymd(+m[3], mo, +m[1]) : null;
  }
  if ((m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/))) return ymd(+m[3], +m[1], +m[2]); // sheet is US locale
  if ((m = s.match(/^(\d{1,2})[-.](\d{1,2})[-.](\d{2,4})/))) return ymd(+m[3], +m[2], +m[1]);
  return null;
}

// First day kept: 1 April of the previous financial year (India), as 'yyyy-mm-dd'.
export function fyCutoff(now = new Date()) {
  const ist = new Date(now.getTime() + 5.5 * 3600000);
  const fyStart = ist.getUTCMonth() >= 3 ? ist.getUTCFullYear() : ist.getUTCFullYear() - 1;
  return `${fyStart - 1}-04-01`;
}

// ---------- table definitions ----------
// cols: [db column, sheet header, kind, sql type for a new column, retype]. Columns that
// already exist keep their type unless retype is set. `required` rows must have a value; `dateKey` drives the FY filter.
export const TABLES = [
  {
    table: 'fo_engine', sheet: 'FO ENGINE', dateKey: 'freight_order_date',
    required: ['freight_order_number', 'freight_order_date', 'qty'],
    cols: [
      ['freight_order_number', 'Freight Order Number', 'text'],
      ['freight_order_date', 'Freight Order Date', 'date'],
      ['transporter_code', 'Transporter Code', 'text'],
      ['transporter_name', 'Transporter Name', 'text'],
      ['freight_basis', 'Freight Basis', 'text'],
      ['rate_basis', 'Rate Basis', 'text'],
      ['truck_type', 'Truck Type', 'text'],
      ['approved_by_name', 'Approved By Name', 'text'],
      ['lift_rate', 'Rate', 'num'],
      ['qty', 'Qty Lift', 'num', 'DECIMAL(18,3)', true] // was INT; some FOs lift 0.5
    ]
  },
  {
    table: 'grn_data', sheet: 'GRN', dateKey: 'grn_date',
    required: ['grn_number', 'grn_date'],
    cols: [
      ['grn_date', 'Grn Date', 'date', 'DATE'],
      ['grn_number', 'Grn Number', 'text'],
      ['bill_number', 'Party Bill No.', 'text'],
      ['party_bill_date', 'Party Bill Date', 'date', 'DATE'],
      ['supplier_code', 'Supplier Code', 'text', 'VARCHAR(50)'],
      ['supplier_name', 'Supplier Name', 'text', 'VARCHAR(255)'],
      ['transporter', 'Transporter', 'text'],
      ['transporter_name', 'Transporter Name', 'text'],
      ['vehicle_no', 'Vehicle No.', 'text'],
      ['lr_no', 'L.R. No.', 'text'],
      ['lr_date', 'L.R. Date', 'date'],
      ['item_code', 'Item Code', 'text', 'VARCHAR(50)'],
      ['item_name', 'Item Name', 'text', 'VARCHAR(255)'],
      ['freight_order', 'Freight Order', 'text'],
      ['challan_qty', 'Challan Qty In UM', 'num'],
      ['reached_qty_in_um', 'Reached Qty In UM', 'num'],
      ['accepted_qty_in_um', 'Accepted Qty In UM', 'num'],
      ['invoice_value', 'Invoice Value', 'num', 'DECIMAL(18,2)'],
      ['waybill_number', 'Waybill Number', 'text'] // read by the invoice pipeline
    ]
  },
  {
    table: 'sales_reg_data', sheet: 'SALES_REG_DATA', dateKey: 'sales_bill_date',
    required: ['sale_bill_number', 'sales_bill_date'],
    cols: [
      ['sales_bill_date', 'Sale Bill Date', 'date'],
      ['sale_bill_number', 'Sale Bill Number', 'text'],
      ['customer_code', 'Customer Code', 'text', 'VARCHAR(50)'],
      ['customer_name', 'Customer Name', 'text', 'VARCHAR(255)'],
      ['transporter', 'Transporter', 'text', 'VARCHAR(50)'],
      ['transporter_name', 'Transporter Name', 'text'],
      ['vehicle_no', 'Vehicle No.', 'text'],
      ['lr_no', 'L.R. No.', 'text'],
      ['lr_date', 'L.R. Date', 'date'],
      ['from_place', 'From Place', 'text'],
      ['from_place_name', 'From Place Name', 'text', 'VARCHAR(255)'],
      ['to_place', 'To Place', 'text'],
      ['to_place_name', 'To Place Name', 'text', 'VARCHAR(255)'],
      ['item_code', 'Item Code', 'text', 'VARCHAR(50)'],
      ['item_name', 'Item Name', 'text', 'VARCHAR(255)'],
      ['freight_order', 'Freight Order', 'text'],
      ['invoice_quantity', 'Invoice Quantity', 'num', 'DECIMAL(18,3)'],
      ['rate', 'Rate', 'num', 'DECIMAL(18,2)'],
      ['invoice_value', 'Invoice Value', 'num', 'DECIMAL(18,2)'],
      ['freight_order_rate', 'Freight Rate', 'num'] // read by the invoice pipeline
    ]
  },
  {
    table: 'purchase_invoice_data_interlock', sheet: 'Purchase_invoice_data', dateKey: 'voucher_date',
    required: ['voucher_no', 'voucher_date'],
    cols: [
      ['voucher_no', 'Voucher No.', 'text'],
      ['voucher_date', 'Voucher Date', 'date', 'DATE'],
      ['division_code', 'Division code', 'text', 'VARCHAR(20)'],
      ['party_code', 'Party Code', 'text'],
      ['party_name', 'Party Name', 'text'],
      ['item_code', 'Item Code', 'text'],
      ['item_name', 'Item Name', 'text'],
      ['transport_code', 'Transport Code', 'text'],
      ['transport_name', 'Transport Name', 'text'],
      ['vehicle_no', 'Vehical No', 'text'],
      ['lr_no', 'Lr No', 'text'],
      ['lr_date', 'Lrdate', 'date'],
      ['from_place', 'From Place', 'text'],
      ['to_place', 'To Place', 'text'],
      ['freight_order', 'Freight Order', 'text'],
      ['qty_issued', 'Qty Issued', 'num', 'DECIMAL(18,3)']
    ]
  },
  {
    table: 'party_db', sheet: 'Tranporter Master', dateKey: null,
    required: ['party_code', 'party_name'],
    cols: [
      ['party_code', 'ACC CODE', 'text'],
      ['party_name', 'ACC NAME', 'text'],
      ['slno', 'SLNO', 'num'],
      ['city', 'CITY', 'text'],
      ['gstinno', 'GSTINNO', 'text'], // read by the party name / GSTIN check
      ['country', 'COUNTRY', 'text']
    ]
  }
];

// ---------- sheet -> clean rows ----------
const colLetter = n => { let s = ''; for (n += 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s; return s; };

async function readSheet(sheets, def) {
  const head = await sheets.spreadsheets.values.get({ spreadsheetId: ERP_SHEET_ID, range: `'${def.sheet}'!1:1` });
  const headers = (head.data.values?.[0] || []).map(h => String(h).trim());
  const idx = {};
  for (const [col, header] of def.cols) {
    const i = headers.indexOf(header);
    if (i === -1) throw new Error(`${def.sheet}: column "${header}" not found`);
    idx[col] = i;
  }
  const last = colLetter(Math.max(...Object.values(idx)));
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: ERP_SHEET_ID, range: `'${def.sheet}'!A2:${last}`,
    valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'SERIAL_NUMBER'
  });
  return { rows: res.data.values || [], idx };
}

export function cleanRows(def, rows, idx, cutoff) {
  const out = [];
  const seen = new Set();
  const skipped = { missing: 0, old: 0, duplicate: 0, blank: 0 };
  for (const raw of rows) {
    if (!raw || raw.every(v => v === '' || v === null || v === undefined)) { skipped.blank++; continue; }
    const rec = {};
    for (const [col, , kind] of def.cols) {
      const v = raw[idx[col]];
      rec[col] = kind === 'date' ? date(v) : kind === 'num' ? num(v) : text(v);
    }
    if (def.required.some(k => rec[k] === null)) { skipped.missing++; continue; }
    if (def.dateKey && rec[def.dateKey] < cutoff) { skipped.old++; continue; }
    const key = JSON.stringify(rec);
    if (seen.has(key)) { skipped.duplicate++; continue; }
    seen.add(key);
    out.push(rec);
  }
  return { rows: out, skipped };
}

// ---------- MySQL swap load ----------
export function erpConnection() {
  return mysql.createConnection({
    host: process.env.ERP_MYSQL_HOST, port: Number(process.env.ERP_MYSQL_PORT || 3306),
    user: process.env.ERP_MYSQL_USER, password: process.env.ERP_MYSQL_PASSWORD, database: process.env.ERP_MYSQL_DATABASE,
    ssl: process.env.ERP_MYSQL_SSL === 'false' ? undefined : { rejectUnauthorized: false },
    connectTimeout: 30000
  });
}

async function swapLoad(conn, def, rows, { force }) {
  const t = def.table, tNew = `${t}_new`, tOld = `${t}_old`;
  const [[{ n: liveCount }]] = await conn.query(`SELECT COUNT(*) n FROM \`${t}\``);
  // A sheet that suddenly yields far fewer rows is more likely broken than real.
  if (!force && liveCount > 100 && rows.length < liveCount * 0.5) {
    throw new Error(`${t}: only ${rows.length} valid rows vs ${liveCount} live rows; refusing to replace (use force)`);
  }
  await conn.query(`DROP TABLE IF EXISTS \`${tNew}\``);
  await conn.query(`CREATE TABLE \`${tNew}\` LIKE \`${t}\``);
  const [existing] = await conn.query(`SHOW COLUMNS FROM \`${tNew}\``);
  const have = new Set(existing.map(c => c.Field));
  for (const [col, , , type, retype] of def.cols) {
    if (!have.has(col)) await conn.query(`ALTER TABLE \`${tNew}\` ADD COLUMN \`${col}\` ${type || 'VARCHAR(255)'} NULL`);
    else if (retype) await conn.query(`ALTER TABLE \`${tNew}\` MODIFY COLUMN \`${col}\` ${type} NULL`);
  }
  const cols = def.cols.map(c => c[0]);
  const colSql = cols.map(c => `\`${c}\``).join(', ');
  for (let i = 0; i < rows.length; i += 1000) {
    const chunk = rows.slice(i, i + 1000).map(r => cols.map(c => r[c]));
    await conn.query(`INSERT INTO \`${tNew}\` (${colSql}) VALUES ?`, [chunk]);
  }
  const [[{ n: loaded }]] = await conn.query(`SELECT COUNT(*) n FROM \`${tNew}\``);
  if (loaded !== rows.length) throw new Error(`${t}: loaded ${loaded} of ${rows.length} rows`);
  await conn.query(`DROP TABLE IF EXISTS \`${tOld}\``);
  await conn.query(`RENAME TABLE \`${t}\` TO \`${tOld}\`, \`${tNew}\` TO \`${t}\``);
  await conn.query(`DROP TABLE \`${tOld}\``);
  return { before: liveCount, after: loaded };
}

let running = null;
let lastResult = null;
export const erpLoadStatus = () => ({ running: !!running, last: lastResult });

// Load the given tables (default: all). apply=false only reads and validates.
export function loadErpData({ auth, tables, apply = true, force = false, log = console.log } = {}) {
  if (running) return running;
  running = (async () => {
    const started = new Date().toISOString();
    const sheets = google.sheets({ version: 'v4', auth });
    const cutoff = fyCutoff();
    const defs = TABLES.filter(d => !tables || tables.includes(d.table));
    const results = [];
    const conn = apply ? await erpConnection() : null;
    try {
      for (const def of defs) {
        const t0 = Date.now();
        try {
          const { rows: raw, idx } = await readSheet(sheets, def);
          const { rows, skipped } = cleanRows(def, raw, idx, cutoff);
          const r = { table: def.table, sheetRows: raw.length, valid: rows.length, skipped };
          if (apply) Object.assign(r, await swapLoad(conn, def, rows, { force }));
          r.ms = Date.now() - t0;
          log(`[erp-load] ${def.table}: sheet ${raw.length}, valid ${rows.length}, skipped ${JSON.stringify(skipped)}${apply ? `, table ${r.before} -> ${r.after}` : ' (dry run)'}`);
          results.push(r);
        } catch (e) {
          log(`[erp-load] ${def.table}: FAILED ${e.message} (live table unchanged)`);
          results.push({ table: def.table, error: e.message, ms: Date.now() - t0 });
        }
      }
    } finally {
      if (conn) await conn.end().catch(() => {});
    }
    lastResult = { started, finished: new Date().toISOString(), cutoff, apply, results };
    return lastResult;
  })().finally(() => { running = null; });
  return running;
}
