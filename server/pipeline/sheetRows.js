// Builds the Google Sheet rows exactly like the n8n "Append row in sheet12..18" nodes:
// their column expressions (n8nSheets.json, copied from the workflow) are evaluated with
// the same node data n8n would have had.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { DateTime, Settings } from 'luxon';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SHEETS = JSON.parse(fs.readFileSync(path.join(__dirname, 'n8nSheets.json'), 'utf8'));
Settings.defaultZone = process.env.PIPELINE_TZ || 'Asia/Kolkata';

export const BRANCH = {
  INTERLOCK: { purchase: 'Append row in sheet12', items: 'Append row in sheet13', inv: ['Code in JavaScript39', 'Code in JavaScript40', 'Code in JavaScript41'], acct: 'Code in JavaScript42', valid: 'Code in JavaScript43', sql: 'Execute a SQL query12' },
  PURCHASE: { purchase: 'Append row in sheet14', items: 'Append row in sheet15', inv: ['Code in JavaScript44', 'Code in JavaScript45', 'Code in JavaScript46'], acct: 'Code in JavaScript47', valid: 'Code in JavaScript48', sql: 'Execute a SQL query13' },
  SALES: { purchase: 'Append row in sheet16', items: 'Append row in sheet17', inv: ['Code in JavaScript49', 'Code in JavaScript50', 'Code in JavaScript51'], acct: 'Code in JavaScript52', valid: 'Code in JavaScript53', sql: 'Execute a SQL query14' },
  'NOT FOUND': { notFound: 'Append row in sheet18' }
};

const wrap = arr => ({ item: { json: arr[0] ?? {} }, first: () => ({ json: arr[0] ?? {} }), all: () => arr.map(json => ({ json })) });

function evalExpr(expr, $, $json) {
  // eslint-disable-next-line no-new-func
  return new Function('$', '$json', 'DateTime', `return (${expr});`)($, $json, DateTime);
}
const toText = v => (v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v));

// n8n parameter value: literal, or "=" + template with {{ }} parts
function evalParam(raw, $, $json, errors, col) {
  if (typeof raw !== 'string' || !raw.startsWith('=')) return raw ?? '';
  const tpl = raw.slice(1);
  const parts = [...tpl.matchAll(/\{\{([\s\S]*?)\}\}/g)];
  const run = e => { try { return evalExpr(e, $, $json); } catch (err) { errors.push(`${col}: ${err.message}`); return undefined; } };
  if (parts.length === 1 && parts[0][0] === tpl) { const v = run(parts[0][1]); return v === null || v === undefined || (typeof v === 'number' && !Number.isFinite(v)) ? '' : v; }
  let out = '', last = 0;
  for (const m of parts) { out += tpl.slice(last, m.index) + toText(run(m[1])); last = m.index + m[0].length; }
  return out + tpl.slice(last);
}

function rowFor(nodeName, $, $json, errors) {
  const def = SHEETS[nodeName];
  const row = {};
  for (const col of def.order) row[col] = col in (def.cols || {}) ? evalParam(def.cols[col], $, $json, errors, col) : '';
  return row;
}

// invoice: parsed invoice JSON (JS37 output); erp: runErp() result; file: Drive meta {id, webViewLink, createdTime}
export function buildSheetRows(invoice, erp, file) {
  const b = BRANCH[erp.source];
  const nodes = { ...erp.nodes };
  const meta = { id: file.id, name: file.name, webViewLink: file.webViewLink, createdTime: file.createdTime };
  Object.assign(nodes, {
    'Code in JavaScript37': [invoice], 'Download file2': [meta], 'Google Drive Trigger1': [meta],
    'Code in JavaScript38': [{ original: invoice.transporter_name || '', company_name: invoice.transporter_name || '' }]
  });
  const errors = [];
  if (b.notFound) {
    const $ = name => wrap(nodes[name] ?? []);
    return { source: erp.source, notFound: { sheet: SHEETS[b.notFound].sheet, row: rowFor(b.notFound, $, { source: erp.source }, errors) }, errors };
  }
  nodes[b.inv[0]] = [invoice];
  nodes[b.inv[1]] = [{ ...invoice, myNewField: 1 }];
  nodes[b.inv[2]] = [{ ...invoice, myNewField: 1 }];
  nodes[b.acct] = [erp.accounts];
  nodes[b.valid] = [erp.validation];
  if (erp.source === 'INTERLOCK') nodes['Code in JavaScript54'] = [erp.expense];
  const $ = name => wrap(nodes[name] ?? []);
  const purchase = rowFor(b.purchase, $, erp.validation, errors);
  const items = rowFor(b.items, $, purchase, errors);
  return { source: erp.source, purchase: { sheet: SHEETS[b.purchase].sheet, row: purchase }, items: { sheet: SHEETS[b.items].sheet, row: items }, errors };
}

export const SPREADSHEET_ID = SHEETS['Append row in sheet12'].doc;
