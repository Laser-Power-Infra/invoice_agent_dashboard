// The "100% complete" gate for a rule-based extraction (before the ERP check).
// Any issue here sends the invoice to the Gemini fallback.
import { normFO, normVehicle, normLaserCode, isBlank } from './repair.js';

// GSTIN check character (mod-36 algorithm published by GSTN)
const CH = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
export function gstinChecksumOk(g) {
  if (!/^\d{2}[A-Z0-9]{12}[A-Z0-9]$/.test(g || '')) return false;
  let sum = 0;
  for (let i = 0; i < 14; i++) {
    const p = CH.indexOf(g[i]) * (i % 2 === 0 ? 1 : 2);
    sum += Math.floor(p / 36) + (p % 36);
  }
  return CH[(36 - (sum % 36)) % 36] === g[14];
}

const near = (a, b, tol = 1.01) => a !== null && b !== null && Math.abs(a - b) <= tol;

export function completenessIssues(d, raw) {
  const issues = [];
  const need = (cond, msg) => { if (!cond) issues.push(msg); };
  need(!isBlank(d.invoice_number), 'invoice_number missing');
  need(!isBlank(d.invoice_date), 'invoice_date missing');
  // financial year printed in the bill number ("…/26-27", "…/2627") must match the bill date
  const fyM = String(d.invoice_number || '').match(/(\d{2})\s*-?\s*(\d{2})\s*$/);
  const dm = String(d.invoice_date || '').match(/^(\d{2})-(\d{2})-(\d{4})$/);
  if (fyM && dm && (Number(fyM[1]) + 1) % 100 === Number(fyM[2])) {
    const y = Number(dm[3]) % 100, fy = Number(dm[2]) >= 4 ? y : (y + 99) % 100;
    if (Number(fyM[1]) !== fy) issues.push(`invoice_number year ${fyM[1]}-${fyM[2]} does not match invoice_date ${d.invoice_date}`);
  }
  need(!isBlank(d.transporter_name), 'transporter_name missing');
  need(d.net_payable !== null, 'net_payable (bill total) missing');
  need(!!normFO(d.fo_no), 'fo_no missing or invalid');
  need(d.line_items.length > 0, 'no consignment rows found');
  if (d.transporter_gstin && !gstinChecksumOk(d.transporter_gstin)) issues.push(`transporter_gstin ${d.transporter_gstin} fails GSTIN checksum`);

  const purchaseFo = /^FP/.test(d.fo_no || '');
  const lrs = new Set();
  d.line_items.forEach((r, i) => {
    const n = `row ${i + 1}`;
    need(!isBlank(r.lr_no), `${n}: lr_no missing`);
    need(!isBlank(r.date), `${n}: date missing`);
    need(!!normVehicle(r.truck_no), `${n}: truck_no missing/invalid`);
    const shared = raw.line_items?.[i]?._shared_amount; // amount printed once for several rows on one line
    need(r.freight !== null || shared, `${n}: freight missing`);
    need(!!normFO(r.fo_no), `${n}: fo_no missing`);
    if (!purchaseFo) {
      const codes = [].concat(r.our_invoice_number || [], r.gatepass_no || []);
      need(codes.length > 0 && codes.every(c => normLaserCode(c)), `${n}: our_invoice_number/gatepass missing`);
    }
    if (r.lr_no) { if (lrs.has(r.lr_no)) issues.push(`${n}: duplicate lr_no ${r.lr_no}`); lrs.add(r.lr_no); }
    // V3: rate x weight = amount when rate is per MT
    const rr = raw.line_items?.[i];
    if (rr && rr._rate_per_mt && !rr._rate_fixed && rr._rate && rr._weight && r.freight !== null && !near(rr._rate * rr._weight, r.freight, 2)) issues.push(`${n}: rate x weight (${rr._rate}x${rr._weight}) != freight ${r.freight}`);
  });

  // V2: rows (+ ST charges + round-off) = printed total
  if (d.line_items.length && d.line_items.every((r, i) => r.freight !== null || raw.line_items?.[i]?._shared_amount) && d.net_payable !== null) {
    const rows = d.line_items.reduce((a, r) => a + (r.freight || 0), 0);
    const st = d.line_items.some(r => r.st_charges) ? d.line_items.reduce((a, r) => a + (r.st_charges || 0), 0) : (d.st_charges || 0);
    const total = +(rows + st + (raw.round_off || 0)).toFixed(2);
    if (!near(total, d.net_payable)) issues.push(`row sum ${total} != bill total ${d.net_payable}`);
  }
  // V1: amount in words = total
  if (raw.words && raw.words.value !== null) {
    if (!near(raw.words.value, Math.round(d.net_payable ?? -1), 1)) issues.push(`amount in words (${raw.words.value}) != total ${d.net_payable}`);
  } else issues.push('amount in words not readable');
  // V5: identifiers must not collide
  const codes = d.line_items.flatMap(r => [].concat(r.our_invoice_number || []));
  if (codes.includes(d.invoice_number) || codes.includes(d.fo_no)) issues.push('invoice_number/fo_no equals our_invoice_number');
  return issues;
}
